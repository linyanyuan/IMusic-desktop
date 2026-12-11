/**
 * 统一三源聚合搜索：合并默认源（GDStudio / Meting / B站）、ChKSz 网易云与 ChKSz QQ音乐。
 *
 * 设计要点：
 * 1. 同曲优选：同平台精确身份（chksz:163 ↔ gdstudio:netease，chksz:qq ↔ meting:tencent）
 *    以及归一化「标题 | 歌手 | 版本类型」一致时去重，优先保留直链稳定性更高的来源
 *    （ChKSz > GDStudio > Meting > B站）；若高优条目缺少封面且重复条目有封面，顺带补齐封面。
 * 2. 多源均衡：ChKSz 网易云与 QQ 音乐轮询交错，再按查询相关性稳定排序，
 *    既让精确命中的歌排在最前，又避免单一平台占满首屏淹没另一平台的独家曲。
 * 3. 纯函数实现，零平台/上游类依赖，便于单测验证所有去重、补封面、排序与回落分支。
 */

import type { RawSong } from './musicProvider'
import { detectVersionKinds } from './lyricMatch'

export interface UnifiedSongBuckets {
  chkszNetease?: readonly RawSong[]
  chkszQq?: readonly RawSong[]
  neteaseCloud?: readonly RawSong[]
  gdStudio?: readonly RawSong[]
  metadata?: readonly RawSong[]
  playback?: readonly RawSong[]
}

export interface UnifiedAllBuckets extends UnifiedSongBuckets {
  extraPlaylists?: readonly RawSong[]
  /** 仅用于给无头像的歌手条目按归一化名称补齐高清头像（不作为独立可点歌手注入） */
  artistCovers?: readonly RawSong[]
}

interface CandidateEntry {
  item: RawSong
  tier: number
  order: number
}

const CHKSZ_NETEASE_PREFIX = 'chksz:163:'
const CHKSZ_QQ_PREFIX = 'chksz:qq:'
const GDSTUDIO_PREFIX = 'gdstudio:'
const METING_TENCENT_PREFIX = 'meting:tencent:'

function isSongEntry(item: RawSong): boolean {
  const type = item['resultType']?.toString().trim() ?? ''
  return type === '' || type === 'song'
}

function isArtistEntry(item: RawSong): boolean {
  return item['resultType']?.toString().trim() === 'artist'
}

function isPlaylistEntry(item: RawSong): boolean {
  return item['resultType']?.toString().trim() === 'playlist'
}

function usableCoverUrl(item: RawSong): string {
  const raw = (item['coverUrl']?.toString().trim() ?? '').replace(/\{size\}/gi, '400')
  if (raw === '') return ''
  if (raw.startsWith('http://')) return `https://${raw.slice('http://'.length)}`
  if (raw.startsWith('https://')) return raw
  return ''
}

/** 标题/查询词判重归一化：去括号说明、去标点空白、小写。 */
export function normalizeSearchDedupeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/【[^】]*】/g, '')
    .replace(/[\s\-_·・.,，。!！?？'"“”‘’/\\|]+/g, '')
    .trim()
}

/** 歌手名归一化拆分：按多分隔符拆段、去括号标点并去重，供去重与精确匹配共用。 */
export function normalizeArtistTokens(artist: string): string[] {
  const parts = artist
    .split(/[/、,&，]+/)
    .map((segment) => normalizeSearchDedupeText(segment))
    .filter((segment) => segment !== '')
  return [...new Set(parts)]
}

/** 歌手名归一化：拆分多歌手、逐段清洗并排序，避免分隔符或顺序不同导致漏去重。 */
export function normalizeArtistDedupeKey(artist: string): string {
  const parts = normalizeArtistTokens(artist)
  if (parts.length === 0) return ''
  parts.sort()
  return parts.join(',')
}

/** 跨目录同平台精确歌曲身份：同一首网易云/QQ 歌不论走哪条搜索源都映射到同一把键。 */
export function platformIdentityKey(item: RawSong): string {
  const id = item['id']?.toString().trim() ?? ''
  if (id === '') return ''

  if (id.startsWith(CHKSZ_NETEASE_PREFIX)) {
    const neteaseId = id.slice(CHKSZ_NETEASE_PREFIX.length)
    if (neteaseId !== '') return `platform:netease:${neteaseId}`
  }

  if (id.startsWith(GDSTUDIO_PREFIX)) {
    const rest = id.slice(GDSTUDIO_PREFIX.length)
    const sep = rest.indexOf(':')
    if (sep > 0 && sep < rest.length - 1) {
      const source = rest.slice(0, sep)
      const mediaId = rest.slice(sep + 1)
      if (source === 'netease' && mediaId !== '') {
        return `platform:netease:${mediaId}`
      }
    }
  }

  if (id.startsWith(CHKSZ_QQ_PREFIX)) {
    const qqMid = id.slice(CHKSZ_QQ_PREFIX.length)
    if (qqMid !== '') return `platform:qq:${qqMid}`
  }

  if (id.startsWith(METING_TENCENT_PREFIX)) {
    const metingMid = id.slice(METING_TENCENT_PREFIX.length).trim()
    if (metingMid !== '') return `platform:qq:${metingMid}`
  }

  return ''
}

/** 生成某首歌曲的所有去重键（保留版本词差异，避免把 Live/翻唱/伴奏误合并到原唱）。 */
function songDedupeKeys(item: RawSong): string[] {
  const keys: string[] = []
  const id = item['id']?.toString().trim() ?? ''
  if (id !== '') keys.push(`id:${id}`)

  const platformKey = platformIdentityKey(item)
  if (platformKey !== '') keys.push(platformKey)

  const rawTitle = item['title']?.toString() ?? ''
  const title = normalizeSearchDedupeText(rawTitle)
  if (title !== '') {
    const artist = normalizeArtistDedupeKey(item['artist']?.toString() ?? '')
    const versions = [...detectVersionKinds(rawTitle)].sort().join(',')
    keys.push(`ta:${title}|${artist}|${versions}`)
  }
  return keys
}

function interleaveTwo(
  first: readonly RawSong[],
  second: readonly RawSong[],
): RawSong[] {
  const out: RawSong[] = []
  const max = Math.max(first.length, second.length)
  for (let i = 0; i < max; i += 1) {
    if (i < first.length) out.push(first[i] as RawSong)
    if (i < second.length) out.push(second[i] as RawSong)
  }
  return out
}

const SUBSTITUTE_VERSION_KINDS = new Set([
  'cover',
  'instrumental',
  'dj',
  'remix',
  'adapted',
  'douyin',
  'piano',
  'female-vocal',
])

const SUBSTITUTE_TITLE_PATTERN =
  /(?:原唱|翻唱|伴奏|纯音乐|试听|铃声|吉他版|钢琴版|童声版|女生版|男生版|烟嗓版|dj版|cover|instrumental|karaoke)/i

/** 标题是否属于翻唱/伴奏/衍生版（避免网易云无版权翻唱借去括号后的歌名压过腾讯原唱）。 */
export function isSubstituteSongTitle(rawTitle: string): boolean {
  if (SUBSTITUTE_TITLE_PATTERN.test(rawTitle)) return true
  const kinds = detectVersionKinds(rawTitle)
  return kinds.some((kind) => SUBSTITUTE_VERSION_KINDS.has(kind))
}

/** 相关性打分：让精确命中歌名或「歌手+歌名」组合的原唱排在最前，非原唱翻唱适度降权。 */
function songRelevanceScore(item: RawSong, query: string, queryIsSubstitute: boolean): number {
  const trimmed = query.trim()
  if (trimmed === '') return 0

  const normQuery = normalizeSearchDedupeText(trimmed)
  const rawTitle = item['title']?.toString() ?? ''
  const normTitle = normalizeSearchDedupeText(rawTitle)
  const normArtist = normalizeSearchDedupeText(item['artist']?.toString() ?? '')
  if (normQuery === '') return 0

  const tokens = trimmed
    .split(/\s+/)
    .map((token) => normalizeSearchDedupeText(token))
    .filter((token) => token !== '')

  let score = 0
  if (normTitle === normQuery) {
    score = 100
  } else if (tokens.length >= 2) {
    const allMatched = tokens.every((token) => normTitle.includes(token) || normArtist.includes(token))
    const hitsTitle = tokens.some((token) => normTitle.includes(token))
    const hitsArtist = tokens.some((token) => normArtist.includes(token))
    if (allMatched && hitsTitle && hitsArtist) score = 90
    else if (allMatched) score = 75
  }
  if (score === 0) {
    if (normTitle.startsWith(normQuery)) score = 70
    else if (normArtist === normQuery) score = 60
    else if (normTitle.includes(normQuery)) score = 45
    else if (normArtist.includes(normQuery)) score = 30
  }

  // 仅当用户未主动搜索翻唱/伴奏/衍生版时，对翻唱/原唱标注等替代版本做轻度降权
  if (score > 0 && isSubstituteSongTitle(rawTitle) && !queryIsSubstitute) {
    score = Math.max(0, score - 25)
  }
  return score
}

/**
 * 合并多源歌曲：
 * - 若有按需兜底的 ChKSz 网易云/QQ，轮询交错作为第一梯队；
 * - 核心双快源（Meting 腾讯/酷狗 + 网易云 cloudsearch/pc）轮询交错，避免单源霸屏；
 * - GDStudio 作为兼容梯队；
 * - B 站歌曲仅在正式曲库全空时兜底，避免无关视频淹没正式音轨。
 */
export function mergeUnifiedSearchSongs(
  query: string,
  buckets: UnifiedSongBuckets,
): RawSong[] {
  const chkszNetease = (buckets.chkszNetease ?? []).filter(isSongEntry)
  const chkszQq = (buckets.chkszQq ?? []).filter(isSongEntry)
  const neteaseCloud = (buckets.neteaseCloud ?? []).filter(isSongEntry)
  const gdStudio = (buckets.gdStudio ?? []).filter(isSongEntry)
  const metadata = (buckets.metadata ?? []).filter(isSongEntry)
  const playback = (buckets.playback ?? []).filter(isSongEntry)

  const tier0 = interleaveTwo(chkszNetease, chkszQq)
  const hasOfficial =
    tier0.length > 0 || neteaseCloud.length > 0 || gdStudio.length > 0 || metadata.length > 0

  const staged: CandidateEntry[] = []
  let order = 0
  const pushTier = (items: readonly RawSong[], tier: number) => {
    for (const item of items) {
      const id = item['id']?.toString().trim() ?? ''
      if (id === '') continue
      staged.push({ item, tier, order: order++ })
    }
  }

  pushTier(tier0, 0)
  if (neteaseCloud.length > 0) {
    pushTier(interleaveTwo(metadata, neteaseCloud), 1)
    pushTier(gdStudio, 2)
  } else {
    pushTier(gdStudio, 1)
    pushTier(metadata, 2)
  }
  if (!hasOfficial) pushTier(playback, 3)

  const deduped: CandidateEntry[] = []
  const byKey = new Map<string, number>()

  for (const entry of staged) {
    const keys = songDedupeKeys(entry.item)
    let existingIndex: number | undefined
    for (const key of keys) {
      const found = byKey.get(key)
      if (found != null) {
        existingIndex = found
        break
      }
    }

    if (existingIndex != null) {
      // 同曲去重：若高优保留项缺封面或网易云付费标记，从重复项补齐（不改动 id 与播放身份）
      const winner = deduped[existingIndex]
      if (winner != null) {
        const patch: Partial<RawSong> = {}
        if (usableCoverUrl(winner.item) === '') {
          const donorCover = usableCoverUrl(entry.item)
          if (donorCover !== '') patch['coverUrl'] = donorCover
        }
        if (
          winner.item['neteaseFee'] == null &&
          typeof entry.item['neteaseFee'] === 'number' &&
          platformIdentityKey(winner.item) !== '' &&
          platformIdentityKey(winner.item) === platformIdentityKey(entry.item)
        ) {
          patch['neteaseFee'] = entry.item['neteaseFee']
        }
        if (Object.keys(patch).length > 0) {
          winner.item = { ...winner.item, ...patch }
        }
      }
      for (const key of keys) {
        if (!byKey.has(key)) byKey.set(key, existingIndex)
      }
      continue
    }

    const index = deduped.length
    deduped.push({ ...entry, item: { ...entry.item } })
    for (const key of keys) byKey.set(key, index)
  }

  // 预先为每条候选只算一次相关性分（查询词本身是否含版本词也只算一次），避免 sort 比较器内 O(n log n) 次重复正则清洗
  const queryIsSubstitute = isSubstituteSongTitle(query.trim())
  const scored = deduped.map((entry) => ({
    entry,
    score: songRelevanceScore(entry.item, query, queryIsSubstitute),
  }))

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    if (a.entry.tier !== b.entry.tier) return a.entry.tier - b.entry.tier
    return a.entry.order - b.entry.order
  })

  return scored.map(({ entry }) => entry.item)
}

/** 合并「全部」范围：歌手 → 三源聚合歌曲 → 歌单（去重，并为缺封面歌手补齐头像）。 */
export function mergeUnifiedAllResults(
  query: string,
  buckets: UnifiedAllBuckets,
): RawSong[] {
  const songs = mergeUnifiedSearchSongs(query, buckets)

  // 构建歌手头像查表：优先网易云公开歌手高清头像，其次用本次搜索到的同歌手歌曲封面兜底
  const artistCoverByNorm = new Map<string, string>()
  for (const donor of buckets.artistCovers ?? []) {
    const cover = usableCoverUrl(donor)
    if (cover === '') continue
    const norm = normalizeSearchDedupeText(
      donor['title']?.toString() || donor['artist']?.toString() || '',
    )
    if (norm !== '' && !artistCoverByNorm.has(norm)) {
      artistCoverByNorm.set(norm, cover)
    }
  }
  const songCoverByArtistNorm = new Map<string, string>()
  for (const song of songs) {
    const cover = usableCoverUrl(song)
    if (cover === '') continue
    const rawArtist = song['artist']?.toString() ?? ''
    for (const part of rawArtist.split(/[/、,&，]+/)) {
      const norm = normalizeSearchDedupeText(part)
      if (norm !== '' && !songCoverByArtistNorm.has(norm)) {
        songCoverByArtistNorm.set(norm, cover)
      }
    }
  }

  const artists: RawSong[] = []
  const seenArtistIds = new Set<string>()
  const seenArtistNames = new Set<string>()
  for (const item of buckets.metadata ?? []) {
    if (!isArtistEntry(item)) continue
    const id = item['id']?.toString().trim() ?? ''
    if (id === '' || seenArtistIds.has(id)) continue
    const normName = normalizeSearchDedupeText(item['title']?.toString() ?? '')
    if (normName !== '' && seenArtistNames.has(normName)) continue
    seenArtistIds.add(id)
    if (normName !== '') seenArtistNames.add(normName)

    const ownCover = usableCoverUrl(item)
    const resolvedCover =
      ownCover !== ''
        ? ownCover
        : (normName !== ''
            ? (artistCoverByNorm.get(normName) ?? songCoverByArtistNorm.get(normName) ?? '')
            : '')
    artists.push(
      resolvedCover !== '' && resolvedCover !== item['coverUrl']
        ? { ...item, coverUrl: resolvedCover }
        : item,
    )
  }

  const playlists: RawSong[] = []
  const seenPlaylistIds = new Set<string>()
  const addPlaylist = (item: RawSong) => {
    if (!isPlaylistEntry(item)) return
    const id = item['id']?.toString().trim() ?? ''
    if (id === '' || seenPlaylistIds.has(id)) return
    seenPlaylistIds.add(id)
    playlists.push(item)
  }
  for (const item of buckets.metadata ?? []) addPlaylist(item)
  for (const item of buckets.playback ?? []) addPlaylist(item)
  for (const item of buckets.extraPlaylists ?? []) addPlaylist(item)

  return [...artists, ...songs, ...playlists]
}
