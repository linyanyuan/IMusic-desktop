/**
 * 随心听（Casual Listen）纯算法混排核心 —— 零 React / DOM 依赖，便于单测。
 *
 * 约定：
 * - v1 不包含「不喜欢 / 不感兴趣」过滤；
 * - 默认频道 `taste` 严格优先推送用户已选口味对应的网易云分类单曲（约 85% 口味新歌 + 约 15% 红心熟歌），
 *   仅在用户尚未选口味时回退到按时段推荐分类；
 * - 所有频道写死的分类名必须是 `genres.ts` 中 `BROWSE_CATEGORIES.neteaseCat` 真实存在的网易云分类。
 */

import { genreLabel, neteaseCatsForGenreKeys } from './genres'
import type { RawSong } from './songUtils'

export type CasualChannelId =
  | 'taste'
  | 'favorites'
  | 'focus'
  | 'relax'
  | 'night'
  | 'energy'
  | 'nostalgia'

export interface CasualChannelPreset {
  id: CasualChannelId
  label: string
  shortLabel: string
  description: string
  categories: readonly string[]
}

export const CASUAL_CHANNELS: readonly CasualChannelPreset[] = [
  {
    id: 'taste',
    label: '私人漫游',
    shortLabel: '漫游',
    description: '按你的口味实时推送 · 无限续播',
    categories: [],
  },
  {
    id: 'favorites',
    label: '红心熟歌',
    shortLabel: '红心',
    description: '精选红心收藏与同口味新歌混播',
    categories: [],
  },
  {
    id: 'focus',
    label: '专注学习',
    shortLabel: '专注',
    description: '轻音乐与学习纯音 · 专注不打扰',
    categories: ['轻音乐', '学习', '钢琴'],
  },
  {
    id: 'relax',
    label: '放松治愈',
    shortLabel: '治愈',
    description: '舒缓治愈旋律 · 放松片刻',
    categories: ['治愈', '放松', '民谣'],
  },
  {
    id: 'night',
    label: '夜晚微醺',
    shortLabel: '夜晚',
    description: '深夜低吟与爵士氛围',
    categories: ['夜晚', '安静', '爵士', 'R&B/Soul'],
  },
  {
    id: 'energy',
    label: '活力提神',
    shortLabel: '活力',
    description: '动感节奏 · 提神充电',
    categories: ['运动', '电子', '摇滚', '说唱'],
  },
  {
    id: 'nostalgia',
    label: '怀旧经典',
    shortLabel: '怀旧',
    description: '华语粤语与经典老歌回味',
    categories: ['怀旧', '经典', '粤语'],
  },
] as const

const CHANNEL_BY_ID = new Map<CasualChannelId, CasualChannelPreset>(
  CASUAL_CHANNELS.map((channel) => [channel.id, channel]),
)

export function getCasualChannel(id: CasualChannelId): CasualChannelPreset {
  return CHANNEL_BY_ID.get(id) ?? CASUAL_CHANNELS[0]
}

export function timeOfDayCategories(now: number = Date.now()): readonly string[] {
  const hour = new Date(now).getHours()
  if (hour >= 6 && hour <= 11) return ['流行', '华语', '民谣']
  if (hour >= 12 && hour <= 17) return ['下午茶', '轻音乐', '流行']
  if (hour >= 18 && hour <= 22) return ['民谣', '华语', '治愈']
  return ['夜晚', '安静', '轻音乐']
}

export function resolveChannelCategories(
  channelId: CasualChannelId,
  tasteGenres: readonly string[],
  now: number = Date.now(),
): string[] {
  if (channelId === 'taste' || channelId === 'favorites') {
    const tasteCats = neteaseCatsForGenreKeys([...tasteGenres])
    return tasteCats.length > 0 ? tasteCats : [...timeOfDayCategories(now)]
  }
  return [...getCasualChannel(channelId).categories]
}

export function describeChannelSubtitle(
  channelId: CasualChannelId,
  tasteGenres: readonly string[],
  now: number = Date.now(),
): string {
  if (channelId === 'taste') {
    const validLabels = tasteGenres
      .map((key) => key.trim())
      .filter((key) => key !== '')
      .map(genreLabel)
    if (validLabels.length > 0) {
      return `按你的 ${validLabels.join(' · ')} 口味推送 · 无限续播`
    }
    const hour = new Date(now).getHours()
    if (hour >= 6 && hour <= 11) return '清晨精选氛围好歌 · 选个口味更懂你'
    if (hour >= 12 && hour <= 17) return '午后惬意氛围好歌 · 选个口味更懂你'
    if (hour >= 18 && hour <= 22) return '傍晚治愈氛围好歌 · 选个口味更懂你'
    return '深夜静谧氛围好歌 · 选个口味更懂你'
  }
  return getCasualChannel(channelId).description
}

function asText(value: unknown): string {
  return value == null ? '' : String(value)
}

function isPlayableRawSong(song: RawSong): boolean {
  if (song == null || typeof song !== 'object') return false
  const id = asText(song['id']).trim()
  if (id === '') return false
  const segments = id.split(':').slice(1)
  if (segments.length > 0 && !segments.some((seg) => seg.trim() !== '')) return false
  if (asText(song['resultType']).trim().toLowerCase() === 'playlist') return false
  return true
}

export function casualSongKeys(song: RawSong): string[] {
  const keys: string[] = []
  const id = asText(song['id']).trim()
  if (id !== '') keys.push(`id:${id}`)

  const title = asText(song['title']).trim().toLowerCase()
  const artist = asText(song['artist']).trim().toLowerCase()
  if (title !== '' && artist !== '') {
    keys.push(`ta:${title}|${artist}`)
  }
  return keys
}

function safeUnitRandom(random: () => number): number {
  const value = random()
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  if (value <= 0) return 0
  if (value >= 1) return 1 - Number.EPSILON
  return value
}

export function shuffleWithRandom<T>(
  items: readonly T[],
  random: () => number = Math.random,
): T[] {
  const result = [...items]
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(safeUnitRandom(random) * (i + 1))
    const tmp = result[i]
    result[i] = result[j]
    result[j] = tmp
  }
  return result
}

function primaryArtistOf(song: RawSong): string {
  const raw = asText(song['artist']).trim()
  if (raw === '') return ''
  const first = raw.split(/[/、,]/)[0] ?? ''
  return first.trim().toLowerCase()
}

export function spreadByArtist<T extends RawSong>(
  songs: readonly T[],
  windowSize = 2,
): T[] {
  if (songs.length <= 1 || !Number.isFinite(windowSize) || windowSize <= 0) {
    return [...songs]
  }
  const win = Math.floor(windowSize)
  const remaining = [...songs]
  const result: T[] = []
  const recentArtists: string[] = []

  while (remaining.length > 0) {
    let pickIndex = remaining.findIndex((song) => {
      const artist = primaryArtistOf(song)
      return artist === '' || !recentArtists.includes(artist)
    })

    if (pickIndex === -1) {
      // 全部候选都在近期窗口内：优先挑距离当前最远（最早出现）的歌手，尽量避免相邻两首同歌手
      let bestPos = Number.POSITIVE_INFINITY
      pickIndex = 0
      for (let i = 0; i < remaining.length; i++) {
        const pos = recentArtists.lastIndexOf(primaryArtistOf(remaining[i]))
        if (pos < bestPos) {
          bestPos = pos
          pickIndex = i
        }
      }
    }

    const [picked] = remaining.splice(pickIndex, 1)
    result.push(picked)
    const artist = primaryArtistOf(picked)
    if (artist !== '') {
      recentArtists.push(artist)
      if (recentArtists.length > win) recentArtists.shift()
    }
  }

  return result
}

function hasAnyKey(keys: readonly string[], set: ReadonlySet<string>): boolean {
  for (const key of keys) {
    if (set.has(key)) return true
  }
  return false
}

function addAllKeys(keys: readonly string[], set: Set<string>): void {
  for (const key of keys) set.add(key)
}

function filterPlayableUnique(
  songs: readonly RawSong[],
  excluded: ReadonlySet<string>,
): RawSong[] {
  const seen = new Set<string>()
  const result: RawSong[] = []
  for (const song of songs) {
    if (!isPlayableRawSong(song)) continue
    const keys = casualSongKeys(song)
    if (keys.length === 0 || hasAnyKey(keys, excluded) || hasAnyKey(keys, seen)) continue
    addAllKeys(keys, seen)
    result.push(song)
  }
  return result
}

function takeUnique(
  source: readonly RawSong[],
  count: number,
  usedKeys: Set<string>,
): RawSong[] {
  if (count <= 0) return []
  const picked: RawSong[] = []
  for (const song of source) {
    if (picked.length >= count) break
    const keys = casualSongKeys(song)
    if (keys.length === 0 || hasAnyKey(keys, usedKeys)) continue
    addAllKeys(keys, usedKeys)
    picked.push(song)
  }
  return picked
}

/** 将少量辅轨均匀穿插到主轨中（保持主轨打头） */
function interleaveWeighted<T>(dominant: readonly T[], minor: readonly T[]): T[] {
  if (minor.length === 0) return [...dominant]
  if (dominant.length === 0) return [...minor]

  const result: T[] = []
  const interval = Math.max(1, Math.floor(dominant.length / minor.length))
  let domIndex = 0
  let minIndex = 0

  while (domIndex < dominant.length || minIndex < minor.length) {
    for (let step = 0; step < interval && domIndex < dominant.length; step++) {
      result.push(dominant[domIndex++])
    }
    if (minIndex < minor.length) {
      result.push(minor[minIndex++])
    }
  }

  return result
}

export interface MixCasualBatchInput {
  channelId: CasualChannelId
  primarySongs: readonly RawSong[]
  likedSongs?: readonly RawSong[]
  excludeSongs?: readonly RawSong[]
  excludeKeys?: Iterable<string>
  limit?: number
  random?: () => number
}

export function mixCasualBatch(input: MixCasualBatchInput): RawSong[] {
  const limit =
    input.limit != null && Number.isFinite(input.limit)
      ? Math.max(0, Math.floor(input.limit))
      : 18
  if (limit === 0) return []

  const random = input.random ?? Math.random
  const excluded = new Set<string>()
  if (input.excludeKeys != null) {
    for (const key of input.excludeKeys) {
      if (key !== '') excluded.add(key)
    }
  }
  if (input.excludeSongs != null) {
    for (const song of input.excludeSongs) {
      addAllKeys(casualSongKeys(song), excluded)
    }
  }

  const primaryPool = shuffleWithRandom(
    filterPlayableUnique(input.primarySongs, excluded),
    random,
  )
  const likedPool = shuffleWithRandom(
    filterPlayableUnique(input.likedSongs ?? [], excluded),
    random,
  )

  const usedKeys = new Set<string>()
  let selected: RawSong[]

  if (input.channelId === 'taste') {
    const desiredLiked =
      limit <= 1 ? 0 : Math.min(3, Math.round(limit * 0.15), limit - 1)
    const desiredPrimary = limit - desiredLiked

    const chosenPrimary = takeUnique(primaryPool, desiredPrimary, usedKeys)
    const chosenLiked = takeUnique(likedPool, desiredLiked, usedKeys)

    const remainingSlots = limit - chosenPrimary.length - chosenLiked.length
    if (remainingSlots > 0) {
      chosenPrimary.push(...takeUnique(primaryPool, remainingSlots, usedKeys))
    }
    const stillMissing = limit - chosenPrimary.length - chosenLiked.length
    if (stillMissing > 0) {
      chosenLiked.push(...takeUnique(likedPool, stillMissing, usedKeys))
    }

    selected = interleaveWeighted(chosenPrimary, chosenLiked)
  } else if (input.channelId === 'favorites') {
    const desiredLiked = Math.min(limit, Math.max(1, Math.round(limit * 0.8)))
    const chosenLiked = takeUnique(likedPool, desiredLiked, usedKeys)
    const chosenPrimary = takeUnique(primaryPool, limit - chosenLiked.length, usedKeys)

    const stillMissing = limit - chosenLiked.length - chosenPrimary.length
    if (stillMissing > 0) {
      chosenLiked.push(...takeUnique(likedPool, stillMissing, usedKeys))
    }

    selected = interleaveWeighted(chosenLiked, chosenPrimary)
  } else {
    selected = takeUnique(primaryPool, limit, usedKeys)
  }

  return spreadByArtist(selected, 2).slice(0, limit)
}

export function pickInstantSeedSongs(input: {
  channelId: CasualChannelId
  cachedRecommended: readonly RawSong[]
  likedSongs: readonly RawSong[]
  recentHistory?: readonly RawSong[]
  excludeKeys?: Iterable<string>
  limit?: number
  random?: () => number
}): RawSong[] {
  if (input.channelId !== 'taste' && input.channelId !== 'favorites') {
    return []
  }

  if (input.channelId === 'taste' && input.cachedRecommended.length < 3) {
    return []
  }

  const defaultLimit = input.channelId === 'favorites' ? 12 : 10
  const limit = input.limit ?? defaultLimit
  const recent = (input.recentHistory ?? []).slice(0, 15)

  const withHistoryExclusion = mixCasualBatch({
    channelId: input.channelId,
    primarySongs: input.cachedRecommended,
    likedSongs: input.likedSongs,
    excludeSongs: recent,
    excludeKeys: input.excludeKeys,
    limit,
    random: input.random,
  })

  if (withHistoryExclusion.length >= 4 || recent.length === 0) {
    return withHistoryExclusion
  }

  return mixCasualBatch({
    channelId: input.channelId,
    primarySongs: input.cachedRecommended,
    likedSongs: input.likedSongs,
    excludeKeys: input.excludeKeys,
    limit,
    random: input.random,
  })
}
