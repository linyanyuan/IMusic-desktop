/**
 * 随心听（Casual Listen）纯算法混排核心 —— 零 React / DOM 依赖，便于单测。
 *
 * 约定：
 * - v1 不包含「不喜欢 / 不感兴趣」过滤；
 * - 默认频道 `taste`（私人漫游）100% 严格按用户已选口味对应的网易云分类单曲推送（不混入红心熟歌），
 *   仅在用户尚未选口味时回退到按时段推荐分类；
 * - 频道 `favorites`（红心熟歌）按 55% 红心收藏 + 45% 基于红心歌曲推导出的同口味延伸新歌混播；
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
    description: '只按你选择的口味实时推送 · 无限续播',
    categories: [],
  },
  {
    id: 'favorites',
    label: '红心熟歌',
    shortLabel: '红心',
    description: '红心收藏与按红心口味发现的新歌混播',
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

function displayPrimaryArtistOf(song: RawSong): string {
  const raw = asText(song['artist']).trim()
  if (raw === '') return ''
  const first = raw.split(/[/、,]/)[0] ?? ''
  return first.trim()
}

function primaryArtistOf(song: RawSong): string {
  return displayPrimaryArtistOf(song).toLowerCase()
}

const IGNORED_SEED_ARTISTS = new Set([
  '未知艺人',
  '未知歌手',
  'unknown',
  'various artists',
  '群星',
  'va',
])

export interface FavoriteTasteSeeds {
  /** 按出现频次排序的红心高频主唱歌手 */
  artists: string[]
  /** 供关联歌单/相似风格扩展检索的查询种子（高频歌手 + 代表曲目） */
  queries: string[]
  /** 红心曲库变化签名（新增/取消红心时用于重置 favorites 频道游标） */
  signature: string
}

/**
 * 从红心收藏曲库提取「红心口味画像」种子（纯函数，无网络依赖）：
 * 1. 按出现频次统计高频主唱歌手；
 * 2. 结合不同歌手的代表红心曲目生成协同检索种子，避免推荐结果局限于单一歌手；
 * 3. 输出轻量签名供控制器检测红心变化并重置游标。
 */
export function extractFavoriteTasteSeeds(
  likedSongs: readonly RawSong[],
  maxSeeds = 6,
): FavoriteTasteSeeds {
  const safeMax = Math.max(1, Math.floor(maxSeeds))
  const artistCounts = new Map<string, { display: string; count: number; sampleTitle: string }>()
  const songIds: string[] = []

  for (const song of likedSongs) {
    if (!isPlayableRawSong(song)) continue
    const id = asText(song['id']).trim()
    if (id !== '') songIds.push(id)

    const display = displayPrimaryArtistOf(song)
    const normalized = display.toLowerCase()
    if (normalized === '' || normalized.length < 2 || IGNORED_SEED_ARTISTS.has(normalized)) {
      continue
    }
    const title = asText(song['title']).trim()
    const existing = artistCounts.get(normalized)
    if (existing == null) {
      artistCounts.set(normalized, { display, count: 1, sampleTitle: title })
    } else {
      existing.count += 1
      if (existing.sampleTitle === '' && title !== '') existing.sampleTitle = title
    }
  }

  const ranked = [...artistCounts.values()].sort((a, b) => b.count - a.count)
  const artists = ranked.slice(0, safeMax).map((item) => item.display)

  const queries: string[] = []
  const seenQuery = new Set<string>()
  const pushQuery = (q: string) => {
    const trimmed = q.trim()
    const key = trimmed.toLowerCase()
    if (trimmed === '' || seenQuery.has(key) || queries.length >= safeMax) return
    seenQuery.add(key)
    queries.push(trimmed)
  }

  // 先放高频歌手名（更容易搜到该风格/同圈层的精选歌单）
  for (const item of ranked) {
    pushQuery(item.display)
  }
  // 歌手数较少时，再补「代表曲名 歌手」种子提升发现多样性
  for (const item of ranked) {
    if (item.sampleTitle !== '') {
      pushQuery(`${item.sampleTitle} ${item.display}`)
    }
  }
  // 极端情况（所有红心都是「未知艺人」）退化用歌名作为种子
  if (queries.length === 0) {
    for (const song of likedSongs) {
      if (!isPlayableRawSong(song)) continue
      pushQuery(asText(song['title']))
    }
  }

  const firstId = songIds[0] ?? ''
  const lastId = songIds[songIds.length - 1] ?? ''
  const signature = `${songIds.length}:${firstId}:${lastId}:${artists.slice(0, 4).join(',')}`
  return { artists, queries, signature }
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
    // 私人漫游：100% 严格只推送用户所选口味分类的单曲，不混入红心熟歌
    selected = takeUnique(primaryPool, limit, usedKeys)
  } else if (input.channelId === 'favorites') {
    // 红心熟歌：55% 红心收藏 + 45% 基于红心口味发现的延伸新歌
    const desiredLiked = Math.min(limit, Math.max(1, Math.round(limit * 0.55)))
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

  // 红心熟歌：若用户还没有红心收藏，不拿首页缓存冒充红心秒播，直接走网络拉取并给空红心提示
  if (input.channelId === 'favorites' && input.likedSongs.length < 3) {
    return []
  }

  // 红心熟歌首包只用 6 首红心即时秒播，紧接着后台追加的 55/45 红心口味新歌很快就能听到
  const defaultLimit = input.channelId === 'favorites' ? 6 : 10
  const limit = input.limit ?? defaultLimit
  const recent = (input.recentHistory ?? []).slice(0, 15)

  const seedPrimary = input.channelId === 'favorites' ? [] : input.cachedRecommended
  const seedLiked = input.channelId === 'taste' ? [] : input.likedSongs

  const withHistoryExclusion = mixCasualBatch({
    channelId: input.channelId,
    primarySongs: seedPrimary,
    likedSongs: seedLiked,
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
    primarySongs: seedPrimary,
    likedSongs: seedLiked,
    excludeKeys: input.excludeKeys,
    limit,
    random: input.random,
  })
}
