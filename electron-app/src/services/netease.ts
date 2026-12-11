/**
 * 网易云公开接口客户端 —— 分类歌单 / 歌单详情 / 分类热门单曲。
 *
 * 只依赖 music.163.com 的免鉴权 web api：
 *   - 分类歌单列表 `/api/playlist/list?cat=&order=hot&limit=&offset=`
 *   - 分类目录     `/api/playlist/catalogue`（核对分类名是否真实存在）
 *   - 歌单详情     `/api/v6/playlist/detail?id=&n=1000`
 *   - 歌曲详情补全 `/api/v3/song/detail?c=[{"id":...}]`
 *
 * 未登录时 `playlist/detail` 只回传前 10 首 tracks，完整列表在 trackIds 里，
 * 因此 tracks 不足时按 trackIds 顺序用 song/detail 分批补齐（单批 ≤200，总量 ≤300）。
 *
 * 歌曲记录刻意映射成与 GdStudioMusicClient.mapSearchItem 相同的形状
 * （id = `gdstudio:netease:<mediaId>`），这样 HybridMusicProvider 现有的
 * GDStudio 取链/歌词分支与 songCache 直接可用 —— 无需为网易源新增播放/歌词通路。
 */

import type { RawSong } from './musicProvider'
import { GdStudioMusicClient } from './gdstudio'

const API_BASE = 'https://music.163.com'

/**
 * 163 的公开接口对 Referer 有校验。Electron 主进程会为 *.163.com 注入
 * （electron/headers.ts），但单元测试与 qa 探针走裸 Node fetch，所以这里显式带上。
 */
const DEFAULT_HEADERS: Record<string, string> = {
  Referer: 'https://music.163.com',
  Accept: 'application/json, text/javascript, */*; q=0.01',
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
}

export const NETEASE_PLAYLIST_PREFIX = 'netease-playlist:'

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000
/** song/detail 单批上限（接口本身建议 ≤200） */
const SONG_DETAIL_BATCH_SIZE = 200
/** 单个歌单最多解析多少首（够用即可，避免拉满几千首把首屏拖死） */
const MAX_PLAYLIST_SONGS = 300
/** 分类「热门单曲」目标首数 */
const CATEGORY_SONGS_TARGET = 30
/** 分类「热门单曲」每批默认取几个歌单做来源 */
const CATEGORY_PLAYLISTS_PER_PAGE = 3
/** 分类/首页推荐抽样时单个歌单最多补全的曲目数（避免为取 30 首推荐去拉满 300 首详情） */
const CATEGORY_MAX_TRACKS_PER_PLAYLIST = 20

/** 明确表示「这首歌没有歌词」的占位词，出现在正文行首才算 */
const LYRIC_PLACEHOLDER_PREFIX =
  /^(纯音乐|暂无歌词|无歌词|歌词获取失败|该歌曲没有歌词|此歌曲为没有填词的纯音乐)/
/** 只有这些标签、没有任何正文行的 LRC 视为空歌词（`[ti:歌名]` 不算歌词） */
const LYRIC_METADATA_LINE = /^\[[a-zA-Z#]+:[^\]]*\]$/
/** 时间戳标签（`[00:01.00]`）—— 判占位前先去掉 */
const LYRIC_TIMESTAMP_TAG = /\[[^\]]*\]/g
/** 署名行：`作词 : X` / `作曲：X` / `Composer: X` */
const LYRIC_CREDIT_LINE =
  /^(作词|作曲|编曲|填词|词曲|词|曲|演唱者?|OP|SP|制作人|监制|混音|录音|母带|出品|发行|和声|吉他|贝斯|鼓|弦乐|录音室|作词人|作曲人|composer|lyricist|arranger|producer|mixing|mastering|guitar|bass|drums|vocals?)\s*[:：]/i

function isUsableLyric(raw: string): boolean {
  const text = raw.trim()
  if (text === '') return false
  if (/^(NULL|null|undefined)$/i.test(text)) return false

  const bodies: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || LYRIC_METADATA_LINE.test(trimmed)) continue
    const body = trimmed.replace(LYRIC_TIMESTAMP_TAG, '').trim()
    if (body === '' || LYRIC_CREDIT_LINE.test(body)) continue
    bodies.push(body)
  }
  if (bodies.length === 0) return false
  return bodies.some((body) => !LYRIC_PLACEHOLDER_PREFIX.test(body))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

/** 正整数参数归一化：先向下取整再校验 >= 1，避免 0.5 穿透 >0 后取整为 0 */
function normalizePositiveInt(value: number | undefined, fallback: number, max?: number): number {
  if (value == null || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  if (floored < 1) return fallback
  return max != null ? Math.min(max, floored) : floored
}

function asString(value: unknown): string {
  return value == null ? '' : String(value)
}

/** 网易图床会回 http://，渲染层 CSP 只放 https（http 图会被拒 → 封面全空） */
function httpToHttps(url: string): string {
  const text = url.trim()
  if (text.startsWith('//')) return `https:${text}`
  if (text.startsWith('http://')) return `https://${text.slice('http://'.length)}`
  return text
}

/** 封面请求边长：卡片最大渲染约 230px，500 足够清晰又不过分浪费流量 */
export const NETEASE_COVER_SIZE = 500

/**
 * 归一化网易云封面 URL。
 *
 * 接口返回的 coverImgUrl 带一长串 imageView/watermark 参数，其中最后一处 thumbnail=140y140
 * （水印图参数）会覆盖前面的 800y800 —— 实测拿到的就是 140×140 的图，卡片渲染 227px 时明显模糊。
 * 这里丢掉整串 query，统一改成 ?param=<size>y<size>（实测 ?param=500y500 返回 500×500）。
 * 非网易云图床（其他 host）原样返回，避免误改第三方封面。
 *
 * 注意：函数本身不改协议，http→https 仍由 httpToHttps 负责（调用点先转 https 再归一化）。
 */
export function normalizeNeteaseCover(
  url: string,
  size: number = NETEASE_COVER_SIZE,
): string {
  const text = url.trim()
  if (text === '') return ''

  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return text
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return text

  // 精确匹配网易图床：music.126.net 本身或它的子域（p1./p2./m801. …）
  const host = parsed.hostname.toLowerCase()
  if (host !== 'music.126.net' && !host.endsWith('.music.126.net')) return text

  const side = Number.isFinite(size) && size > 0 ? Math.floor(size) : NETEASE_COVER_SIZE
  return `${parsed.origin}${parsed.pathname}?param=${side}y${side}`
}

/** `[{name:'a'},{name:'b'}]` → `'a / b'`（与 GDStudio 的 artist 连接方式一致） */
function artistText(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => (isRecord(entry) ? asString(entry['name']).trim() : asString(entry).trim()))
      .filter((name) => name !== '')
      .join(' / ')
  }
  return asString(raw).trim()
}

/**
 * 轮询交错合并多组歌曲并按 id、标题+歌手去重，最多取 limit 首。
 *
 * 「分类热门单曲」= 该分类下几个热门歌单的曲目交错 —— 直接串接会让列表前 30 首
 * 全来自同一个歌单，交错后风格更杂、更像「分类热门」。
 */
export function interleaveSongs(lists: RawSong[][], limit: number): RawSong[] {
  const result: RawSong[] = []
  const seenIds = new Set<string>()
  const seenTitles = new Set<string>()
  const rounds = lists.reduce((max, list) => Math.max(max, list.length), 0)

  const push = (song: RawSong) => {
    if (result.length >= limit) return
    const id = asString(song['id']).trim()
    const titleKey = `${asString(song['title']).trim().toLowerCase()}|${asString(
      song['artist'],
    )
      .trim()
      .toLowerCase()}`
    if (id !== '' && seenIds.has(id)) return
    if (titleKey !== '|' && seenTitles.has(titleKey)) return
    if (id !== '') seenIds.add(id)
    if (titleKey !== '|') seenTitles.add(titleKey)
    result.push(song)
  }

  for (let i = 0; i < rounds; i++) {
    for (const list of lists) {
      if (i < list.length) push(list[i])
      if (result.length >= limit) return result
    }
  }
  return result
}

/** 轻度打散：相邻两两换位（不引入随机数，便于测试与「换一批」可复现） */
export function lightShuffle(songs: RawSong[]): RawSong[] {
  const result = [...songs]
  for (let i = 0; i + 1 < result.length; i += 2) {
    const tmp = result[i]
    result[i] = result[i + 1]
    result[i + 1] = tmp
  }
  return result
}

export interface NeteasePublicClientOptions {
  fetchImpl?: typeof fetch
  /** 单次请求整体超时，默认 10s */
  timeoutMs?: number
  /** 内存缓存 TTL，默认 30 分钟 */
  cacheTtlMs?: number
  /** 时间源，便于测试 TTL */
  now?: () => number
  /** 请求代理前缀（可选；留空则直连 music.163.com） */
  proxyPrefix?: string
}

export interface CategoryPlaylistOptions {
  limit?: number
  offset?: number
  /** 跳过内存缓存读、强制重新请求（用于「换一批 / 刷新」拿新样本） */
  fresh?: boolean
}

export interface HighQualityPlaylistOptions {
  cat?: string
  limit?: number
  before?: number
  fresh?: boolean
}

export interface HighQualityPlaylistsPage {
  playlists: RawSong[]
  lasttime: number
  more: boolean
}

/** 单次请求的可选项 —— 主要给歌词调用收紧超时与透传取消信号 */
export interface NeteaseRequestOptions {
  /** 本次请求的整体超时（ms）；不传则用客户端构造时的 `timeoutMs` */
  timeoutMs?: number
  /** 外部取消；abort 后请求立即结束并抛 AbortError */
  signal?: AbortSignal
}

/** `getCategorySongs` 的可选项 */
export interface CategorySongOptions {
  /** 跳过内存缓存读（透传给内部的 `getCategoryPlaylists`） */
  fresh?: boolean
  /** 本批取几个歌单作为单曲来源；默认 3 */
  playlistsPerPage?: number
  /** 单个歌单最多解析/补全多少首；默认 20，不影响完整歌单详情缓存 */
  maxTracksPerPlaylist?: number
}

export class NeteasePublicClient {
  static readonly playlistPrefix = NETEASE_PLAYLIST_PREFIX

  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly cacheTtlMs: number
  private readonly now: () => number
  /** 代理前缀；空串表示直连 music.163.com */
  private readonly proxyPrefix: string

  /** 分类歌单列表 & 歌单详情的内存缓存（TTL 见 cacheTtlMs） */
  private readonly cache = new Map<string, { at: number; value: unknown }>()

  constructor(opts: NeteasePublicClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init))
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.now = opts.now ?? (() => Date.now())
    this.proxyPrefix = (opts.proxyPrefix ?? '').trim().replace(/\/+$/, '')
  }

  static buildPlaylistId(rawId: string | number): string {
    return `${NETEASE_PLAYLIST_PREFIX}${rawId}`
  }

  static isNeteasePlaylistId(id: string): boolean {
    return id.startsWith(NETEASE_PLAYLIST_PREFIX)
  }

  /** `netease-playlist:123` → `123`；非法返回 '' */
  static rawPlaylistId(id: string): string {
    if (!NeteasePublicClient.isNeteasePlaylistId(id)) return ''
    return id.slice(NETEASE_PLAYLIST_PREFIX.length).trim()
  }

  /** 曲目行 → app 歌曲 map；不可用返回 null（与 GdStudio.mapSearchItem 同形状） */
  static mapSong(raw: Record<string, unknown>): RawSong | null {
    const mediaId = asString(raw['id']).trim()
    const name = asString(raw['name']).trim()
    if (mediaId === '' || name === '') return null

    const albumRaw = raw['al'] ?? raw['album']
    const album = isRecord(albumRaw) ? asString(albumRaw['name']) : ''
    const picUrl = isRecord(albumRaw)
      ? normalizeNeteaseCover(httpToHttps(asString(albumRaw['picUrl'])))
      : ''
    const artist = artistText(raw['ar'] ?? raw['artists'])
    const durationValue = raw['dt'] ?? raw['duration']
    const duration = Number(durationValue)
    const id = GdStudioMusicClient.buildSongId({ source: 'netease', mediaId })
    const lyricId = asString(raw['lyric_id']).trim() || mediaId
    const rawFee = raw['fee']
    const parsedFee = typeof rawFee === 'number' ? rawFee : Number(rawFee)
    const neteaseFee =
      rawFee != null && rawFee !== '' && Number.isFinite(parsedFee) && parsedFee >= 0
        ? Math.floor(parsedFee)
        : undefined

    return {
      id,
      title: name,
      artist,
      album,
      resultType: 'song',
      source: 'netease',
      sourceLabel: '网易云',
      metaSource: 'GDStudio',
      playbackSource: 'netease',
      gdstudioSource: 'netease',
      url_id: mediaId,
      lyric_id: lyricId,
      ...(neteaseFee !== undefined ? { neteaseFee } : {}),
      ...(picUrl !== '' ? { pic_id: picUrl, coverUrl: picUrl } : {}),
      ...(Number.isFinite(duration) && duration > 0 ? { duration } : {}),
      // 网易云走 GDStudio 的 netease 源直链（无需自定义 header），优先流播
      preferDirectUrl: true,
    }
  }

  /** 分类歌单列表行 → app 歌单 map（resultType='playlist'） */
  static mapPlaylistRow(raw: Record<string, unknown>): RawSong | null {
    const rawId = asString(raw['id']).trim()
    const name = asString(raw['name']).trim()
    if (rawId === '' || name === '') return null

    const creator = isRecord(raw['creator']) ? asString(raw['creator']['nickname']).trim() : ''
    const cover = normalizeNeteaseCover(httpToHttps(asString(raw['coverImgUrl'])))
    const songCount = Number(raw['trackCount'])
    const playCount = Number(raw['playCount'])
    const copywriter = asString(raw['copywriter']).trim()
    const updateFrequency = asString(raw['updateFrequency']).trim()
    const rawTracks = Array.isArray(raw['tracks']) ? raw['tracks'] : []
    const previewTracks = rawTracks
      .filter(isRecord)
      .map((track) => ({
        title: asString(track['first']).trim(),
        artist: asString(track['second']).trim(),
      }))
      .filter((track) => track.title !== '')

    return {
      id: NeteasePublicClient.buildPlaylistId(rawId),
      title: name,
      subtitle: creator,
      artist: creator,
      resultType: 'playlist',
      source: 'netease',
      sourceLabel: '网易云',
      ...(cover !== '' ? { coverUrl: cover } : {}),
      songCount: Number.isFinite(songCount) && songCount > 0 ? songCount : 0,
      ...(Number.isFinite(playCount) && playCount > 0 ? { playCount } : {}),
      ...(copywriter !== '' ? { copywriter } : {}),
      ...(updateFrequency !== '' ? { updateFrequency } : {}),
      ...(previewTracks.length > 0 ? { previewTracks } : {}),
    }
  }

  /** 分类热门歌单列表 */
  async getCategoryPlaylists(
    cat: string,
    opts: CategoryPlaylistOptions = {},
  ): Promise<RawSong[]> {
    const category = cat.trim()
    if (category === '') return []
    const limit = Math.max(1, Math.floor(opts.limit ?? 20))
    const offset = Math.max(0, Math.floor(opts.offset ?? 0))
    const cacheKey = `list:${category}:${limit}:${offset}`

    const cached = opts.fresh === true ? null : this.readCache<RawSong[]>(cacheKey)
    if (cached != null) return cached

    const url = `${API_BASE}/api/playlist/list?cat=${encodeURIComponent(
      category,
    )}&order=hot&limit=${limit}&offset=${offset}`
    const json = await this.fetchJson(url)
    const rows = Array.isArray(json['playlists']) ? json['playlists'] : []
    const mapped = rows
      .filter(isRecord)
      .map((row) => NeteasePublicClient.mapPlaylistRow(row))
      .filter((row): row is RawSong => row != null)

    // 空结果不缓存：上游偶发限流会回 200 + 空列表，把空数组写进 30 分钟缓存会让
    // 首页热门歌单 / 分类页在这段时间里一直显示空态（my-music-new 移动端同口径）。
    if (mapped.length > 0) this.writeCache(cacheKey, mapped)
    return mapped
  }

  /** 官方精品歌单列表（支持按分类与游标 before 翻页） */
  async getHighQualityPlaylists(
    opts: HighQualityPlaylistOptions = {},
  ): Promise<HighQualityPlaylistsPage> {
    const cat = (opts.cat ?? '全部').trim() || '全部'
    const limit = normalizePositiveInt(opts.limit, 12)
    const before =
      opts.before != null && Number.isFinite(opts.before) && opts.before > 0
        ? Math.floor(opts.before)
        : 0
    const cacheKey = `hq:${cat}:${limit}:${before}`

    const cached = opts.fresh === true ? null : this.readCache<HighQualityPlaylistsPage>(cacheKey)
    if (cached != null) return cached

    const url = `${API_BASE}/api/playlist/highquality/list?cat=${encodeURIComponent(
      cat,
    )}&limit=${limit}${before > 0 ? `&lasttime=${before}` : ''}`
    const json = await this.fetchJson(url)
    const rawRows = Array.isArray(json['playlists']) ? json['playlists'].filter(isRecord) : []
    const playlists = rawRows
      .map((row) => NeteasePublicClient.mapPlaylistRow(row))
      .filter((row): row is RawSong => row != null)

    const rawLasttime = Number(json['lasttime'])
    const lastRow = rawRows.length > 0 ? rawRows[rawRows.length - 1] : null
    const fallbackUpdateTime = lastRow != null ? Number(lastRow['updateTime']) : 0
    let lasttime = 0
    if (Number.isFinite(rawLasttime) && rawLasttime > 0) {
      lasttime = rawLasttime
    } else if (Number.isFinite(fallbackUpdateTime) && fallbackUpdateTime > 0) {
      lasttime = fallbackUpdateTime
    }
    const more = json['more'] === true

    const page: HighQualityPlaylistsPage = { playlists, lasttime, more }
    if (playlists.length > 0) this.writeCache(cacheKey, page)
    return page
  }

  /** 网易云新歌速递（公开接口，免鉴权）：`/api/v1/discovery/new/songs` */
  async getNewSongs(
    areaId = 0,
    limit = 30,
    opts?: { fresh?: boolean },
  ): Promise<RawSong[]> {
    const safeAreaId = Number.isFinite(areaId) ? Math.floor(areaId) : 0
    const safeLimit = normalizePositiveInt(limit, 30)
    const cacheKey = `newsongs:${safeAreaId}:${safeLimit}`

    const cached = opts?.fresh === true ? null : this.readCache<RawSong[]>(cacheKey)
    if (cached != null) return cached

    const url = `${API_BASE}/api/v1/discovery/new/songs?areaId=${safeAreaId}&limit=${safeLimit}`
    const json = await this.fetchJson(url)
    const rows = Array.isArray(json['data']) ? json['data'].filter(isRecord) : []
    const mapped = rows
      .map((row) => NeteasePublicClient.mapSong(row))
      .filter((row): row is RawSong => row != null)
      .slice(0, safeLimit)

    if (mapped.length > 0) this.writeCache(cacheKey, mapped)
    return mapped
  }

  /** 网易云全部官方榜单摘要（含 updateFrequency 与 tracks 前三首预览）：`/api/toplist/detail` */
  async getTopLists(opts?: { fresh?: boolean }): Promise<RawSong[]> {
    const cacheKey = 'toplist-detail'
    const cached = opts?.fresh === true ? null : this.readCache<RawSong[]>(cacheKey)
    if (cached != null) return cached

    const url = `${API_BASE}/api/toplist/detail`
    const json = await this.fetchJson(url)
    const rows = Array.isArray(json['list']) ? json['list'].filter(isRecord) : []
    const mapped = rows
      .map((row) => NeteasePublicClient.mapPlaylistRow(row))
      .filter((row): row is RawSong => row != null)

    if (mapped.length > 0) this.writeCache(cacheKey, mapped)
    return mapped
  }

  /**
   * 搜索单曲（公开接口，免鉴权）。
   * `/api/search/get?type=1` 网页版单曲搜索，主要用于歌词兜底与轻量单曲检索。
   */
  async searchSongs(query: string, page = 1, limit = 10): Promise<RawSong[]> {
    const keywords = query.trim()
    if (keywords === '') return []
    const safePage = Math.max(1, Math.floor(page))
    const safeLimit = Math.max(1, Math.floor(limit))
    const cacheKey = `search-song:${keywords}:${safePage}:${safeLimit}`

    const cached = this.readCache<RawSong[]>(cacheKey)
    if (cached != null) return cached

    const offset = (safePage - 1) * safeLimit
    const url = `${API_BASE}/api/search/get?s=${encodeURIComponent(
      keywords,
    )}&type=1&limit=${safeLimit}&offset=${offset}`
    const json = await this.fetchJson(url)
    const result = isRecord(json['result']) ? json['result'] : null
    const rows = result != null && Array.isArray(result['songs']) ? result['songs'] : []
    const mapped = rows
      .filter(isRecord)
      .map((row) => NeteasePublicClient.mapSong(row))
      .filter((row): row is RawSong => row != null)

    if (mapped.length > 0) this.writeCache(cacheKey, mapped)
    return mapped
  }

  /**
   * 聚合主搜索用的网易云单曲接口（`/api/cloudsearch/pc?type=1`，免鉴权）。
   *
   * 相比 `/api/search/get`，`cloudsearch/pc` 返回完整的 `ar`/`al.picUrl`/`fee`：
   * - 直接带出高清封面（经 `normalizeNeteaseCover` 归一）；
   * - 带出真实 `fee` 字段映射到 `neteaseFee`，供播放层按免费/VIP 精确分流；
   * - 产出标准 `gdstudio:netease:<id>`，与既有收藏/歌单/歌词/缓存完全兼容。
   */
  async searchCloudSongs(query: string, page = 1, limit = 20): Promise<RawSong[]> {
    const keywords = query.trim()
    if (keywords === '') return []
    const safePage = Math.max(1, Math.floor(page))
    const safeLimit = Math.max(1, Math.floor(limit))
    const cacheKey = `cloudsearch-song:${keywords}:${safePage}:${safeLimit}`

    const cached = this.readCache<RawSong[]>(cacheKey)
    if (cached != null) return cached

    const offset = (safePage - 1) * safeLimit
    const url = `${API_BASE}/api/cloudsearch/pc?s=${encodeURIComponent(
      keywords,
    )}&type=1&limit=${safeLimit}&offset=${offset}`
    const json = await this.fetchJson(url)
    const result = isRecord(json['result']) ? json['result'] : null
    const rows = result != null && Array.isArray(result['songs']) ? result['songs'] : []
    const mapped = rows
      .filter(isRecord)
      .map((row) => NeteasePublicClient.mapSong(row))
      .filter((row): row is RawSong => row != null)

    if (mapped.length > 0) this.writeCache(cacheKey, mapped)
    return mapped
  }

  /**
   * 公开歌手搜索（`/api/cloudsearch/pc?type=100`，免鉴权）：
   * 专用于为搜索结果中缺头像的歌手（如 Meting 酷狗/腾讯无封面艺人）按名补齐高清头像。
   */
  async searchCloudArtists(query: string, limit = 10): Promise<RawSong[]> {
    const keywords = query.trim()
    if (keywords === '') return []
    const safeLimit = Math.max(1, Math.floor(limit))
    const cacheKey = `cloudsearch-artist:${keywords}:${safeLimit}`

    const cached = this.readCache<RawSong[]>(cacheKey)
    if (cached != null) return cached

    const url = `${API_BASE}/api/cloudsearch/pc?s=${encodeURIComponent(
      keywords,
    )}&type=100&limit=${safeLimit}&offset=0`
    const json = await this.fetchJson(url)
    const result = isRecord(json['result']) ? json['result'] : null
    const rows = result != null && Array.isArray(result['artists']) ? result['artists'] : []
    const mapped: RawSong[] = []
    for (const row of rows) {
      if (!isRecord(row)) continue
      const name = asString(row['name']).trim()
      if (name === '') continue
      const rawPic = asString(row['picUrl']).trim() || asString(row['img1v1Url']).trim()
      const coverUrl = normalizeNeteaseCover(httpToHttps(rawPic))
      if (coverUrl === '') continue
      const rawId = asString(row['id']).trim()
      mapped.push({
        id: rawId !== '' ? `netease-artist:${rawId}` : `netease-artist:${name}`,
        title: name,
        artist: name,
        resultType: 'artist',
        source: 'netease',
        coverUrl,
      })
    }

    if (mapped.length > 0) this.writeCache(cacheKey, mapped)
    return mapped
  }

  /**
   * 搜索歌单（公开接口，免鉴权）：`/api/search/get?type=1000`。
   * 返回结构与分类歌单一致，复用 `mapPlaylistRow`，产出 `netease-playlist:` 前缀 id。
   */
  async searchPlaylists(query: string, page = 1, limit = 20): Promise<RawSong[]> {
    const keywords = query.trim()
    if (keywords === '') return []
    const safePage = Math.max(1, Math.floor(page))
    const safeLimit = Math.max(1, Math.floor(limit))
    const cacheKey = `search-playlist:${keywords}:${safePage}:${safeLimit}`

    const cached = this.readCache<RawSong[]>(cacheKey)
    if (cached != null) return cached

    const offset = (safePage - 1) * safeLimit
    const url = `${API_BASE}/api/search/get?s=${encodeURIComponent(
      keywords,
    )}&type=1000&limit=${safeLimit}&offset=${offset}`
    const json = await this.fetchJson(url)
    const result = isRecord(json['result']) ? json['result'] : null
    const rows = result != null && Array.isArray(result['playlists']) ? result['playlists'] : []
    const mapped = rows
      .filter(isRecord)
      .map((row) => NeteasePublicClient.mapPlaylistRow(row))
      .filter((row): row is RawSong => row != null)

    if (mapped.length > 0) this.writeCache(cacheKey, mapped)
    return mapped
  }

  /** 歌单详情：标题 + 封面 + 完整曲目（tracks 不足时用 song/detail 补全） */
  async getPlaylist(id: string, limit?: number): Promise<RawSong> {
    const rawId = NeteasePublicClient.rawPlaylistId(id)
    if (rawId === '') throw new Error(`非法网易云歌单 id: ${id}`)

    const cacheKey = `detail:${rawId}`
    let detail = this.readCache<RawSong>(cacheKey)
    if (detail == null) {
      detail = await this.loadPlaylistDetail(rawId)
      this.writeCache(cacheKey, detail)
    }
    if (limit != null && limit > 0 && Array.isArray(detail['songs'])) {
      return { ...detail, songs: (detail['songs'] as RawSong[]).slice(0, limit) }
    }
    return detail
  }

  /** 批量抽样一组歌单的前 maxTracks 首，过滤空/失败项（getCategorySongs 与 getQueryRelatedSongs 共用） */
  private async samplePlaylistsToLists(
    playlists: readonly RawSong[],
    maxTracks: number,
  ): Promise<RawSong[][]> {
    if (playlists.length === 0) return []
    const details = await Promise.all(
      playlists.map((playlist) =>
        this.getPlaylistSample(asString(playlist['id']), maxTracks).catch(() => null),
      ),
    )
    const lists: RawSong[][] = []
    for (const detail of details) {
      if (detail != null && Array.isArray(detail['songs']) && detail['songs'].length > 0) {
        lists.push(detail['songs'] as RawSong[])
      }
    }
    return lists
  }

  /**
   * 基于查询词（红心歌手或代表曲目）扩展同口味单曲（公开接口，免鉴权）：
   * 优先搜关联歌单抽样（天然带出同一听歌圈层的相似风格/相似歌手新歌），
   * 再辅以 cloudsearch/pc 单曲补充，交错去重后返回。
   */
  async getQueryRelatedSongs(
    query: string,
    page = 1,
    opts?: {
      playlistsPerPage?: number
      maxTracksPerPlaylist?: number
      directSongLimit?: number
    },
  ): Promise<RawSong[]> {
    const keyword = query.trim()
    if (keyword === '') return []
    const safePage = Math.max(1, Math.floor(page))
    const perPage = normalizePositiveInt(opts?.playlistsPerPage, 2, 4)
    const maxTracks = normalizePositiveInt(opts?.maxTracksPerPlaylist, 15, MAX_PLAYLIST_SONGS)
    const directLimit = normalizePositiveInt(opts?.directSongLimit, 10, 20)

    const [playlistsOutcome, directOutcome] = await Promise.allSettled([
      this.searchPlaylists(keyword, safePage, perPage),
      this.searchCloudSongs(keyword, safePage, directLimit),
    ])

    const lists: RawSong[][] = []
    if (playlistsOutcome.status === 'fulfilled') {
      lists.push(...(await this.samplePlaylistsToLists(playlistsOutcome.value, maxTracks)))
    } else {
      console.log(
        `[Netease] 同口味扩展歌单搜索失败 (${keyword}): ${String(playlistsOutcome.reason)}`,
      )
    }
    if (directOutcome.status === 'fulfilled') {
      if (directOutcome.value.length > 0) lists.push(directOutcome.value)
    } else {
      console.log(
        `[Netease] 同口味扩展单曲搜索失败 (${keyword}): ${String(directOutcome.reason)}`,
      )
    }

    if (lists.length === 0) return []
    return lightShuffle(interleaveSongs(lists, CATEGORY_SONGS_TARGET))
  }

  /**
   * 分类「热门单曲」：取该分类第 page 批热门歌单（默认每批 3 个）→ 轻量抽样详情 →
   * 轮询交错合并、按 id 与「标题+歌手」去重，返回最多 30 首。
   */
  async getCategorySongs(
    cat: string,
    page = 1,
    opts: CategorySongOptions = {},
  ): Promise<RawSong[]> {
    const category = cat.trim()
    if (category === '') return []
    const safePage = Math.max(1, Math.floor(page))
    const perPage = normalizePositiveInt(
      opts.playlistsPerPage,
      CATEGORY_PLAYLISTS_PER_PAGE,
      CATEGORY_PLAYLISTS_PER_PAGE * 2,
    )
    const maxTracks = normalizePositiveInt(
      opts.maxTracksPerPlaylist,
      CATEGORY_MAX_TRACKS_PER_PLAYLIST,
      MAX_PLAYLIST_SONGS,
    )
    const offset = (safePage - 1) * perPage

    const playlists = await this.getCategoryPlaylists(category, {
      limit: perPage,
      offset,
      ...(opts.fresh === true ? { fresh: true } : {}),
    })
    if (playlists.length === 0) return []

    const lists = await this.samplePlaylistsToLists(playlists, maxTracks)
    return lightShuffle(interleaveSongs(lists, CATEGORY_SONGS_TARGET))
  }

  /**
   * 轻量歌单抽样（供分类/首页推荐）：若已有完整详情缓存直接复用前 maxTracks 首；
   * 否则单歌单只维护一份按最大已取上限缓存的 `sample:<rawId>`，请求更小上限时直接切片，
   * 不重复请求也不污染完整 `detail:<id>` 缓存。
   */
  private async getPlaylistSample(id: string, maxTracks: number): Promise<RawSong> {
    const rawId = NeteasePublicClient.rawPlaylistId(id)
    if (rawId === '') throw new Error(`非法网易云歌单 id: ${id}`)

    const safeCap = normalizePositiveInt(
      maxTracks,
      CATEGORY_MAX_TRACKS_PER_PLAYLIST,
      MAX_PLAYLIST_SONGS,
    )
    const fullCached = this.readCache<RawSong>(`detail:${rawId}`)
    if (fullCached != null && Array.isArray(fullCached['songs'])) {
      return { ...fullCached, songs: (fullCached['songs'] as RawSong[]).slice(0, safeCap) }
    }

    const sampleKey = `sample:${rawId}`
    const sampleCached = this.readCache<{ cap: number; detail: RawSong }>(sampleKey)
    if (sampleCached != null && sampleCached.cap >= safeCap) {
      const cachedSongs = Array.isArray(sampleCached.detail['songs'])
        ? (sampleCached.detail['songs'] as RawSong[])
        : []
      return { ...sampleCached.detail, songs: cachedSongs.slice(0, safeCap) }
    }

    const detail = await this.loadPlaylistDetail(rawId, safeCap)
    this.writeCache(sampleKey, { cap: safeCap, detail })
    return detail
  }

  // ---------- 内部实现 ----------

  private async loadPlaylistDetail(
    rawId: string,
    maxTracks: number = MAX_PLAYLIST_SONGS,
  ): Promise<RawSong> {
    const json = await this.fetchJson(
      `${API_BASE}/api/v6/playlist/detail?id=${encodeURIComponent(rawId)}&n=1000`,
    )
    const playlist = isRecord(json['playlist']) ? json['playlist'] : null
    if (playlist == null) throw new Error(`网易云歌单不存在: ${rawId}`)

    const tracks = Array.isArray(playlist['tracks'])
      ? playlist['tracks'].filter(isRecord)
      : []
    const trackIds = Array.isArray(playlist['trackIds'])
      ? playlist['trackIds'].filter(isRecord)
      : []
    const byId = new Map<string, Record<string, unknown>>()
    for (const track of tracks) {
      const trackId = asString(track['id']).trim()
      if (trackId !== '') byId.set(trackId, track)
    }

    const orderedIds = trackIds
      .map((entry) => asString(entry['id']).trim())
      .filter((entry) => entry !== '')
    const cap = Math.max(1, Math.min(MAX_PLAYLIST_SONGS, Math.floor(maxTracks)))
    const ids = (orderedIds.length > 0 ? orderedIds : [...byId.keys()]).slice(0, cap)

    // 未登录时 detail 只给前 10 首 tracks，其余按 trackIds 顺序分批补全
    const missing = ids.filter((songId) => !byId.has(songId))
    for (let i = 0; i < missing.length; i += SONG_DETAIL_BATCH_SIZE) {
      const batch = missing.slice(i, i + SONG_DETAIL_BATCH_SIZE)
      try {
        const rows = await this.fetchSongDetails(batch)
        for (const row of rows) {
          const rowId = asString(row['id']).trim()
          if (rowId !== '') byId.set(rowId, row)
        }
      } catch (e) {
        console.log(`[Netease] song/detail 补全失败（${batch.length} 首）: ${e}`)
      }
    }

    const songs: RawSong[] = []
    for (const songId of ids) {
      const row = byId.get(songId)
      if (row == null) continue
      const mapped = NeteasePublicClient.mapSong(row)
      if (mapped != null) songs.push(mapped)
    }
    // 极端情况（trackIds 全为 null 等）退化用 tracks 自身
    if (songs.length === 0) {
      for (const track of tracks) {
        const mapped = NeteasePublicClient.mapSong(track)
        if (mapped != null) songs.push(mapped)
      }
    }

    const creator = isRecord(playlist['creator'])
      ? asString(playlist['creator']['nickname']).trim()
      : ''
    const cover = normalizeNeteaseCover(httpToHttps(asString(playlist['coverImgUrl'])))
    const playCount = Number(playlist['playCount'])

    return {
      id: NeteasePublicClient.buildPlaylistId(rawId),
      title: asString(playlist['name']).trim() || '网易云歌单',
      subtitle: creator,
      artist: creator,
      resultType: 'playlist',
      source: 'netease',
      sourceLabel: '网易云',
      ...(cover !== '' ? { coverUrl: cover } : {}),
      songCount: ids.length > 0 ? ids.length : songs.length,
      ...(Number.isFinite(playCount) && playCount > 0 ? { playCount } : {}),
      songs,
    }
  }

  private async fetchSongDetails(ids: string[]): Promise<Record<string, unknown>[]> {
    const payload = ids.map((id) => {
      const numeric = Number(id)
      return { id: Number.isFinite(numeric) && String(numeric) === id ? numeric : id }
    })
    const url = `${API_BASE}/api/v3/song/detail?c=${encodeURIComponent(JSON.stringify(payload))}`
    const json = await this.fetchJson(url)
    const songs = Array.isArray(json['songs']) ? json['songs'] : []
    return songs.filter(isRecord)
  }

  /**
   * 单曲详情（封面 / 标题 / 时长）。
   * 失败抛错，由调用方降级。
   */
  async getSongDetail(mediaId: string): Promise<RawSong> {
    const id = mediaId.trim()
    if (id === '') throw new Error('缺少网易云歌曲 id')
    const rows = await this.fetchSongDetails([id])
    const row = rows[0]
    if (row == null) throw new Error(`网易云歌曲不存在: ${id}`)
    const mapped = NeteasePublicClient.mapSong(row)
    if (mapped == null) throw new Error(`网易云歌曲无法解析: ${id}`)
    return mapped
  }

  /**
   * 按网易云歌曲 id 取歌词（免鉴权 web api）。
   *
   * 上游明确回答「没有歌词」（`nolyric` / `uncollected` / 空 LRC）时返回 `''`；
   * 网络/HTTP 失败、以及 HTTP 200 但业务 `code` 非 200 一律抛错，由调用方降级。
   */
  async getLyric(mediaId: string, options: NeteaseRequestOptions = {}): Promise<string> {
    const id = mediaId.trim()
    if (id === '') throw new Error('缺少网易云歌曲 id')
    const params = new URLSearchParams({ id, lv: '-1', kv: '-1', tv: '-1' })
    const json = await this.fetchJson(`${API_BASE}/api/song/lyric?${params.toString()}`, options)
    const code = json['code']
    if (code != null && String(code) !== '200') {
      throw new Error(`网易云歌词接口业务失败: code=${String(code)}`)
    }
    if (json['nolyric'] === true || json['uncollected'] === true) return ''
    for (const key of ['lrc', 'tlyric'] as const) {
      const section = json[key]
      if (!isRecord(section)) continue
      const lyric = asString(section['lyric'])
      if (isUsableLyric(lyric)) return lyric.trim()
    }
    return ''
  }

  private async fetchJson(
    url: string,
    options: NeteaseRequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const target =
      this.proxyPrefix === ''
        ? url
        : `${this.proxyPrefix}${url.replace(/^https:\/\/music\.163\.com/, '')}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? this.timeoutMs)
    const forwardAbort = () => controller.abort()
    if (options.signal != null) {
      if (options.signal.aborted) controller.abort()
      else options.signal.addEventListener('abort', forwardAbort, { once: true })
    }
    try {
      const response = await this.fetchImpl(target, {
        headers: DEFAULT_HEADERS,
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${target}`)
      const json: unknown = await response.json()
      if (!isRecord(json)) throw new Error(`网易云接口返回非对象: ${target}`)
      return json
    } catch (error) {
      const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      console.log(`[Netease] 请求失败 ${target} → ${reason}`)
      throw error
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', forwardAbort)
    }
  }

  private readCache<T>(key: string): T | null {
    const entry = this.cache.get(key)
    if (entry == null) return null
    if (this.now() - entry.at > this.cacheTtlMs) {
      this.cache.delete(key)
      return null
    }
    return entry.value as T
  }

  private writeCache(key: string, value: unknown): void {
    this.cache.set(key, { at: this.now(), value })
  }
}
