/**
 * 随心听（Casual Listen）模块级状态控制器 —— 跨路由 / FocusView 卸载存活。
 *
 * 与 notice.ts / update.ts 一致采用「模块级 store + useSyncExternalStore」：
 * - 实时读取 tastePreferences / library，绝不在启动时快照；
 * - 每次 `start` / `exit` 递增 `sessionToken`，丢弃任何过期的在途网络返回；
 * - 维护每个频道独立的 `(catOffset, page)` 游标与有界已播去重池，无线续播不枯竭。
 */

import { useSyncExternalStore } from 'react'
import { PlayMode, songToJson } from '../services/models'
import { getServices } from '../services/runtime'
import { tastePreferences } from '../services/tastePreferences'
import {
  CASUAL_CHANNELS,
  casualSongKeys,
  describeChannelSubtitle,
  getCasualChannel,
  mixCasualBatch,
  pickInstantSeedSongs,
  resolveChannelCategories,
  type CasualChannelId,
  type CasualChannelPreset,
} from './casualListenMixer'
import { showNotice } from './notice'
import type { RawSong } from './songUtils'

export {
  CASUAL_CHANNELS,
  getCasualChannel,
  describeChannelSubtitle,
  type CasualChannelId,
  type CasualChannelPreset,
}

export const CASUAL_REFILL_THRESHOLD = 3
export const CASUAL_BATCH_SIZE = 18
export const CASUAL_PLAYED_CAP = 200
export const CASUAL_MAX_CONSECUTIVE_SKIP = 3

const MAX_CATEGORIES_PER_FETCH = 3
const MAX_PREVIEW_COVERS = 3

export interface CasualListenSnapshot {
  active: boolean
  channelId: CasualChannelId
  starting: boolean
  refilling: boolean
  tasteKey: string
  previewCovers: string[]
  consecutiveFailures: number
}

export interface CasualListenPlayerPort {
  queue: readonly RawSong[]
  currentIndex: number
  playSong: (
    song: RawSong,
    queue?: RawSong[],
    options?: { queueTag?: 'default' | 'casual' },
  ) => void
  enqueueBatch: (songs: readonly RawSong[]) => void
  setPlayMode: (mode: PlayMode) => void
}

export interface CasualListenMusicPort {
  getCategorySongs: (
    cat: string,
    page?: number,
    opts?: { fresh?: boolean; playlistsPerPage?: number; maxTracksPerPlaylist?: number },
  ) => Promise<RawSong[]>
  getPersonalizedSongs: (genreKeys: string[], page?: number) => Promise<RawSong[]>
  getRecommendedSongs: (page?: number) => Promise<RawSong[]>
}

export interface CasualListenDeps {
  music: CasualListenMusicPort
  getTasteGenres: () => string[]
  getLikedSongs: () => RawSong[]
  getRecentHistory: () => RawSong[]
  notify?: (msg: string) => void
  now?: () => number
  random?: () => number
}

interface ChannelCursor {
  page: number
  catOffset: number
  pulls: number
}

function formatTasteKey(genres: readonly string[]): string {
  return genres
    .map((key) => key.trim())
    .filter((key) => key !== '')
    .join(',')
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function interleaveArrays<T>(lists: readonly (readonly T[])[]): T[] {
  const result: T[] = []
  let maxLen = 0
  for (const list of lists) {
    if (list.length > maxLen) maxLen = list.length
  }
  for (let i = 0; i < maxLen; i++) {
    for (const list of lists) {
      if (i < list.length) result.push(list[i])
    }
  }
  return result
}

export class CasualListenController {
  private readonly deps: CasualListenDeps
  private readonly listeners = new Set<() => void>()
  private readonly cursors = new Map<CasualChannelId, ChannelCursor>()
  /** 按播放/入队顺序保存每首歌的去重键组，保证淘汰与减半时同曲的 id/title+artist 键一并移除 */
  private playedEntries: string[][] = []
  private sessionToken = 0

  private snapshot: CasualListenSnapshot = {
    active: false,
    channelId: 'taste',
    starting: false,
    refilling: false,
    tasteKey: '',
    previewCovers: [],
    consecutiveFailures: 0,
  }

  constructor(deps: CasualListenDeps) {
    this.deps = deps
  }

  getSnapshot(): CasualListenSnapshot {
    return this.snapshot
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private setSnapshot(patch: Partial<CasualListenSnapshot>): void {
    const prev = this.snapshot
    const next: CasualListenSnapshot = {
      active: patch.active ?? prev.active,
      channelId: patch.channelId ?? prev.channelId,
      starting: patch.starting ?? prev.starting,
      refilling: patch.refilling ?? prev.refilling,
      tasteKey: patch.tasteKey ?? prev.tasteKey,
      previewCovers: patch.previewCovers ?? prev.previewCovers,
      consecutiveFailures: patch.consecutiveFailures ?? prev.consecutiveFailures,
    }
    if (
      next.active === prev.active &&
      next.channelId === prev.channelId &&
      next.starting === prev.starting &&
      next.refilling === prev.refilling &&
      next.tasteKey === prev.tasteKey &&
      next.consecutiveFailures === prev.consecutiveFailures &&
      sameStringArray(next.previewCovers, prev.previewCovers)
    ) {
      return
    }
    this.snapshot = next
    for (const listener of this.listeners) listener()
  }

  setPreviewCovers(covers: readonly string[]): void {
    const deduped: string[] = []
    for (const raw of covers) {
      const url = raw.trim()
      if (url === '' || deduped.includes(url)) continue
      deduped.push(url)
      if (deduped.length >= MAX_PREVIEW_COVERS) break
    }
    if (sameStringArray(deduped, this.snapshot.previewCovers)) return
    this.setSnapshot({ previewCovers: deduped })
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private random(): number {
    return this.deps.random ? this.deps.random() : Math.random()
  }

  private collectPlayedKeys(): Set<string> {
    const set = new Set<string>()
    for (const entry of this.playedEntries) {
      for (const key of entry) set.add(key)
    }
    return set
  }

  private recordSongs(songs: readonly RawSong[]): void {
    for (const song of songs) {
      const keys = casualSongKeys(song)
      if (keys.length === 0) continue
      const keySet = new Set(keys)
      const existingIndex = this.playedEntries.findIndex((entry) =>
        entry.some((k) => keySet.has(k)),
      )
      if (existingIndex !== -1) {
        this.playedEntries.splice(existingIndex, 1)
      }
      this.playedEntries.push(keys)
    }
    if (this.playedEntries.length > CASUAL_PLAYED_CAP) {
      this.playedEntries.splice(0, this.playedEntries.length - CASUAL_PLAYED_CAP)
    }
  }

  private trimOldestPlayedHalf(): boolean {
    if (this.playedEntries.length === 0) return false
    const dropCount = Math.ceil(this.playedEntries.length / 2)
    this.playedEntries.splice(0, dropCount)
    return true
  }

  private nextCursor(channelId: CasualChannelId): ChannelCursor {
    let cursor = this.cursors.get(channelId)
    if (cursor == null) {
      cursor = { page: 1, catOffset: 0, pulls: 0 }
      this.cursors.set(channelId, cursor)
    }
    return cursor
  }

  private async fetchChannelPrimarySongs(
    channelId: CasualChannelId,
    tasteGenres: readonly string[],
  ): Promise<RawSong[]> {
    const categories = resolveChannelCategories(channelId, tasteGenres, this.now())
    const cursor = this.nextCursor(channelId)
    const page = cursor.page
    const fresh = cursor.pulls > 0

    let pickedCats: string[] = []
    if (categories.length > 0) {
      const count = Math.min(MAX_CATEGORIES_PER_FETCH, categories.length)
      for (let i = 0; i < count; i++) {
        pickedCats.push(categories[(cursor.catOffset + i) % categories.length])
      }
      cursor.catOffset = (cursor.catOffset + count) % categories.length
    }
    cursor.page += 1
    cursor.pulls += 1

    const settled = await Promise.allSettled(
      pickedCats.map((cat) =>
        this.deps.music.getCategorySongs(cat, page, {
          fresh,
          playlistsPerPage: 2,
          maxTracksPerPlaylist: 18,
        }),
      ),
    )

    const lists: RawSong[][] = []
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled' && outcome.value.length > 0) {
        lists.push(outcome.value)
      }
    }

    const combined = interleaveArrays(lists)
    if (combined.length > 0) return combined

    // 高页码枯竭时重置页码，并用推荐接口兜底
    if (page > 1) cursor.page = 1
    try {
      return await this.deps.music.getRecommendedSongs(page)
    } catch {
      return []
    }
  }

  private async fetchAndAppend(
    token: number,
    channelId: CasualChannelId,
    player: CasualListenPlayerPort,
    extraExcludeSongs: readonly RawSong[] = [],
  ): Promise<number> {
    if (token !== this.sessionToken || !this.snapshot.active) return 0
    this.setSnapshot({ refilling: true })

    try {
      const tasteGenres = this.deps.getTasteGenres()
      const tasteKey = formatTasteKey(tasteGenres)
      if (tasteKey !== this.snapshot.tasteKey) {
        this.cursors.delete('taste')
        this.setSnapshot({ tasteKey })
      }
      const likedSongs = this.deps.getLikedSongs()
      const primarySongs = await this.fetchChannelPrimarySongs(channelId, tasteGenres)

      if (token !== this.sessionToken || !this.snapshot.active) return 0

      const queueExclude =
        extraExcludeSongs.length > 0
          ? [...player.queue, ...extraExcludeSongs]
          : player.queue

      let nextSongs = mixCasualBatch({
        channelId,
        primarySongs,
        likedSongs,
        excludeSongs: queueExclude,
        excludeKeys: this.collectPlayedKeys(),
        limit: CASUAL_BATCH_SIZE,
        random: () => this.random(),
      })

      if (nextSongs.length === 0 && this.trimOldestPlayedHalf()) {
        nextSongs = mixCasualBatch({
          channelId,
          primarySongs,
          likedSongs,
          excludeSongs: queueExclude,
          excludeKeys: this.collectPlayedKeys(),
          limit: CASUAL_BATCH_SIZE,
          random: () => this.random(),
        })
      }

      if (token !== this.sessionToken || !this.snapshot.active) return 0
      if (nextSongs.length === 0) return 0

      player.enqueueBatch(nextSongs)
      this.recordSongs(nextSongs)
      return nextSongs.length
    } catch {
      return 0
    } finally {
      if (token === this.sessionToken) {
        this.setSnapshot({ refilling: false })
      }
    }
  }

  async start(
    channelId: CasualChannelId,
    player: CasualListenPlayerPort,
    options?: { seedRecommended?: readonly RawSong[]; silentNotice?: boolean },
  ): Promise<boolean> {
    const token = ++this.sessionToken
    player.setPlayMode(PlayMode.List)

    const tasteGenres = this.deps.getTasteGenres()
    const tasteKey = formatTasteKey(tasteGenres)
    if (tasteKey !== this.snapshot.tasteKey) {
      this.cursors.delete('taste')
    }

    const likedSongs = this.deps.getLikedSongs()
    const recentHistory = this.deps.getRecentHistory()

    const instantSeed = pickInstantSeedSongs({
      channelId,
      cachedRecommended: options?.seedRecommended ?? [],
      likedSongs,
      recentHistory,
      limit: channelId === 'favorites' ? 12 : 10,
      random: () => this.random(),
    })

    if (instantSeed.length >= 3) {
      player.playSong(instantSeed[0], instantSeed, { queueTag: 'casual' })
      this.recordSongs(instantSeed)
      this.setSnapshot({
        active: true,
        starting: false,
        refilling: false,
        channelId,
        tasteKey,
        consecutiveFailures: 0,
      })
      if (!options?.silentNotice) {
        this.deps.notify?.(`已开启随便听听 · ${getCasualChannel(channelId).label}`)
      }
      void this.fetchAndAppend(token, channelId, player, instantSeed)
      return true
    }

    this.setSnapshot({
      active: false,
      starting: true,
      refilling: false,
      channelId,
      tasteKey,
      consecutiveFailures: 0,
    })

    const primarySongs = await this.fetchChannelPrimarySongs(channelId, tasteGenres)
    if (token !== this.sessionToken) return false

    const latestLiked = this.deps.getLikedSongs()
    let batch = mixCasualBatch({
      channelId,
      primarySongs,
      likedSongs: latestLiked,
      excludeKeys: this.collectPlayedKeys(),
      limit: CASUAL_BATCH_SIZE,
      random: () => this.random(),
    })

    if (batch.length === 0 && this.trimOldestPlayedHalf()) {
      batch = mixCasualBatch({
        channelId,
        primarySongs,
        likedSongs: latestLiked,
        excludeKeys: this.collectPlayedKeys(),
        limit: CASUAL_BATCH_SIZE,
        random: () => this.random(),
      })
    }

    if (batch.length === 0) {
      batch = mixCasualBatch({
        channelId,
        primarySongs,
        likedSongs: latestLiked,
        limit: CASUAL_BATCH_SIZE,
        random: () => this.random(),
      })
    }

    if (token !== this.sessionToken) return false

    if (batch.length === 0) {
      this.setSnapshot({ active: false, starting: false })
      this.deps.notify?.('暂无可播放歌曲，请稍后再试')
      return false
    }

    player.playSong(batch[0], batch, { queueTag: 'casual' })
    this.recordSongs(batch)
    this.setSnapshot({
      active: true,
      starting: false,
      refilling: false,
      channelId,
      tasteKey,
      consecutiveFailures: 0,
    })
    if (!options?.silentNotice) {
      this.deps.notify?.(`已开启随便听听 · ${getCasualChannel(channelId).label}`)
    }
    return true
  }

  async refillIfNeeded(player: CasualListenPlayerPort): Promise<number> {
    if (!this.snapshot.active || this.snapshot.starting || this.snapshot.refilling) {
      return 0
    }
    const remaining = player.queue.length - 1 - Math.max(0, player.currentIndex)
    if (remaining > CASUAL_REFILL_THRESHOLD) return 0

    return this.fetchAndAppend(this.sessionToken, this.snapshot.channelId, player)
  }

  syncTasteGenres(nextGenres: readonly string[]): void {
    const nextKey = formatTasteKey(nextGenres)
    if (nextKey === this.snapshot.tasteKey) return
    this.cursors.delete('taste')
    this.setSnapshot({ tasteKey: nextKey })
  }

  recordPlayed(song: RawSong | null): void {
    if (song != null) this.recordSongs([song])
    this.setSnapshot({ consecutiveFailures: 0 })
  }

  handlePlaybackError(): boolean {
    if (!this.snapshot.active) return false
    const nextFailures = this.snapshot.consecutiveFailures + 1
    this.setSnapshot({ consecutiveFailures: nextFailures })
    if (nextFailures <= CASUAL_MAX_CONSECUTIVE_SKIP) return true
    this.deps.notify?.('连续多首歌曲加载失败，已暂停自动跳过')
    return false
  }

  exit(): void {
    this.sessionToken += 1
    this.setSnapshot({
      active: false,
      starting: false,
      refilling: false,
      consecutiveFailures: 0,
    })
  }
}

const lazyMusicPort: CasualListenMusicPort = {
  getCategorySongs: (cat, page, opts) =>
    getServices().music.getCategorySongs(cat, page, opts),
  getPersonalizedSongs: (genreKeys, page) =>
    getServices().music.getPersonalizedSongs(genreKeys, page),
  getRecommendedSongs: (page) => getServices().music.getRecommendedSongs(page),
}

export const casualListen = new CasualListenController({
  music: lazyMusicPort,
  getTasteGenres: () => tastePreferences.get().genres,
  getLikedSongs: () => getServices().library.likedSongs.map(songToJson),
  getRecentHistory: () => getServices().library.history.map(songToJson),
  notify: showNotice,
})

const subscribeCasualListen = (listener: () => void): (() => void) =>
  casualListen.subscribe(listener)
const getCasualListenSnapshot = (): CasualListenSnapshot => casualListen.getSnapshot()

export function useCasualListen(): CasualListenSnapshot {
  return useSyncExternalStore(
    subscribeCasualListen,
    getCasualListenSnapshot,
    getCasualListenSnapshot,
  )
}
