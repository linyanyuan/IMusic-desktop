/**
 * 按登录账号同步音乐口味 —— 移植自移动端 packages/core/src/services/tasteSync.ts
 * （协议一致：GET 先拉云端再决定是否 PUT，`/me/taste-preferences`，Bearer 鉴权，
 * 响应 `{ preferences: null | { genres, skipped, updatedAt } }`）。
 *
 * 关键行为（与移动端一致，UI 层依赖）：
 * - 首启/首次登录**先 GET**：空本地缓存绝不直接 PUT，否则会把云端偏好清空；
 * - 修改 / 跳过 / 清除即时写本地 + 自动上传（清除上传空值墓碑而非删标记）；
 * - 游客的新口味不上传；旧版全局值只向首个账号迁移一次，云端有值时云端优先；
 * - 离线本地缓存与 pending 按账号持久化，重启后继续补传；
 * - 临时错误（网络 / 408 / 429 / 5xx）指数退避自动重试；401/404/协议错误只留手动 retry；
 * - 切账号 / dispose 时中止在飞请求，迟到响应不能覆盖新选择或新账号。
 *
 * 桌面端差异：没有移动端的 `services/apiBase.ts`，base url 直接复用 `auth.ts` 的
 * `AUTH_BASE_URL`，注入的覆盖值同样去掉尾随斜杠（并拒绝非 http(s) / 带凭据的地址，
 * 因为这里的每个请求都带 `Authorization: Bearer <token>`）。
 */

import { AUTH_BASE_URL, type AuthService } from './auth'
import { MAX_TASTE_GENRES, normalizeGenreKeys } from '../state/genres'
import { TastePreferencesStore, type TastePreferences } from './tastePreferences'

export interface TasteSyncState {
  status: 'guest' | 'syncing' | 'synced' | 'error'
  error: string | null
  pending: boolean
}

export interface TasteSyncDeps {
  auth: Pick<AuthService, 'getSnapshot' | 'subscribe' | 'sessionVersion'> & Partial<Pick<AuthService, 'restoreStoredAuth'>>
  preferences: TastePreferencesStore
  baseUrl?: string
  fetchImpl?: typeof fetch
  /** 失败后后台重试；测试可缩短，dispose / 切账号时取消。 */
  retryDelayMs?: number
}

type Session = { userId: number; token: string; version: number }
type Listener = (state: TasteSyncState) => void

class TasteSyncRequestError extends Error {
  constructor(readonly status: number) {
    super('Taste sync request failed')
  }
}

class TasteSyncPayloadError extends Error {
  constructor() {
    super('Invalid taste response')
  }
}

/**
 * 注入地址 → 实际 base url（去掉尾随斜杠）。
 *
 * 只放行 http/https 且不带凭据的地址：这个地址拼出来的请求都带用户 token，
 * 拼错的注入值应该安静回退到内置后端，而不是把 token 发到一个 `file:` / 带
 * `user:password@` 的目标上。与移动端 `resolveApiBaseUrl` 的判定一致。
 */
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

function syncErrorMessage(error: unknown): string {
  if (error instanceof TasteSyncPayloadError) return '服务器返回的口味数据格式异常，请稍后重试'
  if (error instanceof TasteSyncRequestError) {
    if (error.status === 404) return '服务器暂不支持口味同步，请升级服务端后重试'
    if (error.status === 401 || error.status === 403) return '口味同步被拒绝。如登录已失效，请重新登录。'
  }
  return '口味同步失败，请检查网络后重试'
}

function canRetryAutomatically(error: unknown): boolean {
  if (error instanceof TasteSyncPayloadError) return false
  if (error instanceof TasteSyncRequestError) {
    return error.status === 408 || error.status === 429 || error.status >= 500
  }
  // fetch 的网络错误与超时可以恢复；鉴权、缺少接口和协议错误留给手动重试。
  return true
}

function parsePreferences(value: unknown): TastePreferences {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TasteSyncPayloadError()
  const record = value as Record<string, unknown>
  const genres = record['genres']
  const updatedAt = record['updatedAt']
  if (
    !Array.isArray(genres) || genres.some((genre) => typeof genre !== 'string') ||
    typeof record['skipped'] !== 'boolean' || typeof updatedAt !== 'string'
  ) throw new TasteSyncPayloadError()
  const normalized = normalizeGenreKeys(genres).slice(0, MAX_TASTE_GENRES)
  if (updatedAt === '') {
    if (genres.length !== 0 || record['skipped']) throw new TasteSyncPayloadError()
    return { genres: normalized, skipped: record['skipped'], updatedAt }
  }
  const timestamp = Date.parse(updatedAt)
  if (!Number.isFinite(timestamp)) throw new TasteSyncPayloadError()
  // 读取允许等价时间格式与新旧分类表差异；写入仍使用当前客户端的规范结构。
  return { genres: normalized, skipped: record['skipped'], updatedAt: new Date(timestamp).toISOString() }
}

export class TasteSyncService {
  private readonly auth: TasteSyncDeps['auth']
  private readonly preferences: TastePreferencesStore
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly retryDelayMs: number
  private readonly listeners = new Set<Listener>()
  private readonly unsubscribeAuth: () => void
  private readonly unsubscribePreferences: () => void
  private state: TasteSyncState = { status: 'guest', error: null, pending: false }
  private session: Session | null = null
  private running: { session: Session; promise: Promise<void> } | null = null
  private controller: AbortController | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryAttempt = 0
  private applying = false
  private disposed = false

  constructor(deps: TasteSyncDeps) {
    this.auth = deps.auth
    this.preferences = deps.preferences
    this.baseUrl = resolveBaseUrl(deps.baseUrl)
    this.fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init))
    this.retryDelayMs = deps.retryDelayMs ?? 30_000
    this.unsubscribePreferences = this.preferences.subscribe(() => {
      if (!this.applying && this.session !== null) void this.retry()
    })
    this.unsubscribeAuth = this.auth.subscribe(() => this.updateAccount())
    // 即使构造时尚未登录，也立即进入隔离的 guest 缓存。
    this.updateAccount(true)
  }

  getSnapshot(): TasteSyncState {
    return { ...this.state }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 可安全多次调用：同一会话只跑一条串行 GET/PUT 链；失败不抛到主应用。 */
  retry(): Promise<void> {
    const session = this.session
    if (session === null || this.disposed) return Promise.resolve()
    this.cancelRetry()
    if (this.running?.session === session) {
      this.setState('syncing')
      return this.running.promise
    }
    const operation = { session, promise: Promise.resolve() }
    this.running = operation
    this.setState('syncing')
    operation.promise = Promise.resolve().then(() => this.synchronize(session)).catch((error: unknown) => {
      if (!this.isCurrent(session)) return
      if (error instanceof TasteSyncRequestError && (error.status === 401 || error.status === 403)) {
        void this.auth.restoreStoredAuth?.()
      }
      this.setState('error', syncErrorMessage(error))
      if (canRetryAutomatically(error)) {
        const exponent = Math.min(this.retryAttempt++, 4)
        const jitter = 0.8 + Math.random() * 0.4
        const delay = Math.min(Math.round(this.retryDelayMs * 2 ** exponent * jitter), 300_000)
        this.retryTimer = setTimeout(() => { void this.retry() }, delay)
      }
    }).finally(() => {
      if (this.running !== operation) return
      this.running = null
      // 同步完成的通知中也可能产生新选择；不要漏掉最后一次本地修改。
      if (this.isCurrent(session) && this.state.status !== 'error' && this.preferences.getAccountCache()?.pending) {
        void this.retry()
      }
    })
    return operation.promise
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeAuth()
    this.unsubscribePreferences()
    this.cancelRetry()
    this.controller?.abort()
    this.session = null
    this.listeners.clear()
  }

  private updateAccount(force = false): void {
    const auth = this.auth.getSnapshot()
    const next = auth.user !== null && auth.token
      ? { userId: auth.user.id, token: auth.token, version: this.auth.sessionVersion }
      : null
    if (!force && next?.userId === this.session?.userId && next?.token === this.session?.token && next?.version === this.session?.version) return
    this.controller?.abort()
    this.cancelRetry()
    this.session = next
    this.retryAttempt = 0
    this.running = null
    this.applying = true
    try {
      this.preferences.activateAccount(next?.userId ?? null)
    } finally {
      this.applying = false
    }
    if (next === null) this.setState('guest')
    else void this.retry()
  }

  private isCurrent(session: Session): boolean {
    const auth = this.auth.getSnapshot()
    return !this.disposed && this.session === session && auth.user?.id === session.userId &&
      auth.token === session.token && this.auth.sessionVersion === session.version
  }

  private async synchronize(session: Session): Promise<void> {
    if (!this.isCurrent(session)) return
    // 空缓存绝不直接 PUT：重装/首次登录必须先取云端；404 也不能当作「云端没数据」。
    const remote = await this.request(session, 'GET')
    if (!this.isCurrent(session)) return
    const initial = this.preferences.getAccountCache()
    if (initial === null) return
    if (!initial.pending || (initial.migration && remote !== null)) {
      this.applyRemote(remote, initial.revision)
    }
    while (this.isCurrent(session)) {
      const local = this.preferences.getAccountCache()
      if (local === null) return
      if (!local.pending) {
        this.retryAttempt = 0
        this.setState('synced')
        return
      }
      this.setState('syncing')
      const saved = await this.request(session, 'PUT', local.preferences)
      if (!this.isCurrent(session)) return
      // 若上传期间又有 set/clear，则保留 pending 并串行发送最新 revision。
      this.applyRemote(saved, local.revision)
    }
  }

  private applyRemote(preferences: TastePreferences | null, revision: number): void {
    this.applying = true
    try {
      this.preferences.acceptRemote(preferences, revision)
    } finally {
      this.applying = false
    }
  }

  private async request(session: Session, method: 'GET' | 'PUT', preferences?: TastePreferences): Promise<TastePreferences | null> {
    const controller = new AbortController()
    this.controller = controller
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/me/taste-preferences`, {
        method,
        headers: { Authorization: `Bearer ${session.token}`, 'Content-Type': 'application/json' },
        ...(preferences === undefined ? {} : { body: JSON.stringify(preferences) }),
        signal: controller.signal,
        redirect: 'error',
      })
      if (!response.ok) throw new TasteSyncRequestError(response.status)
      let payload: unknown
      try {
        payload = await response.json()
      } catch (error) {
        if (error instanceof SyntaxError) throw new TasteSyncPayloadError()
        throw error
      }
      if (payload === null || typeof payload !== 'object' || !Object.hasOwn(payload, 'preferences')) {
        throw new TasteSyncPayloadError()
      }
      const value: unknown = (payload as Record<string, unknown>)['preferences']
      if (value === null && method === 'GET') return null
      return parsePreferences(value)
    } finally {
      clearTimeout(timer)
      if (this.controller === controller) this.controller = null
    }
  }

  private cancelRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private setState(status: TasteSyncState['status'], error: string | null = null): void {
    this.state = { status, error, pending: this.preferences.getAccountCache()?.pending ?? false }
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }
}
