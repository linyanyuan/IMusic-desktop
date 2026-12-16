/**
 * 客户端启动安装与版本上报服务（桌面端）。
 *
 * 对接管理端 Go API `POST /api/public/client/launch`（服务端开启 DisallowUnknownFields）：
 *   1. 严格输出跨端统一协议声明的 10 个 JSON 字段，不得增删或改名。
 *   2. 生产默认 baseUrl 为 `https://imusicadmin.moyanlin.cn/api`，支持 `VITE_TELEMETRY_API_URL`
 *      覆盖（仅允许 http/https 且无凭据），非法时回退默认管理端地址，绝不回退到 `:8787`。
 *   3. 免登录即可上报；若用户已登录，可选附带 `Authorization: Bearer <token>`。
 *   4. 非打包开发态（`isPackaged === false`）默认跳过上报，避免污染生产数据。
 *   5. 首次初始化时检测本地存量数据标记 `isExistingClient`，避免老用户被误计为新增安装。
 *   6. 离线失败保留 `pendingEvent`（复用同一 `clientEventId` 实现服务端幂等），切回前台、
 *      联网或每 6 小时定时检查时带退避重试；跨北京时间自然日长驻活跃补报 `daily_active`。
 */

import { APP_SETTINGS_KEYS, LEGACY_CHKSZ_KEY_STORAGE } from './appSettings'
import { AUTH_TOKEN_KEY, type AuthService } from './auth'
import { FOLLOWED_ARTISTS_ACCOUNTS_KEY } from './followedArtists'
import { HISTORY_KEY } from './library'
import {
  generateTelemetryUuid,
  LISTENING_TELEMETRY_QUEUE_KEY,
} from './listeningTelemetry'
import {
  createDefaultStorage,
  LocalStorageAdapter,
  type KeyValueStorage,
} from './storage'
import { TASTE_ACCOUNTS_KEY, TASTE_PREFERENCES_KEY } from './tastePreferences'

export const DEFAULT_CLIENT_TELEMETRY_BASE_URL = 'https://imusicadmin.moyanlin.cn/api'
export const CLIENT_LAUNCH_TELEMETRY_KEY = 'imusic:clientLaunchTelemetry:v1'
export const CLIENT_LAUNCH_REQUEST_TIMEOUT_MS = 8_000
export const CLIENT_LAUNCH_DAILY_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
export const CLIENT_LAUNCH_DEFAULT_RETRY_DELAY_MS = 30_000

const CLIENT_LAUNCH_MAX_RETRY_DELAY_MS = 30 * 60 * 1000
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const STRICT_SEMVER_RE = /^\d+\.\d+\.\d+$/
const SEMVER_PREFIX_RE = /^(\d+\.\d+\.\d+)/

const ALLOWED_INSTALL_TYPES = new Set(['', 'apk', 'nsis', 'portable', 'unknown'])
const ALLOWED_PLATFORMS = new Set(['windows', 'android'])
const ALLOWED_TRIGGERS = new Set(['cold_start', 'daily_active'])

const EXISTING_CLIENT_STORAGE_KEYS: readonly string[] = [
  AUTH_TOKEN_KEY,
  HISTORY_KEY,
  APP_SETTINGS_KEYS.cacheDirectory,
  APP_SETTINGS_KEYS.cacheAutoCleanupEnabled,
  APP_SETTINGS_KEYS.cacheRetentionDays,
  APP_SETTINGS_KEYS.lyricsFontSize,
  APP_SETTINGS_KEYS.lyricsColor,
  APP_SETTINGS_KEYS.chkszApiKeys,
  LEGACY_CHKSZ_KEY_STORAGE,
  APP_SETTINGS_KEYS.themeMode,
  APP_SETTINGS_KEYS.downloadQuality,
  APP_SETTINGS_KEYS.shortcutSettings,
  TASTE_PREFERENCES_KEY,
  TASTE_ACCOUNTS_KEY,
  FOLLOWED_ARTISTS_ACCOUNTS_KEY,
  LISTENING_TELEMETRY_QUEUE_KEY,
]

export type ClientLaunchPlatform = 'windows' | 'android'
export type ClientLaunchInstallType = '' | 'apk' | 'nsis' | 'portable' | 'unknown'
export type ClientLaunchTrigger = 'cold_start' | 'daily_active'

export interface ClientLaunchTelemetryPayload {
  clientEventId: string
  installId: string
  platform: ClientLaunchPlatform
  appVersion: string
  versionCode: number
  osVersion: string
  arch: string
  installType: ClientLaunchInstallType
  trigger: ClientLaunchTrigger
  isExistingClient: boolean
}

export interface ClientLaunchTelemetryInfo {
  installId: string
  appVersion: string
  osVersion: string
  arch: string
  installType: 'nsis' | 'portable' | 'unknown'
  isPackaged: boolean
}

export interface PersistedClientLaunchState {
  installId: string
  lastActiveDate: string
  pendingEvent: ClientLaunchTelemetryPayload | null
  initialized: boolean
  existingClient?: boolean
}

export interface ClientLaunchTelemetryDeps {
  auth?: Pick<AuthService, 'getSnapshot'> & Partial<Pick<AuthService, 'getToken'>>
  tokenProvider?: () => string | null
  storage?: KeyValueStorage
  baseUrl?: string
  fetchImpl?: typeof fetch
  telemetryInfoProvider?: () => Promise<ClientLaunchTelemetryInfo | null>
  allowUnpackaged?: boolean
  now?: () => number
  uuidProvider?: () => string
  requestTimeoutMs?: number
  retryDelayMs?: number
  existingClientDetector?: (storage: KeyValueStorage) => boolean
}

/** 校验并归一化上报 baseUrl：仅放行无凭据的 http/https，非法时回退默认管理端地址。 */
export function resolveClientLaunchBaseUrl(override?: string): string {
  const text = (override ?? '').trim()
  if (text === '') return DEFAULT_CLIENT_TELEMETRY_BASE_URL
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_CLIENT_TELEMETRY_BASE_URL
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return DEFAULT_CLIENT_TELEMETRY_BASE_URL
    }
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '')
  } catch {
    return DEFAULT_CLIENT_TELEMETRY_BASE_URL
  }
}

/** 计算北京时间自然日 `YYYY-MM-DD`（不依赖宿主系统时区）。 */
export function formatBeijingDate(timestampMs: number): string {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS)
  const year = shifted.getUTCFullYear()
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** 清洗版本号为严格 semver `x.y.z`（最多 24 字符）。 */
export function normalizeLaunchAppVersion(raw: string): string {
  const cleaned = raw.trim().replace(/^v+/i, '')
  const match = SEMVER_PREFIX_RE.exec(cleaned)
  if (match == null) return ''
  const version = match[1]
  return version.length <= 24 ? version : ''
}

function normalizeInstallType(raw: unknown): ClientLaunchInstallType {
  if (typeof raw !== 'string') return 'unknown'
  const lowered = raw.trim().toLowerCase()
  if (lowered === 'nsis' || lowered === 'portable' || lowered === 'apk' || lowered === 'unknown') {
    return lowered
  }
  return 'unknown'
}

function isValidUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value.trim().toLowerCase())
}

function truncateTrim(raw: string, maxLen: number): string {
  const trimmed = raw.trim()
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen)
}

function stripToStrictPayload(event: ClientLaunchTelemetryPayload): ClientLaunchTelemetryPayload {
  return {
    clientEventId: event.clientEventId,
    installId: event.installId,
    platform: event.platform,
    appVersion: event.appVersion,
    versionCode: event.versionCode,
    osVersion: event.osVersion,
    arch: event.arch,
    installType: event.installType,
    trigger: event.trigger,
    isExistingClient: event.isExistingClient,
  }
}

function isValidPayload(value: unknown): value is ClientLaunchTelemetryPayload {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    isValidUuidV4(rec['clientEventId']) &&
    isValidUuidV4(rec['installId']) &&
    typeof rec['platform'] === 'string' &&
    ALLOWED_PLATFORMS.has(rec['platform']) &&
    typeof rec['appVersion'] === 'string' &&
    STRICT_SEMVER_RE.test(rec['appVersion']) &&
    rec['appVersion'].length <= 24 &&
    typeof rec['versionCode'] === 'number' &&
    Number.isInteger(rec['versionCode']) &&
    rec['versionCode'] >= 0 &&
    typeof rec['osVersion'] === 'string' &&
    rec['osVersion'].length <= 64 &&
    typeof rec['arch'] === 'string' &&
    rec['arch'].length <= 32 &&
    typeof rec['installType'] === 'string' &&
    ALLOWED_INSTALL_TYPES.has(rec['installType']) &&
    typeof rec['trigger'] === 'string' &&
    ALLOWED_TRIGGERS.has(rec['trigger']) &&
    typeof rec['isExistingClient'] === 'boolean'
  )
}

/** 检测本地是否已存在旧账号、曲库、播放历史或设置等存量数据。 */
export function detectExistingClientData(storage: KeyValueStorage): boolean {
  for (const key of EXISTING_CLIENT_STORAGE_KEYS) {
    try {
      const value = storage.getString(key)
      if (value != null && value.trim() !== '') {
        return true
      }
    } catch {
      /* 忽略单条存储异常 */
    }
  }
  if (storage instanceof LocalStorageAdapter && typeof localStorage !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i)
        if (key != null && key.startsWith('settings_')) {
          const val = localStorage.getItem(key)
          if (val != null && val.trim() !== '') return true
        }
      }
    } catch {
      /* 忽略 localStorage 枚举异常 */
    }
  }
  return false
}

async function defaultTelemetryInfoProvider(): Promise<ClientLaunchTelemetryInfo | null> {
  try {
    if (typeof window === 'undefined') return null
    const fn = window.imusicAPI?.clientTelemetryInfo
    if (typeof fn !== 'function') return null
    const info = await fn()
    return info ?? null
  } catch {
    return null
  }
}

export class ClientLaunchTelemetryService {
  private readonly auth?: ClientLaunchTelemetryDeps['auth']
  private readonly tokenProvider?: () => string | null
  private readonly storage: KeyValueStorage
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly telemetryInfoProvider: () => Promise<ClientLaunchTelemetryInfo | null>
  private readonly allowUnpackaged: boolean
  private readonly now: () => number
  private readonly uuidProvider: () => string
  private readonly requestTimeoutMs: number
  private readonly retryDelayMs: number
  private readonly existingClientDetector: (storage: KeyValueStorage) => boolean
  /** 构造时只读快照一次存量标记，避免 restoreStoredAuth 清理过期 token 后丢失老用户识别 */
  private readonly initialExistingDetected: boolean

  private activeOp: 'cold_start' | 'daily_active' | null = null
  private activePromise: Promise<boolean> | null = null
  private queuedPromises: Partial<Record<'cold_start' | 'daily_active', Promise<boolean>>> = {}
  private chainTail: Promise<void> = Promise.resolve()
  private retryAttempt = 0
  private nextRetryAt = 0
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  private badRequestDate = ''

  constructor(deps: ClientLaunchTelemetryDeps = {}) {
    this.auth = deps.auth
    this.tokenProvider = deps.tokenProvider
    this.storage = deps.storage ?? createDefaultStorage()
    this.baseUrl = resolveClientLaunchBaseUrl(deps.baseUrl)
    this.fetchImpl = deps.fetchImpl ?? ((...args) => fetch(...args))
    this.telemetryInfoProvider = deps.telemetryInfoProvider ?? defaultTelemetryInfoProvider
    this.allowUnpackaged = deps.allowUnpackaged ?? false
    this.now = deps.now ?? (() => Date.now())
    this.uuidProvider = deps.uuidProvider ?? generateTelemetryUuid
    this.requestTimeoutMs = deps.requestTimeoutMs ?? CLIENT_LAUNCH_REQUEST_TIMEOUT_MS
    this.retryDelayMs = deps.retryDelayMs ?? CLIENT_LAUNCH_DEFAULT_RETRY_DELAY_MS
    this.existingClientDetector = deps.existingClientDetector ?? detectExistingClientData
    this.initialExistingDetected = this.safeDetectExistingClient()
  }

  /** 读取当前持久化状态（主要用于观测与单元测试）。 */
  getPersistedState(): PersistedClientLaunchState {
    return this.loadState()
  }

  /** 释放退避定时器，防止测试或卸载后继续后台重试。 */
  dispose(): void {
    this.disposed = true
    this.cancelRetryTimer()
  }

  /**
   * 每次应用启动调用一次：生成新 `clientEventId`（`trigger: "cold_start"`），
   * 先持久化到 `pendingEvent` 再发起上报。任何异常均内部消化，不阻塞 UI/播放。
   */
  reportColdStart(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    return this.scheduleOperation('cold_start', () => this.executeColdStart())
  }

  /**
   * 切回前台、联网或定时检查时调用：
   * - 存在未送达 `pendingEvent` 时复用同一 `clientEventId` 重试（带退避防抖）；
   * - 无待发且北京时间自然日已变化时发一条 `daily_active` 心跳。
   */
  reportDailyActiveIfNeeded(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false)
    return this.scheduleOperation('daily_active', () => this.executeDailyActiveOrRetry(false))
  }

  /** 前台恢复 / 网络恢复 / 定时检查统一入口。 */
  onForegroundOrOnline(): Promise<boolean> {
    return this.reportDailyActiveIfNeeded()
  }

  private scheduleOperation(
    op: 'cold_start' | 'daily_active',
    executor: () => Promise<boolean>,
  ): Promise<boolean> {
    if (this.activeOp === op && this.activePromise !== null) {
      return this.activePromise
    }
    const existingQueued = this.queuedPromises[op]
    if (existingQueued !== undefined) {
      return existingQueued
    }

    const task = this.chainTail.then(async () => {
      delete this.queuedPromises[op]
      if (this.disposed) return false
      this.activeOp = op
      this.activePromise = task
      try {
        return await executor()
      } catch {
        return false
      } finally {
        if (this.activePromise === task) {
          this.activeOp = null
          this.activePromise = null
        }
      }
    })

    if (this.activeOp === null) {
      this.activeOp = op
      this.activePromise = task
    } else {
      this.queuedPromises[op] = task
    }
    this.chainTail = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  private async executeColdStart(): Promise<boolean> {
    const info = await this.resolveEligibleInfo()
    if (info === null) return false

    const state = this.loadState()
    const installId = this.resolveInstallId(info, state)
    const isExistingClient = this.resolveIsExistingClient(state)

    const payload = this.buildPayload({
      info,
      installId,
      trigger: 'cold_start',
      isExistingClient,
    })
    if (payload === null) return false

    state.installId = installId
    state.pendingEvent = payload
    this.persistState(state)
    this.retryAttempt = 0
    this.nextRetryAt = 0
    this.cancelRetryTimer()

    return this.deliverEvent(payload)
  }

  private async executeDailyActiveOrRetry(bypassBackoff: boolean): Promise<boolean> {
    const info = await this.resolveEligibleInfo()
    if (info === null) return false

    const state = this.loadState()
    const nowMs = this.now()

    if (state.pendingEvent !== null) {
      if (!bypassBackoff && nowMs < this.nextRetryAt) {
        return false
      }
      this.cancelRetryTimer()
      return this.deliverEvent(state.pendingEvent)
    }

    const today = formatBeijingDate(nowMs)
    if (state.lastActiveDate === today || this.badRequestDate === today) {
      return false
    }

    const installId = this.resolveInstallId(info, state)
    const isExistingClient = this.resolveIsExistingClient(state)
    const payload = this.buildPayload({
      info,
      installId,
      trigger: 'daily_active',
      isExistingClient,
    })
    if (payload === null) return false

    state.installId = installId
    state.pendingEvent = payload
    this.persistState(state)
    this.retryAttempt = 0
    this.nextRetryAt = 0
    this.cancelRetryTimer()

    return this.deliverEvent(payload)
  }

  private async resolveEligibleInfo(): Promise<ClientLaunchTelemetryInfo | null> {
    let info: ClientLaunchTelemetryInfo | null = null
    try {
      info = await this.telemetryInfoProvider()
    } catch {
      return null
    }
    if (info === null) return null
    if (!info.isPackaged && !this.allowUnpackaged) {
      return null
    }
    return info
  }

  private resolveInstallId(
    info: ClientLaunchTelemetryInfo,
    state: PersistedClientLaunchState,
  ): string {
    if (isValidUuidV4(info.installId)) {
      return info.installId.trim().toLowerCase()
    }
    if (isValidUuidV4(state.installId)) {
      return state.installId.trim().toLowerCase()
    }
    return this.nextUuid()
  }

  private resolveIsExistingClient(state: PersistedClientLaunchState): boolean {
    if (!state.initialized) {
      const detected = this.initialExistingDetected || this.safeDetectExistingClient()
      state.initialized = true
      state.existingClient = detected
    }
    // 首条尚未送达过前保留首次识别结果；一旦已成功上报过任意事件，后续均为 false
    if (state.lastActiveDate === '') {
      return Boolean(state.existingClient)
    }
    return false
  }

  private buildPayload(input: {
    info: ClientLaunchTelemetryInfo
    installId: string
    trigger: ClientLaunchTrigger
    isExistingClient: boolean
  }): ClientLaunchTelemetryPayload | null {
    const appVersion = normalizeLaunchAppVersion(input.info.appVersion)
    if (appVersion === '') return null

    const clientEventId = this.nextUuid()
    if (!isValidUuidV4(clientEventId)) return null

    const installId = input.installId.trim().toLowerCase()
    if (!isValidUuidV4(installId)) return null

    return stripToStrictPayload({
      clientEventId,
      installId,
      platform: 'windows',
      appVersion,
      versionCode: 0,
      osVersion: truncateTrim(input.info.osVersion ?? '', 64),
      arch: truncateTrim((input.info.arch ?? '').toLowerCase(), 32),
      installType: normalizeInstallType(input.info.installType),
      trigger: input.trigger,
      isExistingClient: Boolean(input.isExistingClient),
    })
  }

  private async deliverEvent(event: ClientLaunchTelemetryPayload): Promise<boolean> {
    const strictPayload = stripToStrictPayload(event)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    const token = this.readToken()
    if (token !== '' && this.baseUrl.startsWith('https://')) {
      headers['Authorization'] = `Bearer ${token}`
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/public/client/launch`, {
        method: 'POST',
        headers,
        body: JSON.stringify(strictPayload),
        signal: controller.signal,
        redirect: 'error',
      })

      if (
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429
      ) {
        const latest = this.loadState()
        if (latest.pendingEvent?.clientEventId === strictPayload.clientEventId) {
          latest.pendingEvent = null
          this.persistState(latest)
        }
        this.retryAttempt = 0
        this.nextRetryAt = 0
        this.cancelRetryTimer()
        this.badRequestDate = formatBeijingDate(this.now())
        console.warn(
          `[clientLaunchTelemetry] 丢弃服务端拒绝的不可重试启动上报事件 (HTTP ${response.status})`,
        )
        return false
      }

      if (response.status === 200) {
        let parsed: unknown = null
        try {
          parsed = await response.json()
        } catch {
          parsed = null
        }
        const code =
          parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)['code']
            : null
        if (code === 0) {
          const latest = this.loadState()
          if (latest.pendingEvent?.clientEventId === strictPayload.clientEventId) {
            latest.pendingEvent = null
          }
          latest.installId = latest.installId || strictPayload.installId
          latest.initialized = true
          latest.lastActiveDate = formatBeijingDate(this.now())
          this.persistState(latest)
          this.retryAttempt = 0
          this.nextRetryAt = 0
          this.cancelRetryTimer()
          this.badRequestDate = ''
          return true
        }
      }

      this.scheduleBackoff()
      return false
    } catch {
      this.scheduleBackoff()
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  private scheduleBackoff(): void {
    this.retryAttempt += 1
    this.cancelRetryTimer()
    if (this.retryDelayMs <= 0) {
      this.nextRetryAt = 0
      return
    }
    const factor = Math.min(2 ** Math.min(this.retryAttempt - 1, 10), 64)
    const delay = Math.min(this.retryDelayMs * factor, CLIENT_LAUNCH_MAX_RETRY_DELAY_MS)
    this.nextRetryAt = this.now() + delay
    if (this.disposed) return
    const timer = setTimeout(() => {
      this.retryTimer = null
      this.nextRetryAt = 0
      if (this.disposed) return
      void this.scheduleOperation('daily_active', () => this.executeDailyActiveOrRetry(true))
    }, delay)
    ;(timer as { unref?: () => void }).unref?.()
    this.retryTimer = timer
  }

  private cancelRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private readToken(): string {
    try {
      const raw =
        this.tokenProvider?.() ??
        this.auth?.getToken?.() ??
        this.auth?.getSnapshot().token ??
        ''
      return typeof raw === 'string' ? raw.trim() : ''
    } catch {
      return ''
    }
  }

  private nextUuid(): string {
    const candidate = this.uuidProvider().trim().toLowerCase()
    return isValidUuidV4(candidate) ? candidate : generateTelemetryUuid()
  }

  private safeDetectExistingClient(): boolean {
    try {
      return this.existingClientDetector(this.storage)
    } catch {
      return false
    }
  }

  private loadState(): PersistedClientLaunchState {
    const fallback: PersistedClientLaunchState = {
      installId: '',
      lastActiveDate: '',
      pendingEvent: null,
      initialized: false,
    }
    try {
      const raw = this.storage.getString(CLIENT_LAUNCH_TELEMETRY_KEY)
      if (raw == null || raw.trim() === '') return fallback
      const parsed: unknown = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fallback
      }
      const rec = parsed as Record<string, unknown>
      const installId = isValidUuidV4(rec['installId'])
        ? rec['installId'].trim().toLowerCase()
        : ''
      const lastActiveDate =
        typeof rec['lastActiveDate'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec['lastActiveDate'])
          ? rec['lastActiveDate']
          : ''
      const pendingEvent = isValidPayload(rec['pendingEvent'])
        ? stripToStrictPayload(rec['pendingEvent'])
        : null
      const initialized = rec['initialized'] === true
      const existingClient =
        typeof rec['existingClient'] === 'boolean' ? rec['existingClient'] : undefined
      return {
        installId,
        lastActiveDate,
        pendingEvent,
        initialized,
        ...(existingClient !== undefined ? { existingClient } : {}),
      }
    } catch {
      return fallback
    }
  }

  private persistState(state: PersistedClientLaunchState): void {
    try {
      this.storage.setString(CLIENT_LAUNCH_TELEMETRY_KEY, JSON.stringify(state))
    } catch {
      /* 存储受限时静默降级，不影响 UI 或播放 */
    }
  }
}
