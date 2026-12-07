/**
 * GDStudio 薄客户端 —— 移植自 lib/services/gdstudio_music_client.dart。
 *
 * 桌面端「单曲」搜索 tab 的首选路径；不稳定的源/空播放地址由
 * Hybrid + Bilibili 兜底。HTTP 用全局 fetch + AbortController 实现超时。
 */

import type { RawSong } from './musicProvider'
import type { DownloadQuality, PlaybackUrl } from './models'
import { playbackUrl } from './models'

const DEFAULT_HEADERS: Record<string, string> = {
  // 浏览器会静默丢弃 User-Agent（forbidden header），Node/undici 下生效
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  Accept: 'application/json, text/javascript, */*; q=0.01',
}

/**
 * GET JSON，整体超时 timeoutMs（Dio 的 connect/receive timeout 合并语义）。
 * 非 2xx 或 JSON 解析失败时抛错（等价 Dio 默认 validateStatus/解析行为）。
 */
async function fetchJson(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  // 外部取消（歌词整体预算/胜者已定）要能真正中断在飞请求，而不只是丢结果
  const forwardAbort = (): void => controller.abort()
  if (signal != null) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  try {
    const res = await fetch(url, { headers, signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

export interface GdStudioMusicClientOptions {
  baseUrl?: string
  sources?: string[]
  /** 单次源搜索整体超时，默认 2500ms（健康时 200-700ms，避免挂起拖死搜索首屏） */
  searchTimeoutMs?: number
  /** 每源 count 查询参数，默认 20 */
  countPerSource?: number
  /** 全部搜索源连续报错（如 HTTP 503）后的短期熔断冷却时长，默认 60000ms */
  searchFailureCooldownMs?: number
  /** 触发搜索熔断所需的连续全源失败次数，默认 2 次 */
  searchFailureThreshold?: number
}

export class GdStudioMusicClient {
  static readonly defaultBaseUrl = 'https://music-api.gdstudio.xyz/api.php'

  /**
   * 第一页顺序。
   *
   * 2026-10 上游回归：joox 的 `types=url` 已恒返回空地址（`{"url":"","br":-1}`），
   * kuwo/tencent/kugou/migu/spotify/deezer 一律 HTTP 400 `Value of \`source\` is not supported`。
   * 目前只有 netease 的 search/url/lyric 均可用，故退化为单源；netease 失效时由
   * Hybrid 的 Bilibili 兜底。
   */
  static readonly defaultSources = ['netease']

  /** 支持 pages/count 做 load-more 的源（netease 实测第 2/3 页返回不同结果） */
  static readonly pageableSources = ['netease']

  static readonly defaultCountPerSource = 20

  static readonly idPrefix = 'gdstudio:'

  /**
   * 单次 url/bitrate 探测上限，慢的源不能拖死播放。
   * 实测 `types=url` 单次请求常要 2–6 秒，放宽到 7s 避免误杀。
   */
  static readonly urlAttemptTimeoutMs = 7000

  /** 取链总预算（播放竞速，毫秒） */
  static readonly streamUrlBudgetMs = 8000

  /** 下载按档降级总预算（毫秒） */
  static readonly downloadUrlBudgetMs = 16000

  /** 下载各音质档位对应的码率尝试顺序 */
  static readonly downloadRateLadders: Record<DownloadQuality, readonly number[]> = {
    lossless: [999, 320, 192, 128],
    high: [320, 192, 128],
    standard: [128, 192],
  }

  /** Dio receiveTimeout 的等价物（普通请求整体超时） */
  static readonly defaultRequestTimeoutMs = 12000

  /** 搜索源持续 5xx / 网络失败后的短期熔断时长（毫秒），避免每次搜索重复撞墙 */
  static readonly defaultSearchFailureCooldownMs = 60_000

  /** 连续全源失败达到该次数才进入熔断，避免偶发抖动误伤 */
  static readonly defaultSearchFailureThreshold = 2

  private readonly baseUrl: string
  private readonly sources: string[]
  private readonly searchTimeoutMs: number
  private readonly countPerSource: number
  private readonly searchFailureCooldownMs: number
  private readonly searchFailureThreshold: number

  /** 同一 query 多页搜索的粘性源 */
  private stickySource: string | null = null
  private stickyQuery: string | null = null
  /** 搜索连续失败计数、短期熔断截止时间与最近一次错误（熔断期上抛，避免掩盖全源故障） */
  private searchFailureStreak = 0
  private searchCooldownUntil = 0
  private lastSearchError: unknown = null

  constructor(opts: GdStudioMusicClientOptions = {}) {
    this.baseUrl = opts.baseUrl ?? GdStudioMusicClient.defaultBaseUrl
    this.sources = opts.sources ?? [...GdStudioMusicClient.defaultSources]
    this.searchTimeoutMs = opts.searchTimeoutMs ?? 2500
    this.countPerSource = opts.countPerSource ?? GdStudioMusicClient.defaultCountPerSource
    this.searchFailureCooldownMs =
      opts.searchFailureCooldownMs ?? GdStudioMusicClient.defaultSearchFailureCooldownMs
    this.searchFailureThreshold = Math.max(
      1,
      Math.floor(opts.searchFailureThreshold ?? GdStudioMusicClient.defaultSearchFailureThreshold),
    )
  }

  /**
   * `gdstudio:{source}:{urlId}` → [source, urlId]
   * 只接受 `gdstudio:{source}:{id}`；早期无 source 的 `gdstudio:{id}` 形态在 Dart 端
   * 同样被拒（两端行为一致，不为兼容旧 id 单方面放宽）。
   */
  static parseSongId(id: string): [string, string] | null {
    if (!id.startsWith(GdStudioMusicClient.idPrefix)) return null
    const rest = id.substring(GdStudioMusicClient.idPrefix.length)
    const sep = rest.indexOf(':')
    if (sep <= 0 || sep >= rest.length - 1) return null
    return [rest.substring(0, sep), rest.substring(sep + 1)]
  }

  static buildSongId(opts: { source: string; mediaId: string }): string {
    return `${GdStudioMusicClient.idPrefix}${opts.source}:${opts.mediaId}`
  }

  static isGdStudioId(id: string): boolean {
    return id.startsWith(GdStudioMusicClient.idPrefix)
  }

  private isImmediateOutageError(error: unknown): boolean {
    if (error instanceof Error) {
      if (error.name === 'AbortError') return true
      if (/\bHTTP 5(?:02|03|04)\b/.test(error.message)) return true
    }
    return false
  }

  private recordSearchSuccess(): void {
    this.searchFailureStreak = 0
    this.searchCooldownUntil = 0
    this.lastSearchError = null
  }

  private recordSearchFailure(error: unknown): void {
    this.searchFailureStreak += 1
    this.lastSearchError = error
    const shouldTrip =
      this.isImmediateOutageError(error) ||
      this.searchFailureStreak >= this.searchFailureThreshold
    if (this.searchFailureCooldownMs > 0 && shouldTrip) {
      this.searchCooldownUntil = Date.now() + this.searchFailureCooldownMs
    }
  }

  /**
   * 搜索首选源。
   * Page 1+: 逐个源取第一页非空结果；第 2 页起的 load-more 由可分页源承担。
   */
  async searchSongs(query: string, page = 1): Promise<RawSong[]> {
    const q = query.trim()
    if (q === '') return []
    if (this.searchFailureCooldownMs > 0 && Date.now() < this.searchCooldownUntil) {
      throw this.lastSearchError instanceof Error
        ? this.lastSearchError
        : new Error('GDStudio 搜索暂时不可用（熔断冷却中）')
    }
    const safePage = page < 1 ? 1 : page

    if (safePage <= 1) {
      let anySucceeded = false
      let lastError: unknown = null
      for (const source of this.sources) {
        try {
          const rows = await this.searchSource(source, q, 1, this.searchTimeoutMs)
          anySucceeded = true
          this.recordSearchSuccess()
          if (rows.length > 0) {
            this.stickySource = source
            this.stickyQuery = q
            return rows
          }
        } catch (e) {
          lastError = e
          console.log(`[GdStudio] search source=${source} page=1 failed: ${e}`)
        }
      }
      if (!anySucceeded && this.sources.length > 0) {
        this.recordSearchFailure(lastError)
      }
      return []
    }

    const pageTarget = this.pageTargetFor(q, safePage)
    let anySucceeded = false
    let lastError: unknown = null
    for (const source of pageTarget.sources) {
      try {
        const rows = await this.searchSource(
          source,
          q,
          pageTarget.sourcePage,
          this.searchTimeoutMs,
        )
        anySucceeded = true
        this.recordSearchSuccess()
        if (rows.length > 0) {
          this.stickySource = source
          this.stickyQuery = q
          return rows
        }
      } catch (e) {
        lastError = e
        console.log(
          `[GdStudio] search source=${source} page=${pageTarget.sourcePage} failed: ${e}`,
        )
      }
    }
    if (!anySucceeded && pageTarget.sources.length > 0) {
      this.recordSearchFailure(lastError)
    }
    return []
  }

  private pageTargetFor(
    query: string,
    page: number,
  ): { sources: string[]; sourcePage: number } {
    const sticky =
      this.stickyQuery === query && this.stickySource != null
        ? this.stickySource
        : null
    const pageableInConfig = this.sources.filter((s) =>
      GdStudioMusicClient.pageableSources.includes(s),
    )
    const fallbackPageable =
      pageableInConfig.length > 0
        ? pageableInConfig
        : GdStudioMusicClient.pageableSources

    if (sticky != null && GdStudioMusicClient.pageableSources.includes(sticky)) {
      return {
        sources: [sticky, ...fallbackPageable.filter((s) => s !== sticky)],
        sourcePage: page,
      }
    }

    // 不可分页源先命中（如 joox）：第一次 load-more → 可分页源第 1 页
    const sourcePage = page - 1 < 1 ? 1 : page - 1
    return { sources: fallbackPageable, sourcePage }
  }

  private async searchSource(
    source: string,
    query: string,
    page: number,
    timeoutMs: number,
  ): Promise<RawSong[]> {
    const params = new URLSearchParams({
      types: 'search',
      source,
      name: query,
      count: String(this.countPerSource),
      pages: String(page < 1 ? 1 : page),
    })
    const data = await fetchJson(
      `${this.baseUrl}?${params.toString()}`,
      timeoutMs,
      DEFAULT_HEADERS,
    )
    if (!Array.isArray(data)) return []

    const songs: RawSong[] = []
    const seen = new Set<string>()
    for (const item of data) {
      if (!isRecord(item)) continue
      const mapped = GdStudioMusicClient.mapSearchItem(item)
      if (mapped == null) continue
      const id = mapped['id']?.toString() ?? ''
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      songs.push(mapped)
    }
    return this.attachCoverUrls(songs)
  }

  /** 通过 CDN hint 或 types=pic 补齐缺失封面（并发，单项 3s 上限） */
  private async attachCoverUrls(songs: RawSong[]): Promise<RawSong[]> {
    if (songs.length === 0) return songs
    return Promise.all(
      songs.map(async (song) => {
        const existing = song['coverUrl']?.toString().trim() ?? ''
        if (existing !== '') return song
        const source = song['gdstudioSource']?.toString() ?? ''
        const picId = song['pic_id']?.toString() ?? ''
        if (source === '' || picId === '') return song

        const hinted = GdStudioMusicClient.coverUrlHint({ source, picId })
        if (hinted != null) {
          return { ...song, coverUrl: hinted }
        }

        try {
          const url = await this.getPicUrl({ source, picId, size: 300 }, 3000)
          if (url != null && url !== '') {
            return { ...song, coverUrl: url }
          }
        } catch {
          /* ignore */
        }
        return song
      }),
    )
  }

  /** API 搜索行 → app 歌曲 map。不可用返回 null。 */
  static mapSearchItem(raw: Record<string, unknown>): RawSong | null {
    const source = raw['source']?.toString().trim() ?? ''
    const urlIdValue = raw['url_id'] ?? raw['id']
    const urlId = urlIdValue?.toString().trim() ?? ''
    const name = raw['name']?.toString().trim() ?? ''
    if (source === '' || urlId === '' || name === '') return null

    const artist = artistText(raw['artist'])
    const album = raw['album']?.toString() ?? ''
    const lyricIdValue = raw['lyric_id']
    const lyricId = lyricIdValue != null ? lyricIdValue.toString() : urlId
    const picId = raw['pic_id']?.toString() ?? ''
    const id = GdStudioMusicClient.buildSongId({ source, mediaId: urlId })
    const durationMs = durationMsFromSearchRow(raw)
    const coverHint = GdStudioMusicClient.coverUrlHint({ source, picId })

    return {
      id,
      title: name,
      artist,
      album,
      resultType: 'song',
      source,
      sourceLabel: `GDStudio · ${source}`,
      metaSource: 'GDStudio',
      playbackSource: source,
      gdstudioSource: source,
      url_id: urlId,
      lyric_id: lyricId,
      pic_id: picId,
      ...(coverHint != null ? { coverUrl: coverHint } : {}),
      ...(durationMs > 0 ? { duration: durationMs } : {}),
      // 优先走 UrlSource 流播（通常无需自定义 header）
      preferDirectUrl: true,
    }
  }

  /** 不发 HTTP 的尽力封面（源专属 CDN）；http 自动升级为 https。 */
  static coverUrlHint(opts: { source: string; picId: string }): string | null {
    const id = opts.picId.trim()
    if (id === '') return null
    if (id.startsWith('http://')) return `https://${id.slice('http://'.length)}`
    if (id.startsWith('https://')) return id

    switch (opts.source) {
      case 'joox':
        return `https://image.joox.com/JOOXcover/0/${id}/300`
      case 'kuwo':
        // pic_id 常形如 "120/79/49/xxx.jpg"
        return `https://img1.kwcdn.kuwo.cn/star/albumcover/${id}`
      case 'bilibili':
        return id.startsWith('//') ? `https:${id}` : null
      default:
        return null
    }
  }

  /**
   * 解析 `gdstudio:` 歌曲 id 的可播放地址。
   *
   * 歌词不在此获取（由 Hybrid.getLyrics 异步获取），拿到流地址即可开播。
   */
  async getPlayUrl(songId: string): Promise<PlaybackUrl> {
    const parsed = GdStudioMusicClient.parseSongId(songId)
    if (parsed == null) {
      throw new Error(`invalid gdstudio id: ${songId}`)
    }
    const [source, mediaId] = parsed

    const url = await this.resolveStreamUrl(source, mediaId)
    if (url == null || url === '') {
      throw new Error(`GDStudio 未返回播放地址 (${source}:${mediaId})`)
    }

    // 相对路径少见；必要时补全
    const absolute = url.startsWith('http')
      ? url
      : `https://music.gdstudio.xyz/${url.replace(/^\//, '')}`

    return playbackUrl(absolute, { resolvedId: songId })
  }

  /**
   * 下载专用按最高音质降级取链（按优先级顺序试，避免竞速拿到低码率）。
   */
  async getDownloadUrl(songId: string, quality: DownloadQuality): Promise<PlaybackUrl> {
    const parsed = GdStudioMusicClient.parseSongId(songId)
    if (parsed == null) {
      throw new Error(`invalid gdstudio id: ${songId}`)
    }
    const [source, mediaId] = parsed
    const rates = GdStudioMusicClient.downloadRateLadders[quality]

    const deadline = Date.now() + GdStudioMusicClient.downloadUrlBudgetMs
    for (const br of rates) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      try {
        const hit = await this.fetchUrl(
          source,
          mediaId,
          br,
          Math.min(remaining, GdStudioMusicClient.urlAttemptTimeoutMs),
        )
        if (hit != null && hit !== '') {
          const absolute = hit.startsWith('http')
            ? hit
            : `https://music.gdstudio.xyz/${hit.replace(/^\//, '')}`
          return playbackUrl(absolute, { resolvedId: songId })
        }
      } catch {
        /* 单档失败继续降档 */
      }
    }
    throw new Error(`GDStudio 未返回下载地址 (${source}:${mediaId})`)
  }

  /**
   * 解析可播放流地址 —— **并行竞速 + 总预算**。
   * 4 个码率同时发起，谁先返回有效地址用谁，胜出或预算到期后立即中止其余在飞请求。
   */
  private async resolveStreamUrl(source: string, mediaId: string): Promise<string | null> {
    const rates = [192, 128, 320, 999]
    const controller = new AbortController()
    const tasks = rates.map((br) =>
      this.fetchUrl(
        source,
        mediaId,
        br,
        GdStudioMusicClient.urlAttemptTimeoutMs,
        controller.signal,
      ).then((hit) => {
        if (hit != null && hit !== '') return hit
        throw new Error(`br=${br} 空地址`)
      }),
    )

    // 任何一个成功即 resolve；全部失败 → null
    const winner = Promise.any(tasks).catch((errors: unknown) => {
      const reasons =
        errors instanceof AggregateError
          ? errors.errors
          : Array.isArray(errors)
            ? errors
            : [errors]
      console.log(
        `[GdStudio] 全部码率取链失败 (${source}:${mediaId}): ${reasons
          .map((e) => (e instanceof Error ? e.message : String(e)))
          .join(' | ')}`,
      )
      return null
    })

    let timer: ReturnType<typeof setTimeout> | null = null
    const budget = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        console.log(
          `[GdStudio] 取链超出预算 ${GdStudioMusicClient.streamUrlBudgetMs}ms (${source}:${mediaId})`,
        )
        resolve(null)
      }, GdStudioMusicClient.streamUrlBudgetMs)
    })

    try {
      return await Promise.race([winner, budget])
    } finally {
      if (timer != null) clearTimeout(timer)
      controller.abort()
    }
  }

  private async fetchUrl(
    source: string,
    mediaId: string,
    br: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const params = new URLSearchParams({
      types: 'url',
      source,
      id: mediaId,
      br: String(br),
    })
    const data = await fetchJson(
      `${this.baseUrl}?${params.toString()}`,
      timeoutMs,
      DEFAULT_HEADERS,
      signal,
    )
    if (!isRecord(data)) return null
    const url = data['url']?.toString().trim() ?? ''
    const brField = data['br']
    if (url === '') return null
    if (brField === -1 || brField === '-1') return null
    return url
  }

  async getLyric(opts: {
    source: string
    lyricId: string
    /** 单次请求超时；不传用客户端默认（歌词链路会传更短的值） */
    timeoutMs?: number
    /** 取消信号：预算到期/已有胜者时中断在飞请求 */
    signal?: AbortSignal
  }): Promise<string> {
    const params = new URLSearchParams({
      types: 'lyric',
      source: opts.source,
      id: opts.lyricId,
    })
    const data = await fetchJson(
      `${this.baseUrl}?${params.toString()}`,
      opts.timeoutMs ?? GdStudioMusicClient.defaultRequestTimeoutMs,
      DEFAULT_HEADERS,
      opts.signal,
    )
    if (!isRecord(data)) return ''
    const lyric = data['lyric']?.toString().trim() ?? ''
    if (
      lyric === '' ||
      lyric === 'NULL' ||
      lyric === 'null' ||
      lyric.includes('歌词获取失败')
    ) {
      return ''
    }
    return lyric
  }

  /** `types=pic` → `{ "url": "https://..." }` */
  async getPicUrl(
    opts: { source: string; picId: string; size?: number },
    timeoutMs: number = GdStudioMusicClient.defaultRequestTimeoutMs,
  ): Promise<string | null> {
    const id = opts.picId.trim()
    if (opts.source.trim() === '' || id === '') return null
    const params = new URLSearchParams({
      types: 'pic',
      source: opts.source,
      id,
      size: String(opts.size ?? 300),
    })
    const data = await fetchJson(
      `${this.baseUrl}?${params.toString()}`,
      timeoutMs,
      DEFAULT_HEADERS,
    )
    if (!isRecord(data)) return null
    const url = data['url']?.toString().trim() ?? ''
    if (url === '') return null
    if (url.startsWith('//')) return `https:${url}`
    return url
  }
}

// ================= 静态工具（对应 Dart 私有静态方法） =================

/** 搜索行很少带时长；尽量读常见可选字段 */
function durationMsFromSearchRow(raw: Record<string, unknown>): number {
  const extra = raw['extra_data']
  const candidates: unknown[] = [
    raw['duration'],
    raw['dt'],
    raw['time'],
    isRecord(extra) ? extra['duration'] : undefined,
    isRecord(extra) ? extra['dt'] : undefined,
  ]
  for (const value of candidates) {
    const ms = coerceDurationMs(value)
    if (ms > 0) return ms
  }
  return 0
}

function coerceDurationMs(value: unknown): number {
  if (value == null) return 0
  if (typeof value === 'number') {
    // 启发式：小于 10000 的值按秒处理
    const n = Math.round(value)
    return n > 10000 ? n : n * 1000
  }
  const text = value.toString().trim()
  if (text === '') return 0
  // Dart int.tryParse：仅接受可选符号 + 纯数字
  if (/^[+-]?\d+$/.test(text)) {
    const asInt = Number.parseInt(text, 10)
    return asInt > 10000 ? asInt : asInt * 1000
  }
  const parts = text.split(':')
  if (parts.length === 2) {
    const m = Number.parseInt(parts[0], 10) || 0
    const s = Number.parseInt(parts[1], 10) || 0
    return (m * 60 + s) * 1000
  }
  if (parts.length === 3) {
    const h = Number.parseInt(parts[0], 10) || 0
    const m = Number.parseInt(parts[1], 10) || 0
    const s = Number.parseInt(parts[2], 10) || 0
    return (h * 3600 + m * 60 + s) * 1000
  }
  return 0
}

function artistText(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw
      .map((e) => e?.toString().trim() ?? '')
      .filter((e) => e !== '')
      .join(' / ')
  }
  return raw?.toString().trim() ?? ''
}
