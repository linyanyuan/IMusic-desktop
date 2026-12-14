/**
 * 听歌时长与播放行为埋点上报服务（Phase 2 Telemetry，桌面端）。
 *
 * 对接管理端 Go API `POST /api/telemetry/listening`（沿用 C 端 `Authorization: Bearer <token>`）：
 *   1. 仅统计播放器真实处于 `playing`（非暂停、非缓冲）时流逝的单调时钟毫秒数，
 *      不依赖进度条位置差值（拖动进度条不会虚增时长）。
 *   2. 单次播放累计 `listenedMs >= 10_000`（10 秒）才产生一条有效事件；
 *      同时按服务端规则钳制上限：`durationMs > 0 ? min(3_600_000, floor(min(durationMs, 3_600_000) * 1.5)) : 1_800_000`。
 *   3. 严格输出服务端声明的 12 个 JSON 字段（服务端开启了 `DisallowUnknownFields`）。
 *   4. 按登录账号 ID 持久化离线队列（单账号上限 100 条），切号不串号、离线重试复用同一 UUID `clientEventId` 实现幂等去重。
 */

import { AUTH_BASE_URL, type AuthService } from './auth'
import type { Song } from './models'
import { createDefaultStorage, type KeyValueStorage } from './storage'
import { durationSeconds } from '../state/songUtils'

export const LISTENING_TELEMETRY_QUEUE_KEY = 'imusic:listeningTelemetry:v1'
export const LISTENING_MIN_MS = 10_000
export const LISTENING_MAX_MS_WITH_DURATION = 3_600_000
export const LISTENING_MAX_MS_UNKNOWN_DURATION = 1_800_000
export const LISTENING_MAX_QUEUE_PER_ACCOUNT = 100
export const LISTENING_MAX_BATCH_SIZE = 50
export const LISTENING_DEFAULT_BATCH_TRIGGER = 5
export const LISTENING_DEFAULT_FLUSH_INTERVAL_MS = 30_000
export const LISTENING_DEFAULT_PAUSE_SETTLE_MS = 30_000

const REQUEST_TIMEOUT_MS = 10_000
const COMPLETED_RATIO_THRESHOLD = 0.85
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface ListeningTelemetryEvent {
  clientEventId: string
  songId: string
  title: string
  artist: string
  album: string
  source: string
  durationMs: number
  listenedMs: number
  completed: boolean
  clientPlatform: string
  appVersion: string
  playedAt: string
}

export interface ListeningTelemetryHooks {
  onTrackStart(song: Song, durationSec?: number): void
  onTrackResume?(song: Song, durationSec?: number): void
  onDurationUpdate?(durationSec: number): void
  onPlaybackStateChange(
    isPlaying: boolean,
    options?: { durationSec?: number; buffering?: boolean },
  ): void
  onTrackComplete(options?: { keepTrackForLoop?: boolean; durationSec?: number }): void
  onTrackStop(): void
}

export interface ListeningTrackerDeps {
  auth: Pick<AuthService, 'getSnapshot' | 'subscribe' | 'sessionVersion'> & Partial<Pick<AuthService, 'restoreStoredAuth'>>
  storage?: KeyValueStorage
  baseUrl?: string
  fetchImpl?: typeof fetch
  clientPlatform?: string
  appVersion?: string
  now?: () => number
  uuidProvider?: () => string
  flushIntervalMs?: number
  pauseSettleMs?: number
  batchTriggerSize?: number
  retryDelayMs?: number
}

type Session = { userId: number; token: string; version: number }

interface ActiveTrackSession {
  song: Song
  durationMs: number
  accumulatedMs: number
  playingSince: number | null
}

interface PersistedQueues {
  accounts: Record<string, ListeningTelemetryEvent[]>
}

class TelemetryRequestError extends Error {
  constructor(readonly status: number) {
    super(`Telemetry request failed with status ${status}`)
  }
}

function resolveBaseUrl(override?: string): string {
  const text = (override ?? '').trim()
  if (text === '') return AUTH_BASE_URL
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return AUTH_BASE_URL
    if (parsed.username !== '' || parsed.password !== '') return AUTH_BASE_URL
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
  } catch {
    return AUTH_BASE_URL
  }
}

function truncateRunes(value: string, maxRunes: number): string {
  const chars = Array.from(value.trim())
  if (chars.length <= maxRunes) return chars.join('')
  return chars.slice(0, maxRunes).join('')
}

function truncateAsciiBytes(value: string, maxBytes: number): string {
  const trimmed = value.trim()
  if (trimmed.length <= maxBytes) return trimmed
  return trimmed.slice(0, maxBytes)
}

/** 生成符合服务端正则的标准小写 UUID v4。 */
export function generateTelemetryUuid(): string {
  const cryptoObj = (
    globalThis as {
      crypto?: {
        randomUUID?: () => string
        getRandomValues?: (arr: Uint8Array) => Uint8Array
      }
    }
  ).crypto
  if (typeof cryptoObj?.randomUUID === 'function') {
    const generated = cryptoObj.randomUUID().toLowerCase()
    if (UUID_PATTERN.test(generated)) return generated
  }
  const bytes = new Uint8Array(16)
  if (typeof cryptoObj?.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** 归一化歌曲音源键（对齐后端 model.Source 规则）。 */
export function normalizeTelemetrySource(song: Pick<Song, 'id' | 'source' | 'extra'>): string {
  const extra = song.extra ?? {}
  const candidates = [
    extra['gdstudioSource'],
    extra['playbackSource'],
    song.source,
    song.id,
  ]
  for (const raw of candidates) {
    const text = String(raw ?? '').trim().toLowerCase()
    if (text === '') continue
    if (text.includes('netease') || text.includes('网易云') || text === '163') return 'netease'
    if (text.includes('tencent') || text.includes('qq')) return 'tencent'
    if (text.includes('kugou') || text.includes('酷狗')) return 'kugou'
    if (text.includes('bilibili') || text.includes('b站')) return 'bilibili'
    if (text.includes('chksz')) return 'chksz'
  }
  return truncateAsciiBytes(song.source.toLowerCase() || 'unknown', 64)
}

function extractAlbum(song: Song): string {
  const extra = song.extra ?? {}
  const raw = extra['album'] ?? extra['albumName'] ?? ''
  return truncateRunes(String(raw ?? ''), 512)
}

/** 计算服务端允许的单条最大收听毫秒数。 */
export function maxAllowedListenedMs(durationMs: number): number {
  if (durationMs > 0) {
    const cappedDuration = Math.min(durationMs, LISTENING_MAX_MS_WITH_DURATION)
    return Math.min(LISTENING_MAX_MS_WITH_DURATION, Math.floor((cappedDuration * 3) / 2))
  }
  return LISTENING_MAX_MS_UNKNOWN_DURATION
}

/**
 * 构造并校验单条播放事件。
 * 若时长不足 10 秒或缺少必填字段（songId / title / artist），返回 null。
 */
export function buildListeningTelemetryEvent(input: {
  song: Song
  durationMs: number
  rawListenedMs: number
  completed: boolean
  clientPlatform: string
  appVersion: string
  playedAtMs: number
  clientEventId: string
}): ListeningTelemetryEvent | null {
  const songId = truncateRunes(input.song.id, 512)
  const title = truncateRunes(input.song.title, 512)
  const artist = truncateRunes(input.song.artist, 512)
  if (songId === '' || title === '' || artist === '') return null

  const durationMs = Math.max(0, Math.round(input.durationMs))
  const maximum = maxAllowedListenedMs(durationMs)
  const listenedMs = Math.min(Math.round(input.rawListenedMs), maximum)
  if (!Number.isFinite(listenedMs) || listenedMs < LISTENING_MIN_MS) return null

  const eventId = input.clientEventId.trim().toLowerCase()
  if (!UUID_PATTERN.test(eventId)) return null

  const completed =
    input.completed ||
    (durationMs > 0 && listenedMs >= Math.round(durationMs * COMPLETED_RATIO_THRESHOLD))

  return {
    clientEventId: eventId,
    songId,
    title,
    artist,
    album: extractAlbum(input.song),
    source: normalizeTelemetrySource(input.song),
    durationMs,
    listenedMs,
    completed,
    clientPlatform: truncateAsciiBytes(input.clientPlatform || 'desktop', 32),
    appVersion: truncateAsciiBytes(input.appVersion || '', 64),
    playedAt: new Date(input.playedAtMs).toISOString(),
  }
}

function isValidStoredEvent(value: unknown): value is ListeningTelemetryEvent {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec['clientEventId'] === 'string' &&
    UUID_PATTERN.test(rec['clientEventId']) &&
    typeof rec['songId'] === 'string' &&
    rec['songId'].trim() !== '' &&
    typeof rec['title'] === 'string' &&
    rec['title'].trim() !== '' &&
    typeof rec['artist'] === 'string' &&
    rec['artist'].trim() !== '' &&
    typeof rec['album'] === 'string' &&
    typeof rec['source'] === 'string' &&
    typeof rec['durationMs'] === 'number' &&
    Number.isFinite(rec['durationMs']) &&
    rec['durationMs'] >= 0 &&
    typeof rec['listenedMs'] === 'number' &&
    Number.isFinite(rec['listenedMs']) &&
    rec['listenedMs'] >= LISTENING_MIN_MS &&
    typeof rec['completed'] === 'boolean' &&
    typeof rec['clientPlatform'] === 'string' &&
    typeof rec['appVersion'] === 'string' &&
    typeof rec['playedAt'] === 'string' &&
    Number.isFinite(Date.parse(rec['playedAt']))
  )
}

function stripToStrictEvent(event: ListeningTelemetryEvent): ListeningTelemetryEvent {
  return {
    clientEventId: event.clientEventId,
    songId: event.songId,
    title: event.title,
    artist: event.artist,
    album: event.album,
    source: event.source,
    durationMs: event.durationMs,
    listenedMs: event.listenedMs,
    completed: event.completed,
    clientPlatform: event.clientPlatform,
    appVersion: event.appVersion,
    playedAt: event.playedAt,
  }
}

export class ListeningTracker implements ListeningTelemetryHooks {
  private readonly auth: ListeningTrackerDeps['auth']
  private readonly storage: KeyValueStorage
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly clientPlatform: string
  private readonly elapsedNow: () => number
  private readonly wallNow: () => number
  private readonly uuidProvider: () => string
  private readonly pauseSettleMs: number
  private readonly batchTriggerSize: number
  private readonly retryDelayMs: number
  private readonly unsubscribeAuth: () => void

  private appVersion: string
  private session: Session | null = null
  private queues: Record<string, ListeningTelemetryEvent[]> = {}
  private active: ActiveTrackSession | null = null
  private pauseSettleTimer: ReturnType<typeof setTimeout> | null = null
  private flushIntervalTimer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private readonly controllers = new Set<AbortController>()
  private inFlight: Promise<void> | null = null
  private keepaliveInFlight: Promise<void> | null = null
  private retryAttempt = 0
  private authRejected = false
  private disposed = false

  constructor(deps: ListeningTrackerDeps) {
    this.auth = deps.auth
    this.storage = deps.storage ?? createDefaultStorage()
    this.baseUrl = resolveBaseUrl(deps.baseUrl)
    this.fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init))
    this.clientPlatform = deps.clientPlatform ?? 'desktop'
    this.appVersion = deps.appVersion ?? ''
    if (deps.now != null) {
      this.elapsedNow = deps.now
      this.wallNow = deps.now
    } else {
      this.elapsedNow = () =>
        typeof performance !== 'undefined' && typeof performance.now === 'function'
          ? performance.now()
          : Date.now()
      this.wallNow = () => Date.now()
    }
    this.uuidProvider = deps.uuidProvider ?? generateTelemetryUuid
    this.pauseSettleMs = deps.pauseSettleMs ?? LISTENING_DEFAULT_PAUSE_SETTLE_MS
    this.batchTriggerSize = Math.max(1, deps.batchTriggerSize ?? LISTENING_DEFAULT_BATCH_TRIGGER)
    this.retryDelayMs = deps.retryDelayMs ?? 30_000

    this.loadQueues()
    this.unsubscribeAuth = this.auth.subscribe(() => this.syncAuthSession())
    this.syncAuthSession()

    const intervalMs = deps.flushIntervalMs ?? LISTENING_DEFAULT_FLUSH_INTERVAL_MS
    if (intervalMs > 0) {
      this.flushIntervalTimer = setInterval(() => {
        if (!this.disposed && !this.authRejected && this.currentQueueLength() > 0) {
          void this.flush()
        }
      }, intervalMs)
    }
  }

  /** 主进程异步返回实际桌面端版本号后更新（如 2.3.22）。 */
  setAppVersion(version: string): void {
    const trimmed = version.trim()
    if (trimmed !== '') {
      this.appVersion = truncateAsciiBytes(trimmed, 64)
    }
  }

  /** 开始播放一首新歌时调用（会自动结算上一首未结算的播放）。 */
  onTrackStart(song: Song, durationSec?: number): void {
    if (this.disposed) return
    this.settleActive(false, 'clear')
    const fallbackSec = durationSeconds(song)
    const resolvedSec =
      typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
        ? durationSec
        : fallbackSec
    this.active = {
      song,
      durationMs: Math.max(0, Math.round(resolvedSec * 1000)),
      accumulatedMs: 0,
      playingSince: null,
    }
  }

  /**
   * 卡顿/断流恢复（recover）重建音源时调用：
   * 若仍是同一首歌且已有活跃会话，则复用会话继续累计，避免重复上报一条新播放；
   * 若首次起播失败前尚未建立会话，则回退为新建会话。
   */
  onTrackResume(song: Song, durationSec?: number): void {
    if (this.disposed) return
    if (this.active !== null && this.active.song.id === song.id) {
      if (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0) {
        this.active.durationMs = Math.round(durationSec * 1000)
      }
      return
    }
    this.onTrackStart(song, durationSec)
  }

  /** 元数据就绪或流媒体总时长变更时只更新 durationMs，绝不修改播放/缓冲状态。 */
  onDurationUpdate(durationSec: number): void {
    if (this.disposed || this.active === null) return
    if (typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0) {
      this.active.durationMs = Math.round(durationSec * 1000)
    }
  }

  /** 播放 / 暂停 / 缓冲状态变化时调用；仅真实 playing && !buffering 期间累加时长。 */
  onPlaybackStateChange(
    isPlaying: boolean,
    options?: { durationSec?: number; buffering?: boolean },
  ): void {
    if (this.disposed || this.active === null) return
    const nowMs = this.elapsedNow()
    if (
      typeof options?.durationSec === 'number' &&
      Number.isFinite(options.durationSec) &&
      options.durationSec > 0
    ) {
      this.active.durationMs = Math.round(options.durationSec * 1000)
    }

    const effectivelyPlaying = isPlaying && options?.buffering !== true
    if (effectivelyPlaying) {
      this.cancelPauseSettle()
      if (this.active.playingSince === null) {
        this.active.playingSince = nowMs
      }
      return
    }

    if (this.active.playingSince !== null) {
      this.active.accumulatedMs += Math.max(0, nowMs - this.active.playingSince)
      this.active.playingSince = null
    }

    if (options?.buffering === true) {
      this.cancelPauseSettle()
      return
    }

    if (this.active.accumulatedMs >= LISTENING_MIN_MS && this.pauseSettleTimer === null) {
      this.pauseSettleTimer = setTimeout(() => {
        this.pauseSettleTimer = null
        // 封存暂停前片段并上报，但保留 active 会话；恢复播放时继续累计且保留自然播完判定
        this.settleActive(false, 'keep_paused')
      }, this.pauseSettleMs)
    }
  }

  /** 单曲自然播完时调用；若单曲循环，立即开启新计数周期以生成全新 clientEventId。 */
  onTrackComplete(options?: { keepTrackForLoop?: boolean; durationSec?: number }): void {
    if (this.disposed || this.active === null) return
    if (
      typeof options?.durationSec === 'number' &&
      Number.isFinite(options.durationSec) &&
      options.durationSec > 0
    ) {
      this.active.durationMs = Math.round(options.durationSec * 1000)
    }
    const loopSong = options?.keepTrackForLoop ? this.active.song : null
    const loopDurationMs = this.active.durationMs
    this.settleActive(true, 'clear')
    if (loopSong !== null) {
      this.active = {
        song: loopSong,
        durationMs: loopDurationMs,
        accumulatedMs: 0,
        playingSince: null,
      }
    }
  }

  /** 切歌离开或队列清空时调用：结算当前曲目并清空活跃会话。 */
  onTrackStop(): void {
    if (this.disposed) return
    this.settleActive(false, 'clear')
  }

  /**
   * 窗口隐藏 / 关闭前调用：
   * - 窗口关闭卸载（keepalive=true）时抢救结算 ≥10s 片段并用 keepalive 上报；
   * - 普通切后台隐藏在桌面端音频仍在播放，不拆成冗余事件，只顺带 flush 待发队列。
   */
  onAppBackground(options?: { keepalive?: boolean }): void {
    if (this.disposed) return
    if (options?.keepalive === true && this.active !== null) {
      const nowMs = this.elapsedNow()
      const totalMs =
        this.active.accumulatedMs +
        (this.active.playingSince !== null ? Math.max(0, nowMs - this.active.playingSince) : 0)
      if (totalMs >= LISTENING_MIN_MS) {
        this.settleActive(false, 'clear')
      }
    }
    if (this.currentQueueLength() > 0 && !this.authRejected) {
      void this.flush({ keepalive: options?.keepalive })
    }
  }

  /** 窗口恢复可见 / 网络恢复时触发一次队列补报。 */
  onAppForeground(): void {
    if (this.disposed) return
    if (this.currentQueueLength() > 0 && !this.authRejected) {
      void this.flush()
    }
  }

  /** 退出登录前尽力结算当前播放并上报（token 仍有效时执行；永不抛错阻断登出）。 */
  async flushBeforeLogout(): Promise<void> {
    if (this.disposed) return
    this.settleActive(false, 'clear')
    if (this.currentQueueLength() === 0 || this.session === null) return
    try {
      await Promise.race([
        this.flush(),
        new Promise<void>((resolve) => {
          setTimeout(resolve, 2_500)
        }),
      ])
    } catch {
      /* 登出前的埋点尽力上报，失败不阻断登出流程 */
    }
  }

  /** 获取当前账号待上报队列快照（测试与诊断用）。 */
  getQueuedEvents(userId?: number): readonly ListeningTelemetryEvent[] {
    const key =
      userId !== undefined ? String(userId) : this.session ? String(this.session.userId) : null
    if (key === null) return []
    return [...(this.queues[key] ?? [])]
  }

  /** 立即串行刷出当前账号的待上报队列（keepalive 通道不被普通请求阻塞）。 */
  flush(options?: { keepalive?: boolean }): Promise<void> {
    if (this.disposed || this.authRejected) return Promise.resolve()
    const session = this.session
    if (session === null) return Promise.resolve()
    if (this.currentQueueLength() === 0) return Promise.resolve()

    const keepalive = options?.keepalive === true
    if (keepalive) {
      if (this.keepaliveInFlight !== null) return this.keepaliveInFlight
      this.cancelRetry()
      const run = this.drainQueue(session, true).finally(() => {
        if (this.keepaliveInFlight === run) this.keepaliveInFlight = null
      })
      this.keepaliveInFlight = run
      return run
    }

    if (this.keepaliveInFlight !== null) return this.keepaliveInFlight
    if (this.inFlight !== null) return this.inFlight
    this.cancelRetry()
    const run = this.drainQueue(session, false).finally(() => {
      if (this.inFlight === run) this.inFlight = null
    })
    this.inFlight = run
    return run
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeAuth()
    this.cancelPauseSettle()
    this.cancelRetry()
    if (this.flushIntervalTimer !== null) {
      clearInterval(this.flushIntervalTimer)
      this.flushIntervalTimer = null
    }
    this.abortAllControllers()
    this.active = null
    this.session = null
  }

  // ---- 内部实现 ----

  private syncAuthSession(): void {
    const snap = this.auth.getSnapshot()
    const next: Session | null =
      snap.user !== null && snap.token
        ? { userId: snap.user.id, token: snap.token, version: this.auth.sessionVersion }
        : null

    const unchanged =
      next?.userId === this.session?.userId &&
      next?.token === this.session?.token &&
      next?.version === this.session?.version
    if (unchanged) return

    this.abortAllControllers()
    this.cancelRetry()
    this.retryAttempt = 0
    this.authRejected = false

    const prevUserId = this.session?.userId ?? null
    if (prevUserId !== null && next?.userId !== prevUserId) {
      if (this.active !== null) {
        this.active.accumulatedMs = 0
        if (this.active.playingSince !== null) {
          this.active.playingSince = this.elapsedNow()
        }
      }
      this.cancelPauseSettle()
    }

    this.session = next
    if (next !== null && this.currentQueueLength() > 0) {
      void this.flush()
    }
  }

  private settleActive(completed: boolean, mode: 'clear' | 'keep_playing' | 'keep_paused'): void {
    this.cancelPauseSettle()
    const active = this.active
    if (active === null) return

    const elapsedNowMs = this.elapsedNow()
    const elapsed =
      active.accumulatedMs +
      (active.playingSince !== null ? Math.max(0, elapsedNowMs - active.playingSince) : 0)

    if (mode === 'keep_playing') {
      active.accumulatedMs = 0
      active.playingSince = elapsedNowMs
    } else if (mode === 'keep_paused') {
      active.accumulatedMs = 0
      active.playingSince = null
    } else {
      this.active = null
    }

    const session = this.session
    if (session === null) return

    const event = buildListeningTelemetryEvent({
      song: active.song,
      durationMs: active.durationMs,
      rawListenedMs: elapsed,
      completed,
      clientPlatform: this.clientPlatform,
      appVersion: this.appVersion,
      playedAtMs: this.wallNow(),
      clientEventId: this.uuidProvider(),
    })
    if (event === null) return

    this.enqueue(session.userId, event)
    if (this.currentQueueLength() >= this.batchTriggerSize && !this.authRejected) {
      void this.flush()
    }
  }

  private enqueue(userId: number, event: ListeningTelemetryEvent): void {
    const key = String(userId)
    const list = [...(this.queues[key] ?? []), event]
    if (list.length > LISTENING_MAX_QUEUE_PER_ACCOUNT) {
      list.splice(0, list.length - LISTENING_MAX_QUEUE_PER_ACCOUNT)
    }
    this.queues[key] = list
    this.persistQueues()
  }

  private currentQueueLength(): number {
    if (this.session === null) return 0
    return (this.queues[String(this.session.userId)] ?? []).length
  }

  private isCurrent(session: Session): boolean {
    const snap = this.auth.getSnapshot()
    return (
      !this.disposed &&
      this.session === session &&
      snap.user?.id === session.userId &&
      snap.token === session.token &&
      this.auth.sessionVersion === session.version
    )
  }

  private async drainQueue(session: Session, keepalive: boolean): Promise<void> {
    const key = String(session.userId)
    while (this.isCurrent(session)) {
      const current = this.queues[key] ?? []
      if (current.length === 0) {
        this.retryAttempt = 0
        return
      }
      const batch = current.slice(0, LISTENING_MAX_BATCH_SIZE).map(stripToStrictEvent)
      const sentIds = new Set(batch.map((item) => item.clientEventId))
      try {
        await this.postBatch(session, batch, keepalive)
        if (!this.isCurrent(session)) return
        this.removeBatch(key, sentIds)
        this.retryAttempt = 0
      } catch (error) {
        if (!this.isCurrent(session)) return
        if (error instanceof TelemetryRequestError) {
          if (error.status === 401 || error.status === 403) {
            this.onAuthRejected(session)
            return
          }
          if (error.status === 400) {
            if (batch.length <= 1) {
              this.removeBatch(key, sentIds)
              console.warn('[telemetry] 丢弃服务端拒绝的无效播放事件 (HTTP 400)')
              continue
            }
            const shouldAbort = await this.retrySingleOnBadBatch(session, key, batch, keepalive)
            if (shouldAbort) return
            continue
          }
        }
        if (!keepalive && !this.authRejected) this.scheduleRetry()
        return
      }
    }
  }

  private removeBatch(accountKey: string, sentIds: Set<string>): void {
    const existing = this.queues[accountKey] ?? []
    const remaining = existing.filter((item) => !sentIds.has(item.clientEventId))
    if (remaining.length === 0) {
      delete this.queues[accountKey]
    } else {
      this.queues[accountKey] = remaining
    }
    this.persistQueues()
  }

  private async retrySingleOnBadBatch(
    session: Session,
    accountKey: string,
    batch: readonly ListeningTelemetryEvent[],
    keepalive: boolean,
  ): Promise<boolean> {
    for (const item of batch) {
      if (!this.isCurrent(session)) return true
      const singleSet = new Set([item.clientEventId])
      try {
        await this.postBatch(session, [item], keepalive)
        if (!this.isCurrent(session)) return true
        this.removeBatch(accountKey, singleSet)
        this.retryAttempt = 0
      } catch (err) {
        if (!this.isCurrent(session)) return true
        if (err instanceof TelemetryRequestError) {
          if (err.status === 401 || err.status === 403) {
            this.onAuthRejected(session)
            return true
          }
          if (err.status === 400) {
            this.removeBatch(accountKey, singleSet)
            console.warn(`[telemetry] 丢弃单条无效播放事件 (HTTP 400): ${item.clientEventId}`)
            continue
          }
        }
        if (!keepalive && !this.authRejected) this.scheduleRetry()
        return true
      }
    }
    return false
  }

  // 埋点可指向独立服务，只有账号接口 /me 能确认登录是否已失效。
  private onAuthRejected(session: Session): void {
    if (this.authRejected) return
    this.authRejected = true
    this.cancelRetry()
    void this.reviewAuthSession(session)
  }

  private async reviewAuthSession(session: Session): Promise<void> {
    if (!this.auth.restoreStoredAuth || !this.isCurrent(session)) return
    const valid = await this.auth.restoreStoredAuth().catch(() => false)
    if (!this.isCurrent(session)) return
    // 复核期间和冷却期内暂停所有上报入口。网络故障先重试 /me，不反复提交整批事件。
    this.scheduleRetry(() => {
      if (!this.isCurrent(session)) return
      if (!valid) {
        void this.reviewAuthSession(session)
        return
      }
      this.authRejected = false
      void this.flush()
    })
  }

  private async postBatch(
    session: Session,
    events: ListeningTelemetryEvent[],
    keepalive: boolean,
  ): Promise<void> {
    const controller = new AbortController()
    this.controllers.add(controller)
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/telemetry/listening`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ events }),
        signal: controller.signal,
        redirect: 'error',
        ...(keepalive ? { keepalive: true } : {}),
      })
      if (!response.ok) {
        throw new TelemetryRequestError(response.status)
      }
    } finally {
      clearTimeout(timer)
      this.controllers.delete(controller)
    }
  }

  private abortAllControllers(): void {
    for (const ctl of this.controllers) {
      ctl.abort()
    }
    this.controllers.clear()
  }

  private scheduleRetry(retry: () => void = () => void this.flush()): void {
    this.cancelRetry()
    const exponent = Math.min(this.retryAttempt++, 4)
    const delay = Math.min(Math.round(this.retryDelayMs * 2 ** exponent), 300_000)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (!this.disposed) retry()
    }, delay)
  }

  private cancelPauseSettle(): void {
    if (this.pauseSettleTimer !== null) {
      clearTimeout(this.pauseSettleTimer)
      this.pauseSettleTimer = null
    }
  }

  private cancelRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private loadQueues(): void {
    const raw = this.storage.getString(LISTENING_TELEMETRY_QUEUE_KEY)
    if (raw == null || raw === '') {
      this.queues = {}
      return
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.queues = {}
        return
      }
      const accounts = (parsed as Partial<PersistedQueues>).accounts
      if (accounts === null || typeof accounts !== 'object' || Array.isArray(accounts)) {
        this.queues = {}
        return
      }
      const cleaned: Record<string, ListeningTelemetryEvent[]> = {}
      for (const [accountKey, list] of Object.entries(accounts)) {
        if (!Array.isArray(list)) continue
        const valid = list
          .filter(isValidStoredEvent)
          .slice(-LISTENING_MAX_QUEUE_PER_ACCOUNT)
          .map(stripToStrictEvent)
        if (valid.length > 0) cleaned[accountKey] = valid
      }
      this.queues = cleaned
    } catch {
      this.queues = {}
    }
  }

  private persistQueues(): void {
    try {
      const keys = Object.keys(this.queues)
      if (keys.length === 0) {
        this.storage.remove(LISTENING_TELEMETRY_QUEUE_KEY)
        return
      }
      const payload: PersistedQueues = { accounts: this.queues }
      this.storage.setString(LISTENING_TELEMETRY_QUEUE_KEY, JSON.stringify(payload))
    } catch {
      // 存储空间满或受限时只保留内存队列并尝试裁剪后重试一次，绝不能抛错阻断播放器切歌
      try {
        const trimmed: Record<string, ListeningTelemetryEvent[]> = {}
        for (const [k, list] of Object.entries(this.queues)) {
          if (list.length === 0) continue
          const half = Math.max(1, Math.floor(list.length / 2))
          trimmed[k] = list.slice(-half)
        }
        this.storage.setString(LISTENING_TELEMETRY_QUEUE_KEY, JSON.stringify({ accounts: trimmed }))
      } catch {
        /* 持久化失败仍不影响内存态队列后续重试上报 */
      }
    }
  }
}
