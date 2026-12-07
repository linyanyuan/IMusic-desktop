/**
 * 「按网易云歌曲 id 取歌词」的唯一实现。
 *
 * 来源顺序：原站（网易云公开接口）→ GDStudio 网易云 →
 * ChKSz（仅已配置 key）。原站先起跑，超过 hedge 窗口才拉兜底，任一拿到文字即返回。
 * 身份只能是裸网易云歌曲 id：GD 的 `lyric_id` 是取词参数，可能不同于歌曲 id。
 */

import { isUsableLyric } from './lyricText'
import type { RawSong } from './musicProvider'

export type NeteaseLyricProvider = 'netease' | 'gdstudio' | 'chksz'

/** 最小化的网易云取词客户端结构类型（避免与上游具体类强耦合） */
export interface NeteaseLyricClientLike {
  getLyric(
    mediaId: string,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string>
}

/** 最小化的 GDStudio 取词客户端结构类型 */
export interface GdStudioLyricClientLike {
  getLyric(opts: {
    source: string
    lyricId: string
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<string>
}

/** 最小化的 ChKSz 取词能力结构类型 */
export interface ChkszLyricProviderLike {
  getLyrics(
    song: RawSong,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string>
}

/** ChKSz 的取词能力解析器（缺 key 时必须返回 null，不能构造请求） */
export type LyricChkszResolver = () => ChkszLyricProviderLike | null

export interface NeteaseLyricRequest {
  /** 裸网易云歌曲 id；也接受 `gdstudio:netease:<id>` / `chksz:163:<id>`（会归一） */
  songId: string
  /** provider 侧取词 id（GD 的 lyric_id 可能不同于歌曲 id）；不传则同 songId */
  lyricId?: string
  /** 本次调用愿意等待的上限（ms） */
  budgetMs?: number
  /** 本次调用的绝对截止时刻（ms epoch），例如 B 站整轮预算的剩余时间 */
  deadline?: number
  /** 本次调用的取消信号（只影响这个调用者，不影响共享的在飞请求） */
  signal?: AbortSignal
}

export interface NeteaseLyricResult {
  /** LRC 或纯文本；'' 表示没取到 */
  lyrics: string
  /** 实际取词来源；没取到时为 null */
  provider: NeteaseLyricProvider | null
  /** 空结果时给 UI 的原因说明（有歌词时为空串） */
  note: string
}

export interface NeteaseLyricsResolverOptions {
  netease: NeteaseLyricClientLike
  gdStudio: GdStudioLyricClientLike
  /** 按当前 key 解析 ChKSz；缺 key 时必须返回 null，不能构造请求 */
  resolveChksz?: LyricChkszResolver
  now?: () => number
  /** 原站等待窗口：超过它还没结果就并行拉起兜底来源 */
  hedgeMs?: number
  /** 单个来源的等待上限 */
  sourceTimeoutMs?: number
  /** 共享在飞请求的整体预算 */
  budgetMs?: number
  /** 成功结果缓存条数上限 */
  cacheLimit?: number
}

export const NETEASE_LYRIC_BUDGET_MS = 6000
export const NETEASE_LYRIC_HEDGE_MS = 900
export const NETEASE_LYRIC_SOURCE_TIMEOUT_MS = 4000
const NETEASE_LYRIC_CACHE_LIMIT = 128

const GDSTUDIO_PREFIX = 'gdstudio:'
const CHKSZ_NETEASE_PREFIX = 'chksz:163:'

/** 取词来源的展示名（`lyricsNote` 直接给用户看） */
export function neteaseLyricProviderLabel(provider: NeteaseLyricProvider): string {
  if (provider === 'chksz') return 'ChKSz'
  if (provider === 'gdstudio') return 'GDStudio · 网易云'
  return '网易云'
}

/**
 * 归一成裸网易云歌曲 id：只认裸 id 与 `gdstudio:netease:*` / `chksz:163:*`。
 * 其它 provider 前缀（kugou/bilibili/qq…）的 id 不是网易云 id，返回 ''。
 */
export function normalizeNeteaseSongId(raw: string): string {
  const text = (raw ?? '').trim()
  if (text === '') return ''
  if (text.startsWith(GDSTUDIO_PREFIX)) {
    const rest = text.slice(GDSTUDIO_PREFIX.length)
    const sep = rest.indexOf(':')
    if (sep <= 0 || sep >= rest.length - 1) return ''
    const source = rest.slice(0, sep)
    if (source !== 'netease') return ''
    return rest.slice(sep + 1).trim()
  }
  if (text.startsWith(CHKSZ_NETEASE_PREFIX)) {
    return text.slice(CHKSZ_NETEASE_PREFIX.length).trim()
  }
  if (text.includes(':')) return ''
  return text
}

interface Attempt {
  lyrics: string
  provider: NeteaseLyricProvider | null
  /** 该来源是「失败/超时」还是「上游明确没有歌词」 */
  failed: boolean
}

interface CachedLyric {
  lyrics: string
  provider: NeteaseLyricProvider
}

/**
 * 共享在飞请求。
 *
 * `waiters` 是引用计数：最后一个等待者放弃（取消/自己的预算用完）时才 abort，
 * 并从在飞表里剥离 —— 否则新调用会一直排到一个已经没人要的请求上。
 */
interface Flight {
  promise: Promise<NeteaseLyricResult>
  controller: AbortController
  waiters: number
  /** 已 settle（不再接受引用计数上的取消处理） */
  settled: boolean
}

export class NeteaseLyricsResolver {
  private readonly netease: NeteaseLyricClientLike
  private readonly gdStudio: GdStudioLyricClientLike
  private readonly resolveChksz: LyricChkszResolver | undefined
  private readonly now: () => number
  private readonly hedgeMs: number
  private readonly sourceTimeoutMs: number
  private readonly budgetMs: number
  private readonly cacheLimit: number

  /** 成功结果缓存（只存非空歌词）；插入顺序即淘汰顺序 */
  private readonly cache = new Map<string, CachedLyric>()
  /** 同 id 的共享在飞请求（单飞） */
  private readonly inflight = new Map<string, Flight>()

  constructor(options: NeteaseLyricsResolverOptions) {
    this.netease = options.netease
    this.gdStudio = options.gdStudio
    this.resolveChksz = options.resolveChksz
    this.now = options.now ?? (() => Date.now())
    this.hedgeMs = options.hedgeMs ?? NETEASE_LYRIC_HEDGE_MS
    this.sourceTimeoutMs = options.sourceTimeoutMs ?? NETEASE_LYRIC_SOURCE_TIMEOUT_MS
    this.budgetMs = options.budgetMs ?? NETEASE_LYRIC_BUDGET_MS
    this.cacheLimit = options.cacheLimit ?? NETEASE_LYRIC_CACHE_LIMIT
  }

  /**
   * 按网易云歌曲 id 取词。
   *
   * 同 id 的并发调用共享同一个在飞请求，但**每个调用者只等自己的 budget/deadline/signal**：
   * 共享请求的预算固定是 `this.budgetMs`，不会被某个调用者的短 deadline 提前杀死；
   * 最后一个等待者放弃时才 abort 共享请求（引用计数）。
   */
  async resolve(request: NeteaseLyricRequest): Promise<NeteaseLyricResult> {
    const songId = normalizeNeteaseSongId(request.songId)
    if (songId === '') return { lyrics: '', provider: null, note: '缺少网易云歌曲 id' }
    // 已取消的调用连缓存都不读：它的结果不会被使用，读缓存只会掩盖「没发请求」这件事
    if (request.signal?.aborted) return CANCELLED

    const cached = this.cache.get(songId)
    if (cached != null) return { lyrics: cached.lyrics, provider: cached.provider, note: '' }

    // 预算已过期：既不启动新请求，也不排到别人的请求上
    const waitMs = this.waitBudgetMs(request)
    if (waitMs <= 0) return TIMED_OUT

    const flight = this.inflight.get(songId) ?? this.startFlight(songId, request.lyricId)
    flight.waiters += 1
    try {
      const outcome = await raceCaller(flight.promise, waitMs, request.signal)
      if (outcome.kind === 'aborted') return CANCELLED
      if (outcome.kind === 'timeout') return TIMED_OUT
      return outcome.value
    } finally {
      flight.waiters -= 1
      if (flight.waiters <= 0 && !flight.settled) {
        /*
          没人再等它了：abort 真正在飞的请求，并从在飞表剥离，
          这样下一个调用会重新开一个请求，而不是继承一个已放弃的飞行。
        */
        flight.controller.abort()
        if (this.inflight.get(songId) === flight) this.inflight.delete(songId)
      }
    }
  }

  /** 仅供测试：当前缓存的歌曲 id */
  cachedSongIds(): string[] {
    return [...this.cache.keys()]
  }

  /** 仅供测试：当前在飞请求数 */
  inflightCount(): number {
    return this.inflight.size
  }

  /**
   * 本调用者愿意等多久（ms）。可能 <= 0：已过期。
   *
   * 只影响这一个调用者，不影响共享请求的预算。
   */
  private waitBudgetMs(request: NeteaseLyricRequest): number {
    const budget = Number.isFinite(request.budgetMs) ? (request.budgetMs as number) : this.budgetMs
    const deadline = request.deadline
    return deadline == null ? budget : Math.min(budget, deadline - this.now())
  }

  /**
   * 开一个共享在飞请求：预算只用 `this.budgetMs`，**不接**调用者的 deadline/signal。
   */
  private startFlight(songId: string, lyricId: string | undefined): Flight {
    const controller = new AbortController()
    const budgetTimer = setTimeout(() => controller.abort(), this.budgetMs)
    const flight: Flight = {
      controller,
      waiters: 0,
      settled: false,
      promise: this.run(songId, lyricId, controller),
    }
    flight.promise = flight.promise.finally(() => {
      clearTimeout(budgetTimer)
      flight.settled = true
      if (this.inflight.get(songId) === flight) this.inflight.delete(songId)
    })
    this.inflight.set(songId, flight)
    return flight
  }

  /**
   * 共享的在飞请求：**不接任何调用者的 signal**，只受自己的预算约束，
   * 因此单个调用者取消不会毒死其它调用者。
   */
  private async run(
    songId: string,
    lyricId: string | undefined,
    controller: AbortController,
  ): Promise<NeteaseLyricResult> {
    const signal = controller.signal
    const startedAt = this.now()
    const deadline = startedAt + this.budgetMs
    const remaining = (): number => deadline - this.now()

    try {
      const primary = this.attempt('netease', songId, lyricId, remaining(), signal)
      const fast = await settleWithin(primary, Math.min(this.hedgeMs, Math.max(0, remaining())))
      if (fast != null && fast.lyrics !== '') return this.remember(songId, fast)

      const attempts: Promise<Attempt>[] = [primary]
      // 预算耗尽 / 已取消：不再启动新任务，只收原站的结果
      if (!signal.aborted && remaining() > 0) {
        attempts.push(this.attempt('gdstudio', songId, lyricId, remaining(), signal))
        // key 配置解析也可能抛错；记录为这一路失败，不能丢掉已启动的 GD 请求。
        try {
          if (this.resolveChksz?.() != null) {
            attempts.push(this.attempt('chksz', songId, lyricId, remaining(), signal))
          }
        } catch {
          attempts.push(Promise.resolve({ lyrics: '', provider: null, failed: true }))
        }
      }

      // 已 settle 的结果随到随记：按超时收尾时也能分辨「没歌词」与「失败」
      const settled: Attempt[] = []
      const tracked = attempts.map((promise) =>
        promise.then((result) => {
          settled.push(result)
          return result
        }),
      )
      const winner = await settleWithin(firstUsable(tracked), Math.max(0, remaining()))
      if (winner != null) return this.remember(songId, winner)
      return {
        lyrics: '',
        provider: null,
        note: describeEmpty(settled, signal.aborted, attempts.length - settled.length),
      }
    } finally {
      // 本请求已收尾：abort 仍在飞的来源（可取消的那个）
      controller.abort()
    }
  }

  private remember(songId: string, attempt: Attempt): NeteaseLyricResult {
    const lyrics = attempt.lyrics.trim()
    const provider = attempt.provider
    if (lyrics === '' || provider == null) return { lyrics: '', provider: null, note: '' }
    this.cache.set(songId, { lyrics, provider })
    if (this.cache.size > this.cacheLimit) {
      const oldest = this.cache.keys().next().value
      if (oldest != null) this.cache.delete(oldest)
    }
    return { lyrics, provider, note: '' }
  }

  private async attempt(
    provider: NeteaseLyricProvider,
    songId: string,
    lyricIdRaw: string | undefined,
    remainingMs: number,
    signal: AbortSignal,
  ): Promise<Attempt> {
    if (remainingMs <= 0 || signal.aborted) return { lyrics: '', provider: null, failed: true }
    const timeoutMs = Math.max(1, Math.min(this.sourceTimeoutMs, remainingMs))
    const lyricId = lyricIdRaw?.trim() || songId
    try {
      if (provider === 'netease') {
        /*
          除了把 signal 交给 client（真正中断 fetch），这里还要有自己的结算上限：
          不遵守 signal 的实现/环境不能把这一路挂到整体预算之外。
        */
        const lyrics = await withTimeout(
          this.netease.getLyric(songId, { timeoutMs, signal }),
          timeoutMs,
        )
        if (!isUsableLyric(lyrics)) return { lyrics: '', provider: null, failed: false }
        return { lyrics: lyrics.trim(), provider, failed: false }
      }
      if (provider === 'gdstudio') {
        // lyricId 可能是 GD 自己的 lyric_id，与 songId 不同 —— 不能互换
        const lyrics = await this.gdStudio.getLyric({
          source: 'netease',
          lyricId,
          timeoutMs,
          signal,
        })
        if (!isUsableLyric(lyrics)) return { lyrics: '', provider: null, failed: false }
        return { lyrics: lyrics.trim(), provider, failed: false }
      }
      const chksz = this.resolveChksz?.()
      if (chksz == null) return { lyrics: '', provider: null, failed: true }
      const lyrics = await chksz.getLyrics(
        { id: `${CHKSZ_NETEASE_PREFIX}${songId}` },
        { timeoutMs, signal },
      )
      if (!isUsableLyric(lyrics)) return { lyrics: '', provider: null, failed: false }
      return { lyrics: lyrics.trim(), provider, failed: false }
    } catch {
      // 失败（含 402/403/429）区别于明确没词，但不阻断其它来源。
      return { lyrics: '', provider: null, failed: true }
    }
  }
}

const CANCELLED: NeteaseLyricResult = { lyrics: '', provider: null, note: '歌词请求已取消' }
const TIMED_OUT: NeteaseLyricResult = { lyrics: '', provider: null, note: '歌词请求超时' }

/** 空结果的原因：全是「上游没歌词」和「有来源报错/超时」必须分开说 */
function describeEmpty(attempts: Attempt[], aborted: boolean, pending: number): string {
  if (aborted || pending > 0) return '歌词请求超时'
  return attempts.some((item) => item.failed) ? '歌词来源请求失败或超时' : '上游暂无歌词'
}

/**
 * 等共享请求，但只等调用者自己的预算/取消。
 * 超时或取消**不影响**共享请求本身（别人可能还在等它）。
 */
function raceCaller<T>(
  promise: Promise<T>,
  ms: number,
  signal: AbortSignal | undefined,
): Promise<{ kind: 'result'; value: T } | { kind: 'timeout' } | { kind: 'aborted' }> {
  return new Promise((resolve) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (
      value: { kind: 'result'; value: T } | { kind: 'timeout' } | { kind: 'aborted' },
    ): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onAbort = (): void => finish({ kind: 'aborted' })
    const timer = setTimeout(() => finish({ kind: 'timeout' }), Math.max(0, ms))
    if (signal != null) signal.addEventListener('abort', onAbort, { once: true })
    // 共享请求自身不会 reject（失败都在 attempt 里被吞成 failed 标记）
    promise.then(
      (value) => finish({ kind: 'result', value }),
      () => finish({ kind: 'timeout' }),
    )
  })
}

/** 在 `ms` 内没有 settle 就返回 null（不取消底层请求） */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, Math.max(0, ms))
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

/** 第一个「有可用歌词」的结果；全部空则返回 null（attempt 不会 reject） */
function firstUsable(attempts: Promise<Attempt>[]): Promise<Attempt | null> {
  if (attempts.length === 0) return Promise.resolve(null)
  return new Promise<Attempt | null>((resolve) => {
    let pending = attempts.length
    let settled = false
    for (const attempt of attempts) {
      void attempt.then((result) => {
        if (settled) return
        if (result.lyrics !== '') {
          settled = true
          resolve(result)
          return
        }
        pending -= 1
        if (pending === 0) {
          settled = true
          resolve(null)
        }
      })
    }
  })
}

/** 有界超时；promise settle 时清定时器（`Promise.race` 会把 timer 留到超时） */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error as Error)
      },
    )
  })
}
