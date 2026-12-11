/**
 * 关注的歌手 —— 支持未登录本地缓存与登录后按账号隔离及云端同步。
 *
 * 移植自移动端 packages/core/src/services/followedArtists.ts，保持 100% 协议与存储兼容：
 * 1. 存储采用惰性解析（`resolveStorage`），与 `TastePreferencesStore` 一致；
 * 2. 跨源去重：同一歌手在不同入口可能带有 `qq-artist:<mid>`、`meting-artist:kugou:<id>`、
 *    `meting-artist:tencent:<id>`、`netease-artist:<id>` 等不同前缀 ID，
 *    因此 `isFollowed` / `follow` / `unfollow` 同时支持按 `id` 精确匹配及按归一化歌手名匹配
 *    （排除「歌手」「未知艺人」等通用占位词，避免加载前误匹配）。
 * 3. 同步墓碑：取消关注最后一位歌手或清空时写入 `{ artists: [], updatedAt: '' }` 且标记 `pending: true`，
 *    防止重启或重装后被云端旧数据复活。
 */

import { createDefaultStorage, type KeyValueStorage } from './storage'

/** 单个持久化 key 包含 guest 与按 user.id 隔离的关注列表、待上传标记与 revision。 */
export const FOLLOWED_ARTISTS_ACCOUNTS_KEY = 'imusic:followedArtistsAccounts:v1'
export const MAX_FOLLOWED_ARTISTS = 200
export const MAX_ARTIST_ID_LENGTH = 160
export const MAX_ARTIST_NAME_LENGTH = 120
export const MAX_ARTIST_AVATAR_URL_LENGTH = 1024

const PLACEHOLDER_ARTIST_NAMES = new Set(['歌手', '未知歌手', '未知艺人', 'unknown', 'unknown artist'])

export interface FollowedArtist {
  id: string
  name: string
  avatarUrl: string
  /** 关注时间（ISO 8601） */
  followedAt: string
}

export interface FollowedArtistInput {
  id: string
  name: string
  avatarUrl?: string | null
}

export interface FollowedArtistLookup {
  id?: string | null
  name?: string | null
}

export interface FollowedArtistsSnapshot {
  artists: FollowedArtist[]
  /** 最近一次变更时间（ISO 8601）；'' 表示空列表墓碑或从未写入 */
  updatedAt: string
}

export interface FollowedArtistsAccountCache {
  snapshot: FollowedArtistsSnapshot
  pending: boolean
  revision: number
}

export type FollowedArtistToggleAction = 'followed' | 'unfollowed' | 'limit_reached' | 'invalid'

export interface FollowedArtistToggleResult {
  followed: boolean
  artist: FollowedArtist | null
  action?: FollowedArtistToggleAction
}

export type FollowedArtistsListener = (snapshot: FollowedArtistsSnapshot) => void

interface FollowedArtistsAccounts {
  version: 1
  guest: FollowedArtistsSnapshot
  accounts: Record<string, FollowedArtistsAccountCache>
}

export function emptyFollowedArtistsSnapshot(): FollowedArtistsSnapshot {
  return { artists: [], updatedAt: '' }
}

/** 归一化歌手名用于跨源身份判重；通用占位名返回空串以免误匹配。 */
export function normalizeFollowedArtistName(name: string | null | undefined): string {
  if (typeof name !== 'string') return ''
  const normalized = name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
  if (normalized === '' || PLACEHOLDER_ARTIST_NAMES.has(normalized)) return ''
  return normalized
}

export function isSafeFollowedArtistAvatarUrl(value: string): boolean {
  if (value === '') return true
  if (value.length > MAX_ARTIST_AVATAR_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(value)) {
    return false
  }
  return /^https?:\/\/\S+$/i.test(value)
}

function sanitizeId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_ARTIST_ID_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return ''
  }
  return trimmed
}

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.length > MAX_ARTIST_NAME_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return ''
  }
  return trimmed
}

function sanitizeAvatarUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  return isSafeFollowedArtistAvatarUrl(trimmed) ? trimmed : ''
}

function normalizeIsoTimestamp(raw: unknown, fallback = ''): string {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback
  const ts = Date.parse(raw)
  return Number.isFinite(ts) ? new Date(ts).toISOString() : fallback
}

export function normalizeFollowedArtist(value: unknown): FollowedArtist | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const id = sanitizeId(record['id'])
  const name = sanitizeName(record['name'])
  if (id === '' || name === '') return null
  const avatarUrl = sanitizeAvatarUrl(record['avatarUrl'])
  const followedAt = normalizeIsoTimestamp(record['followedAt'])
  if (followedAt === '') return null
  return { id, name, avatarUrl, followedAt }
}

export function normalizeFollowedArtistsSnapshot(value: unknown): FollowedArtistsSnapshot {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return emptyFollowedArtistsSnapshot()
  }
  const record = value as Record<string, unknown>
  const rawList = Array.isArray(record['artists']) ? record['artists'] : []
  const seenIds = new Set<string>()
  const seenNames = new Set<string>()
  const artists: FollowedArtist[] = []

  for (const item of rawList) {
    if (artists.length >= MAX_FOLLOWED_ARTISTS) break
    const normalized = normalizeFollowedArtist(item)
    if (normalized === null) continue
    const nameKey = normalizeFollowedArtistName(normalized.name)
    if (seenIds.has(normalized.id)) continue
    if (nameKey !== '' && seenNames.has(nameKey)) continue
    seenIds.add(normalized.id)
    if (nameKey !== '') seenNames.add(nameKey)
    artists.push(normalized)
  }

  const updatedAt = normalizeIsoTimestamp(record['updatedAt'], '')
  if (artists.length === 0) {
    return { artists: [], updatedAt: '' }
  }
  return {
    artists,
    updatedAt: updatedAt !== '' ? updatedAt : artists[0].followedAt,
  }
}

export function matchesFollowedArtist(item: FollowedArtist, target: FollowedArtistLookup): boolean {
  const targetId = sanitizeId(target.id)
  if (targetId !== '' && item.id === targetId) return true
  const targetName = normalizeFollowedArtistName(target.name)
  if (targetName !== '' && normalizeFollowedArtistName(item.name) === targetName) return true
  return false
}

export function findFollowedArtist(
  artists: readonly FollowedArtist[],
  target: FollowedArtistLookup,
): FollowedArtist | null {
  const targetId = sanitizeId(target.id)
  if (targetId !== '') {
    const byId = artists.find((item) => item.id === targetId)
    if (byId) return byId
  }
  const targetName = normalizeFollowedArtistName(target.name)
  if (targetName !== '') {
    const byName = artists.find((item) => normalizeFollowedArtistName(item.name) === targetName)
    if (byName) return byName
  }
  return null
}

function cloneSnapshot(snapshot: FollowedArtistsSnapshot): FollowedArtistsSnapshot {
  return {
    artists: snapshot.artists.map((artist) => ({ ...artist })),
    updatedAt: snapshot.updatedAt,
  }
}

function readJson(raw: string | null): unknown {
  try {
    return raw == null ? null : JSON.parse(raw)
  } catch {
    return null
  }
}

export class FollowedArtistsStore {
  private readonly resolveStorage: () => KeyValueStorage
  private readonly listeners = new Set<FollowedArtistsListener>()
  // undefined 表示未装配同步服务时的单机模式（直接读写 guest 槽）；
  // 装配后 null 表示访客，number 表示当前登录账号 ID。
  private accountId: number | null | undefined
  /** 按 (storage 引用 + 原始 JSON 串) 记忆化解析结果，避免列表渲染逐卡重复 JSON.parse / Date.parse */
  private parsedCache: {
    storage: KeyValueStorage
    raw: string | null
    data: FollowedArtistsAccounts
  } | null = null

  constructor(
    storage?: KeyValueStorage | (() => KeyValueStorage),
    fallback: () => KeyValueStorage = createDefaultStorage,
  ) {
    if (typeof storage === 'function') {
      this.resolveStorage = storage
    } else if (storage != null) {
      this.resolveStorage = () => storage
    } else {
      // 懒初始化并缓存默认存储实例，防止无 localStorage 环境每次访问新建空 MemoryStorage 丢数据
      let cachedFallback: KeyValueStorage | null = null
      this.resolveStorage = () => {
        if (cachedFallback == null) cachedFallback = fallback()
        return cachedFallback
      }
    }
  }

  private get storage(): KeyValueStorage {
    return this.resolveStorage()
  }

  private currentSnapshotRef(): FollowedArtistsSnapshot {
    const data = this.readAccounts()
    if (this.accountId == null) {
      return data.guest
    }
    return data.accounts[String(this.accountId)]?.snapshot ?? emptyFollowedArtistsSnapshot()
  }

  get(): FollowedArtistsSnapshot {
    return cloneSnapshot(this.currentSnapshotRef())
  }

  list(): FollowedArtist[] {
    return this.get().artists
  }

  count(): number {
    return this.currentSnapshotRef().artists.length
  }

  isFollowed(target: FollowedArtistLookup): boolean {
    return findFollowedArtist(this.currentSnapshotRef().artists, target) !== null
  }

  /** 关注歌手；若已存在同 ID 或同名歌手，合并头像并置顶，不产生跨源重复记录；达上限时拒绝新增。 */
  follow(input: FollowedArtistInput): FollowedArtist | null {
    const id = sanitizeId(input.id)
    const name = sanitizeName(input.name)
    if (id === '' || name === '' || normalizeFollowedArtistName(name) === '') return null

    const now = new Date().toISOString()
    const current = this.get()
    const existing = findFollowedArtist(current.artists, { id, name })
    if (existing === null && current.artists.length >= MAX_FOLLOWED_ARTISTS) {
      return null
    }
    const nextAvatar = sanitizeAvatarUrl(input.avatarUrl) || existing?.avatarUrl || ''
    const nextArtist: FollowedArtist = {
      id,
      name,
      avatarUrl: nextAvatar,
      followedAt: now,
    }

    const remaining = current.artists.filter((item) => !matchesFollowedArtist(item, { id, name }))
    const nextSnapshot: FollowedArtistsSnapshot = {
      artists: [nextArtist, ...remaining].slice(0, MAX_FOLLOWED_ARTISTS),
      updatedAt: now,
    }
    this.writeLocal(nextSnapshot)
    this.emit(cloneSnapshot(nextSnapshot))
    return nextArtist
  }

  /** 取消关注：同时清除精确 ID 匹配与归一化同名匹配，保证跨源一致取关。 */
  unfollow(target: FollowedArtistLookup): boolean {
    const current = this.get()
    const remaining = current.artists.filter((item) => !matchesFollowedArtist(item, target))
    if (remaining.length === current.artists.length) return false

    const nextSnapshot: FollowedArtistsSnapshot = remaining.length === 0
      ? emptyFollowedArtistsSnapshot()
      : { artists: remaining, updatedAt: new Date().toISOString() }
    this.writeLocal(nextSnapshot)
    this.emit(cloneSnapshot(nextSnapshot))
    return true
  }

  /** 切换关注状态，返回最新状态与明确动作结果。 */
  toggle(input: FollowedArtistInput): FollowedArtistToggleResult {
    if (this.isFollowed(input)) {
      const removed = this.unfollow(input)
      return removed
        ? { followed: false, artist: null, action: 'unfollowed' }
        : { followed: this.isFollowed(input), artist: null, action: 'invalid' }
    }
    const id = sanitizeId(input.id)
    const name = sanitizeName(input.name)
    if (id === '' || name === '' || normalizeFollowedArtistName(name) === '') {
      return { followed: false, artist: null, action: 'invalid' }
    }
    if (this.count() >= MAX_FOLLOWED_ARTISTS) {
      return { followed: false, artist: null, action: 'limit_reached' }
    }
    const followed = this.follow(input)
    if (followed === null) {
      return {
        followed: false,
        artist: null,
        action: this.count() >= MAX_FOLLOWED_ARTISTS ? 'limit_reached' : 'invalid',
      }
    }
    return { followed: true, artist: followed, action: 'followed' }
  }

  /** 清空全部关注（写空墓碑以同步覆盖云端旧数据）。 */
  clear(): void {
    const empty = emptyFollowedArtistsSnapshot()
    this.writeLocal(empty)
    this.emit(empty)
  }

  /** 仅供同步服务：切换当前激活账号并立刻刷新订阅方；首次激活账号时迁移非空游客关注。 */
  activateAccount(accountId: number | null): void {
    const data = this.readAccounts()
    if (accountId !== null && data.accounts[String(accountId)] === undefined) {
      const hasGuestArtists = data.guest.artists.length > 0
      data.accounts[String(accountId)] = {
        snapshot: hasGuestArtists ? cloneSnapshot(data.guest) : emptyFollowedArtistsSnapshot(),
        pending: hasGuestArtists,
        revision: 0,
      }
      if (hasGuestArtists) {
        data.guest = emptyFollowedArtistsSnapshot()
      }
      this.writeAccounts(data)
    }
    this.accountId = accountId
    this.emit(this.get())
  }

  /** 同步用的当前账号快照（guest 不上传）。 */
  getAccountCache(): FollowedArtistsAccountCache | null {
    if (this.accountId == null) return null
    const cache = this.readAccounts().accounts[String(this.accountId)]
    if (!cache) return null
    return {
      snapshot: cloneSnapshot(cache.snapshot),
      pending: cache.pending,
      revision: cache.revision,
    }
  }

  /** 仅本地 revision 未变时接受远端，防止晚到响应覆盖用户刚做的关注/取关操作。 */
  acceptRemote(remote: FollowedArtistsSnapshot | null, revision: number): boolean {
    if (this.accountId == null) return false
    const data = this.readAccounts()
    const key = String(this.accountId)
    if (data.accounts[key]?.revision !== revision) return false
    const normalized = remote == null
      ? emptyFollowedArtistsSnapshot()
      : normalizeFollowedArtistsSnapshot(remote)
    data.accounts[key] = {
      snapshot: normalized,
      pending: false,
      revision,
    }
    this.writeAccounts(data)
    this.emit(cloneSnapshot(normalized))
    return true
  }

  subscribe(listener: FollowedArtistsListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private readAccounts(): FollowedArtistsAccounts {
    const storage = this.storage
    const raw = storage.getString(FOLLOWED_ARTISTS_ACCOUNTS_KEY)
    if (this.parsedCache != null && this.parsedCache.storage === storage && this.parsedCache.raw === raw) {
      return this.parsedCache.data
    }

    const parsed = readJson(raw)
    const record = parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
    const accounts: Record<string, FollowedArtistsAccountCache> = Object.create(null) as Record<
      string,
      FollowedArtistsAccountCache
    >
    let data: FollowedArtistsAccounts
    if (record?.['version'] === 1) {
      const rawAccounts = record['accounts']
      if (rawAccounts != null && typeof rawAccounts === 'object' && !Array.isArray(rawAccounts)) {
        for (const [key, value] of Object.entries(rawAccounts)) {
          if (!/^[1-9]\d*$/.test(key) || value == null || typeof value !== 'object') continue
          const cache = value as Record<string, unknown>
          accounts[key] = {
            snapshot: normalizeFollowedArtistsSnapshot(cache['snapshot']),
            pending: cache['pending'] === true,
            revision: Number.isSafeInteger(cache['revision']) && Number(cache['revision']) >= 0
              ? Number(cache['revision'])
              : 0,
          }
        }
      }
      data = {
        version: 1,
        guest: normalizeFollowedArtistsSnapshot(record['guest']),
        accounts,
      }
    } else {
      data = {
        version: 1,
        guest: emptyFollowedArtistsSnapshot(),
        accounts,
      }
    }
    this.parsedCache = { storage, raw, data }
    return data
  }

  private writeAccounts(data: FollowedArtistsAccounts): void {
    const storage = this.storage
    const raw = JSON.stringify(data)
    storage.setString(FOLLOWED_ARTISTS_ACCOUNTS_KEY, raw)
    this.parsedCache = { storage, raw, data }
  }

  private writeLocal(snapshot: FollowedArtistsSnapshot): void {
    const data = this.readAccounts()
    if (this.accountId == null) {
      data.guest = snapshot
    } else {
      const key = String(this.accountId)
      data.accounts[key] = {
        snapshot,
        pending: true,
        revision: (data.accounts[key]?.revision ?? 0) + 1,
      }
    }
    this.writeAccounts(data)
  }

  private emit(snapshot: FollowedArtistsSnapshot): void {
    for (const listener of this.listeners) listener(snapshot)
  }
}

/** 全局单例（惰性绑定当前平台存储，与 tastePreferences / library 一致）。 */
export const followedArtists = new FollowedArtistsStore()
