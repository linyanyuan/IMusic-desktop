/**
 * 按登录账号同步关注的歌手 —— 移植自移动端 packages/core/src/services/followedArtistsSync.ts
 * （协议一致：GET 先拉云端再决定是否 PUT，`/me/followed-artists`，Bearer 鉴权，
 * 响应 `{ followedArtists: null | { artists, updatedAt } }`）。
 *
 * 与 `TasteSyncService` 共用同一套串行同步与并发隔离契约：
 * - 空缓存绝不直接 PUT，避免重装/换设备把云端关注覆盖成空；
 * - 切账号 / 同 token 重登录通过 `sessionVersion` 隔离；
 * - 仅网络错误与 408/429/5xx 指数退避自动重试，401/404/协议异常保留手动重试。
 *
 * 桌面端差异：没有移动端的 `services/apiBase.ts`，base url 直接复用 `auth.ts` 的
 * `AUTH_BASE_URL`，注入的覆盖值同样去掉尾随斜杠并拒绝非 http(s) / 带凭据的地址。
 */

import { AUTH_BASE_URL, type AuthService } from './auth'
import {
  FollowedArtistsStore,
  MAX_FOLLOWED_ARTISTS,
  isSafeFollowedArtistAvatarUrl,
  normalizeFollowedArtistsSnapshot,
  type FollowedArtist,
  type FollowedArtistsSnapshot,
} from './followedArtists'

export interface FollowedArtistsSyncState {
  status: 'guest' | 'syncing' | 'synced' | 'error'
  error: string | null
  pending: boolean
}

export interface FollowedArtistsSyncDeps {
  auth: Pick<AuthService, 'getSnapshot' | 'subscribe' | 'sessionVersion'> & Partial<Pick<AuthService, 'restoreStoredAuth'>>
  store: FollowedArtistsStore
  baseUrl?: string
  fetchImpl?: typeof fetch
  /** 失败后后台重试初始延迟；测试可缩短，dispose / 切账号时取消。 */
  retryDelayMs?: number
}

type Session = { userId: number; token: string; version: number }
type Listener = (state: FollowedArtistsSyncState) => void

class FollowedArtistsSyncRequestError extends Error {
  constructor(readonly status: number) {
    super('Followed artists sync request failed')
  }
}

class FollowedArtistsSyncPayloadError extends Error {
  constructor() {
    super('Invalid followed artists response')
  }
}

/**
 * 注入地址 → 实际 base url（去掉尾随斜杠）。
 *
 * 只放行 http/https 且不带凭据的地址：请求带用户 Bearer token，
 * 非法覆盖值静默回退到内置后端 `AUTH_BASE_URL`。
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
  if (error instanceof FollowedArtistsSyncPayloadError) {
    return '服务器返回的关注歌手数据格式异常，请稍后重试'
  }
  if (error instanceof FollowedArtistsSyncRequestError) {
    if (error.status === 404) return '服务器暂不支持关注歌手同步，请升级服务端后重试'
    if (error.status === 401 || error.status === 403) return '关注歌手同步被拒绝。如登录已失效，请重新登录。'
  }
  return '关注歌手同步失败，请检查网络后重试'
}

function canRetryAutomatically(error: unknown): boolean {
  if (error instanceof FollowedArtistsSyncPayloadError) return false
  if (error instanceof FollowedArtistsSyncRequestError) {
    return error.status === 408 || error.status === 429 || error.status >= 500
  }
  return true
}

function parseFollowedArtistsSnapshot(value: unknown): FollowedArtistsSnapshot {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new FollowedArtistsSyncPayloadError()
  }
  const record = value as Record<string, unknown>
  const rawArtists = record['artists']
  const rawUpdatedAt = record['updatedAt']
  if (!Array.isArray(rawArtists) || typeof rawUpdatedAt !== 'string') {
    throw new FollowedArtistsSyncPayloadError()
  }
  if (rawArtists.length > MAX_FOLLOWED_ARTISTS) {
    throw new FollowedArtistsSyncPayloadError()
  }

  let updatedAt = ''
  if (rawUpdatedAt === '') {
    if (rawArtists.length !== 0) throw new FollowedArtistsSyncPayloadError()
  } else {
    const ts = Date.parse(rawUpdatedAt)
    if (!Number.isFinite(ts)) throw new FollowedArtistsSyncPayloadError()
    updatedAt = new Date(ts).toISOString()
  }

  const parsedArtists: FollowedArtist[] = []
  for (const item of rawArtists) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new FollowedArtistsSyncPayloadError()
    }
    const artist = item as Record<string, unknown>
    if (
      typeof artist['id'] !== 'string' ||
      typeof artist['name'] !== 'string' ||
      (artist['avatarUrl'] !== undefined && typeof artist['avatarUrl'] !== 'string') ||
      typeof artist['followedAt'] !== 'string'
    ) {
      throw new FollowedArtistsSyncPayloadError()
    }
    const id = artist['id'].trim()
    const name = artist['name'].trim()
    const avatarUrl = (artist['avatarUrl'] ?? '').trim()
    const followedTs = Date.parse(artist['followedAt'])
    if (
      id === '' ||
      name === '' ||
      !isSafeFollowedArtistAvatarUrl(avatarUrl) ||
      !Number.isFinite(followedTs)
    ) {
      throw new FollowedArtistsSyncPayloadError()
    }
    parsedArtists.push({
      id,
      name,
      avatarUrl,
      followedAt: new Date(followedTs).toISOString(),
    })
  }

  return normalizeFollowedArtistsSnapshot({
    artists: parsedArtists,
    updatedAt,
  })
}

export class FollowedArtistsSyncService {
  private readonly auth: FollowedArtistsSyncDeps['auth']
  private readonly store: FollowedArtistsStore
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly retryDelayMs: number
  private readonly listeners = new Set<Listener>()
  private readonly unsubscribeAuth: () => void
  private readonly unsubscribeStore: () => void
  private state: FollowedArtistsSyncState = { status: 'guest', error: null, pending: false }
  private session: Session | null = null
  private running: { session: Session; promise: Promise<void> } | null = null
  private controller: AbortController | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryAttempt = 0
  private applying = false
  private disposed = false

  constructor(deps: FollowedArtistsSyncDeps) {
    this.auth = deps.auth
    this.store = deps.store
    this.baseUrl = resolveBaseUrl(deps.baseUrl)
    this.fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init))
    this.retryDelayMs = deps.retryDelayMs ?? 30_000
    this.unsubscribeStore = this.store.subscribe(() => {
      if (!this.applying && this.session !== null) void this.retry()
    })
    this.unsubscribeAuth = this.auth.subscribe(() => this.updateAccount())
    this.updateAccount(true)
  }

  getSnapshot(): FollowedArtistsSyncState {
    return { ...this.state }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 同一会话只跑一条串行 GET/PUT 链；失败不抛到调用方。 */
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
    operation.promise = Promise.resolve()
      .then(() => this.synchronize(session))
      .catch((error: unknown) => {
        if (!this.isCurrent(session)) return
        if (error instanceof FollowedArtistsSyncRequestError && (error.status === 401 || error.status === 403)) {
          void this.auth.restoreStoredAuth?.()
        }
        this.setState('error', syncErrorMessage(error))
        if (canRetryAutomatically(error)) {
          const exponent = Math.min(this.retryAttempt++, 4)
          const jitter = 0.8 + Math.random() * 0.4
          const delay = Math.min(Math.round(this.retryDelayMs * 2 ** exponent * jitter), 300_000)
          this.retryTimer = setTimeout(() => {
            void this.retry()
          }, delay)
        }
      })
      .finally(() => {
        if (this.running !== operation) return
        this.running = null
        if (
          this.isCurrent(session) &&
          this.state.status !== 'error' &&
          this.store.getAccountCache()?.pending
        ) {
          void this.retry()
        }
      })
    return operation.promise
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeAuth()
    this.unsubscribeStore()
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
    if (
      !force &&
      next?.userId === this.session?.userId &&
      next?.token === this.session?.token &&
      next?.version === this.session?.version
    ) {
      return
    }
    this.controller?.abort()
    this.cancelRetry()
    this.session = next
    this.retryAttempt = 0
    this.running = null
    this.applying = true
    try {
      this.store.activateAccount(next?.userId ?? null)
    } finally {
      this.applying = false
    }
    if (next === null) this.setState('guest')
    else void this.retry()
  }

  private isCurrent(session: Session): boolean {
    const auth = this.auth.getSnapshot()
    return (
      !this.disposed &&
      this.session === session &&
      auth.user?.id === session.userId &&
      auth.token === session.token &&
      this.auth.sessionVersion === session.version
    )
  }

  private async synchronize(session: Session): Promise<void> {
    if (!this.isCurrent(session)) return
    const remote = await this.request(session, 'GET')
    if (!this.isCurrent(session)) return
    const initial = this.store.getAccountCache()
    if (initial === null) return
    if (!initial.pending) {
      this.applyRemote(remote, initial.revision)
    }
    while (this.isCurrent(session)) {
      const local = this.store.getAccountCache()
      if (local === null) return
      if (!local.pending) {
        this.retryAttempt = 0
        this.setState('synced')
        return
      }
      this.setState('syncing')
      const saved = await this.request(session, 'PUT', local.snapshot)
      if (!this.isCurrent(session)) return
      this.applyRemote(saved, local.revision)
    }
  }

  private applyRemote(snapshot: FollowedArtistsSnapshot | null, revision: number): void {
    this.applying = true
    try {
      this.store.acceptRemote(snapshot, revision)
    } finally {
      this.applying = false
    }
  }

  private async request(
    session: Session,
    method: 'GET' | 'PUT',
    snapshot?: FollowedArtistsSnapshot,
  ): Promise<FollowedArtistsSnapshot | null> {
    const controller = new AbortController()
    this.controller = controller
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/me/followed-artists`, {
        method,
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': 'application/json',
        },
        ...(snapshot === undefined ? {} : { body: JSON.stringify(snapshot) }),
        signal: controller.signal,
        redirect: 'error',
      })
      if (!response.ok) throw new FollowedArtistsSyncRequestError(response.status)
      let payload: unknown
      try {
        payload = await response.json()
      } catch (error) {
        if (error instanceof SyntaxError) throw new FollowedArtistsSyncPayloadError()
        throw error
      }
      if (
        payload === null ||
        typeof payload !== 'object' ||
        !Object.hasOwn(payload, 'followedArtists')
      ) {
        throw new FollowedArtistsSyncPayloadError()
      }
      const value: unknown = (payload as Record<string, unknown>)['followedArtists']
      if (value === null && method === 'GET') return null
      return parseFollowedArtistsSnapshot(value)
    } finally {
      clearTimeout(timer)
      if (this.controller === controller) this.controller = null
    }
  }

  private cancelRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private setState(status: FollowedArtistsSyncState['status'], error: string | null = null): void {
    this.state = {
      status,
      error,
      pending: this.store.getAccountCache()?.pending ?? false,
    }
    const snapshot = this.getSnapshot()
    for (const listener of this.listeners) listener(snapshot)
  }
}
