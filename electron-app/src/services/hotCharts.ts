/**
 * 热门歌手与官方热歌榜单服务（QQ 音乐 + 网易云双源互补与智能去重聚合）。
 *
 * 设计要点：
 * - 热门歌手主源采用 QQ 音乐 `Music.SingerListServer / get_singer_list`（覆盖周杰伦等全网主流艺人，
 *   支持地区 / 性别组合 / 首字母三维筛选与分页），失败自动回退网易云 `/api/toplist/artist`。
 * - 歌手热门歌曲走 QQ `musichall.song_list_server / GetSingerSongList`（映射 `meting:tencent:<mid>`），
 *   兜底走网易云 `/api/v1/artist/<id>`（映射 `gdstudio:netease:<id>`），直接复用现有歌手详情页与播放链。
 * - 热门歌曲榜单采用 QQ 官方榜 + 网易云官方榜并行拉取后交错去重聚合：同曲若网易云免费（fee=0/8）
 *   优先取网易云版本省 ChKSz 额度，网易云 VIP 或缺版权曲保留 QQ 版本以补齐版权。
 */

import type { RawSong } from './musicProvider'
import { detectVersionKinds } from './lyricMatch'
import { NeteasePublicClient, normalizeNeteaseCover } from './netease'
import { normalizeArtistDedupeKey, normalizeSearchDedupeText } from './unifiedSearch'

export const QQ_ARTIST_PREFIX = 'qq-artist:'
export const NETEASE_ARTIST_PREFIX = 'netease-artist:'
export const QQ_TOPLIST_PREFIX = 'qq-toplist:'
export const HOT_CHART_PLAYLIST_PREFIX = 'hot-chart:'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_CACHE_TTL_MS = 20 * 60 * 1000
const MAX_CACHE_ENTRIES = 64
const QQ_SINGER_PAGE_SIZE = 80

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'

export type HotArtistArea = 'all' | 'mainland' | 'hk_tw' | 'western' | 'japan' | 'korea'

export interface HotArtistAreaEntry {
  key: HotArtistArea
  label: string
  qqArea: number
  neteaseType: number
}

export const HOT_ARTIST_AREAS: readonly HotArtistAreaEntry[] = [
  { key: 'all', label: '全部', qqArea: -100, neteaseType: 1 },
  { key: 'mainland', label: '内地', qqArea: 200, neteaseType: 1 },
  { key: 'hk_tw', label: '港台', qqArea: 2, neteaseType: 1 },
  { key: 'western', label: '欧美', qqArea: 5, neteaseType: 2 },
  { key: 'japan', label: '日本', qqArea: 4, neteaseType: 4 },
  { key: 'korea', label: '韩国', qqArea: 3, neteaseType: 3 },
]

export type HotArtistSex = 'all' | 'male' | 'female' | 'group'

export interface HotArtistSexEntry {
  key: HotArtistSex
  label: string
  qqSex: number
}

export const HOT_ARTIST_SEXES: readonly HotArtistSexEntry[] = [
  { key: 'all', label: '全部', qqSex: -100 },
  { key: 'male', label: '男歌手', qqSex: 0 },
  { key: 'female', label: '女歌手', qqSex: 1 },
  { key: 'group', label: '乐队组合', qqSex: 2 },
]

export type HotArtistInitial =
  | 'hot'
  | 'A'
  | 'B'
  | 'C'
  | 'D'
  | 'E'
  | 'F'
  | 'G'
  | 'H'
  | 'I'
  | 'J'
  | 'K'
  | 'L'
  | 'M'
  | 'N'
  | 'O'
  | 'P'
  | 'Q'
  | 'R'
  | 'S'
  | 'T'
  | 'U'
  | 'V'
  | 'W'
  | 'X'
  | 'Y'
  | 'Z'
  | '#'

export interface HotArtistInitialEntry {
  key: HotArtistInitial
  label: string
  qqIndex: number
}

const UPPER_LETTERS = [
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'J',
  'K',
  'L',
  'M',
  'N',
  'O',
  'P',
  'Q',
  'R',
  'S',
  'T',
  'U',
  'V',
  'W',
  'X',
  'Y',
  'Z',
] as const

export const HOT_ARTIST_INITIALS: readonly HotArtistInitialEntry[] = [
  { key: 'hot', label: '热门', qqIndex: -100 },
  ...UPPER_LETTERS.map((letter, idx) => ({
    key: letter as HotArtistInitial,
    label: letter,
    qqIndex: idx + 1,
  })),
  { key: '#', label: '#', qqIndex: 27 },
]

export interface HotArtist {
  /** 统一歌手合集 ID：`qq-artist:<mid>` 或 `netease-artist:<id>`，可直接进入歌手详情页 */
  id: string
  name: string
  avatarUrl: string
  source: 'qq' | 'netease'
  rank: number
  area: HotArtistArea
}

export interface HotArtistsPage {
  items: HotArtist[]
  total: number
  page: number
  hasMore: boolean
  source: 'qq' | 'netease'
  filtersApplied: {
    sex: boolean
    initial: boolean
  }
}

export type HotChartKey = 'hot' | 'soar' | 'new' | 'original'

export interface HotChartMeta {
  key: HotChartKey
  title: string
  shortTitle: string
  subtitle: string
  qqTopId: number
  neteasePlaylistId: string
  /** 卡片视觉强调色（纯色 / 渐变锚点） */
  accent: string
  accentEnd: string
}

export const HOT_CHARTS: readonly HotChartMeta[] = [
  {
    key: 'hot',
    title: '热歌榜',
    shortTitle: '热歌',
    subtitle: '全网实时流行金曲',
    qqTopId: 26,
    neteasePlaylistId: '3778678',
    accent: '#FA233B',
    accentEnd: '#FF5E62',
  },
  {
    key: 'soar',
    title: '飙升榜',
    shortTitle: '飙升',
    subtitle: '今日热度飙升最快',
    qqTopId: 62,
    neteasePlaylistId: '19723756',
    accent: '#FF6B2C',
    accentEnd: '#FF9A44',
  },
  {
    key: 'new',
    title: '新歌榜',
    shortTitle: '新歌',
    subtitle: '近期首发人气新曲',
    qqTopId: 27,
    neteasePlaylistId: '3779629',
    accent: '#0A84FF',
    accentEnd: '#5AC8FA',
  },
  {
    key: 'original',
    title: '原创榜',
    shortTitle: '原创',
    subtitle: '独立原创热门佳作',
    qqTopId: 4,
    neteasePlaylistId: '2884035',
    accent: '#AF52DE',
    accentEnd: '#FF2D55',
  },
]

export interface HotChartResult {
  key: HotChartKey
  title: string
  subtitle: string
  songs: RawSong[]
  updatedAt?: string
}

export type NewSongArea = 'all' | 'chinese' | 'western' | 'japan' | 'korea'

export interface NewSongAreaEntry {
  key: NewSongArea
  label: string
  qqType: number
  neteaseAreaId: number
}

export const NEW_SONG_AREAS: readonly NewSongAreaEntry[] = [
  { key: 'all', label: '全部', qqType: 5, neteaseAreaId: 0 },
  { key: 'chinese', label: '华语', qqType: 1, neteaseAreaId: 7 },
  { key: 'western', label: '欧美', qqType: 2, neteaseAreaId: 96 },
  { key: 'japan', label: '日本', qqType: 3, neteaseAreaId: 8 },
  { key: 'korea', label: '韩国', qqType: 4, neteaseAreaId: 16 },
]

export interface NewSongsResult {
  area: NewSongArea
  songs: RawSong[]
}

export type ExtraToplistCategory = 'featured' | 'genre' | 'global'

export const EXTRA_TOPLIST_GROUPS: ReadonlyArray<{ key: ExtraToplistCategory; label: string }> = [
  { key: 'featured', label: '精选特色榜' },
  { key: 'genre', label: '曲风榜' },
  { key: 'global', label: '全球与地区榜' },
]

export interface ExtraToplistEntry {
  /** 可直接进 PlaylistDetailView / usePlayPlaylist 的合集 ID：'qq-toplist:<topId>' 或 'netease-playlist:<id>' */
  id: string
  title: string
  coverUrl: string
  source: 'qq' | 'netease'
  groupName: string
  category: ExtraToplistCategory
  updateFrequency: string
  previewTracks: Array<{ title: string; artist: string }>
}

export interface SearchHotkey {
  query: string
  title: string
  description: string
  score: number
}

export interface HotArtistsQueryOptions {
  area?: HotArtistArea
  sex?: HotArtistSex
  initial?: HotArtistInitial
  page?: number
  limit?: number
  fresh?: boolean
}

export interface HotChartQueryOptions {
  limit?: number
  fresh?: boolean
}

export interface HotChartsClientOptions {
  netease?: NeteasePublicClient
  fetchFn?: typeof fetch
  timeoutMs?: number
  cacheTtlMs?: number
}

// ---------- 辅助函数 ----------

export function isQqArtistId(id: string): boolean {
  return id.startsWith(QQ_ARTIST_PREFIX) && id.length > QQ_ARTIST_PREFIX.length
}

export function isNeteaseArtistId(id: string): boolean {
  return id.startsWith(NETEASE_ARTIST_PREFIX) && id.length > NETEASE_ARTIST_PREFIX.length
}

export function isHotArtistCollectionId(id: string): boolean {
  return isQqArtistId(id) || isNeteaseArtistId(id)
}

export function buildHotChartPlaylistId(key: HotChartKey): string {
  return `${HOT_CHART_PLAYLIST_PREFIX}${key}`
}

export function isHotChartPlaylistId(id: string): boolean {
  if (!id.startsWith(HOT_CHART_PLAYLIST_PREFIX)) return false
  const raw = id.slice(HOT_CHART_PLAYLIST_PREFIX.length).trim()
  return HOT_CHARTS.some((item) => item.key === raw)
}

const PRESET_NETEASE_TOPLIST_RAW_IDS: readonly string[] = [
  ...HOT_CHARTS.map((item) => item.neteasePlaylistId),
  // 特色 / 曲风榜
  '991319590', // 云音乐说唱榜
  '71384707', // 云音乐古典榜
  '1978921795', // 云音乐电音榜
  '71385702', // 云音乐ACG榜
  '5059633707', // 云音乐摇滚榜
  '5059661515', // 云音乐民谣榜
  '5059642708', // 云音乐国电榜
  '5338990334', // 云音乐古风榜
  '6723173524', // 网络热歌榜
  '6688069460', // 听歌识曲榜
  '21845217', // KTV唛榜
  '2250011882', // 抖音排行榜
  '2617766278', // 新声榜
  '3001835560', // 云音乐ACG音乐榜
  '7785066739', // 云音乐ACG动画榜
  '7785091694', // 云音乐ACG游戏榜
  '7785123708', // 云音乐ACG VOCALOID榜
  // 全球 / 地区榜
  '2809513713', // 云音乐欧美热歌榜
  '2809577409', // 云音乐欧美新歌榜
  '745956260', // 云音乐韩语榜
  '5059644681', // 云音乐日语榜
  '60198', // 美国Billboard榜
  '180106', // UK排行榜周榜
  '60131', // 日本Oricon榜
  '11641012', // iTunes榜
  '3812895', // Beatport全球电子舞曲榜
  '27135204', // 法国 NRJ Vos Hits 周榜
  '120001', // Hit FM Top榜
]

const knownNeteaseToplistIds = new Set<string>(
  PRESET_NETEASE_TOPLIST_RAW_IDS.map((rawId) => NeteasePublicClient.buildPlaylistId(rawId)),
)

export function isToplistCollectionId(id: string): boolean {
  const trimmed = id.trim()
  return (
    isHotChartPlaylistId(trimmed) ||
    isQqToplistId(trimmed) ||
    knownNeteaseToplistIds.has(trimmed)
  )
}

export function isQqToplistId(id: string): boolean {
  if (!id.startsWith(QQ_TOPLIST_PREFIX)) return false
  const raw = id.slice(QQ_TOPLIST_PREFIX.length).trim()
  return /^\d+$/.test(raw) && Number(raw) > 0
}

const CORE_QQ_TOPLIST_IDS = new Set<number>(HOT_CHARTS.map((item) => item.qqTopId))
const CORE_NETEASE_TOPLIST_IDS = new Set<string>(HOT_CHARTS.map((item) => item.neteasePlaylistId))
const MAX_EXTRA_TOPLISTS_PER_CATEGORY = 12
const MAX_EXTRA_TOPLISTS = 36

/** 过滤推广联名 / VIP 专属 / 非音乐播客类水榜，保持榜单目录纯净 */
export function isPromoToplistTitle(title: string): boolean {
  return /(vip|蛋仔|王者荣耀|和平精英|听书|有声|播客|相声|儿童|宝宝|儿歌|数字专辑|畅销|赏音|广告|推广)/i.test(
    title,
  )
}

export function classifyToplistCategory(
  title: string,
  rawGroupName = '',
): ExtraToplistCategory {
  if (
    /(acg|动漫|二次元|摇滚|民谣|古典|国风|古风|电音|电子|说唱|嘻哈|rap|dj|爵士|jazz|r&b|蓝调|轻音乐|纯音乐|金属|朋克|器乐)/i.test(
      title,
    )
  ) {
    return 'genre'
  }
  if (
    /(billboard|uk|oricon|itunes|beatport|melon|全球|欧美|美国|英国|法国|德国|日本|日语|韩国|韩语|港台|香港|台湾|粤语|俄语|泰语|西方|地区)/i.test(
      title,
    ) ||
    /(地区|全球)/i.test(rawGroupName)
  ) {
    return 'global'
  }
  return 'featured'
}

function normalizeToplistTitle(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/^(网易云音乐|网易云|云音乐|qq音乐|qq)\s*/i, '')
    .replace(/[\s·・\-—_()（）【】]+/g, '')
}

function inferNeteaseToplistGroup(title: string): string {
  const cat = classifyToplistCategory(title)
  if (cat === 'genre') return '曲风榜'
  if (cat === 'global') return '全球榜'
  return '精选特色榜'
}

export function hotChartMetaByKey(key: string): HotChartMeta {
  return HOT_CHARTS.find((item) => item.key === key) ?? HOT_CHARTS[0]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function asString(value: unknown): string {
  return value == null ? '' : String(value)
}

function asInt(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.floor(value) : 0
  const parsed = Number.parseInt(asString(value).trim(), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

function upgradeHttps(url: string): string {
  const trimmed = url.trim()
  if (trimmed === '') return ''
  if (trimmed.startsWith('//')) return `https:${trimmed}`
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice('http://'.length)}`
  return trimmed
}

function qqArtistAvatarUrl(singerMid: string): string {
  const mid = singerMid.trim()
  if (mid === '') return ''
  return `https://y.gtimg.cn/music/photo_new/T001R300x300M000${mid}.jpg`
}

function qqAlbumCoverUrl(rawAlbumMid: string): string {
  const clean = rawAlbumMid.trim().replace(/_\d+$/, '')
  if (clean === '') return ''
  return `https://y.gtimg.cn/music/photo_new/T002R300x300M000${clean}.jpg`
}

function mapQqRawSong(raw: Record<string, unknown>): RawSong | null {
  const info = isRecord(raw['songInfo']) ? raw['songInfo'] : raw
  const mid = (asString(info['mid']) || asString(info['songmid'])).trim()
  const title = (
    asString(info['title']) ||
    asString(info['name']) ||
    asString(info['songname'])
  ).trim()
  if (mid === '' || title === '') return null

  const singerField = info['singer']
  const artist = Array.isArray(singerField)
    ? singerField
        .map((entry) => (isRecord(entry) ? asString(entry['name']).trim() : asString(entry).trim()))
        .filter((name) => name !== '')
        .join(' / ')
    : asString(singerField).trim()

  const albumObj = isRecord(info['album']) ? info['album'] : null
  const album = (
    albumObj
      ? asString(albumObj['name']) || asString(albumObj['title'])
      : asString(info['albumname'])
  ).trim()
  const rawAlbumMid = albumObj
    ? asString(albumObj['pmid']) || asString(albumObj['mid'])
    : asString(info['albummid'])
  const coverUrl = qqAlbumCoverUrl(rawAlbumMid)

  const interval = asInt(info['interval'])
  const duration = interval > 0 ? interval * 1000 : 0

  return {
    id: `meting:tencent:${mid}`,
    title,
    artist: artist || '未知艺人',
    album,
    duration,
    ...(coverUrl !== '' ? { coverUrl } : {}),
    source: 'meting-tencent',
    sourceLabel: '腾讯音乐',
    resultType: 'song',
  }
}

function isFreeNeteaseSong(song: RawSong): boolean {
  const id = asString(song['id'])
  if (!id.startsWith('gdstudio:netease:')) return false
  const fee = song['neteaseFee']
  return fee === 0 || fee === 8
}

function trackDedupeKey(song: RawSong): string {
  const rawTitle = asString(song['title'])
  const title = normalizeSearchDedupeText(rawTitle)
  const artist = normalizeArtistDedupeKey(asString(song['artist']))
  if (title === '') return asString(song['id']).trim()
  const versionSig = Array.from(new Set(detectVersionKinds(rawTitle))).sort().join(',')
  return `${title}|${artist}|${versionSig}`
}

/**
 * 双源热门榜单智能去重聚合（纯函数，便于单测）：
 * - 按排行交错合并 QQ 与网易云曲目（`preferNeteaseOrder` 时网易云在前，用于原创榜）；
 * - 命中同曲时：若网易云为免费曲（fee=0/8）优先保留网易云版（GDStudio 直播 0 消耗 ChKSz 额度），
 *   否则保留 QQ 版（兼顾周杰伦等腾讯版权原唱与高成功率直链）；缺失封面时自动互借。
 */
export function mergeHotChartSongs(
  qqSongs: readonly RawSong[],
  neteaseSongs: readonly RawSong[],
  opts?: { limit?: number; preferNeteaseOrder?: boolean },
): RawSong[] {
  const limit = Math.max(1, Math.floor(opts?.limit ?? 100))
  const preferNetease = opts?.preferNeteaseOrder === true
  const primary = preferNetease ? neteaseSongs : qqSongs
  const secondary = preferNetease ? qqSongs : neteaseSongs

  // 交错排队，保持两榜头部热歌排名平衡
  const interleaved: RawSong[] = []
  const maxLen = Math.max(primary.length, secondary.length)
  for (let i = 0; i < maxLen; i += 1) {
    if (i < primary.length) interleaved.push(primary[i])
    if (i < secondary.length) interleaved.push(secondary[i])
  }

  const result: RawSong[] = []
  const seenIds = new Set<string>()
  const indexByKey = new Map<string, number>()

  for (const song of interleaved) {
    const id = asString(song['id']).trim()
    if (id === '' || seenIds.has(id)) continue

    const key = trackDedupeKey(song)
    const existingIndex = indexByKey.get(key)
    if (existingIndex == null) {
      if (result.length >= limit) continue
      seenIds.add(id)
      indexByKey.set(key, result.length)
      result.push(song)
      continue
    }

    // 跨源命中同一首歌：检查是否需要用更优版本替换或互借封面
    const existing = result[existingIndex]
    const existingFree = isFreeNeteaseSong(existing)
    const incomingFree = isFreeNeteaseSong(song)
    const existingIsQq = asString(existing['id']).startsWith('meting:tencent:')
    const incomingIsQq = id.startsWith('meting:tencent:')
    const existingCover = asString(existing['coverUrl']).trim()
    const incomingCover = asString(song['coverUrl']).trim()

    let shouldReplace = false
    if (!existingFree && incomingFree) {
      // 网易云免费版优先（0 消耗 ChKSz 额度）
      shouldReplace = true
    } else if (!existingFree && !existingIsQq && incomingIsQq) {
      // 网易云 VIP 曲优先换成 QQ MID 版
      shouldReplace = true
    }

    if (shouldReplace) {
      seenIds.add(id)
      result[existingIndex] =
        incomingCover === '' && existingCover !== '' ? { ...song, coverUrl: existingCover } : song
    } else if (existingCover === '' && incomingCover !== '') {
      result[existingIndex] = { ...existing, coverUrl: incomingCover }
    }
  }

  return result
}

// ---------- 客户端实现 ----------

interface CacheEntry<T> {
  value: T
  expiresAt: number
}

export class HotChartsClient {
  private readonly netease: NeteasePublicClient
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly cache = new Map<string, CacheEntry<unknown>>()

  constructor(opts: HotChartsClientOptions = {}) {
    this.netease = opts.netease ?? new NeteasePublicClient()
    // 浏览器 / Electron 渲染进程中直接执行 `this.fetchFn(...)` 会把 `this` 绑定到当前实例，
    // 触发 Window.fetch 的 `Illegal invocation`；默认用箭头函数转发全局 fetch 避免此陷阱。
    this.fetchFn = opts.fetchFn ?? ((input, init) => fetch(input, init))
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
  }

  /** 获取热门歌手分页（QQ 主源支持地区/性别/首字母三维筛选 + 网易云歌手榜自动回退） */
  async getHotArtists(opts: HotArtistsQueryOptions = {}): Promise<HotArtistsPage> {
    const area: HotArtistArea = opts.area ?? 'all'
    const sex: HotArtistSex = opts.sex ?? 'all'
    const initial: HotArtistInitial = opts.initial ?? 'hot'
    const page = Math.max(1, Math.floor(opts.page ?? 1))
    const limit = Math.max(1, Math.min(80, Math.floor(opts.limit ?? 30)))
    const cacheKey = `artists:${area}:${sex}:${initial}:${page}:${limit}`

    if (opts.fresh !== true) {
      const cached = this.readCache<HotArtistsPage>(cacheKey)
      if (cached != null) return cached
    }

    const areaMeta = HOT_ARTIST_AREAS.find((entry) => entry.key === area) ?? HOT_ARTIST_AREAS[0]
    const sexMeta = HOT_ARTIST_SEXES.find((entry) => entry.key === sex) ?? HOT_ARTIST_SEXES[0]
    const initialMeta =
      HOT_ARTIST_INITIALS.find((entry) => entry.key === initial) ?? HOT_ARTIST_INITIALS[0]

    // 1) 主源：QQ 音乐歌手广场（全网版权最全，含周杰伦等主流歌手，原生支持三维筛选）
    try {
      const qqPage = await this.fetchQqHotArtists(areaMeta, sexMeta, initialMeta, page, limit)
      if (qqPage.items.length > 0) {
        this.writeCache(cacheKey, qqPage)
        return qqPage
      }
    } catch (err) {
      console.warn('[HotCharts] QQ 热门歌手请求失败，回退网易云歌手榜', err)
    }

    // 2) 兜底：网易云歌手榜（仅支持地区，不支持性别与首字母筛选）
    const neteasePage = await this.fetchNeteaseHotArtists(areaMeta, page, limit)
    if (neteasePage.items.length > 0) {
      this.writeCache(cacheKey, neteasePage)
    }
    return neteasePage
  }

  /** 获取热门歌手的热门单曲（供现有歌手详情页直接消费） */
  async getArtistPlaylist(id: string, limit = 100): Promise<RawSong> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
    const cacheKey = `artist-songs:${id}:${safeLimit}`
    const cached = this.readCache<RawSong>(cacheKey)
    if (cached != null) return cached

    let result: RawSong
    if (isQqArtistId(id)) {
      const mid = id.slice(QQ_ARTIST_PREFIX.length).trim()
      result = await this.fetchQqArtistPlaylist(mid, safeLimit)
    } else if (isNeteaseArtistId(id)) {
      const rawId = id.slice(NETEASE_ARTIST_PREFIX.length).trim()
      result = await this.fetchNeteaseArtistPlaylist(rawId, safeLimit)
    } else {
      throw new Error(`不支持的歌手合集 ID: ${id}`)
    }

    if (Array.isArray(result['songs']) && result['songs'].length > 0) {
      this.writeCache(cacheKey, result)
    }
    return result
  }

  /** 获取官方热门歌曲榜单（QQ + 网易云双源去重聚合） */
  async getHotChartSongs(
    key: HotChartKey = 'hot',
    opts: HotChartQueryOptions = {},
  ): Promise<HotChartResult> {
    const meta = hotChartMetaByKey(key)
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 50)))
    const cacheKey = `chart:${meta.key}:${limit}`

    if (opts.fresh !== true) {
      const cached = this.readCache<HotChartResult>(cacheKey)
      if (cached != null) return cached
    }

    const perSourceLimit = Math.min(100, Math.max(limit, 50))
    const [qqRes, neRes] = await Promise.allSettled([
      this.fetchQqToplist(meta.qqTopId, perSourceLimit),
      this.netease.getPlaylist(
        NeteasePublicClient.buildPlaylistId(meta.neteasePlaylistId),
        perSourceLimit,
      ),
    ])

    if (qqRes.status === 'rejected' && neRes.status === 'rejected') {
      const reason = qqRes.reason ?? neRes.reason
      throw reason instanceof Error ? reason : new Error(String(reason))
    }

    const qqSongs = qqRes.status === 'fulfilled' ? qqRes.value.songs : []
    const updatedAt = qqRes.status === 'fulfilled' ? qqRes.value.updatedAt : undefined
    const neSongs =
      neRes.status === 'fulfilled' && Array.isArray(neRes.value['songs'])
        ? (neRes.value['songs'] as RawSong[])
        : []

    const songs = mergeHotChartSongs(qqSongs, neSongs, {
      limit,
      preferNeteaseOrder: meta.key === 'original',
    })

    const result: HotChartResult = {
      key: meta.key,
      title: meta.title,
      subtitle: meta.subtitle,
      songs,
      ...(updatedAt ? { updatedAt } : {}),
    }

    if (songs.length > 0) {
      this.writeCache(cacheKey, result)
    }
    return result
  }

  /** 将 4 大官方聚合榜包装为标准合集详情（`hot-chart:<key>`），供 PlaylistDetailView / usePlayPlaylist 统一消费 */
  async getHotChartPlaylist(id: string, limit = 100): Promise<RawSong> {
    if (!isHotChartPlaylistId(id)) {
      throw new Error(`不支持的官方聚合榜 ID: ${id}`)
    }
    const key = id.slice(HOT_CHART_PLAYLIST_PREFIX.length).trim() as HotChartKey
    const chart = await this.getHotChartSongs(key, { limit })
    const coverUrl =
      chart.songs.length > 0 ? asString(chart.songs[0]['coverUrl']).trim() : ''
    const subtitle = chart.updatedAt
      ? `${chart.subtitle} · 更新于 ${chart.updatedAt}`
      : chart.subtitle

    return {
      id: buildHotChartPlaylistId(chart.key),
      title: chart.title,
      subtitle,
      artist: subtitle,
      resultType: 'playlist',
      source: 'hot-chart',
      sourceLabel: '双源聚合榜',
      ...(coverUrl !== '' ? { coverUrl } : {}),
      songCount: chart.songs.length,
      songs: chart.songs,
    }
  }

  /** 获取 QQ 官方榜单合集详情（供 PlaylistDetailView / usePlayPlaylist 直接消费） */
  async getToplistPlaylist(id: string, limit = 100): Promise<RawSong> {
    if (!isQqToplistId(id)) {
      throw new Error(`不支持的 QQ 榜单 ID: ${id}`)
    }
    const topId = Number.parseInt(id.slice(QQ_TOPLIST_PREFIX.length).trim(), 10)
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
    const cacheKey = `qq-toplist-detail:${topId}:${safeLimit}`
    const cached = this.readCache<RawSong>(cacheKey)
    if (cached != null) return cached

    const detail = await this.fetchQqToplist(topId, safeLimit)
    const firstSongCover =
      detail.songs.length > 0 ? asString(detail.songs[0]['coverUrl']).trim() : ''
    const coverUrl = detail.coverUrl || firstSongCover

    const result: RawSong = {
      id: `${QQ_TOPLIST_PREFIX}${topId}`,
      title: detail.title || 'QQ 音乐榜单',
      artist: 'QQ 音乐榜单',
      resultType: 'playlist',
      source: 'meting-tencent',
      sourceLabel: '腾讯音乐',
      ...(coverUrl !== '' ? { coverUrl } : {}),
      songCount: detail.songs.length,
      songs: detail.songs,
    }
    if (detail.songs.length > 0) {
      this.writeCache(cacheKey, result)
    }
    return result
  }

  /** 双源新歌速递（QQ newsong + 网易云 new/songs 并行合并去重） */
  async getNewSongs(
    area: NewSongArea = 'all',
    opts: { limit?: number; fresh?: boolean } = {},
  ): Promise<NewSongsResult> {
    const meta = NEW_SONG_AREAS.find((entry) => entry.key === area) ?? NEW_SONG_AREAS[0]
    const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 30)))
    const cacheKey = `newsongs:${meta.key}:${limit}`

    if (opts.fresh !== true) {
      const cached = this.readCache<NewSongsResult>(cacheKey)
      if (cached != null) return cached
    }

    const perSourceLimit = Math.min(100, Math.max(limit, 30))
    const [qqRes, neRes] = await Promise.allSettled([
      this.fetchQqNewSongs(meta.qqType, perSourceLimit),
      this.netease.getNewSongs(meta.neteaseAreaId, perSourceLimit, { fresh: opts.fresh }),
    ])

    if (qqRes.status === 'rejected' && neRes.status === 'rejected') {
      const reason = qqRes.reason ?? neRes.reason
      throw reason instanceof Error ? reason : new Error(String(reason))
    }

    const qqSongs = qqRes.status === 'fulfilled' ? qqRes.value : []
    const neSongs = neRes.status === 'fulfilled' ? neRes.value : []
    const songs = mergeHotChartSongs(qqSongs, neSongs, { limit })

    const result: NewSongsResult = {
      area: meta.key,
      songs,
    }
    if (songs.length > 0) {
      this.writeCache(cacheKey, result)
    }
    return result
  }

  /** 扩展官方/全球榜单列表（排除 4 个核心主榜，QQ + 网易云双源去重聚合） */
  async getExtraToplists(opts: { fresh?: boolean } = {}): Promise<ExtraToplistEntry[]> {
    const cacheKey = 'extra-toplists'
    if (opts.fresh !== true) {
      const cached = this.readCache<ExtraToplistEntry[]>(cacheKey)
      if (cached != null) return cached
    }

    const [qqRes, neRes] = await Promise.allSettled([
      this.fetchQqAllToplists(),
      this.netease.getTopLists({ fresh: opts.fresh }),
    ])

    if (qqRes.status === 'rejected' && neRes.status === 'rejected') {
      const reason = qqRes.reason ?? neRes.reason
      throw reason instanceof Error ? reason : new Error(String(reason))
    }

    const qqEntries = qqRes.status === 'fulfilled' ? qqRes.value : []
    const neRaw = neRes.status === 'fulfilled' ? neRes.value : []
    const neEntries: ExtraToplistEntry[] = []

    for (const row of neRaw) {
      const id = asString(row['id']).trim()
      const rawId = NeteasePublicClient.rawPlaylistId(id)
      if (rawId === '') continue
      knownNeteaseToplistIds.add(id)
      if (CORE_NETEASE_TOPLIST_IDS.has(rawId)) continue
      const title = asString(row['title']).trim()
      if (title === '') continue
      const rawPreview = Array.isArray(row['previewTracks']) ? row['previewTracks'] : []
      const previewTracks: Array<{ title: string; artist: string }> = []
      for (const item of rawPreview) {
        if (!isRecord(item)) continue
        const trackTitle = (asString(item['title']) || asString(item['first'])).trim()
        if (trackTitle === '') continue
        const trackArtist = (asString(item['artist']) || asString(item['second'])).trim()
        previewTracks.push({ title: trackTitle, artist: trackArtist })
      }
      neEntries.push({
        id,
        title,
        coverUrl: upgradeHttps(asString(row['coverUrl'])),
        source: 'netease',
        groupName: inferNeteaseToplistGroup(title),
        category: classifyToplistCategory(title),
        updateFrequency: asString(row['updateFrequency']).trim(),
        previewTracks,
      })
    }

    // 交错合并 QQ 与网易云扩展榜，过滤推广/VIP 水榜并按三类（精选特色 / 曲风 / 全球地区）均衡配额
    const combined: ExtraToplistEntry[] = []
    const maxLen = Math.max(qqEntries.length, neEntries.length)
    for (let i = 0; i < maxLen; i += 1) {
      if (i < qqEntries.length) combined.push(qqEntries[i])
      if (i < neEntries.length) combined.push(neEntries[i])
    }

    const result: ExtraToplistEntry[] = []
    const seenIds = new Set<string>()
    const seenTitles = new Set<string>()
    const countByCategory: Record<ExtraToplistCategory, number> = {
      featured: 0,
      genre: 0,
      global: 0,
    }

    for (const entry of combined) {
      if (result.length >= MAX_EXTRA_TOPLISTS) break
      if (isPromoToplistTitle(entry.title)) continue
      if (seenIds.has(entry.id)) continue
      if (countByCategory[entry.category] >= MAX_EXTRA_TOPLISTS_PER_CATEGORY) continue
      const titleKey = normalizeToplistTitle(entry.title)
      if (titleKey === '' || seenTitles.has(titleKey)) continue
      seenIds.add(entry.id)
      seenTitles.add(titleKey)
      countByCategory[entry.category] += 1
      result.push({
        ...entry,
        coverUrl: upgradeHttps(entry.coverUrl),
      })
    }

    if (result.length > 0) {
      this.writeCache(cacheKey, result)
    }
    return result
  }

  /** 实时搜索热词（QQ 音乐移动端热搜，过滤商业广告跳转项） */
  async getSearchHotkeys(
    limit = 16,
    opts: { fresh?: boolean } = {},
  ): Promise<SearchHotkey[]> {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    const cacheKey = `search-hotkeys:${safeLimit}`

    if (opts.fresh !== true) {
      const cached = this.readCache<SearchHotkey[]>(cacheKey)
      if (cached != null) return cached
    }

    const json = await this.postQqMusicu({
      comm: { ct: 24, cv: 0 },
      req_0: {
        module: 'tencent_musicsoso_hotkey.HotkeyService',
        method: 'GetHotkeyForQQMusicMobile',
        param: {
          remoteplace: 'txt.miniapp.wxada7aab80ba27074',
          searchid: '1',
        },
      },
    })

    const req0 = isRecord(json['req_0']) ? json['req_0'] : null
    const data = req0 != null && isRecord(req0['data']) ? req0['data'] : null
    const rawList =
      data != null && Array.isArray(data['vec_hotkey']) ? data['vec_hotkey'].filter(isRecord) : []

    const result: SearchHotkey[] = []
    const seen = new Set<string>()

    for (const item of rawList) {
      if (asString(item['jump_url']).trim() !== '') continue
      if (asInt(item['type']) === 2) continue
      const query = (asString(item['query']) || asString(item['title'])).trim()
      if (query === '') continue
      const dedupeKey = query.toLowerCase()
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)

      const title = asString(item['title']).trim() || query
      const description = (asString(item['description']) || asString(item['desc'])).trim()
      const score = asInt(item['score'])
      result.push({ query, title, description, score })
      if (result.length >= safeLimit) break
    }

    if (result.length > 0) {
      this.writeCache(cacheKey, result)
    }
    return result
  }

  // ---------- QQ 音乐接口 ----------

  private async fetchQqSingerListPage(
    areaMeta: HotArtistAreaEntry,
    sexMeta: HotArtistSexEntry,
    initialMeta: HotArtistInitialEntry,
    qqPageIndex: number,
  ): Promise<{ rows: Record<string, unknown>[]; total: number }> {
    const qqSin = (qqPageIndex - 1) * QQ_SINGER_PAGE_SIZE
    const json = await this.postQqMusicu({
      comm: { ct: 24, cv: 0 },
      req_0: {
        module: 'Music.SingerListServer',
        method: 'get_singer_list',
        param: {
          area: areaMeta.qqArea,
          sex: sexMeta.qqSex,
          genre: -100,
          index: initialMeta.qqIndex,
          sin: qqSin,
          cur_page: qqPageIndex,
        },
      },
    })
    const req0 = isRecord(json['req_0']) ? json['req_0'] : null
    const data = req0 != null && isRecord(req0['data']) ? req0['data'] : null
    const rawList = data != null && Array.isArray(data['singerlist']) ? data['singerlist'] : []
    return {
      rows: rawList.filter(isRecord),
      total: data != null ? asInt(data['total']) : 0,
    }
  }

  private async fetchQqHotArtists(
    areaMeta: HotArtistAreaEntry,
    sexMeta: HotArtistSexEntry,
    initialMeta: HotArtistInitialEntry,
    page: number,
    limit: number,
  ): Promise<HotArtistsPage> {
    const globalOffset = (page - 1) * limit
    const qqPageIndex = Math.floor(globalOffset / QQ_SINGER_PAGE_SIZE) + 1
    const innerOffset = globalOffset % QQ_SINGER_PAGE_SIZE

    const first = await this.fetchQqSingerListPage(areaMeta, sexMeta, initialMeta, qqPageIndex)
    let total = first.total
    const sliced: Record<string, unknown>[] = first.rows.slice(innerOffset, innerOffset + limit)
    let lastPageCount = first.rows.length

    // 当 limit 不能整除 QQ_SINGER_PAGE_SIZE(80) 且当前窗口跨页时，顺延拉取下一页补齐，防止名次跳号丢歌手
    if (
      sliced.length < limit &&
      first.rows.length >= QQ_SINGER_PAGE_SIZE &&
      (total <= 0 || globalOffset + sliced.length < total)
    ) {
      const next = await this.fetchQqSingerListPage(
        areaMeta,
        sexMeta,
        initialMeta,
        qqPageIndex + 1,
      )
      if (next.total > total) total = next.total
      lastPageCount = next.rows.length
      const needed = limit - sliced.length
      sliced.push(...next.rows.slice(0, needed))
    }

    const items: HotArtist[] = []
    for (let i = 0; i < sliced.length; i += 1) {
      const row = sliced[i]
      const mid = asString(row['singer_mid']).trim()
      const name = asString(row['singer_name']).trim()
      if (mid === '' || name === '') continue
      items.push({
        id: `${QQ_ARTIST_PREFIX}${mid}`,
        name,
        avatarUrl: qqArtistAvatarUrl(mid) || upgradeHttps(asString(row['singer_pic'])),
        source: 'qq',
        rank: globalOffset + i + 1,
        area: areaMeta.key,
      })
    }

    const hasMore =
      items.length > 0 &&
      (total > 0 ? globalOffset + items.length < total : lastPageCount >= QQ_SINGER_PAGE_SIZE)

    return {
      items,
      total: total > 0 ? total : items.length,
      page,
      hasMore,
      source: 'qq',
      filtersApplied: {
        sex: true,
        initial: true,
      },
    }
  }

  private async fetchQqArtistPlaylist(singerMid: string, limit: number): Promise<RawSong> {
    const json = await this.postQqMusicu({
      comm: { ct: 24, cv: 0 },
      req_0: {
        module: 'musichall.song_list_server',
        method: 'GetSingerSongList',
        param: {
          singerMid,
          begin: 0,
          num: limit,
          order: 1,
        },
      },
    })

    const req0 = isRecord(json['req_0']) ? json['req_0'] : null
    const data = req0 != null && isRecord(req0['data']) ? req0['data'] : null
    if (data == null) throw new Error(`未获取到 QQ 歌手曲库: ${singerMid}`)

    let rawSongList: unknown[] = []
    if (Array.isArray(data['songList'])) {
      rawSongList = data['songList']
    } else if (Array.isArray(data['songlist'])) {
      rawSongList = data['songlist']
    }
    const list = rawSongList.filter(isRecord)

    const songs = list.map(mapQqRawSong).filter((item): item is RawSong => item != null)
    const singerName = this.extractQqSingerName(list, singerMid)
    const totalNum = Math.max(asInt(data['totalNum']), songs.length)

    return {
      id: `${QQ_ARTIST_PREFIX}${singerMid}`,
      title: singerName,
      artist: singerName,
      resultType: 'artist',
      source: 'meting-tencent',
      sourceLabel: '腾讯音乐',
      coverUrl: qqArtistAvatarUrl(singerMid),
      songCount: totalNum,
      songs,
    }
  }

  private extractQqSingerName(rows: readonly Record<string, unknown>[], singerMid: string): string {
    for (const row of rows) {
      const info = isRecord(row['songInfo']) ? row['songInfo'] : row
      const singers = Array.isArray(info['singer']) ? info['singer'].filter(isRecord) : []
      for (const singer of singers) {
        if (asString(singer['mid']).trim() === singerMid) {
          const name = asString(singer['name']).trim()
          if (name !== '') return name
        }
      }
      if (singers[0] != null) {
        const first = asString(singers[0]['name']).trim()
        if (first !== '') return first
      }
    }
    return '歌手'
  }

  private async fetchQqToplist(
    topId: number,
    limit: number,
  ): Promise<{ songs: RawSong[]; updatedAt?: string; title?: string; coverUrl?: string }> {
    const json = await this.postQqMusicu({
      comm: { ct: 24, cv: 0 },
      req_0: {
        module: 'musicToplist.ToplistInfoServer',
        method: 'GetDetail',
        param: {
          topId,
          offset: 0,
          num: limit,
          period: '',
        },
      },
    })

    const req0 = isRecord(json['req_0']) ? json['req_0'] : null
    const data = req0 != null && isRecord(req0['data']) ? req0['data'] : null
    if (data == null) return { songs: [] }

    const meta = isRecord(data['data']) ? data['data'] : null
    const updatedAt = meta ? asString(meta['updateTime']).trim() || undefined : undefined
    const title = meta
      ? (asString(meta['title']) || asString(meta['titleDetail'])).trim() || undefined
      : undefined
    const coverUrl = meta
      ? upgradeHttps(
          asString(meta['headPicUrl']) ||
            asString(meta['frontPicUrl']) ||
            asString(meta['mbHeadPicUrl']) ||
            asString(meta['mbFrontPicUrl']),
        ) || undefined
      : undefined
    const rawList = Array.isArray(data['songInfoList']) ? data['songInfoList'].filter(isRecord) : []
    const songs = rawList.map(mapQqRawSong).filter((item): item is RawSong => item != null)
    return { songs, updatedAt, title, coverUrl }
  }

  private async fetchQqNewSongs(qqType: number, limit: number): Promise<RawSong[]> {
    const json = await this.postQqMusicu({
      comm: { ct: 24, cv: 0 },
      req_0: {
        module: 'newsong.NewSongServer',
        method: 'get_new_song_info',
        param: {
          type: qqType,
        },
      },
    })

    const req0 = isRecord(json['req_0']) ? json['req_0'] : null
    const data = req0 != null && isRecord(req0['data']) ? req0['data'] : null
    if (data == null) return []

    const rawSongList = Array.isArray(data['songlist'])
      ? data['songlist']
      : Array.isArray(data['songList'])
        ? data['songList']
        : []
    return rawSongList
      .filter(isRecord)
      .map(mapQqRawSong)
      .filter((item): item is RawSong => item != null)
      .slice(0, limit)
  }

  private async fetchQqAllToplists(): Promise<ExtraToplistEntry[]> {
    const json = await this.postQqMusicu({
      comm: { ct: 24, cv: 0 },
      req_0: {
        module: 'musicToplist.ToplistInfoServer',
        method: 'GetAll',
        param: {},
      },
    })

    const req0 = isRecord(json['req_0']) ? json['req_0'] : null
    const data = req0 != null && isRecord(req0['data']) ? req0['data'] : null
    const groups = data != null && Array.isArray(data['group']) ? data['group'].filter(isRecord) : []

    const entries: ExtraToplistEntry[] = []
    for (const group of groups) {
      const groupName = asString(group['groupName']).trim() || '官方榜'
      const toplists = Array.isArray(group['toplist']) ? group['toplist'].filter(isRecord) : []
      for (const item of toplists) {
        const topId = asInt(item['topId'])
        if (topId <= 0 || CORE_QQ_TOPLIST_IDS.has(topId)) continue
        const title = asString(item['title']).trim()
        if (title === '') continue
        const coverUrl = upgradeHttps(
          asString(item['headPicUrl']) ||
            asString(item['frontPicUrl']) ||
            asString(item['mbFrontPicUrl']) ||
            asString(item['mbHeadPicUrl']),
        )
        const updateFrequency = (
          asString(item['updateTips']) ||
          asString(item['period']) ||
          asString(item['updateTime'])
        ).trim()
        const rawSongs = Array.isArray(item['song']) ? item['song'].filter(isRecord) : []
        const previewTracks: Array<{ title: string; artist: string }> = []
        for (const s of rawSongs) {
          const trackTitle = asString(s['title']).trim()
          if (trackTitle === '') continue
          const trackArtist = asString(s['singerName']).trim()
          previewTracks.push({ title: trackTitle, artist: trackArtist })
        }
        entries.push({
          id: `${QQ_TOPLIST_PREFIX}${topId}`,
          title,
          coverUrl,
          source: 'qq',
          groupName,
          category: classifyToplistCategory(title, groupName),
          updateFrequency,
          previewTracks,
        })
      }
    }
    return entries
  }

  private async postQqMusicu(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.fetchJson('https://u.y.qq.com/cgi-bin/musicu.fcg', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://y.qq.com/',
        'User-Agent': DESKTOP_UA,
      },
      body: JSON.stringify(payload),
    })
  }

  // ---------- 网易云兜底接口 ----------

  private async fetchNeteaseHotArtists(
    areaMeta: HotArtistAreaEntry,
    page: number,
    limit: number,
  ): Promise<HotArtistsPage> {
    const json = await this.fetchJson(
      `https://music.163.com/api/toplist/artist?type=${areaMeta.neteaseType}`,
      {
        method: 'GET',
        headers: {
          Referer: 'https://music.163.com',
          'User-Agent': DESKTOP_UA,
        },
      },
    )
    const listWrap = isRecord(json['list']) ? json['list'] : null
    const rawArtists =
      listWrap != null && Array.isArray(listWrap['artists'])
        ? listWrap['artists'].filter(isRecord)
        : []

    const offset = (page - 1) * limit
    const sliced = rawArtists.slice(offset, offset + limit)
    const items: HotArtist[] = []
    for (let i = 0; i < sliced.length; i += 1) {
      const row = sliced[i]
      const rawId = asString(row['id']).trim()
      const name = asString(row['name']).trim()
      if (rawId === '' || name === '') continue
      const pic = normalizeNeteaseCover(
        upgradeHttps(asString(row['img1v1Url']) || asString(row['picUrl'])),
        300,
      )
      items.push({
        id: `${NETEASE_ARTIST_PREFIX}${rawId}`,
        name,
        avatarUrl: pic,
        source: 'netease',
        rank: offset + i + 1,
        area: areaMeta.key,
      })
    }

    return {
      items,
      total: rawArtists.length,
      page,
      hasMore: offset + items.length < rawArtists.length,
      source: 'netease',
      filtersApplied: {
        sex: false,
        initial: false,
      },
    }
  }

  private async fetchNeteaseArtistPlaylist(artistId: string, limit: number): Promise<RawSong> {
    const json = await this.fetchJson(
      `https://music.163.com/api/v1/artist/${encodeURIComponent(artistId)}`,
      {
        method: 'GET',
        headers: {
          Referer: 'https://music.163.com',
          'User-Agent': DESKTOP_UA,
        },
      },
    )
    const artistObj = isRecord(json['artist']) ? json['artist'] : null
    const hotSongs = Array.isArray(json['hotSongs']) ? json['hotSongs'].filter(isRecord) : []
    const songs = hotSongs
      .slice(0, limit)
      .map((row) => NeteasePublicClient.mapSong(row))
      .filter((song): song is RawSong => song != null)

    const name = artistObj ? asString(artistObj['name']).trim() || '歌手' : '歌手'
    const coverUrl = artistObj
      ? normalizeNeteaseCover(
          upgradeHttps(asString(artistObj['img1v1Url']) || asString(artistObj['picUrl'])),
          300,
        )
      : ''

    return {
      id: `${NETEASE_ARTIST_PREFIX}${artistId}`,
      title: name,
      artist: name,
      resultType: 'artist',
      source: 'netease',
      sourceLabel: '网易云',
      ...(coverUrl !== '' ? { coverUrl } : {}),
      songCount: songs.length,
      songs,
    }
  }

  // ---------- HTTP + 缓存 ----------

  private async fetchJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const doFetch = this.fetchFn
      const res = await doFetch(url, { ...init, signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
      const parsed: unknown = await res.json()
      if (!isRecord(parsed)) throw new Error(`Invalid JSON for ${url}`)
      return parsed
    } finally {
      clearTimeout(timer)
    }
  }

  private readCache<T>(key: string): T | null {
    const entry = this.cache.get(key)
    if (entry == null) return null
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key)
      return null
    }
    return entry.value as T
  }

  private writeCache<T>(key: string, value: T): void {
    if (this.cache.size >= MAX_CACHE_ENTRIES && !this.cache.has(key)) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey != null) this.cache.delete(oldestKey)
    }
    this.cache.set(key, { value, expiresAt: Date.now() + this.cacheTtlMs })
  }
}
