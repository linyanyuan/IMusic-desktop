/**
 * ChKSz 多音源客户端 + Provider（网易云 / QQ 音乐 / 酷狗音乐）—— 移植自
 * lib/services/chksz_music_client.dart、lib/services/chksz_music_provider.dart
 * 并同步移动端跨源取链、配额观测与下载阶梯能力。
 *
 * ID 约定（必须与移动端一致，保证同步的收藏/歌单解析到同一来源）：
 *   网易云单曲: `chksz:163:{neteaseSongId}`
 *   QQ 音乐单曲: `chksz:qq:{mid}`
 *   酷狗单曲: `chksz:kugou:{id}`
 *   网易云歌单: `chksz:playlist:{neteasePlaylistId}`
 *
 * Key 解析优先级：Key 池 > 运行时 provider（设置页） > 环境变量 CHKSZ_API_KEY。
 */

import type { MusicProvider, RawSong } from './musicProvider'
import type { DownloadQuality, PlaybackUrl } from './models'
import { playbackUrl } from './models'
import { CHKSZ_DAILY_QUOTA_PER_KEY, type ChkszKeyPool } from './chkszKeyPool'
import { formatUserError } from '../state/errorMessage'

/** 未配置 ChKSz API key 时抛出；UI 提示去设置页填写，播放绝不能回退 B 站（配置错误而非源故障） */
export class ChkszApiKeyMissingError extends Error {
  constructor(message = '未配置 ChKSz API 密钥，请在设置中填写') {
    super(message)
    this.name = 'ChkszApiKeyMissingError'
  }
}

/**
 * ChKSz 响应中的额度/限流信息。额度以服务端响应头为准，客户端不自行递减。
 * 当前文档口径：每个 Key 每日免费额度 400 次；实际剩余值由响应头返回。
 */
export interface ChkszQuotaSnapshot {
  /** 服务端公布的每分钟上限，如 20 */
  rateLimit?: number
  /** 当前 Key 的免费额度剩余次数 */
  freeRemaining?: number
  /** 付费额度剩余次数 */
  paidRemaining?: number
  /** Retry-After 秒数 */
  retryAfterSeconds?: number
  /** 观测时间，Unix epoch ms */
  observedAt: number
}

export type ChkszApiErrorKind =
  | 'bad_request'
  | 'auth'
  | 'quota'
  | 'banned'
  | 'rate_limit'
  | 'not_found'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'protocol'
  | 'unknown'

/** ChKSz 业务错误（HTTP 200 但 `code != 200`）或 HTTP 4xx 客户端/鉴权错误 */
export class ChkszApiError extends Error {
  /**
   * 真实 HTTP 状态；业务体 code 不写入此字段（业务 code 与 HTTP status 是两套命名空间，
   * 避免业务 code 401 误触发 Key 池冷却）。
   */
  readonly status?: number
  /** 业务体 code（可为纯整数字符串 code 归一后的数字） */
  readonly code?: number
  /** 便于调用方决定是否换 key、等待或停止重试 */
  readonly kind: ChkszApiErrorKind
  /** 服务端原始错误信息，便于 UI/日志准确解释 */
  readonly serverMessage?: string
  /** 限流时服务端要求等待的秒数 */
  readonly retryAfterSeconds?: number
  /** 该错误对应的额度观测 */
  readonly quota?: ChkszQuotaSnapshot

  constructor(
    message: string,
    status?: number,
    options: {
      code?: number
      kind?: ChkszApiErrorKind
      serverMessage?: string
      retryAfterSeconds?: number
      quota?: ChkszQuotaSnapshot
    } = {},
  ) {
    super(message)
    this.name = 'ChkszApiError'
    this.status = status
    this.code = options.code
    this.kind = options.kind ?? 'unknown'
    this.serverMessage = options.serverMessage
    this.retryAfterSeconds = options.retryAfterSeconds
    this.quota = options.quota
  }
}

/**
 * ChKSz 传输层/上游服务端瞬时错误（网络断连或 HTTP 5xx）。
 * 不继承 ChkszApiError：既不会触发 Key 池冷却换 key，也不会阻断音质降级与 Hybrid 的 B 站回退。
 */
export class ChkszTransportError extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ChkszTransportError'
    this.status = status
  }
}

/** 仅 HTTP 401 表示单 Key 凭据失效；403/429 不轮换，业务 code 不算。 */
export function isKeyFailureStatus(status: number | undefined): boolean {
  return status === 401
}

export type ChkszApiKeyProvider = () => string

export interface ChkszMusicClientOptions {
  baseUrl?: string
  /** 运行时 key provider（应用设置）；未配置时返回空串 */
  apiKeyProvider?: ChkszApiKeyProvider
  /** 静态 key（等价于传入返回该值的 provider） */
  apiKey?: string
  /**
   * Key 池（设置页多条 key）；有可用 key 时优先走池并做失效切换，
   * 池为空时回落到 apiKeyProvider / apiKey / 环境变量
   */
  keyPool?: ChkszKeyPool
  /** 搜索整体超时，毫秒；默认 12s */
  searchTimeout?: number
  /** 酷狗上游搜索常比网易云/QQ慢；独立放宽预算，默认 30s */
  kugouSearchTimeout?: number
}

/** ChKSz QQ/酷狗文档支持的原生音质档位。 */
export type ChkszMusicSize = 'master' | 'hires' | 'flac' | '320k' | '128k'

interface UrlHit {
  url: string
  picUrl: string
}

type UrlAttempt =
  | { hit: UrlHit | null; fatal: false; error: null }
  | { hit: null; fatal: boolean; error: unknown }

/** 调用方已选出播放地址，不再需要此请求；不能当作网络错误或 Key 失效。 */
class ChkszRequestCancelledError extends Error {}
/** 单次请求的超时；与配置/额度错误区分，允许继续尝试下一档。 */
export class ChkszRequestTimeoutError extends Error {
  constructor(message?: string) {
    super(message)
    this.name = 'ChkszRequestTimeoutError'
  }
}

const DEFAULT_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
  Accept: 'application/json, text/javascript, */*; q=0.01',
}

/** 编译期/环境注入的 key（Electron 下读 process.env.CHKSZ_API_KEY）；仓库内不硬编码 */
function envKey(): string {
  const proc = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process
  return proc?.env?.['CHKSZ_API_KEY'] ?? ''
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

/** 明确表示「这首歌没有歌词」的占位词，出现在正文行首才算 */
const LYRIC_PLACEHOLDER_PREFIX =
  /^(纯音乐|暂无歌词|无歌词|歌词获取失败|该歌曲没有歌词|此歌曲为没有填词的纯音乐)/
/** 只有元信息标签、没有任何正文行的 LRC 视为空歌词（`[ti:歌名]` 不算歌词） */
const LYRIC_METADATA_LINE = /^\[[a-zA-Z#]+:[^\]]*\]$/
/** 时间戳标签（`[00:01.00]`）—— 判占位前先去掉 */
const LYRIC_TIMESTAMP_TAG = /\[[^\]]*\]/g
/** 署名行：`作词 : X` / `作曲：X` / `Composer: X`，不参与「有没有正文」判定 */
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

/** 网络错误可能包含完整请求地址（含 Key）；保留原因前先去掉敏感内容。 */
function crossSourceErrorStatus(error: unknown): string | number {
  if (error instanceof ChkszApiError) {
    return error.status ?? error.code ?? error.kind
  }
  if (error instanceof ChkszTransportError) {
    return error.status ?? 'network'
  }
  if (error instanceof ChkszRequestTimeoutError) {
    return 'timeout'
  }
  return 'network'
}

function networkErrorDetail(error: unknown, key: string): string {
  let detail = 'unknown'
  if (error instanceof Error) {
    detail = `${error.name}: ${error.message}`
  } else if (typeof error === 'string') {
    detail = error
  }
  const cause = error instanceof Error ? (error as Error & { cause?: unknown }).cause : null
  if (isRecord(cause)) {
    if (typeof cause['message'] === 'string') detail += `; cause: ${cause['message']}`
    if (typeof cause['code'] === 'string') detail += `; code: ${cause['code']}`
  }

  const encodedKey = new URLSearchParams({ apikey: key }).toString().slice('apikey='.length)
  const variants = [
    key,
    encodedKey,
    encodedKey.replace(/\+/g, '%20'),
    JSON.stringify(key).slice(1, -1),
  ]
    .filter((value) => value !== '')
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  detail = detail.replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
  if (variants.length > 0) detail = detail.replace(new RegExp(variants.join('|'), 'gi'), '[key]')
  return detail.replace(/[\r\n\u2028\u2029]+/g, ' ').slice(0, 500)
}

/**
 * ChKSz 多音源 API（https://api.chksz.com）薄客户端。
 * HTTP 用全局 fetch + AbortController 超时（对应 Dart dio 的 connect/receive timeout
 * 及 `.timeout()` 包装）。
 */
export class ChkszMusicClient {
  static readonly defaultBaseUrl = 'https://api.chksz.com'
  static readonly idPrefix = 'chksz:'
  static readonly songIdPrefix = 'chksz:163:'
  static readonly qqSongIdPrefix = 'chksz:qq:'
  static readonly kugouSongIdPrefix = 'chksz:kugou:'
  static readonly playlistIdPrefix = 'chksz:playlist:'

  /** 环境注入 key（`CHKSZ_API_KEY`）；仓库内不硬编码 */
  static readonly envApiKey: string = envKey()

  /** 并发取链固定使用两档：高音质优先，普通音质备选。 */
  static readonly qualityLadder: readonly [string, string] = ['exhigh', 'standard']

  /**
   * 单次取链探测上限（毫秒）。
   * 实测 `/api/163_music` 响应波动很大，放宽到 10s，配合 hedge 竞速使用。
   */
  static readonly urlAttemptTimeout = 10000

  /** 高音质持续较慢时再启动普通音质，避免所有播放都消耗两次请求。 */
  static readonly urlHedgeDelayMs = 1500

  /** B 站标题回退解析阶段（`resolveBilibiliPlaybackId`）超时上限（毫秒） */
  static readonly fallbackTimeout = 12000

  /** searchSongs 页大小；与搜索 UI 的每页提示对齐，保证 load-more 分页对齐 */
  static readonly searchPageSize = 20

  /** QQ/酷狗端点无 offset 分页，一次最多取 50 首 */
  static readonly crossSourceSearchLimit = 50

  /** QQ/酷狗在线播放优先 320k/128k（避免无损 flac 慢请求拖卡起播；flac 专留给下载）。 */
  static readonly crossSourcePlaybackSizeLadder: readonly ChkszMusicSize[] = ['320k', '128k']

  /** QQ/酷狗在线播放 320k 慢响应时并行启动 128k 的宽限延迟（毫秒）。 */
  static readonly crossSourcePlaybackHedgeDelayMs = 1500

  /** 每档有独立上限，不能让单档请求吃完整轮预算、饿死下一档。 */
  static readonly crossSourcePlaybackAttemptTimeout = 5000
  static readonly crossSourcePlaybackTimeout = 15000
  /** 下载模式跨源（QQ/酷狗）无损链接生成偏慢，放宽单档与总超时以对齐网易云下载 */
  static readonly crossSourceDownloadAttemptTimeout = 10000
  static readonly crossSourceDownloadTimeout = 20000

  /** 下载专用跨源音质阶梯（由高到低逐档降级） */
  static readonly crossSourceDownloadLadders: Record<DownloadQuality, readonly ChkszMusicSize[]> = {
    lossless: ['flac', '320k', '128k'],
    high: ['320k', '128k'],
    standard: ['128k'],
  }

  /** 下载专用网易云音质阶梯（由高到低逐档降级） */
  static readonly neteaseDownloadLadders: Record<DownloadQuality, readonly string[]> = {
    lossless: ['lossless', 'exhigh', 'standard'],
    high: ['exhigh', 'standard'],
    standard: ['standard'],
  }

  /** 网易云下载阶梯整体超时上限（毫秒），避免三档各 10s 叠成 30s 卡死回退 */
  static readonly neteaseDownloadTimeout = 20000

  /**
   * 当前账户页额度口径：每个 Key 每日 400 次。
   * 仅作为文档/界面说明；是否可用必须以 ChKSz 响应头和 402 为准。
   */
  static readonly documentedDailyFreeQuotaPerKey = CHKSZ_DAILY_QUOTA_PER_KEY

  /** 非搜索请求的默认超时（毫秒）；lyric / playlist 在弱网下常需 3-8s，放宽到 20s */
  static readonly defaultRequestTimeout = 20000

  /** 单次逻辑请求最多换几条 key；只会用于 HTTP 401，不能绕过账户/IP 限制 */
  static readonly maxKeyAttempts = 3

  /** 429 遵守 Retry-After 的最长等待，防止服务端给出异常超长值 */
  static readonly maxRetryAfterMs = 60_000

  readonly baseUrl: string
  readonly searchTimeout: number
  readonly kugouSearchTimeout: number
  private readonly apiKeyProvider: ChkszApiKeyProvider
  private readonly keyPool: ChkszKeyPool | null
  private readonly quotaByKey = new Map<string, ChkszQuotaSnapshot>()
  private lastQuotaKey = ''

  constructor(options: ChkszMusicClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? ChkszMusicClient.defaultBaseUrl
    this.apiKeyProvider =
      options.apiKeyProvider ?? (() => options.apiKey ?? ChkszMusicClient.envApiKey)
    this.keyPool = options.keyPool ?? null
    this.searchTimeout = options.searchTimeout ?? 12000
    this.kugouSearchTimeout = options.kugouSearchTimeout ?? 30000
  }

  /** 最近一次服务端额度观测；省略 key 时，非空池取最近观测，单 Key 取当前配置。 */
  getQuota(key?: string): ChkszQuotaSnapshot | undefined {
    const observedKey =
      key ?? (this.keyPool != null && this.keyPool.size > 0 ? this.lastQuotaKey : this.apiKey)
    const snapshot = this.quotaByKey.get(observedKey.trim())
    return snapshot == null ? undefined : { ...snapshot }
  }

  /** 运行时设置优先于环境注入 */
  private get apiKey(): string {
    const configured = this.apiKeyProvider().trim()
    if (configured !== '') return configured
    return ChkszMusicClient.envApiKey
  }

  // === ID helpers（必须与移动端约定一致） ===

  static isChkszId(id: string): boolean {
    return id.startsWith(ChkszMusicClient.idPrefix)
  }

  static isChkszSongId(id: string): boolean {
    return id.startsWith(ChkszMusicClient.songIdPrefix)
  }

  static isChkszQqSongId(id: string): boolean {
    return id.startsWith(ChkszMusicClient.qqSongIdPrefix)
  }

  static isChkszKugouSongId(id: string): boolean {
    return id.startsWith(ChkszMusicClient.kugouSongIdPrefix)
  }

  static isChkszPlayableSongId(id: string): boolean {
    return (
      ChkszMusicClient.isChkszSongId(id) ||
      ChkszMusicClient.isChkszQqSongId(id) ||
      ChkszMusicClient.isChkszKugouSongId(id)
    )
  }

  static isChkszPlaylistId(id: string): boolean {
    return id.startsWith(ChkszMusicClient.playlistIdPrefix)
  }

  static buildSongId(neteaseId: string): string {
    return `${ChkszMusicClient.songIdPrefix}${neteaseId}`
  }

  static buildQqSongId(mid: string): string {
    return `${ChkszMusicClient.qqSongIdPrefix}${mid}`
  }

  static buildKugouSongId(id: string): string {
    return `${ChkszMusicClient.kugouSongIdPrefix}${id}`
  }

  static buildPlaylistId(neteaseId: string): string {
    return `${ChkszMusicClient.playlistIdPrefix}${neteaseId}`
  }

  /** `chksz:163:{id}` → `{id}`；其他形式返回 null */
  static parseSongId(id: string): string | null {
    if (!id.startsWith(ChkszMusicClient.songIdPrefix)) return null
    const rest = id.substring(ChkszMusicClient.songIdPrefix.length)
    return rest === '' ? null : rest
  }

  /** `chksz:qq:{mid}` → `{mid}`；其他形式返回 null */
  static parseQqSongId(id: string): string | null {
    if (!id.startsWith(ChkszMusicClient.qqSongIdPrefix)) return null
    const rest = id.substring(ChkszMusicClient.qqSongIdPrefix.length)
    return rest === '' ? null : rest
  }

  /** `chksz:kugou:{id}` → `{id}`；其他形式返回 null */
  static parseKugouSongId(id: string): string | null {
    if (!id.startsWith(ChkszMusicClient.kugouSongIdPrefix)) return null
    const rest = id.substring(ChkszMusicClient.kugouSongIdPrefix.length)
    return rest === '' ? null : rest
  }

  /** `chksz:playlist:{id}` → `{id}`；其他形式返回 null */
  static parsePlaylistId(id: string): string | null {
    if (!id.startsWith(ChkszMusicClient.playlistIdPrefix)) return null
    const rest = id.substring(ChkszMusicClient.playlistIdPrefix.length)
    return rest === '' ? null : rest
  }

  // === 搜索 ===

  /**
   * 搜索网易云单曲，offset 分页（`offset = (page - 1) * searchPageSize`）。
   * 结果按 id 去重。
   */
  async searchSongs(query: string, page = 1): Promise<RawSong[]> {
    const q = query.trim()
    if (q === '') return []
    const safePage = page < 1 ? 1 : page
    const data = await this.getJson(
      '/api/163_search',
      {
        keyword: q,
        limit: ChkszMusicClient.searchPageSize,
        ...(safePage > 1
          ? { offset: (safePage - 1) * ChkszMusicClient.searchPageSize }
          : {}),
      },
      this.searchTimeout,
    )

    const songs = this.extractSongs(data)
    const seen = new Set<string>()
    const results: RawSong[] = []
    for (const song of songs) {
      const id = song['id']?.toString() ?? ''
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      results.push(song)
    }
    return results
  }

  /**
   * QQ 音乐搜索。QQ/酷狗没有 offset 分页，UI 只请求第一页并隐藏加载更多。
   */
  async searchQQSongs(query: string, page = 1): Promise<RawSong[]> {
    const q = query.trim()
    if (q === '' || page > 1) return []
    const data = await this.getJson(
      '/api/qq_music',
      { msg: q, num: ChkszMusicClient.crossSourceSearchLimit, type: 'json' },
      this.searchTimeout,
    )
    return this.extractCrossSourceSongs(data, 'qq')
  }

  /** 酷狗音乐搜索；该端点没有 offset 分页。 */
  async searchKugouSongs(query: string, page = 1): Promise<RawSong[]> {
    const q = query.trim()
    if (q === '' || page > 1) return []
    const data = await this.getJson(
      '/api/kugou_music',
      { msg: q, type: 'json' },
      this.kugouSearchTimeout,
    )
    return this.extractCrossSourceSongs(data, 'kugou')
  }

  /** `data` 可能是 `{ "songs": [...], "total": N }` 或直接是数组 */
  private extractSongs(data: Record<string, unknown>): RawSong[] {
    const rawData = data['data']
    const rows: unknown[] = []
    if (isRecord(rawData)) {
      const songs = rawData['songs']
      if (Array.isArray(songs)) rows.push(...songs)
    } else if (Array.isArray(rawData)) {
      rows.push(...rawData)
    }

    const songs: RawSong[] = []
    for (const row of rows) {
      if (!isRecord(row)) continue
      const mapped = ChkszMusicClient.mapSearchItem(row)
      if (mapped != null) songs.push(mapped)
    }
    return songs
  }

  private extractCrossSourceSongs(
    data: Record<string, unknown>,
    source: 'qq' | 'kugou',
  ): RawSong[] {
    const rows = Array.isArray(data['list']) ? data['list'] : []
    const result: RawSong[] = []
    const seen = new Set<string>()
    for (const row of rows) {
      if (!isRecord(row)) continue
      const rawId = (row['mid'] ?? row['id'])?.toString().trim() ?? ''
      const title = (row['name'] ?? row['title'])?.toString().trim() ?? ''
      if (rawId === '' || title === '') continue
      const id =
        source === 'qq'
          ? ChkszMusicClient.buildQqSongId(rawId)
          : ChkszMusicClient.buildKugouSongId(rawId)
      if (seen.has(id)) continue
      seen.add(id)
      const duration = durationMsFor(row['interval'] ?? row['duration'])
      result.push({
        id,
        title,
        artist: artistText(row['singer'] ?? row['artist']),
        album: albumName(row['album']),
        ...(duration > 0 ? { duration } : {}),
        ...(source === 'qq' && row['mid'] != null ? { mid: rawId } : {}),
        resultType: 'song',
        source: source === 'qq' ? 'qqmusic' : 'kugou',
        sourceLabel: `ChKSz · ${source === 'qq' ? 'QQ音乐' : '酷狗'}`,
        metaSource: 'ChKSz',
        playbackSource: 'chksz',
      })
    }
    return result
  }

  /**
   * 网易云搜索行 → 应用 song map；不可用返回 null。
   * 搜索行封面在顶层 `picUrl`；歌单曲目用 `al.picUrl`。
   */
  static mapSearchItem(raw: Record<string, unknown>): RawSong | null {
    const id = raw['id']?.toString() ?? ''
    const name = raw['name']?.toString().trim() ?? ''
    if (id === '' || name === '') return null

    const albumRaw = raw['al'] ?? raw['album']
    const coverUrl = picUrlOf(raw) ?? picUrlOf(albumRaw)
    const durationMs = dtMs(raw['dt'] ?? raw['duration'])

    return {
      id: ChkszMusicClient.buildSongId(id),
      title: name,
      artist: artistText(raw['ar'] ?? raw['artists']),
      album: albumName(albumRaw),
      ...(coverUrl != null ? { coverUrl } : {}),
      ...(durationMs > 0 ? { duration: durationMs } : {}),
      resultType: 'song',
      source: 'chksz',
      sourceLabel: 'ChKSz · 网易云',
      metaSource: 'ChKSz',
      playbackSource: 'chksz',
    }
  }

  // === 跨源详情/歌词 ===

  async getQQSongDetail(
    mid: string,
    options: { timeoutMs?: number; signal?: AbortSignal; size?: ChkszMusicSize } = {},
  ): Promise<RawSong> {
    const value = mid.trim()
    if (value === '') return { id: '' }
    const data = await this.getJson(
      '/api/qq_music',
      { mid: value, ...(options.size == null ? {} : { size: options.size }), type: 'json' },
      options.timeoutMs ?? ChkszMusicClient.defaultRequestTimeout,
      options.signal,
    )
    return ChkszMusicClient.mapCrossSourceDetail(data, 'qq', value)
  }

  async getKugouSongDetail(
    id: string,
    options: { timeoutMs?: number; signal?: AbortSignal; size?: ChkszMusicSize } = {},
  ): Promise<RawSong> {
    const value = id.trim()
    if (value === '') return { id: '' }
    const data = await this.getJson(
      '/api/kugou_music',
      { id: value, type: 'json', ...(options.size == null ? {} : { size: options.size }) },
      options.timeoutMs ?? ChkszMusicClient.defaultRequestTimeout,
      options.signal,
    )
    return ChkszMusicClient.mapCrossSourceDetail(data, 'kugou', value)
  }

  private static mapCrossSourceDetail(
    data: Record<string, unknown>,
    source: 'qq' | 'kugou',
    rawId: string,
  ): RawSong {
    const id =
      source === 'qq'
        ? ChkszMusicClient.buildQqSongId(rawId)
        : ChkszMusicClient.buildKugouSongId(rawId)
    const title = data['name']?.toString().trim() ?? ''
    const lyrics = lyricText(data['lrc'])
    const duration = durationMsFor(data['interval'] ?? data['duration'])
    const cover = toHttps(data['cover']?.toString().trim() ?? '')
    return {
      id,
      title,
      artist: artistText(data['singer'] ?? data['artist']),
      album: albumName(data['album']),
      ...(duration > 0 ? { duration } : {}),
      ...(cover !== '' ? { coverUrl: cover } : {}),
      ...(data['url'] != null ? { url: data['url'].toString() } : {}),
      ...(isUsableLyric(lyrics) ? { lyrics } : {}),
      ...(source === 'qq' ? { mid: rawId } : {}),
      resultType: 'song',
      source: source === 'qq' ? 'qqmusic' : 'kugou',
      sourceLabel: `ChKSz · ${source === 'qq' ? 'QQ音乐' : '酷狗'}`,
      metaSource: 'ChKSz',
      playbackSource: 'chksz',
    }
  }

  // === 播放地址 ===

  /**
   * 高音质先请求；1.5 秒仍未完成时并发尝试普通音质，先拿到的有效地址即可播放。
   * 高音质明确无地址或瞬时失败时立即降档；系统性错误仍上抛，胜出后取消其他请求。
   * 支持 `chksz:163:`、`chksz:qq:`、`chksz:kugou:`。
   */
  async getPlayUrl(songId: string): Promise<PlaybackUrl> {
    const qqMid = ChkszMusicClient.parseQqSongId(songId)
    const kugouId = ChkszMusicClient.parseKugouSongId(songId)
    if (qqMid != null || kugouId != null) {
      return this.getCrossSourcePlayUrlHedged(
        songId,
        qqMid,
        kugouId,
        ChkszMusicClient.crossSourcePlaybackSizeLadder,
      )
    }

    const neteaseId = ChkszMusicClient.parseSongId(songId)
    if (neteaseId == null) {
      throw new Error(`invalid chksz song id: ${songId}`)
    }

    const [preferredLevel, fallbackLevel] = ChkszMusicClient.qualityLadder
    const controller = new AbortController()
    const attempt = async (level: string): Promise<UrlAttempt> => {
      try {
        const hit = await this.fetchUrl(neteaseId, level, controller.signal)
        return { hit, fatal: false, error: null }
      } catch (error) {
        if (controller.signal.aborted) return { hit: null, fatal: false, error }
        if (
          error instanceof ChkszApiKeyMissingError ||
          (error instanceof ChkszApiError && !isQualityLevelMiss(error))
        ) {
          return { hit: null, fatal: true, error }
        }
        console.log(`[ChKSz] url level=${level} unavailable: ${error}`)
        return { hit: null, fatal: false, error }
      }
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    let fallback: Promise<UrlAttempt> | null = null
    let startFallback = () => {}
    const fallbackResult = new Promise<UrlAttempt>((resolve) => {
      startFallback = () => {
        if (timer != null) clearTimeout(timer)
        timer = null
        fallback ??= attempt(fallbackLevel)
        void fallback.then(resolve)
      }
      timer = setTimeout(startFallback, ChkszMusicClient.urlHedgeDelayMs)
    })
    const preferred = attempt(preferredLevel).then((result) => {
      if (result.hit == null && !result.fatal) startFallback()
      return result
    })

    try {
      const first = await Promise.race([
        preferred.then((result) => ({ result, preferred: true })),
        fallbackResult.then((result) => ({ result, preferred: false })),
      ])
      let hit = first.result.hit
      if (hit == null) {
        // 备选先失败不能打断还可能成功的高音质；高音质的系统性错误则立即上抛。
        if (first.preferred && first.result.fatal) throw first.result.error
        const other = await (first.preferred ? fallbackResult : preferred)
        if (other.hit != null) {
          hit = other.hit
        } else {
          if (other.fatal) throw other.error
          if (first.result.fatal) throw first.result.error
          const lastError = first.preferred
            ? other.error ?? first.result.error
            : first.result.error ?? other.error
          throw new Error(
            `ChKSz 未返回播放地址 (${songId})${lastError == null ? '' : `: ${lastError}`}`,
          )
        }
      }

      const normalized = toHttps(hit.url)
      return playbackUrl(normalized, {
        headers: {},
        lyrics: '',
        resolvedId: songId,
        coverUrl: hit.picUrl,
      })
    } finally {
      if (timer != null) clearTimeout(timer)
      controller.abort()
    }
  }

  /**
   * 下载专用按最高音质降级取链（不与播放竞速混用）。
   */
  async getDownloadUrl(songId: string, quality: DownloadQuality): Promise<PlaybackUrl> {
    const qqMid = ChkszMusicClient.parseQqSongId(songId)
    const kugouId = ChkszMusicClient.parseKugouSongId(songId)
    if (qqMid != null || kugouId != null) {
      return this.getCrossSourceUrlByLadder(
        songId,
        qqMid,
        kugouId,
        ChkszMusicClient.crossSourceDownloadLadders[quality],
      )
    }

    const neteaseId = ChkszMusicClient.parseSongId(songId)
    if (neteaseId == null) {
      throw new Error(`invalid chksz song id: ${songId}`)
    }

    const levels = ChkszMusicClient.neteaseDownloadLadders[quality]
    const deadline = Date.now() + ChkszMusicClient.neteaseDownloadTimeout
    let lastError: unknown = null
    for (const level of levels) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break
      try {
        const hit = await this.fetchUrl(
          neteaseId,
          level,
          undefined,
          Math.min(remainingMs, ChkszMusicClient.urlAttemptTimeout),
        )
        if (hit != null && hit.url.trim() !== '') {
          return playbackUrl(toHttps(hit.url), {
            headers: {},
            lyrics: '',
            resolvedId: songId,
            coverUrl: hit.picUrl,
          })
        }
      } catch (error) {
        if (
          error instanceof ChkszApiKeyMissingError ||
          (error instanceof ChkszApiError && !isQualityLevelMiss(error))
        ) {
          throw error
        }
        console.log(`[ChKSz] download level=${level} unavailable: ${error}`)
        lastError = error
      }
    }
    if (Date.now() >= deadline && lastError == null) {
      throw new ChkszRequestTimeoutError(
        `ChKSz 网易云下载取链超时 (${ChkszMusicClient.neteaseDownloadTimeout}ms)`,
      )
    }
    throw new Error(
      `ChKSz 未返回下载地址 (${songId})${lastError == null ? '' : `: ${lastError}`}`,
    )
  }

  /**
   * QQ/酷狗在线播放取链（320k 优先，1.5s 未回或失败时并行 hedge 128k）。
   * 仅用于在线播放；下载仍走 `getCrossSourceUrlByLadder` 严格串行保最高音质。
   */
  private async getCrossSourcePlayUrlHedged(
    songId: string,
    qqMid: string | null,
    kugouId: string | null,
    ladder: readonly ChkszMusicSize[],
  ): Promise<PlaybackUrl> {
    if (ladder.length < 2) {
      return this.getCrossSourceUrlByLadder(songId, qqMid, kugouId, ladder)
    }
    const [preferredSize, fallbackSize] = ladder as readonly [ChkszMusicSize, ChkszMusicSize]
    const source = qqMid != null ? 'QQ' : '酷狗'
    const controller = new AbortController()

    type CrossAttempt =
      | { hit: PlaybackUrl | null; fatal: false; error: unknown }
      | { hit: null; fatal: true; error: unknown }

    const attempt = async (size: ChkszMusicSize): Promise<CrossAttempt> => {
      const startedAt = Date.now()
      try {
        const options = {
          size,
          timeoutMs: ChkszMusicClient.crossSourcePlaybackAttemptTimeout,
          signal: controller.signal,
        }
        const detail =
          qqMid != null
            ? await this.getQQSongDetail(qqMid, options)
            : await this.getKugouSongDetail(kugouId as string, options)
        const url = detail['url']?.toString().trim() ?? ''
        if (url !== '') {
          return {
            hit: playbackUrl(toHttps(url), {
              headers: {},
              lyrics: detail['lyrics']?.toString() ?? '',
              resolvedId: songId,
              coverUrl: detail['coverUrl']?.toString() ?? '',
            }),
            fatal: false,
            error: null,
          }
        }
        console.log(`[ChKSz] ${source} size=${size} 无播放地址 elapsed=${Date.now() - startedAt}ms`)
        return { hit: null, fatal: false, error: null }
      } catch (error) {
        if (controller.signal.aborted) return { hit: null, fatal: false, error }
        console.log(
          `[ChKSz] ${source} size=${size} status=${crossSourceErrorStatus(error)} elapsed=${Date.now() - startedAt}ms`,
        )
        if (!isCrossSourceUpstreamFailure(error)) {
          return { hit: null, fatal: true, error }
        }
        return { hit: null, fatal: false, error }
      }
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    let fallback: Promise<CrossAttempt> | null = null
    let startFallback = () => {}
    const fallbackResult = new Promise<CrossAttempt>((resolve) => {
      startFallback = () => {
        if (timer != null) clearTimeout(timer)
        timer = null
        fallback ??= attempt(fallbackSize)
        void fallback.then(resolve)
      }
      timer = setTimeout(startFallback, ChkszMusicClient.crossSourcePlaybackHedgeDelayMs)
    })

    const preferred = attempt(preferredSize).then((result) => {
      if (result.hit == null && !result.fatal) startFallback()
      return result
    })

    try {
      const first = await Promise.race([
        preferred.then((result) => ({ result, preferred: true })),
        fallbackResult.then((result) => ({ result, preferred: false })),
      ])
      if (first.result.hit != null) return first.result.hit
      if (first.preferred && first.result.fatal) throw first.result.error

      const other = await (first.preferred ? fallbackResult : preferred)
      if (other.hit != null) return other.hit
      if (other.fatal) throw other.error
      if (first.result.fatal) throw first.result.error

      const lastError = first.preferred
        ? other.error ?? first.result.error
        : first.result.error ?? other.error
      if (lastError != null) throw lastError
      throw new Error(`ChKSz 未返回播放地址 (${songId})`)
    } finally {
      if (timer != null) clearTimeout(timer)
      controller.abort()
    }
  }

  private async getCrossSourceUrlByLadder(
    songId: string,
    qqMid: string | null,
    kugouId: string | null,
    ladder: readonly ChkszMusicSize[],
  ): Promise<PlaybackUrl> {
    const source = qqMid != null ? 'QQ' : '酷狗'
    const deadline = Date.now() + ChkszMusicClient.crossSourceDownloadTimeout
    let lastUpstreamError: unknown = null
    for (const size of ladder) {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) break
      const startedAt = Date.now()
      try {
        const options = {
          size,
          timeoutMs: Math.min(remainingMs, ChkszMusicClient.crossSourceDownloadAttemptTimeout),
        }
        const detail =
          qqMid != null
            ? await this.getQQSongDetail(qqMid, options)
            : await this.getKugouSongDetail(kugouId as string, options)
        const url = detail['url']?.toString().trim() ?? ''
        if (url !== '') {
          return playbackUrl(toHttps(url), {
            headers: {},
            lyrics: detail['lyrics']?.toString() ?? '',
            resolvedId: songId,
            coverUrl: detail['coverUrl']?.toString() ?? '',
          })
        }
        console.log(`[ChKSz] ${source} size=${size} 无播放地址 elapsed=${Date.now() - startedAt}ms`)
      } catch (error) {
        console.log(
          `[ChKSz] ${source} size=${size} status=${crossSourceErrorStatus(error)} elapsed=${Date.now() - startedAt}ms`,
        )
        if (!isCrossSourceUpstreamFailure(error)) throw error
        lastUpstreamError = error
      }
    }
    if (lastUpstreamError != null) throw lastUpstreamError
    if (Date.now() >= deadline) {
      throw new ChkszRequestTimeoutError(
        `ChKSz ${source} 取链超时 (${ChkszMusicClient.crossSourceDownloadTimeout}ms)`,
      )
    }
    throw new Error(`ChKSz 未返回播放地址 (${songId})`)
  }

  /**
   * 歌曲详情走解析接口（API 没有独立详情接口；163_music 在 url 之外
   * 还返回 name/artist/album/picUrl）。
   */
  async getSongDetail(songId: string): Promise<RawSong> {
    const neteaseId = ChkszMusicClient.parseSongId(songId)
    if (neteaseId == null) return { id: songId }
    try {
      const data = await this.getJson('/api/163_music', {
        id: neteaseId,
        level: ChkszMusicClient.qualityLadder[0],
        type: 'json',
      })
      const rawData = data['data']
      if (!isRecord(rawData)) return { id: songId }
      return {
        id: songId,
        title: rawData['name']?.toString() ?? '',
        artist: artistText(rawData['artist']),
        album: albumName(rawData['album']),
        coverUrl: toHttps(rawData['picUrl']?.toString().trim() ?? ''),
        resultType: 'song',
        source: 'chksz',
        sourceLabel: 'ChKSz · 网易云',
      }
    } catch {
      return { id: songId }
    }
  }

  private async fetchUrl(
    neteaseId: string,
    level: string,
    signal?: AbortSignal,
    timeoutMs: number = ChkszMusicClient.urlAttemptTimeout,
  ): Promise<UrlHit | null> {
    const data = await this.getJson(
      '/api/163_music',
      { id: neteaseId, level, type: 'json' },
      timeoutMs,
      signal,
    )
    const rawData = data['data']
    if (!isRecord(rawData)) return null
    const url = rawData['url']?.toString().trim() ?? ''
    if (url === '') return null
    const picUrl = rawData['picUrl']?.toString().trim() ?? ''
    return { url, picUrl: picUrl === '' ? '' : toHttps(picUrl) }
  }

  // === 歌词 ===

  /** 网易云 LRC；原文为空时回退翻译歌词，兼容 `{ lyric }` 对象与字符串 */
  async getLyric(
    songId: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const neteaseId = ChkszMusicClient.parseSongId(songId)
    if (neteaseId == null) return ''
    const data = await this.getJson(
      '/api/163_lyric',
      { id: neteaseId },
      options.timeoutMs ?? ChkszMusicClient.defaultRequestTimeout,
      options.signal,
    )
    const rawData = data['data']
    if (!isRecord(rawData)) return ''
    const lrc = lyricText(rawData['lrc'])
    if (lrc !== '' && lrc !== 'null') return lrc
    const tlyric = lyricText(rawData['tlyric'])
    if (tlyric === '' || tlyric === 'null') return ''
    return tlyric
  }

  // === 歌单 ===

  /** 歌单详情；曲目映射为 `chksz:163:` 歌曲 id */
  async getPlaylist(playlistId: string, limit?: number): Promise<RawSong> {
    const neteaseId = ChkszMusicClient.parsePlaylistId(playlistId)
    if (neteaseId == null) {
      throw new Error(`invalid chksz playlist id: ${playlistId}`)
    }
    const data = await this.getJson('/api/163_playlist', { id: neteaseId })
    const playlist = ChkszMusicClient.mapPlaylist(data['data'], neteaseId)
    // 歌单接口没有部分加载参数；本地切片
    if (limit != null && limit > 0) {
      const songs = playlist['songs']
      if (Array.isArray(songs) && songs.length > limit) {
        playlist['songs'] = songs.slice(0, limit)
        playlist['songCount'] = limit
      }
    }
    return playlist
  }

  static mapPlaylist(raw: unknown, fallbackId = ''): RawSong {
    if (!isRecord(raw)) return { resultType: 'playlist' }

    const tracks: unknown[] = [
      ...(Array.isArray(raw['songs']) ? (raw['songs'] as unknown[]) : []),
      ...(Array.isArray(raw['tracks']) ? (raw['tracks'] as unknown[]) : []),
    ]
    const songs: RawSong[] = []
    const seen = new Set<string>()
    for (const track of tracks) {
      if (!isRecord(track)) continue
      const mapped = ChkszMusicClient.mapSearchItem(track)
      if (mapped == null) continue
      const id = mapped['id']?.toString() ?? ''
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      songs.push(mapped)
    }

    const creator = raw['creator']
    const coverUrl = picUrlOf(raw)
    const rawId = ChkszMusicClient.neteaseIdOf(raw).trim() || fallbackId.trim()

    return {
      id: ChkszMusicClient.buildPlaylistId(rawId),
      title: raw['name']?.toString() ?? '',
      artist: isRecord(creator) ? (creator['nickname']?.toString() ?? '') : '',
      songs,
      resultType: 'playlist',
      songCount: songs.length,
      ...(coverUrl != null ? { coverUrl } : {}),
      source: 'chksz',
      sourceLabel: 'ChKSz · 网易云',
    }
  }

  static neteaseIdOf(map: Record<string, unknown>): string {
    return map['id']?.toString() ?? ''
  }

  // === 传输层 ===

  /**
   * 带 `apikey` 的 GET JSON。未配置 key 时在发请求前抛
   * ChkszApiKeyMissingError；业务错误（`code` 存在且 != 200）抛 ChkszApiError；
   * HTTP 5xx 与网络断连抛 ChkszTransportError。
   *
   * Key 池非空时走池路径（轮询 + 401 失效切换），池为空时保持原有单 key 语义。
   */
  private async getJson(
    path: string,
    query: Record<string, string | number>,
    timeoutMs: number = ChkszMusicClient.defaultRequestTimeout,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const pool = this.keyPool
    if (pool != null && pool.size > 0) {
      return this.getJsonWithPool(path, query, timeoutMs, pool, signal)
    }
    const key = this.apiKey
    if (key === '') {
      throw new ChkszApiKeyMissingError()
    }
    return this.requestJson(path, query, timeoutMs, key, signal)
  }

  /**
   * Key 池路径：仅 HTTP 401 表示单 Key 凭据错误，允许切换池内下一条。
   * 402 额度耗尽、403 封禁、429 账户/IP 限流、5xx/断连、业务体非 200 都立即上抛。
   */
  private async getJsonWithPool(
    path: string,
    query: Record<string, string | number>,
    timeoutMs: number,
    pool: ChkszKeyPool,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const attempts = Math.min(pool.size, ChkszMusicClient.maxKeyAttempts)
    const deadline = Date.now() + timeoutMs
    const tried = new Set<string>()
    let lastError: ChkszApiError | null = null
    for (let i = 0; i < attempts; i += 1) {
      if (signal?.aborted) throw new ChkszRequestCancelledError()
      const key = pool.acquire()
      // 全池冷却时 acquire 会返回最早到期的那条；同一请求不重复试同一条 key
      if (key == null || tried.has(key)) break
      tried.add(key)
      try {
        const remainingMs = deadline - Date.now()
        if (remainingMs <= 0) {
          throw new ChkszRequestTimeoutError(`ChKSz 请求超时 (${timeoutMs}ms)`)
        }
        const data = await this.requestJson(path, query, remainingMs, key, signal)
        if (signal?.aborted) throw new ChkszRequestCancelledError()
        pool.reportSuccess(key)
        return data
      } catch (e) {
        if (signal?.aborted) throw new ChkszRequestCancelledError()
        if (!(e instanceof ChkszApiError) || !isKeyFailureStatus(e.status)) throw e
        pool.reportFailure(key)
        lastError = e
      }
    }
    if (lastError != null) throw lastError
    throw new ChkszApiError('ChKSz 请求失败：Key 池未产生可用请求（内部状态异常）')
  }

  /** 单条 key 的实际请求（含 429 Retry-After 自动退避重试，池路径与单 key 路径共用） */
  private async requestJson(
    path: string,
    query: Record<string, string | number>,
    timeoutMs: number,
    key: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const startedAt = Date.now()
    try {
      return await this.requestJsonAttempt(path, query, timeoutMs, key, signal)
    } catch (error) {
      if (
        !(error instanceof ChkszApiError) ||
        error.kind !== 'rate_limit' ||
        error.status !== 429 ||
        error.retryAfterSeconds == null ||
        signal?.aborted
      ) {
        throw error
      }
      const requestedWaitMs = Math.max(0, Math.ceil(error.retryAfterSeconds * 1000))
      // 超过客户端允许的等待上限时不能提前重试；把 429 原样交给上层。
      const elapsedMs = Math.max(0, Date.now() - startedAt)
      const remainingMs = Math.max(0, timeoutMs - elapsedMs)
      if (
        requestedWaitMs > ChkszMusicClient.maxRetryAfterMs ||
        requestedWaitMs >= remainingMs
      ) {
        throw error
      }
      const waitMs = requestedWaitMs
      if (waitMs > 0) await delayWithAbort(waitMs, signal)
      return this.requestJsonAttempt(path, query, Math.max(1, remainingMs - waitMs), key, signal)
    }
  }

  private async requestJsonAttempt(
    path: string,
    query: Record<string, string | number>,
    timeoutMs: number,
    key: string,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) throw new ChkszRequestCancelledError()
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries({ ...query, apikey: key })) {
      params.set(k, String(v))
    }
    const url = `${this.baseUrl}${path}?${params.toString()}`

    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort)
    const timer = setTimeout(abort, timeoutMs)
    const startedAt = Date.now()
    try {
      const response = await fetch(url, {
        headers: DEFAULT_HEADERS,
        signal: controller.signal,
      })
      if (signal?.aborted) throw new ChkszRequestCancelledError()
      const responseHeaders = (response as Response & { headers?: Headers }).headers
      const quota = readQuotaHeaders(responseHeaders)
      if (
        quota.rateLimit != null ||
        quota.freeRemaining != null ||
        quota.paidRemaining != null ||
        quota.retryAfterSeconds != null
      ) {
        const previous = this.quotaByKey.get(key)
        this.quotaByKey.set(key, {
          ...quota,
          rateLimit: quota.rateLimit ?? previous?.rateLimit,
          freeRemaining: quota.freeRemaining ?? previous?.freeRemaining,
          paidRemaining: quota.paidRemaining ?? previous?.paidRemaining,
        })
        this.lastQuotaKey = key
      }
      if (this.keyPool != null) {
        this.keyPool.reportQuota(key, {
          freeRemaining: quota.freeRemaining,
          paidRemaining: quota.paidRemaining,
          observedAt: quota.observedAt,
        })
      }

      // HTTP 5xx 属于上游瞬时故障 → ChkszTransportError；4xx 保留状态码供 Key 池与调用方判定
      if (!response.ok) {
        if (response.status >= 500) {
          throw new ChkszTransportError(
            `ChKSz 请求失败 (HTTP ${response.status})`,
            response.status,
          )
        }
        let serverMessage = ''
        try {
          const clone = (response as Response & { clone?: () => Response }).clone?.()
          const errorBody = clone == null ? null : await clone.json()
          if (isRecord(errorBody)) serverMessage = errorBody['msg']?.toString().trim() ?? ''
        } catch {
          /* some gateway errors are HTML/plain text */
        }
        throw httpError(response.status, serverMessage, quota)
      }

      let data: unknown
      try {
        data = await response.json()
      } catch (error) {
        if (controller.signal.aborted) throw error
        throw new ChkszApiError('ChKSz 响应格式错误', undefined, { kind: 'protocol', quota })
      }
      if (signal?.aborted) throw new ChkszRequestCancelledError()
      if (!isRecord(data)) {
        throw new ChkszApiError('ChKSz 响应格式错误', undefined, { kind: 'protocol', quota })
      }
      const rawCode = data['code']
      let code: number | null = null
      if (typeof rawCode === 'number') {
        code = Number.isFinite(rawCode) ? rawCode : null
      } else if (typeof rawCode === 'string' && /^[+-]?\d+$/.test(rawCode.trim())) {
        code = Number.parseInt(rawCode.trim(), 10)
      }
      if (code !== null && code !== 200) {
        throw businessError(code, data['msg']?.toString().trim() ?? '', quota)
      }
      return data
    } catch (error) {
      if (signal?.aborted) throw new ChkszRequestCancelledError()
      if (controller.signal.aborted) {
        const elapsed = Date.now() - startedAt
        console.log(`[ChKSz] 请求超时 ${timeoutMs}ms (实际 ${elapsed}ms) path=${path}`)
        throw new ChkszRequestTimeoutError(`ChKSz 请求超时 (${timeoutMs}ms)`)
      }
      if (error instanceof ChkszApiError || error instanceof ChkszTransportError) throw error
      console.log(`[ChKSz] 请求失败 path=${path}: ${networkErrorDetail(error, key)}`)
      // 网络层失败（无响应）—— 抛 ChkszTransportError，与 HTTP 5xx 一致不阻断降级/回退
      throw new ChkszTransportError('ChKSz 请求失败 (HTTP 连接错误)')
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
    }
  }
}

/**
 * 「这首歌在该音质下没有地址」——上游返回 `code: 404` 且 msg 形如
 * `Music URL not found, song may be unavailable at this quality level`。
 *
 * 这是**单音质**信号（降一档常常就有），与 key 错/限流这类系统性错误不同，
 * 不能直接上抛、放弃整条音质阶梯。
 */
export function isQualityLevelMiss(error: ChkszApiError): boolean {
  return /quality level|music url not found/i.test(error.message)
}

/**
 * ChKSz QQ/酷狗文档把 502/504 定义为上游连接失败或超时。
 * QQ/酷狗按音质降级只针对这些临时上游错误或单音质 404；鉴权、额度、限流和其他业务错误保持原样上抛。
 */
function isCrossSourceUpstreamFailure(error: unknown): boolean {
  if (error instanceof ChkszRequestTimeoutError) return true
  if (error instanceof ChkszTransportError) {
    return error.status === 502 || error.status === 504
  }
  if (!(error instanceof ChkszApiError)) return false
  return (
    error.status === 502 ||
    error.status === 504 ||
    error.code === 502 ||
    error.code === 504 ||
    ((error.status === 404 || error.code === 404) && isQualityLevelMiss(error))
  )
}

/** 上游取链故障可以回退播放源；账户、额度、限流等错误应交给用户处理。 */
export function isChkszPlaybackSourceFailure(error: unknown): boolean {
  return (
    error instanceof ChkszTransportError ||
    isCrossSourceUpstreamFailure(error) ||
    (error instanceof ChkszApiError &&
      (error.kind === 'network' || error.kind === 'unavailable' || error.kind === 'server'))
  )
}

/** QQ interval / 酷狗 duration 的数值单位均为秒；不能靠数值大小猜成毫秒。 */
function durationMsFor(value: unknown): number {
  if (value == null) return 0
  const text = String(value).trim()
  const clock = /^(\d+):([0-5]\d)$/.exec(text)
  if (clock != null) return (Number(clock[1]) * 60 + Number(clock[2])) * 1000
  const seconds = Number(text)
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0
}

function parseHeaderNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name)?.trim() ?? ''
  if (raw === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function readQuotaHeaders(headers: Headers | undefined): ChkszQuotaSnapshot {
  return {
    rateLimit: headers == null ? undefined : parseHeaderNumber(headers, 'X-RateLimit-Limit'),
    freeRemaining:
      headers == null ? undefined : parseHeaderNumber(headers, 'X-Quota-Free-Remaining'),
    paidRemaining:
      headers == null ? undefined : parseHeaderNumber(headers, 'X-Quota-Paid-Remaining'),
    retryAfterSeconds: headers == null ? undefined : parseRetryAfter(headers.get('Retry-After')),
    observedAt: Date.now(),
  }
}

function parseRetryAfter(raw: string | null): number | undefined {
  const value = raw?.trim() ?? ''
  if (value === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

function businessError(
  code: number,
  serverMessage: string,
  quota: ChkszQuotaSnapshot,
): ChkszApiError {
  const message = serverMessage !== '' ? serverMessage : `ChKSz 业务错误 (code=${code})`
  return new ChkszApiError(message, undefined, {
    code,
    kind: classifyError(code),
    serverMessage: message,
    quota,
  })
}

function classifyError(status: number): ChkszApiErrorKind {
  if (status === 400) return 'bad_request'
  if (status === 401) return 'auth'
  if (status === 402) return 'quota'
  if (status === 403) return 'banned'
  if (status === 404) return 'not_found'
  if (status === 429) return 'rate_limit'
  if (status === 503) return 'unavailable'
  if (status >= 500) return 'server'
  return 'unknown'
}

function httpError(
  status: number,
  serverMessage: string,
  quota: ChkszQuotaSnapshot,
): ChkszApiError {
  const fallback =
    status === 400
      ? 'ChKSz 请求参数错误，请检查歌曲标识'
      : status === 401
        ? 'ChKSz API 密钥无效或已失效，请在设置中检查'
        : status === 402
          ? 'ChKSz 每日额度已用尽，请等待额度重置后再试'
          : status === 403
            ? 'ChKSz 账号、Key 或当前网络被禁止访问'
            : status === 404
              ? 'ChKSz 接口或歌曲资源不存在'
              : status === 429
                ? 'ChKSz 请求过于频繁，请稍后重试（HTTP 429）'
                : status === 503
                  ? 'ChKSz 服务暂时不可用，请稍后重试'
                  : `ChKSz 请求失败 (HTTP ${status})`
  const message = serverMessage !== '' ? serverMessage : fallback
  return new ChkszApiError(message, status, {
    kind: classifyError(status),
    serverMessage,
    retryAfterSeconds: quota.retryAfterSeconds,
    quota,
  })
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(new ChkszRequestCancelledError())
    }
    const done = () => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }
    timer = setTimeout(done, ms)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

// === 共享映射 helpers（对应 client 的静态私有方法） ===

function artistText(raw: unknown): string {
  if (Array.isArray(raw)) {
    return raw
      .map(singleArtistName)
      .filter((name) => name !== '')
      .join(' / ')
  }
  return singleArtistName(raw)
}

function singleArtistName(raw: unknown): string {
  if (isRecord(raw)) {
    const name = (raw['name'] ?? raw['nickname'] ?? raw['userName'])?.toString()
    return name?.trim() ?? ''
  }
  return raw?.toString().trim() ?? ''
}

function albumName(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (isRecord(raw)) return raw['name']?.toString().trim() ?? ''
  return ''
}

function lyricText(raw: unknown): string {
  if (typeof raw === 'string') return raw.trim()
  if (isRecord(raw)) return raw['lyric']?.toString().trim() ?? ''
  return ''
}

function picUrlOf(raw: unknown): string | null {
  if (!isRecord(raw)) return null
  const pic = (raw['picUrl'] ?? raw['coverImgUrl'] ?? raw['pic'])?.toString().trim() ?? ''
  if (pic === '') return null
  return toHttps(pic)
}

function toHttps(url: string): string {
  if (url.startsWith('http://')) return `https://${url.substring(7)}`
  return url
}

/** 网易云时长（`dt`）是毫秒；兼容秒（>1000 按毫秒，避免误伤 1~10s 短音轨） */
function dtMs(value: unknown): number {
  if (value == null) return 0
  const n =
    typeof value === 'number' ? value : Number.parseFloat(value.toString().trim())
  if (!Number.isFinite(n) || n <= 0) return 0
  return n > 1000 ? Math.round(n) : Math.round(n * 1000)
}

/** 用 patch 中的非空字段覆盖 base，不让空串抹掉已有缓存值 */
export function mergeNonEmptySongFields(
  base: RawSong | undefined,
  patch: RawSong,
): RawSong {
  const merged: RawSong = { ...(base ?? {}) }
  for (const [key, value] of Object.entries(patch)) {
    if (value == null) continue
    if (typeof value === 'string' && value.trim() === '') continue
    merged[key] = value
  }
  return merged
}

/**
 * 跨源详情算不算「拿到了东西」：有标题、可用歌词或封面任意一项即可。
 * 不能把三者都为空的行写进缓存（避免负缓存）。
 */
function hasCrossSourceDetailContent(row: RawSong): boolean {
  return (
    (row['title']?.toString().trim() ?? '') !== '' ||
    isUsableLyric(row['lyrics']?.toString() ?? '') ||
    (row['coverUrl']?.toString().trim() ?? '') !== ''
  )
}

/**
 * 跨源详情算不算「够用」：歌词可用 + 有封面。
 * 只拿到其中一项时下一次仍值得再问一次（空词/空封面不能变成永久命中）。
 */
function hasCrossSourceLyricsAndCover(row: RawSong): boolean {
  const lyrics = row['lyrics']?.toString() ?? ''
  const cover = row['coverUrl']?.toString().trim() ?? ''
  return isUsableLyric(lyrics) && cover !== ''
}

/** 这个字段值算不算带上了内容：空串 / 0 时长 / null 都不算。 */
function isUsefulCrossSourceValue(key: string, value: unknown): boolean {
  if (value == null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return false
    return key === 'duration' ? value > 0 : true
  }
  return true
}

/**
 * 把详情行合进已有行：**非空字段优先**，`id` 永远用调用方的播放 id。
 */
function mergeCrossSourceRow(
  base: RawSong | null | undefined,
  detail: RawSong,
  id: string,
): RawSong {
  const merged: RawSong = { ...(base ?? {}) }
  for (const [key, value] of Object.entries(detail)) {
    if (key === 'id') continue
    if (!isUsefulCrossSourceValue(key, value)) continue
    merged[key] = value
  }
  merged['id'] = id
  return merged
}

// ================= Provider =================

/**
 * `ChkszMusicProvider.getCrossSourceDetail` 的选项。
 *
 * 补歌词/封面只需要「详情」，不需要无损音频：默认走 128k，
 * 避免一次 FLAC 取链失败把同一条响应里的 LRC 和封面一起拖没。
 */
export interface ChkszSongDetailOptions {
  timeoutMs?: number
  signal?: AbortSignal
  size?: ChkszMusicSize
}

export interface ChkszMusicProviderOptions {
  client?: ChkszMusicClient
  /** 运行时 key provider（设置页）；等价于 new ChkszMusicClient({ apiKeyProvider }) */
  apiKeyProvider?: ChkszApiKeyProvider
  /** 静态 key */
  apiKey?: string
  /** Key 池（设置页多条 key）；非空时优先于 apiKey/apiKeyProvider */
  keyPool?: ChkszKeyPool
  baseUrl?: string
}

/**
 * ChKSz 多音源 provider —— `chksz:` 前缀 id 的搜索（网易云/QQ/酷狗）、直链播放、下载取链、歌词与歌单。
 *
 * 播放失败在 Hybrid 层回退 B 站按标题匹配，绝不在本 provider 内回退。
 */
export class ChkszMusicProvider implements MusicProvider {
  private readonly client: ChkszMusicClient
  private readonly cache = new Map<string, RawSong>()

  constructor(options: ChkszMusicProviderOptions = {}) {
    this.client =
      options.client ??
      new ChkszMusicClient({
        baseUrl: options.baseUrl,
        apiKeyProvider: options.apiKeyProvider,
        apiKey: options.apiKey,
        keyPool: options.keyPool,
      })
  }

  getQuota(key?: string): ChkszQuotaSnapshot | undefined {
    return this.client.getQuota(key)
  }

  async searchSongs(query: string, page = 1): Promise<RawSong[]> {
    const results = await this.client.searchSongs(query, page)
    this.cacheSongs(results)
    return results
  }

  async searchQQSongs(query: string, page = 1): Promise<RawSong[]> {
    const results = await this.client.searchQQSongs(query, page)
    this.cacheSongs(results)
    return results
  }

  async searchKugouSongs(query: string, page = 1): Promise<RawSong[]> {
    const results = await this.client.searchKugouSongs(query, page)
    this.cacheSongs(results)
    return results
  }

  getPlayUrl(id: string): Promise<PlaybackUrl> {
    return this.client.getPlayUrl(id)
  }

  getDownloadUrl(id: string, quality: DownloadQuality): Promise<PlaybackUrl> {
    return this.client.getDownloadUrl(id, quality)
  }

  getLyric(
    songId: string,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    return this.client.getLyric(songId, options)
  }

  async getLyrics(
    song: RawSong,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const existing = song['lyrics']?.toString().trim() ?? ''
    if (existing !== '' && isUsableLyric(existing)) return existing
    const id = song['id']?.toString() ?? ''
    if (ChkszMusicClient.isChkszSongId(id)) {
      try {
        return await this.client.getLyric(id, options)
      } catch {
        return ''
      }
    }

    // 同 MID/ID 的详情已经取过词就直接复用（Hybrid 的补全与本方法共用这份缓存）。
    const cachedLyrics = this.cache.get(id)?.['lyrics']?.toString().trim() ?? ''
    if (isUsableLyric(cachedLyrics)) return cachedLyrics

    // 只取词时无需无损音频；默认 FLAC 取链失败会让同 MID 的 LRC 一起拿不到。
    const detail = await this.getCrossSourceDetail(id, { ...options, size: '128k' })
    const lyrics = detail['lyrics']?.toString().trim() ?? ''
    return isUsableLyric(lyrics) ? lyrics : ''
  }

  /**
   * 跨源（QQ/酷狗）详情 —— **不因搜索缓存而短路**。
   * 搜索行只有标题/歌手/专辑/时长，没有歌词和封面；仅当歌词和封面均齐全时才直接命中缓存。
   */
  async getCrossSourceDetail(
    id: string,
    options: ChkszSongDetailOptions = {},
  ): Promise<RawSong> {
    const qqMid = ChkszMusicClient.parseQqSongId(id)
    const kugouId = ChkszMusicClient.parseKugouSongId(id)
    if (qqMid == null && kugouId == null) return { id }

    const cached = this.cache.get(id)
    if (cached != null && hasCrossSourceLyricsAndCover(cached)) return cached

    try {
      const detail =
        qqMid != null
          ? await this.client.getQQSongDetail(qqMid, {
              size: options.size ?? '128k',
              timeoutMs: options.timeoutMs,
              signal: options.signal,
            })
          : await this.client.getKugouSongDetail(kugouId as string, {
              size: options.size ?? '128k',
              timeoutMs: options.timeoutMs,
              signal: options.signal,
            })
      if (hasCrossSourceDetailContent(detail)) {
        const merged = mergeCrossSourceRow(cached, detail, id)
        this.cache.set(id, merged)
        return merged
      }
    } catch {
      /* 补全失败不阻断：调用方继续用缓存行/最小 id，下次仍可重试 */
    }
    return cached ?? { id }
  }

  async getSongDetail(id: string): Promise<RawSong> {
    const qqMid = ChkszMusicClient.parseQqSongId(id)
    const kugouId = ChkszMusicClient.parseKugouSongId(id)
    if (qqMid != null || kugouId != null) {
      return this.getCrossSourceDetail(id)
    }

    // ChKSz API 没有独立详情接口；解析接口（163_music）在播放地址之外
    // 返回 name/artist/album/picUrl。优先用缓存行，否则问客户端。
    const cached = this.cache.get(id)
    if (cached != null && (cached['title']?.toString().trim() ?? '') !== '') {
      return cached
    }
    try {
      const detail = await this.client.getSongDetail(id)
      if ((detail['title']?.toString().trim() ?? '') !== '') {
        const merged = mergeNonEmptySongFields(cached, detail)
        this.cache.set(id, merged)
        return merged
      }
    } catch {
      /* ignore */
    }
    return cached ?? { id }
  }

  getPlaylist(id: string, limit?: number): Promise<RawSong> {
    return this.client.getPlaylist(id, limit)
  }

  async getRecommendedSongs(): Promise<RawSong[]> {
    return []
  }

  async getHotPlaylists(_opts?: {
    limit?: number
    offset?: number
  }): Promise<RawSong[]> {
    return []
  }

  rememberSongs(songs: RawSong[]): void {
    this.cacheSongs(songs)
  }

  private cacheSongs(songs: RawSong[]): void {
    for (const song of songs) {
      const id = song['id']?.toString() ?? ''
      if (id === '') continue
      const existing = this.cache.get(id)
      const isCrossSource =
        ChkszMusicClient.parseQqSongId(id) != null ||
        ChkszMusicClient.parseKugouSongId(id) != null
      this.cache.set(
        id,
        existing != null && isCrossSource ? mergeCrossSourceRow(song, existing, id) : song,
      )
    }
  }
}

/**
 * ChKSz provider 解析器：每次取用时按**当前** key 返回 provider，未配置 key 时返回 null。
 */
export type ChkszResolver = () => ChkszMusicProvider | null

/**
 * 构造随设置变化的 ChKSz 解析器。
 *
 * 两种模式：
 * - Key 池非空：池模式。provider 只建一次并长期复用（池对象由 runtime 就地更新，
 *   client 持有的是同一引用），池内增删 key 无需重建服务。
 * - 池为空：原有单 key 模式，按 key 值缓存实例（保留 getSongDetail 的歌曲缓存），
 *   key 变化/清空时立即换成新实例或返回 null。
 */
export function createChkszResolver(
  keyProvider: ChkszApiKeyProvider,
  options: { baseUrl?: string; keyPool?: ChkszKeyPool } = {},
): ChkszResolver {
  const pool = options.keyPool ?? null
  /** 当前 provider 的取值模式：显式记录，不用哨兵字符串与真实 key 共用取值空间 */
  let mode: 'none' | 'pool' | 'single' = 'none'
  /** single 模式下缓存实例对应的 key 值 */
  let singleKey = ''
  let provider: ChkszMusicProvider | null = null
  return () => {
    const activePool = pool != null && pool.size > 0 ? pool : null
    if (activePool != null) {
      if (mode !== 'pool' || provider == null) {
        mode = 'pool'
        singleKey = ''
        provider = new ChkszMusicProvider({ keyPool: activePool, baseUrl: options.baseUrl })
      }
      return provider
    }

    const key = keyProvider().trim()
    if (key === '') {
      mode = 'none'
      singleKey = ''
      provider = null
      return null
    }
    if (mode !== 'single' || provider == null || singleKey !== key) {
      mode = 'single'
      singleKey = key
      provider = new ChkszMusicProvider({ apiKey: key, baseUrl: options.baseUrl })
    }
    return provider
  }
}

/** 「测试连接」的结果 */
export interface ChkszKeyCheck {
  ok: boolean
  message: string
}

/**
 * 验证一个 ChKSz key 是否可用（设置页「测试连接」用）。
 *
 * 打一次真实的 163_search，把鉴权/业务/网络错误翻译成人话 ——
 * 用户填写 key 后能立即知道到底通不通，而不是靠去搜一次猜。
 */
export async function verifyChkszKey(
  apiKey: string,
  options: { baseUrl?: string } = {},
): Promise<ChkszKeyCheck> {
  const trimmed = apiKey.trim()
  if (trimmed === '') return { ok: false, message: '请先填写 API Key' }

  const client = new ChkszMusicClient({
    apiKey: trimmed,
    baseUrl: options.baseUrl,
    searchTimeout: 8000,
  })
  try {
    const songs = await client.searchSongs('周杰伦', 1)
    return songs.length > 0
      ? { ok: true, message: `连接正常，返回 ${songs.length} 首结果` }
      : { ok: true, message: '接口可访问（未返回结果，请试搜其他关键词）' }
  } catch (error) {
    if (error instanceof ChkszApiKeyMissingError) {
      return { ok: false, message: '未配置 API Key' }
    }
    if (
      error instanceof ChkszApiError ||
      error instanceof ChkszTransportError ||
      error instanceof ChkszRequestTimeoutError
    ) {
      return { ok: false, message: formatUserError(error, '连接测试失败，请稍后重试') }
    }
    console.warn(
      `[ChKSz] verifyChkszKey unexpected error: ${networkErrorDetail(error, trimmed)}`,
    )
    return {
      ok: false,
      message: formatUserError(error, '连接测试失败，请稍后重试'),
    }
  }
}
