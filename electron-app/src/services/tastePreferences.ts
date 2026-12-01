/**
 * 音乐口味偏好。未装配同步服务时兼容旧本地 key；装配后按账号隔离缓存。
 *
 * 结构 `{ genres: string[]（genre key）, skipped: boolean, updatedAt }`。
 * 与项目其它设置一致：**每次调用实时读取**（不做启动快照），写完后通知订阅者，
 * 首页/设置页据此立刻重算推荐。
 *
 * 容错：损坏 JSON、非对象、字段类型不对时一律回退默认值（空偏好 + 未跳过），
 * 绝不把脏数据抛出到 UI。
 *
 * 移植自移动端 packages/core/src/services/tastePreferences.ts（同一份协议/存储格式）：
 * - 未激活账号（`accountId === undefined`）时沿用旧本地 key，独立 store 的旧调用完全兼容；
 * - `TasteSyncService` 装配后通过 `activateAccount()` 切到按 `user.id` 隔离的缓存，
 *   并额外维护「待上传 pending / 本地 revision / 一次迁移标记」，用于离线缓存与
 *   迟到响应丢弃。
 *
 * 与移动端的唯一差异：桌面的 `createDefaultStorage()` 是同步可用的（localStorage 或
 * MemoryStorage 兜底），不存在移动端「原生存储异步初始化」的问题，所以存储直接
 * 在构造时固定，不做移动端那种每次重新解析的惰性 resolver。
 */

import { createDefaultStorage, type KeyValueStorage } from './storage'
import { MAX_TASTE_GENRES, normalizeGenreKeys } from '../state/genres'

export const TASTE_PREFERENCES_KEY = 'imusic:tastePreferences'
/** 单个预读 key 包含 guest 与按 user.id 隔离的离线缓存、待上传标记。 */
export const TASTE_ACCOUNTS_KEY = 'imusic:tasteAccounts:v1'

export interface TastePreferences {
  /** 已选分类（genre key），最多 MAX_TASTE_GENRES 个 */
  genres: string[]
  /** 用户点过「跳过」：不再自动弹出引导卡（但仍可手动「调整口味」） */
  skipped: boolean
  /** 最近一次修改时间（ISO）；'' 表示从未设置过 */
  updatedAt: string
}

export const DEFAULT_TASTE_PREFERENCES: TastePreferences = {
  genres: [],
  skipped: false,
  updatedAt: '',
}

export type TastePreferencesListener = (preferences: TastePreferences) => void

export interface TasteAccountCache {
  preferences: TastePreferences
  pending: boolean
  /** 旧全局值只向首个账号尝试迁移；云端有值时必须让位。 */
  migration: boolean
  revision: number
}

interface TasteAccounts {
  version: 1
  guest: TastePreferences
  legacy: TastePreferences | null
  accounts: Record<string, TasteAccountCache>
}

function emptyPreferences(): TastePreferences {
  return { genres: [], skipped: false, updatedAt: '' }
}

function normalizePreferences(value: unknown): TastePreferences {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return emptyPreferences()
  const record = value as Record<string, unknown>
  return {
    genres: normalizeGenreKeys(record['genres']).slice(0, MAX_TASTE_GENRES),
    skipped: record['skipped'] === true,
    updatedAt: typeof record['updatedAt'] === 'string' ? record['updatedAt'] : '',
  }
}

function readJson(raw: string | null): unknown {
  try {
    return raw == null ? null : JSON.parse(raw)
  } catch {
    return null
  }
}

/** 是否已有可用偏好（决定首页走个性化还是默认推荐） */
export function hasTastePreferences(preferences: TastePreferences): boolean {
  return preferences.genres.length > 0
}

/** 是否需要展示首次引导卡：从未设置过且没跳过 */
export function shouldOfferTasteOnboarding(preferences: TastePreferences): boolean {
  return preferences.updatedAt === '' && !preferences.skipped
}

export class TastePreferencesStore {
  private readonly storage: KeyValueStorage
  private readonly listeners = new Set<TastePreferencesListener>()
  // undefined 保持独立 store 的旧接口；同步服务装配后切换到 guest / account 缓存。
  private accountId: number | null | undefined

  constructor(storage: KeyValueStorage = createDefaultStorage()) {
    this.storage = storage
  }

  /** 实时读取；同步服务切账号时立即切换来源，不把上一账号的口味留给 UI。 */
  get(): TastePreferences {
    if (this.accountId === undefined) {
      return normalizePreferences(readJson(this.storage.getString(TASTE_PREFERENCES_KEY)))
    }
    const data = this.readAccounts()
    return this.accountId === null
      ? data.legacy ?? data.guest
      : data.accounts[String(this.accountId)]?.preferences ?? emptyPreferences()
  }

  /** 仅供同步服务：同时持久化迁移归属，不能让同一旧全局值绑定多个账号。 */
  activateAccount(accountId: number | null): void {
    const data = this.readAccounts()
    if (accountId !== null && data.accounts[String(accountId)] === undefined) {
      data.accounts[String(accountId)] = {
        preferences: data.legacy ?? emptyPreferences(),
        pending: data.legacy !== null,
        migration: data.legacy !== null,
        revision: 0,
      }
      data.legacy = null
    }
    this.writeAccounts(data)
    // 先写入带迁移标记的新 key，再移除旧 key；后续账号永远不会重用它。
    this.storage.remove(TASTE_PREFERENCES_KEY)
    this.accountId = accountId
    this.emit(this.get())
  }

  /** 同步用的当前账号快照（guest 不上传）。 */
  getAccountCache(): TasteAccountCache | null {
    if (this.accountId == null) return null
    return this.readAccounts().accounts[String(this.accountId)] ?? null
  }

  /** 只有本地 revision 未变时才接受远端，避免晚到响应覆盖用户刚选的新口味。 */
  acceptRemote(preferences: TastePreferences | null, revision: number): boolean {
    if (this.accountId == null) return false
    const data = this.readAccounts()
    const key = String(this.accountId)
    if (data.accounts[key]?.revision !== revision) return false
    data.accounts[key] = {
      preferences: normalizePreferences(preferences),
      pending: false,
      migration: false,
      revision,
    }
    this.writeAccounts(data)
    this.emit(data.accounts[key].preferences)
    return true
  }

  private readAccounts(): TasteAccounts {
    const parsed = readJson(this.storage.getString(TASTE_ACCOUNTS_KEY))
    const record = parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
    const accounts: Record<string, TasteAccountCache> = Object.create(null) as Record<string, TasteAccountCache>
    if (record?.['version'] === 1) {
      const rawAccounts = record['accounts']
      if (rawAccounts != null && typeof rawAccounts === 'object' && !Array.isArray(rawAccounts)) {
        for (const [key, value] of Object.entries(rawAccounts)) {
          if (!/^[1-9]\d*$/.test(key) || value == null || typeof value !== 'object') continue
          const cache = value as Record<string, unknown>
          accounts[key] = {
            preferences: normalizePreferences(cache['preferences']),
            pending: cache['pending'] === true,
            migration: cache['migration'] === true && cache['pending'] === true,
            revision: Number.isSafeInteger(cache['revision']) && Number(cache['revision']) >= 0
              ? Number(cache['revision']) : 0,
          }
        }
      }
      return {
        version: 1,
        guest: normalizePreferences(record['guest']),
        legacy: record['legacy'] == null ? null : normalizePreferences(record['legacy']),
        accounts,
      }
    }
    const legacy = normalizePreferences(readJson(this.storage.getString(TASTE_PREFERENCES_KEY)))
    const hasLegacy = legacy.genres.length > 0 || legacy.skipped || legacy.updatedAt !== ''
    return { version: 1, guest: legacy, legacy: hasLegacy ? legacy : null, accounts }
  }

  private writeAccounts(data: TasteAccounts): void {
    this.storage.setString(TASTE_ACCOUNTS_KEY, JSON.stringify(data))
  }

  private writeLocal(preferences: TastePreferences): void {
    if (this.accountId === undefined) {
      this.storage.setString(TASTE_PREFERENCES_KEY, JSON.stringify(preferences))
      return
    }
    const data = this.readAccounts()
    if (this.accountId === null) {
      data.guest = preferences
      // guest 的新选择不自动绑定登录账号，也不复用此前的旧版全局迁移候选。
      data.legacy = null
    } else {
      const key = String(this.accountId)
      data.accounts[key] = {
        preferences,
        pending: true,
        migration: false,
        revision: (data.accounts[key]?.revision ?? 0) + 1,
      }
    }
    this.writeAccounts(data)
  }

  /**
   * 写入偏好。genres 会过滤未知 key、去重并截断到上限 5；
   * 传 `genres: []` 且 skipped 为 false 时等价于「有偏好但空」——仍标记 updatedAt，
   * 表示用户已做过选择（避免引导卡再次弹出）；「清除」请用 clear()。
   */
  set(input: { genres: string[]; skipped?: boolean }): TastePreferences {
    const next: TastePreferences = {
      genres: normalizeGenreKeys(input.genres).slice(0, MAX_TASTE_GENRES),
      skipped: input.skipped === true,
      updatedAt: new Date().toISOString(),
    }
    this.writeLocal(next)
    this.emit(next)
    return next
  }

  /** 「跳过」：不计偏好，但不再自动引导 */
  skip(): TastePreferences {
    return this.set({ genres: [], skipped: true })
  }

  /** 清除偏好 —— 回到默认推荐，且引导卡可以再次出现 */
  clear(): void {
    if (this.accountId === undefined) this.storage.remove(TASTE_PREFERENCES_KEY)
    else this.writeLocal(emptyPreferences()) // 保留待上传的空值墓碑，重启后不能复活云端旧口味。
    this.emit(emptyPreferences())
  }

  subscribe(listener: TastePreferencesListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(preferences: TastePreferences): void {
    for (const listener of this.listeners) listener(preferences)
  }
}

/** 全局单例（与 settings/library 一致的「服务层每次实时读取」语义） */
export const tastePreferences = new TastePreferencesStore()
