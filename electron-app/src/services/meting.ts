/**
 * Meting / Default provider —— 移植自
 * lib/services/meting_music_provider.dart 与 lib/services/default_music_provider.dart。
 *
 * - MetingMusicProvider：仅元数据（搜索/详情/歌词），不提供播放地址（抛错）。
 * - DefaultMusicProvider：经 Karpov Gateway 代理访问 QQMusic 等源的元数据+取链。
 *
 * HTTP 用全局 fetch + AbortController（Dio 10s/15s 超时的等价整体超时）。
 */

import type { LyricSearchProvider, MusicProvider, RawSong } from './musicProvider'
import type { PlaybackUrl } from './models'
import { playbackUrl } from './models'

/**
 * GET JSON，整体超时 timeoutMs。
 * 非 2xx 或 JSON 解析失败时抛错（等价 Dio 默认 validateStatus/解析行为）。
 */
async function fetchJson(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, { headers, signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function mapValue(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function listValue(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null
}

/** Dart int.tryParse 等价：仅接受可选符号 + 纯数字 */
function intValue(value: unknown): number {
  if (typeof value === 'number') return Math.round(value)
  const text = value?.toString() ?? ''
  return /^[+-]?\d+$/.test(text.trim()) ? Number.parseInt(text.trim(), 10) : 0
}

/** 返回第一个非 null/undefined 且 trim 后非空的字符串，全为空时返回 '' */
function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    if (value == null) continue
    const text = String(value).trim()
    if (text !== '') return text
  }
  return ''
}

function unsupported(message: string): Error {
  const err = new Error(message)
  err.name = 'UnsupportedError'
  return err
}

// ================= MetingMusicProvider =================

/**
 * QQ MID → Meting 腾讯歌曲 id。
 *
 * 两边是同一个身份（Meting 的 `meting:tencent:<mid>` 就是 QQ 歌曲 mid），
 * 便于 ChKSz QQ 歌曲在腾讯目录直接取详情，不需要按歌名猜。
 */
export function metingTencentSongId(qqMid: string): string {
  const mid = qqMid.trim()
  return mid === '' ? '' : `meting:tencent:${mid}`
}

/** `meting:tencent:<mid>` → QQ MID；其它 vendor / 空 id 返回 ''。 */
export function metingTencentMid(id: string): string {
  const prefix = 'meting:tencent:'
  const text = (id ?? '').trim()
  return text.startsWith(prefix) ? text.substring(prefix.length).trim() : ''
}

/** `meting:kugou:<id>` → 酷狗 rawId；其它 vendor / 空 id 返回 ''。 */
export function metingKugouId(id: string): string {
  const prefix = 'meting:kugou:'
  const text = (id ?? '').trim()
  return text.startsWith(prefix) ? text.substring(prefix.length).trim() : ''
}

export interface MetingMusicProviderOptions {
  baseUrl?: string
  /** Dart 里是 ref.read(authTokenProvider)；非空时加 Authorization: Bearer */
  tokenProvider?: () => string | null | undefined
  /** 腾讯搜索优先等待窗口（ms），超过后若酷狗已就绪则立即返回酷狗；仅测试可缩放 */
  tencentPreferredWaitMs?: number
  /** 腾讯返回后等待酷狗补充歌手的尾窗（ms）；仅测试可缩放 */
  kugouArtistTailMs?: number
}

interface MetingId {
  vendor: string
  rawId: string
}

interface MetingCollectionId {
  kind: string
  vendor: string
  rawId: string
}

/**
 * Meting music provider - 元数据与歌词来自 meting API。
 * 仅元数据 provider：可搜索、给详情，但不提供播放地址（抛 UnsupportedError）。
 */
export class MetingMusicProvider implements MusicProvider, LyricSearchProvider {
  static readonly defaultBaseUrl = 'http://60.205.218.90:8787/api'

  /** Dio connect/receive timeout 的等价整体超时 */
  static readonly requestTimeoutMs = 10000
  /** 腾讯搜索优先等待上限（ms）：超过仍未返回且酷狗已就绪时，直接用酷狗歌手+歌曲 */
  static readonly tencentPreferredWaitMs = 1200
  /** 腾讯已返回歌曲时，额外等待酷狗补充歌手卡片的上限（ms） */
  static readonly kugouArtistTailMs = 600

  private readonly baseUrl: string
  private readonly tokenProvider: (() => string | null | undefined) | undefined
  private readonly tencentWaitMs: number
  private readonly kugouTailMs: number
  private readonly artistTitles = new Map<string, string>()

  constructor(opts: MetingMusicProviderOptions = {}) {
    this.baseUrl = opts.baseUrl ?? MetingMusicProvider.defaultBaseUrl
    this.tokenProvider = opts.tokenProvider
    this.tencentWaitMs = opts.tencentPreferredWaitMs ?? MetingMusicProvider.tencentPreferredWaitMs
    this.kugouTailMs = opts.kugouArtistTailMs ?? MetingMusicProvider.kugouArtistTailMs
  }

  private requestHeaders(): Record<string, string> {
    const token = this.tokenProvider?.()?.trim() ?? ''
    return token === '' ? {} : { Authorization: `Bearer ${token}` }
  }

  rememberSongs(_songs: RawSong[]): void {}

  async searchSongs(query: string, page = 1): Promise<RawSong[]> {
    const keywords = query.trim()
    if (keywords === '') return []
    // 上游 meting 搜索没有稳定分页；只有第 1 页有用
    if (page > 1) return []

    // 腾讯与酷狗并行起跑：
    // 1) 腾讯在优先窗口内返回（保留 QQ MID 直链能力）：带艺人则直接返回，否则再给酷狗尾窗补歌手卡片；
    // 2) 腾讯超时或返空：立刻用已就绪的酷狗（歌手 + 歌曲）；仅当酷狗也为空时再等腾讯收尾。
    const tencentPromise = this.searchVendor('tencent', keywords)
    const kugouPromise = this.searchVendor('kugou', keywords)
    void tencentPromise.catch(() => {})
    void kugouPromise.catch(() => {})

    const tencentFast = await settleWithinMs(tencentPromise, this.tencentWaitMs)
    if (tencentFast != null && tencentFast.length > 0) {
      if (tencentFast.some(isArtistResult)) return tencentFast
      const kugou = await settleWithinMs(kugouPromise, this.kugouTailMs)
      if (kugou == null) return tencentFast
      const kugouArtists = kugou.filter(isArtistResult)
      return kugouArtists.length === 0 ? tencentFast : [...kugouArtists, ...tencentFast]
    }

    const kugou = await kugouPromise
    if (kugou.length > 0) return kugou

    // 酷狗为空且腾讯仍在飞（tencentFast === null）时，继续等腾讯最终结果
    return tencentFast ?? (await tencentPromise)
  }

  getRecommendedSongs(): Promise<RawSong[]> {
    return this.searchSongs('热门音乐')
  }

  /**
   * 歌词匹配用的腾讯单曲搜索：只查腾讯，不追加酷狗艺人检索。
   * 失败/未登录（网关 401）一律当空，不阻断其它歌词来源。
   */
  async searchLyricSongs(query: string): Promise<RawSong[]> {
    const keywords = query.trim()
    if (keywords === '') return []
    const rows = await this.searchVendor('tencent', keywords)
    return rows.filter(
      (item) => !isArtistResult(item) && item['id']?.toString().startsWith('meting:tencent:'),
    )
  }

  async getHotPlaylists(_opts?: {
    limit?: number
    offset?: number
  }): Promise<RawSong[]> {
    return []
  }

  async getPlaylist(id: string, limit?: number): Promise<RawSong> {
    const parsed = MetingMusicProvider.parseMetingCollectionId(id)
    if (parsed.kind !== 'artist') {
      throw unsupported('Meting provider does not expose playlists')
    }
    const artistTitle = this.artistTitles.get(id)?.trim() ?? ''
    const params = new URLSearchParams()
    if (artistTitle !== '') params.set('name', artistTitle)
    if (limit != null) params.set('limit', String(limit))
    const qs = params.toString()
    const body = await fetchJson(
      `${this.baseUrl}/music/artists/${parsed.vendor}/${encodeURIComponent(parsed.rawId)}${qs === '' ? '' : `?${qs}`}`,
      MetingMusicProvider.requestTimeoutMs,
      this.requestHeaders(),
    )
    const collection = mapValue(mapValue(body)?.['data']) ?? {}
    const songs = collection['songs']
    if (Array.isArray(songs)) {
      const seen = new Set<string>()
      const deduped: RawSong[] = []
      for (const raw of songs) {
        const item = mapValue(raw)
        if (item == null) continue
        const resultType = item['resultType']?.toString().trim() ?? ''
        if (resultType === 'artist' || resultType === 'playlist') continue
        const songId = item['id']?.toString().trim() ?? ''
        if (songId === '' || seen.has(songId)) continue
        seen.add(songId)
        deduped.push(MetingMusicProvider.withCoverUrl(item))
      }
      const next: RawSong = MetingMusicProvider.withCoverUrl({
        ...collection,
        songs: deduped,
      })
      if (typeof collection['songCount'] === 'number' && collection['songCount'] === songs.length) {
        next['songCount'] = deduped.length
      }
      return next
    }
    return MetingMusicProvider.withCoverUrl(collection)
  }

  async getSongDetail(id: string): Promise<RawSong> {
    const parsed = MetingMusicProvider.parseMetingId(id)
    const body = await fetchJson(
      `${this.baseUrl}/music/songs/${parsed.vendor}/${encodeURIComponent(parsed.rawId)}`,
      MetingMusicProvider.requestTimeoutMs,
      this.requestHeaders(),
    )
    const detail = mapValue(mapValue(body)?.['data']) ?? {}
    return MetingMusicProvider.withCoverUrl(detail)
  }

  async getPlayUrl(_id: string): Promise<PlaybackUrl> {
    throw unsupported('Meting provider is metadata-only')
  }

  async getLyrics(song: RawSong): Promise<string> {
    const existing = song['lyrics']?.toString().trim() ?? ''
    if (existing !== '') return existing
    const id = song['id']?.toString() ?? ''
    if (id === '') return ''
    const detail = await this.getSongDetail(id)
    return detail['lyrics']?.toString().trim() ?? ''
  }

  private async searchVendor(vendor: string, query: string): Promise<RawSong[]> {
    try {
      const params = new URLSearchParams({ vendor, q: query })
      const body = await fetchJson(
        `${this.baseUrl}/music/search?${params.toString()}`,
        MetingMusicProvider.requestTimeoutMs,
        this.requestHeaders(),
      )
      const data = mapValue(mapValue(body)?.['data'])
      const items = data?.['items']
      if (!Array.isArray(items)) return []
      const results = items
        .filter((item): item is Record<string, unknown> => mapValue(item) != null)
        .map((item) => MetingMusicProvider.withCoverUrl(item))
      // 记住艺人标题，供后续歌单查询使用；同时补齐 meting-artist: 条目的 resultType
      const normalized = results.map((item) => {
        const itemId = item['id']?.toString().trim() ?? ''
        const resultType = item['resultType']?.toString().trim() ?? ''
        if (resultType === '' && itemId.startsWith('meting-artist:')) {
          return { ...item, resultType: 'artist' }
        }
        return item
      })
      for (const item of normalized.filter(isArtistResult)) {
        const id = item['id']?.toString() ?? ''
        const title = item['title']?.toString().trim() ?? ''
        if (id !== '' && title !== '') this.artistTitles.set(id, title)
      }
      return normalized
    } catch (error) {
      console.log(
        `[Meting] search vendor=${vendor} 失败: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      return []
    }
  }

  private static parseMetingId(id: string): MetingId {
    const parts = id.split(':')
    if (parts.length < 3 || parts[0] !== 'meting') {
      throw new Error(`Expected meting:{vendor}:{id}, got: ${id}`)
    }
    return { vendor: parts[1], rawId: parts.slice(2).join(':') }
  }

  private static parseMetingCollectionId(id: string): MetingCollectionId {
    const parts = id.split(':')
    if (parts.length < 3 || !parts[0].startsWith('meting-')) {
      throw new Error(`Expected meting-artist:{vendor}:{id}, got: ${id}`)
    }
    return {
      kind: parts[0].substring('meting-'.length),
      vendor: parts[1],
      rawId: parts.slice(2).join(':'),
    }
  }

  /**
   * 规范化已知 URL：替换酷狗等 `{size}` 模板变量，并将外部 `http://` 升级为 `https://`
   * （避免被 index.html 的 `img-src https:` CSP 拦截；自家网关 `60.205.218.90` 保持原协议）。
   */
  private static normalizeCoverUrl(raw: string): string {
    const cleaned = raw.trim().replace(/\{size\}/gi, '400')
    if (cleaned === '') return ''
    if (cleaned.startsWith('http://')) {
      if (cleaned.startsWith('http://60.205.218.90:')) return cleaned
      return `https://${cleaned.substring(7)}`
    }
    return cleaned
  }

  /**
   * 把 meting 封面字段（coverUrl / picUrl / pic / pic_id / img1v1Url / avatar / coverImgUrl）归一化为 coverUrl。
   * 裸 id 拼成 vendor CDN url；完整 url 替换 `{size}` 并升级 `http://` → `https://`。
   * 无 pic → 原样返回（走占位图）。
   */
  static withCoverUrl(item: Record<string, unknown>): RawSong {
    const existingRaw = item['coverUrl']?.toString().trim() ?? ''
    if (existingRaw !== '') {
      const normalized = MetingMusicProvider.normalizeCoverUrl(existingRaw)
      if (normalized === existingRaw) return item
      if (normalized.startsWith('http')) return { ...item, coverUrl: normalized }
    }

    const vendor = firstNonEmpty(
      item['source'],
      MetingMusicProvider.vendorFromId(item['id']?.toString() ?? ''),
    )
    // 跳过 null/undefined/空白串，依次回退 picUrl → pic → pic_id → img1v1Url → avatar → coverImgUrl
    const raw = firstNonEmpty(
      item['picUrl'],
      item['pic'],
      item['pic_id'],
      item['img1v1Url'],
      item['avatar'],
      item['coverImgUrl'],
    )
    if (raw === '') return item

    const normalized = MetingMusicProvider.normalizeCoverUrl(raw)
    const cover = normalized.startsWith('http')
      ? normalized
      : MetingMusicProvider.vendorCoverUrl(vendor, normalized)
    if (cover === '') return item
    return { ...item, coverUrl: cover }
  }

  private static vendorFromId(id: string): string {
    // meting:{vendor}:{rawId} | meting-artist:{vendor}:{rawId} | meting-playlist:{vendor}:{rawId}
    const parts = id.split(':')
    if (
      parts.length < 2 ||
      (parts[0] !== 'meting' && parts[0] !== 'meting-artist' && parts[0] !== 'meting-playlist')
    ) {
      return ''
    }
    return parts[1]
  }

  private static vendorCoverUrl(vendor: string, picId: string): string {
    switch (vendor) {
      case 'tencent':
        return `https://y.gtimg.cn/music/photo_new/T002R300x300M000${picId}.jpg`
      case 'netease':
        // 网易云 CDN 需要加密哈希路径段，裸 pic_id 拼出的地址必然 404，仅接受完整 http(s) URL
        return ''
      case 'kuwo':
        return `https://img1.kwcdn.kuwo.cn/star/albumcover/${picId}`
      case 'kugou':
        return `https://imgessl.kugou.com/cover/480/${picId}.jpg`
      default:
        return ''
    }
  }
}

function isArtistResult(item: RawSong): boolean {
  return item['resultType']?.toString() === 'artist'
}

/** 在给定毫秒内等待 promise，超时返回 null 并清理 timer（不取消底层请求）。 */
function settleWithinMs<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.resolve(null)
  return new Promise<T | null>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, ms)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

// ================= DefaultMusicProvider =================

export interface DefaultMusicProviderOptions {
  source?: string
  baseUrl?: string
}

/**
 * Default music provider - 经 Karpov Gateway API 提供元数据与播放。
 * 通过代理网关访问 QQMusic 等源。
 */
export class DefaultMusicProvider implements MusicProvider {
  static readonly apiUrl = 'https://gateway.karpov.cn/api/proxy'
  static readonly defaultSource = 'qqmusic'
  static readonly defaultQuality = 'MP3_320'
  static readonly defaultRecommendationQuery = '热门'
  static readonly defaultHotPlaylistIds = ['8037641642', '7461724680']

  /** Dio connect/receive timeout 的等价整体超时 */
  static readonly requestTimeoutMs = 15000

  private readonly source: string
  private readonly baseUrl: string

  constructor(opts: DefaultMusicProviderOptions = {}) {
    this.source = opts.source ?? DefaultMusicProvider.defaultSource
    this.baseUrl = opts.baseUrl ?? DefaultMusicProvider.apiUrl
  }

  rememberSongs(_songs: RawSong[]): void {}

  async searchSongs(query: string, page = 1): Promise<RawSong[]> {
    const keywords = query.trim()
    if (keywords === '') return []
    const safePage = page < 1 ? 1 : page

    const params = new URLSearchParams({
      q: keywords,
      page: String(safePage),
      page_size: '30',
    })
    const body = await fetchJson(
      `${this.baseUrl}/${this.source}/search/songs?${params.toString()}`,
      DefaultMusicProvider.requestTimeoutMs,
    )
    return DefaultMusicProvider.parseSearchSongs(body)
  }

  getRecommendedSongs(): Promise<RawSong[]> {
    return this.searchSongs(DefaultMusicProvider.defaultRecommendationQuery)
  }

  async getHotPlaylists(_opts?: {
    limit?: number
    offset?: number
  }): Promise<RawSong[]> {
    // 返回空，让 HybridMusicProvider 回落到 BilibiliMusicProvider（有完整分页）
    return []
  }

  async getPlaylist(id: string, _limit?: number): Promise<RawSong> {
    const body = await fetchJson(
      `${this.baseUrl}/${this.source}/playlists/${encodeURIComponent(id)}`,
      DefaultMusicProvider.requestTimeoutMs,
    )
    return DefaultMusicProvider.parsePlaylist(
      DefaultMusicProvider.parseApiResponse(body)['data'],
    )
  }

  async getSongDetail(id: string): Promise<RawSong> {
    const body = await fetchJson(
      `${this.baseUrl}/${this.source}/songs/${encodeURIComponent(id)}`,
      DefaultMusicProvider.requestTimeoutMs,
    )
    return DefaultMusicProvider.parseSong(
      DefaultMusicProvider.parseApiResponse(body)['data'],
    )
  }

  async getPlayUrl(id: string): Promise<PlaybackUrl> {
    const params = new URLSearchParams({
      quality: DefaultMusicProvider.defaultQuality,
    })
    const body = await fetchJson(
      `${this.baseUrl}/${this.source}/songs/${encodeURIComponent(id)}/url?${params.toString()}`,
      DefaultMusicProvider.requestTimeoutMs,
    )
    return playbackUrl(
      DefaultMusicProvider.parsePlayUrl(
        DefaultMusicProvider.parseApiResponse(body),
      ),
    )
  }

  async getLyrics(song: RawSong): Promise<string> {
    const existing = song['lyrics']?.toString().trim() ?? ''
    if (existing !== '') return existing
    const id = song['id']?.toString() ?? ''
    if (id === '') return ''
    const detail = await this.getSongDetail(id)
    return detail['lyrics']?.toString().trim() ?? ''
  }

  private static parseApiResponse(data: unknown): Record<string, unknown> {
    const mapped = mapValue(data)
    if (mapped != null) return mapped
    throw new Error('接口返回了非 JSON 内容')
  }

  private static parseSearchSongs(data: unknown): RawSong[] {
    const json = DefaultMusicProvider.parseApiResponse(data)
    const envelopeData = mapValue(json['data'])
    const items = envelopeData?.['items']
    if (!Array.isArray(items)) return []
    return items
      .filter((item) => mapValue(item) != null)
      .map((item) => DefaultMusicProvider.parseSong(item))
  }

  private static parseSong(data: unknown): RawSong {
    const song = mapValue(data) ?? {}
    const album = mapValue(song['album'])
    const artists = listValue(song['artists']) ?? []
    const artistNames = artists
      .map((artist) => mapValue(artist)?.['name']?.toString())
      .filter((name): name is string => name != null && name !== '')
      .join(' / ')

    return {
      id: song['id']?.toString() ?? '',
      source: song['provider']?.toString() ?? DefaultMusicProvider.defaultSource,
      title: song['title']?.toString() ?? '未知歌曲',
      artist:
        artistNames === ''
          ? song['artist']?.toString() ?? '未知艺人'
          : artistNames,
      album:
        album?.['name']?.toString() ??
        album?.['title']?.toString() ??
        song['album']?.toString() ??
        '',
      duration: song['duration'] ?? song['durationSeconds'] ?? 0,
      coverUrl:
        song['cover']?.toString() ??
        album?.['picUrl']?.toString() ??
        album?.['cover']?.toString() ??
        '',
      lyrics: song['lyrics']?.toString() ?? song['lyric']?.toString() ?? '',
    }
  }

  private static parsePlaylist(data: unknown): RawSong {
    const playlist = mapValue(data) ?? {}
    const creator = mapValue(playlist['creator'])
    const songs = listValue(playlist['songs']) ?? []
    const songCount = intValue(playlist['songCount'])
    const playCount = intValue(playlist['playCount'])
    const creatorName = creator?.['nickname']?.toString() ?? ''
    const detailParts = [
      songCount > 0 ? `${songCount} 首歌曲` : '',
      playCount > 0 ? `${compactCount(playCount)} 次播放` : '',
      creatorName,
    ].filter((part) => part !== '')

    return {
      id: playlist['id']?.toString() ?? '',
      source:
        playlist['provider']?.toString() ?? DefaultMusicProvider.defaultSource,
      title:
        playlist['title']?.toString() ??
        playlist['name']?.toString() ??
        '未知歌单',
      subtitle: detailParts.join(' • '),
      coverUrl:
        playlist['cover']?.toString() ??
        playlist['picUrl']?.toString() ??
        playlist['coverUrl']?.toString() ??
        '',
      songCount,
      playCount,
      songs: songs
        .filter((item) => mapValue(item) != null)
        .map((item) => DefaultMusicProvider.parseSong(item)),
    }
  }

  private static parsePlayUrl(json: Record<string, unknown>): string {
    const data = mapValue(json['data'])
    const audio = mapValue(data?.['audio'])
    const url = audio?.['url']?.toString()
    if (url == null || url === '') {
      throw new Error(json['message']?.toString() ?? '未获取到播放地址')
    }
    return url
  }
}

function compactCount(value: number): string {
  if (value >= 10000) {
    const count = value / 10000
    const text =
      count >= 100 ? String(Math.round(count)) : count.toFixed(1)
    return `${text.replace(/\.0$/, '')}万`
  }
  return String(value)
}
