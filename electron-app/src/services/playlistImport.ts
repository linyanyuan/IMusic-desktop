/**
 * 外部歌单一键导入解析服务（网易云 / QQ 音乐 / 酷狗音乐含酷狗码）。
 *
 * 设计原则：
 * - 纯 TypeScript，零 react-native / DOM 依赖；所有网络请求经可注入 fetch 发出，便于单测。
 * - 只提取元数据并映射为项目原生曲目 ID（gdstudio:netease:* / meting:tencent:* / meting:kugou:*），
 *   不预取音频链接；导入后自动接入现有搜播解耦链路与歌词兜底。
 * - 短链展开严格校验白名单域名，最多 4 跳，防止任意地址重定向。
 */

import type { Song } from './models'
import { songFromJson } from './models'
import { NeteasePublicClient, normalizeNeteaseCover } from './netease'
import { dedupeSongsById } from '../state/songUtils'
import { formatUserError } from '../state/errorMessage'

export type ImportPlatform = 'netease' | 'qq' | 'kugou'

export const PLAYLIST_IMPORT_MAX_SONGS = 500
export const PLAYLIST_IMPORT_DEFAULT_TIMEOUT_MS = 12_000

const SHORTLINK_MAX_REDIRECTS = 4
const NETEASE_DETAIL_BATCH_SIZE = 200
const QQ_PAGE_SIZE = 100
const KUGOU_PAGE_SIZE = 100

/**
 * 酷狗分享口令公开匿名客户端参数（仅用于 t.kugou.com/command/ 换取公开歌单 ID，
 * 非用户个人凭据）。
 */
const KUGOU_COMMAND_PUBLIC_CLIENT = Object.freeze({
  appid: 1001,
  clientver: 9020,
  mid: '21511157a05844bd085308bc76ef3343',
  clienttime: 640612895,
  key: '36164c4015e704673c588ee202b9ecb8',
})

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36'
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

export const IMPORT_PLATFORM_LABELS: Record<ImportPlatform, string> = {
  netease: '网易云音乐',
  qq: 'QQ 音乐',
  kugou: '酷狗音乐',
}

export type PlaylistImportErrorCode =
  | 'invalid_input'
  | 'ambiguous_platform'
  | 'shortlink_failed'
  | 'private_or_not_found'
  | 'empty_playlist'
  | 'network_error'
  | 'upstream_error'

export class PlaylistImportError extends Error {
  readonly code: PlaylistImportErrorCode

  constructor(code: PlaylistImportErrorCode, message: string) {
    super(message)
    this.name = 'PlaylistImportError'
    this.code = code
  }
}

export type KugouRefKind = 'special' | 'code' | 'zlist' | 'gcid'

export type PlaylistImportReference =
  | {
      kind: 'resolved'
      platform: ImportPlatform
      externalId: string
      kugouKind?: KugouRefKind
      kugouFallbackSpecial?: boolean
      extra?: Record<string, string>
    }
  | {
      kind: 'shortlink'
      url: string
      platformHint?: ImportPlatform
    }
  | {
      kind: 'ambiguous'
      rawId: string
      candidates: readonly ImportPlatform[]
    }
  | {
      kind: 'invalid'
      reason: string
    }

export interface PlaylistImportProgress {
  stage: 'resolving_link' | 'fetching_info' | 'fetching_tracks'
  platform?: ImportPlatform
  loaded?: number
  total?: number
}

export interface ImportedPlaylistPreview {
  platform: ImportPlatform
  platformLabel: string
  externalId: string
  name: string
  creator: string
  coverUrl: string
  songs: Song[]
  /** 原歌单宣称总曲目数（含被截断或重复部分） */
  totalCount: number
  /** 自动去重跳过的曲目数 */
  dedupedCount: number
  /** 是否因超过 maxSongs 上限而截断 */
  truncated: boolean
}

export interface PlaylistImportOptions {
  /** 当输入为纯数字无法区分平台时，由用户显式指定的目标平台 */
  preferredPlatform?: ImportPlatform
  /** 单次导入曲目上限，默认 PLAYLIST_IMPORT_MAX_SONGS (500) */
  maxSongs?: number
  /** 单次请求超时（ms） */
  timeoutMs?: number
  /** 取消信号 */
  signal?: AbortSignal
  /** 阶段进度回调 */
  onProgress?: (progress: PlaylistImportProgress) => void
  /** 可注入 fetch，用于单元测试 */
  fetchFn?: typeof fetch
}

// ---------- 通用辅助 ----------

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

function isAllowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return (
    host === '163.com' ||
    host.endsWith('.163.com') ||
    host === '163cn.tv' ||
    host.endsWith('.163cn.tv') ||
    host === '163cn.link' ||
    host.endsWith('.163cn.link') ||
    host === 'qq.com' ||
    host.endsWith('.qq.com') ||
    host === 'kugou.com' ||
    host.endsWith('.kugou.com')
  )
}

function detectPlatformHint(text: string): ImportPlatform | undefined {
  if (/网易云|163cn\.|music\.163\.com/i.test(text)) return 'netease'
  if (/qq音乐|qq\s*music|y\.qq\.com|taoge/i.test(text)) return 'qq'
  if (/酷狗|kugou|歌单码|酷狗码/i.test(text)) return 'kugou'
  return undefined
}

function extractFirstUrl(text: string): string | null {
  const match = text.match(/https?:\/\/[^\s"'<>，。！？、）】\]]+/i)
  if (match == null) return null
  // 去掉末尾常见的标点符号
  return match[0].replace(/[.,;:!?。，；：！？）】\]]+$/, '')
}

function parseQueryParams(url: URL): URLSearchParams {
  // 兼容 hash 路由里的 query，例如 music.163.com/#/playlist?id=12345
  const merged = new URLSearchParams(url.search)
  const hashQueryIndex = url.hash.indexOf('?')
  if (hashQueryIndex >= 0) {
    const hashParams = new URLSearchParams(url.hash.slice(hashQueryIndex + 1))
    hashParams.forEach((value, key) => {
      if (!merged.has(key)) merged.set(key, value)
    })
  }
  return merged
}

function parsePlatformUrl(rawUrl: string, fallbackHint?: ImportPlatform): PlaylistImportReference | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null

  const host = url.hostname.toLowerCase()
  const pathAndHash = `${url.pathname}${url.hash}`
  const params = parseQueryParams(url)

  // ---- 网易云短链 & 正式链接 ----
  if (host === '163cn.tv' || host.endsWith('.163cn.tv') || host === '163cn.link' || host.endsWith('.163cn.link')) {
    return { kind: 'shortlink', url: url.toString(), platformHint: 'netease' }
  }
  if (host === 'music.163.com' || host.endsWith('.163.com')) {
    const idParam = params.get('id')?.trim() ?? ''
    if (/^\d{4,}$/.test(idParam) && /playlist/i.test(pathAndHash)) {
      return { kind: 'resolved', platform: 'netease', externalId: idParam }
    }
    const pathMatch = pathAndHash.match(/playlist\/(\d{4,})/i)
    if (pathMatch != null) {
      return { kind: 'resolved', platform: 'netease', externalId: pathMatch[1] }
    }
  }

  // ---- QQ 音乐短链 & 正式链接 ----
  if (host === 'c6.y.qq.com' || (host.endsWith('.qq.com') && url.pathname.includes('/base/fcgi-bin/u'))) {
    return { kind: 'shortlink', url: url.toString(), platformHint: 'qq' }
  }
  if (host === 'y.qq.com' || host.endsWith('.y.qq.com')) {
    const directParam =
      params.get('id')?.trim() ||
      params.get('disstid')?.trim() ||
      params.get('tid')?.trim() ||
      ''
    if (/^\d{5,}$/.test(directParam)) {
      return { kind: 'resolved', platform: 'qq', externalId: directParam }
    }
    const pathMatch = pathAndHash.match(/(?:playlist|taoge)\/(\d{5,})/i)
    if (pathMatch != null) {
      return { kind: 'resolved', platform: 'qq', externalId: pathMatch[1] }
    }
  }

  // ---- 酷狗短链 & 正式链接 ----
  if (
    /^t\d+\.kugou\.com$/i.test(host) ||
    (host.endsWith('kugou.com') && /\/share\/[a-z0-9]+/i.test(url.pathname) && !url.pathname.endsWith('.html'))
  ) {
    return { kind: 'shortlink', url: url.toString(), platformHint: 'kugou' }
  }
  if (host === 'kugou.com' || host.endsWith('.kugou.com')) {
    const gcid =
      params.get('global_collection_id')?.trim() ||
      params.get('gcid')?.trim() ||
      (pathAndHash.match(/(gcid_[a-zA-Z0-9]+|collection_[0-9_a-zA-Z]+)/)?.[1] ?? '')
    if (gcid !== '') {
      return {
        kind: 'resolved',
        platform: 'kugou',
        externalId: gcid,
        kugouKind: 'gcid',
        extra: {
          ...(params.get('uid') ? { uid: params.get('uid')!.trim() } : {}),
          ...(params.get('listid') ? { listid: params.get('listid')!.trim() } : {}),
        },
      }
    }

    const specialParam = params.get('specialid')?.trim() ?? ''
    if (/^\d{3,}$/.test(specialParam)) {
      return { kind: 'resolved', platform: 'kugou', externalId: specialParam, kugouKind: 'special' }
    }
    const specialPath = pathAndHash.match(/(?:special\/single|plist\/list)\/(\d{3,})/i)
    if (specialPath != null) {
      return { kind: 'resolved', platform: 'kugou', externalId: specialPath[1], kugouKind: 'special' }
    }

    const listId = params.get('listid')?.trim() ?? ''
    const uid = params.get('uid')?.trim() ?? ''
    if (/^\d+$/.test(listId) && /^\d+$/.test(uid)) {
      return {
        kind: 'resolved',
        platform: 'kugou',
        externalId: `${uid}:${listId}`,
        kugouKind: 'zlist',
        extra: {
          listid: listId,
          uid,
          ...(params.get('type') ? { type: params.get('type')!.trim() } : {}),
          ...(params.get('sign') ? { sign: params.get('sign')!.trim() } : {}),
        },
      }
    }
    // 兜底：酷狗某些分享页本身仍可通过 HTML 提取 gcid / specialid
    if (/kugou\.com/i.test(host)) {
      return { kind: 'shortlink', url: url.toString(), platformHint: 'kugou' }
    }
  }

  if (fallbackHint != null && isAllowedHost(host)) {
    return { kind: 'shortlink', url: url.toString(), platformHint: fallbackHint }
  }
  return null
}

/**
 * 纯函数：解析用户粘贴的歌单分享文案 / 链接 / 酷狗码 / 纯数字 ID。
 */
export function parsePlaylistImportInput(
  rawInput: string,
  preferredPlatform?: ImportPlatform,
): PlaylistImportReference {
  const text = rawInput.trim()
  if (text === '') {
    return { kind: 'invalid', reason: '请粘贴歌单分享链接或酷狗歌单码' }
  }

  const hint = detectPlatformHint(text)

  // 1) 显式酷狗码（分享文案常同时包含链接与酷狗码；酷狗码解析往往比 H5 链接更稳，优先提取）
  const kugouCodeMatch = text.match(/(?:酷狗码|歌单码)[\s：:【\[]*(\d{5,12})/i)
  if (kugouCodeMatch != null) {
    return {
      kind: 'resolved',
      platform: 'kugou',
      externalId: kugouCodeMatch[1],
      kugouKind: 'code',
    }
  }

  // 2) 链接提取
  const url = extractFirstUrl(text)
  if (url != null) {
    const parsedUrl = parsePlatformUrl(url, hint ?? preferredPlatform)
    if (parsedUrl != null) return parsedUrl
    return {
      kind: 'invalid',
      reason: '暂不支持该链接，请粘贴网易云、QQ 音乐或酷狗音乐的歌单分享链接',
    }
  }

  // 3) 直接粘贴酷狗 global_collection_id / gcid
  const gcidMatch = text.match(/\b(gcid_[a-zA-Z0-9]+|collection_[0-9_a-zA-Z]+)\b/)
  if (gcidMatch != null) {
    return {
      kind: 'resolved',
      platform: 'kugou',
      externalId: gcidMatch[1],
      kugouKind: 'gcid',
    }
  }

  // 4) 纯数字或带平台关键词的 ID
  const pureDigits = text.match(/^\d{5,15}$/)
  if (pureDigits != null) {
    const platform = preferredPlatform ?? hint
    if (platform != null) {
      return {
        kind: 'resolved',
        platform,
        externalId: pureDigits[0],
        ...(platform === 'kugou'
          ? { kugouKind: 'code' as const, kugouFallbackSpecial: true }
          : {}),
      }
    }
    return {
      kind: 'ambiguous',
      rawId: pureDigits[0],
      candidates: ['netease', 'qq', 'kugou'],
    }
  }

  // 5) 含平台关键词 + 数字 ID（例如「QQ音乐歌单 7570659434」「酷狗 1234567」）
  if (hint != null) {
    const idMatch = text.match(/\b(\d{5,15})\b/)
    if (idMatch != null) {
      return {
        kind: 'resolved',
        platform: hint,
        externalId: idMatch[1],
        ...(hint === 'kugou' ? { kugouKind: 'code' as const, kugouFallbackSpecial: true } : {}),
      }
    }
  }

  return {
    kind: 'invalid',
    reason: '未识别到有效的歌单链接或酷狗码，请检查粘贴内容',
  }
}

// ---------- 网络封装 ----------

async function runWithTimeout<T>(
  timeoutMs: number,
  outerSignal: AbortSignal | undefined,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (outerSignal?.aborted) {
    throw new PlaylistImportError('network_error', '已取消解析')
  }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  const onOuterAbort = () => controller.abort()
  outerSignal?.addEventListener('abort', onOuterAbort, { once: true })

  try {
    return await task(controller.signal)
  } catch (error) {
    if (error instanceof PlaylistImportError) throw error
    if (outerSignal?.aborted) {
      throw new PlaylistImportError('network_error', '已取消解析')
    }
    if (timedOut) {
      throw new PlaylistImportError('network_error', '平台响应超时，请稍后重试')
    }
    throw new PlaylistImportError(
      'network_error',
      formatUserError(error, '网络连接失败，请检查网络或代理设置后重试'),
    )
  } finally {
    clearTimeout(timer)
    outerSignal?.removeEventListener('abort', onOuterAbort)
  }
}

async function fetchJson(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const text = await runWithTimeout(timeoutMs, signal, async (innerSignal) => {
    const res = await fetchFn(url, { ...init, signal: innerSignal })
    if (!res.ok) {
      throw new PlaylistImportError('upstream_error', `平台返回异常状态（HTTP ${res.status}）`)
    }
    return await res.text()
  })
  const trimmed = text.trim()
  // 兼容 JSONP 包裹
  const unwrapped = trimmed.replace(/^[a-zA-Z0-9_$.]+\(([\s\S]*)\);?$/, '$1')
  try {
    const parsed: unknown = JSON.parse(unwrapped)
    if (!isRecord(parsed)) {
      throw new PlaylistImportError('upstream_error', '平台返回的数据格式异常')
    }
    return parsed
  } catch (error) {
    if (error instanceof PlaylistImportError) throw error
    throw new PlaylistImportError('upstream_error', '无法解析平台返回的数据')
  }
}

/**
 * 展开平台分享短链（严格限制在白名单域名内，最多 4 跳）。
 */
async function resolveShortlink(
  initialUrl: string,
  platformHint: ImportPlatform | undefined,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Extract<PlaylistImportReference, { kind: 'resolved' }>> {
  let currentUrl = initialUrl
  for (let hop = 0; hop < SHORTLINK_MAX_REDIRECTS; hop++) {
    let parsedCurrent: URL
    try {
      parsedCurrent = new URL(currentUrl)
    } catch {
      break
    }
    if (!isAllowedHost(parsedCurrent.hostname)) {
      throw new PlaylistImportError('shortlink_failed', '短链跳转到不支持的域名')
    }

    const hopResult = await runWithTimeout(timeoutMs, signal, async (innerSignal) => {
      const res = await fetchFn(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': MOBILE_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        signal: innerSignal,
      })
      const location = res.headers?.get?.('location')?.trim() ?? ''
      const finalUrl = res.url?.trim() ?? ''
      let html = ''
      if (location === '' && (finalUrl === '' || finalUrl === currentUrl) && res.ok) {
        html = await res.text()
      }
      return { location, finalUrl, html }
    })

    // 1) 优先处理 3xx Location
    if (hopResult.location !== '') {
      const nextUrl = new URL(hopResult.location, currentUrl).toString()
      const ref = parsePlatformUrl(nextUrl, platformHint)
      if (ref?.kind === 'resolved') return ref
      currentUrl = nextUrl
      continue
    }

    // 2) 部分环境（如 RN 底层自动跟随跳转）直接返回了最终 res.url
    if (hopResult.finalUrl !== '' && hopResult.finalUrl !== currentUrl) {
      const ref = parsePlatformUrl(hopResult.finalUrl, platformHint)
      if (ref?.kind === 'resolved') return ref
    }

    // 3) 若 200 返回 H5 页面，尝试从 HTML 里提取真实歌单 ID（适配酷狗 zlist / QQ / 网易云 H5 跳转页）
    if (hopResult.html !== '') {
      const extracted = extractReferenceFromHtml(hopResult.html, platformHint)
      if (extracted != null) return extracted
    }
    break
  }

  throw new PlaylistImportError(
    'shortlink_failed',
    '无法展开分享短链，请在原 App 复制完整歌单链接或酷狗码后重试',
  )
}

function extractReferenceFromHtml(
  html: string,
  platformHint?: ImportPlatform,
): Extract<PlaylistImportReference, { kind: 'resolved' }> | null {
  if (platformHint === 'kugou' || /kugou/i.test(html)) {
    const gcid = html.match(/["']?(?:global_collection_id|gcid)["']?\s*[:=]\s*["'](gcid_[a-zA-Z0-9]+|collection_[0-9_a-zA-Z]+)["']/i)
    if (gcid != null) {
      return { kind: 'resolved', platform: 'kugou', externalId: gcid[1], kugouKind: 'gcid' }
    }
    const special = html.match(/["']?specialid["']?\s*[:=]\s*["']?(\d{3,})["']?/i)
    if (special != null) {
      return { kind: 'resolved', platform: 'kugou', externalId: special[1], kugouKind: 'special' }
    }
  }
  if (platformHint === 'qq' || /y\.qq\.com|disstid/i.test(html)) {
    const disstid = html.match(/["']?disstid["']?\s*[:=]\s*["']?(\d{5,})["']?/i)
    if (disstid != null) {
      return { kind: 'resolved', platform: 'qq', externalId: disstid[1] }
    }
    const taoge = html.match(/(?:taoge\.html\?[^"']*id=|\/playlist\/)(\d{5,})/i)
    if (taoge != null) {
      return { kind: 'resolved', platform: 'qq', externalId: taoge[1] }
    }
  }
  if (platformHint === 'netease' || /music\.163\.com/i.test(html)) {
    const playlistId = html.match(/playlist\?id=(\d{4,})/i)
    if (playlistId != null) {
      return { kind: 'resolved', platform: 'netease', externalId: playlistId[1] }
    }
  }
  return null
}

// ---------- 网易云歌单拉取 ----------

async function fetchNeteasePlaylist(
  rawId: string,
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (progress: PlaylistImportProgress) => void,
): Promise<ImportedPlaylistPreview> {
  onProgress?.({ stage: 'fetching_info', platform: 'netease' })
  const headers: Record<string, string> = {
    Referer: 'https://music.163.com',
    Accept: 'application/json, text/javascript, */*; q=0.01',
    'User-Agent': DESKTOP_UA,
  }

  const json = await fetchJson(
    fetchFn,
    `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(rawId)}&n=1000`,
    { method: 'GET', headers },
    timeoutMs,
    signal,
  )

  const code = asInt(json['code'])
  const playlist = isRecord(json['playlist']) ? json['playlist'] : null
  if (playlist == null || code === 401 || code === 404) {
    throw new PlaylistImportError(
      'private_or_not_found',
      '未获取到网易云歌单，请确认链接有效且歌单已在网易云设为「公开」',
    )
  }

  const tracks = Array.isArray(playlist['tracks']) ? playlist['tracks'].filter(isRecord) : []
  const trackIds = Array.isArray(playlist['trackIds']) ? playlist['trackIds'].filter(isRecord) : []

  const byId = new Map<string, Record<string, unknown>>()
  for (const track of tracks) {
    const id = asString(track['id']).trim()
    if (id !== '') byId.set(id, track)
  }

  const orderedIds = trackIds
    .map((entry) => asString(entry['id']).trim())
    .filter((id) => id !== '')

  const allIds = orderedIds.length > 0 ? orderedIds : [...byId.keys()]
  const declaredTotal = Math.max(asInt(playlist['trackCount']), allIds.length, tracks.length)
  if (allIds.length === 0) {
    throw new PlaylistImportError(
      'private_or_not_found',
      '该网易云歌单为空或未公开，请先在网易云将歌单设为公开后再试',
    )
  }

  const targetIds = allIds.slice(0, maxSongs)
  const truncated = declaredTotal > targetIds.length
  const missing = targetIds.filter((id) => !byId.has(id))

  onProgress?.({
    stage: 'fetching_tracks',
    platform: 'netease',
    loaded: targetIds.length - missing.length,
    total: targetIds.length,
  })

  for (let i = 0; i < missing.length; i += NETEASE_DETAIL_BATCH_SIZE) {
    const batch = missing.slice(i, i + NETEASE_DETAIL_BATCH_SIZE)
    const payload = batch.map((id) => {
      const numeric = Number(id)
      return { id: Number.isFinite(numeric) && String(numeric) === id ? numeric : id }
    })
    try {
      const detailJson = await fetchJson(
        fetchFn,
        `https://music.163.com/api/v3/song/detail?c=${encodeURIComponent(JSON.stringify(payload))}`,
        { method: 'GET', headers },
        timeoutMs,
        signal,
      )
      const rows = Array.isArray(detailJson['songs']) ? detailJson['songs'].filter(isRecord) : []
      for (const row of rows) {
        const rowId = asString(row['id']).trim()
        if (rowId !== '') byId.set(rowId, row)
      }
    } catch (error) {
      if (signal?.aborted) throw error
      // 单批失败不阻断已成功拉回的曲目
    }
    onProgress?.({
      stage: 'fetching_tracks',
      platform: 'netease',
      loaded: Math.min(targetIds.length, targetIds.length - missing.length + i + batch.length),
      total: targetIds.length,
    })
  }

  const rawSongs: Song[] = []
  for (const id of targetIds) {
    const row = byId.get(id)
    if (row == null) continue
    const mapped = NeteasePublicClient.mapSong(row)
    if (mapped != null) rawSongs.push(songFromJson(mapped))
  }

  const deduped = dedupeSongsById(rawSongs)
  if (deduped.length === 0) {
    throw new PlaylistImportError('empty_playlist', '未能从该网易云歌单解析到可导入的歌曲')
  }

  const creator = isRecord(playlist['creator'])
    ? asString(playlist['creator']['nickname']).trim()
    : ''
  const coverUrl = normalizeNeteaseCover(upgradeHttps(asString(playlist['coverImgUrl'])))

  return {
    platform: 'netease',
    platformLabel: IMPORT_PLATFORM_LABELS.netease,
    externalId: rawId,
    name: asString(playlist['name']).trim() || '网易云歌单',
    creator,
    coverUrl,
    songs: deduped,
    totalCount: declaredTotal,
    dedupedCount: Math.max(0, rawSongs.length - deduped.length),
    truncated,
  }
}

// ---------- QQ 音乐歌单拉取 ----------

function mapQqSong(raw: Record<string, unknown>): Song | null {
  const mid = (asString(raw['mid']) || asString(raw['songmid'])).trim()
  const title = (asString(raw['title']) || asString(raw['name']) || asString(raw['songname'])).trim()
  if (mid === '' || title === '') return null

  const singerField = raw['singer']
  const artist = Array.isArray(singerField)
    ? singerField
        .map((entry) => (isRecord(entry) ? asString(entry['name']).trim() : asString(entry).trim()))
        .filter((name) => name !== '')
        .join(' / ')
    : asString(singerField).trim()

  const albumObj = isRecord(raw['album']) ? raw['album'] : null
  const album =
    (albumObj ? asString(albumObj['name']) || asString(albumObj['title']) : asString(raw['albumname'])).trim()
  const rawAlbumMid =
    (albumObj
      ? asString(albumObj['pmid']) || asString(albumObj['mid'])
      : asString(raw['albummid'])
    ).trim()
  const cleanAlbumMid = rawAlbumMid.replace(/_\d+$/, '')
  const coverUrl =
    cleanAlbumMid !== ''
      ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${cleanAlbumMid}.jpg`
      : ''

  const interval = asInt(raw['interval'])
  const duration = interval > 0 ? interval * 1000 : 0

  return songFromJson({
    id: `meting:tencent:${mid}`,
    title,
    artist: artist || '未知艺人',
    album,
    duration,
    coverUrl,
    source: 'meting-tencent',
    sourceLabel: '腾讯音乐',
    resultType: 'song',
  })
}

async function fetchQqViaMusicu(
  disstid: string,
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (progress: PlaylistImportProgress) => void,
): Promise<ImportedPlaylistPreview | null> {
  const numericId = Number(disstid)
  if (!Number.isSafeInteger(numericId) || numericId <= 0) return null

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Referer: 'https://y.qq.com/',
    'User-Agent': DESKTOP_UA,
  }

  let name = ''
  let creator = ''
  let coverUrl = ''
  let declaredTotal = 0
  const collected: Song[] = []

  for (let offset = 0; offset < maxSongs; offset += QQ_PAGE_SIZE) {
    const pageSize = Math.min(QQ_PAGE_SIZE, maxSongs - offset)
    const body = JSON.stringify({
      comm: { ct: 24, cv: 0 },
      req_0: {
        module: 'music.srfDissInfo.aiDissInfo',
        method: 'uniform_get_Dissinfo',
        param: {
          disstid: numericId,
          enc_host_uin: '',
          tag: 1,
          userinfo: 1,
          song_begin: offset,
          song_num: pageSize,
          onlysonglist: offset === 0 ? 0 : 1,
          orderlist: 1,
        },
      },
    })

    const json = await fetchJson(
      fetchFn,
      'https://u.y.qq.com/cgi-bin/musicu.fcg',
      { method: 'POST', headers, body },
      timeoutMs,
      signal,
    )
    const req0 = isRecord(json['req_0']) ? json['req_0'] : null
    if (req0 == null || asInt(req0['code']) !== 0) {
      if (offset === 0) return null
      break
    }
    const data = isRecord(req0['data']) ? req0['data'] : null
    if (data == null) {
      if (offset === 0) return null
      break
    }

    if (offset === 0) {
      const dirinfo = isRecord(data['dirinfo']) ? data['dirinfo'] : null
      name = dirinfo ? asString(dirinfo['title']).trim() : ''
      creator = dirinfo ? asString(dirinfo['host_nick']).trim() : ''
      coverUrl = dirinfo
        ? upgradeHttps(asString(dirinfo['picurl']) || asString(dirinfo['picurl2']))
        : ''
      declaredTotal = dirinfo ? asInt(dirinfo['songnum']) : 0
    }

    const list = Array.isArray(data['songlist']) ? data['songlist'].filter(isRecord) : []
    for (const row of list) {
      const song = mapQqSong(row)
      if (song != null) collected.push(song)
    }

    const expectedTarget = declaredTotal > 0 ? Math.min(declaredTotal, maxSongs) : collected.length
    onProgress?.({
      stage: 'fetching_tracks',
      platform: 'qq',
      loaded: collected.length,
      total: Math.max(expectedTarget, collected.length),
    })

    if (list.length < pageSize) break
    if (declaredTotal > 0 && offset + list.length >= Math.min(declaredTotal, maxSongs)) break
  }

  if (collected.length === 0) return null
  const deduped = dedupeSongsById(collected)
  const totalCount = Math.max(declaredTotal, collected.length)

  return {
    platform: 'qq',
    platformLabel: IMPORT_PLATFORM_LABELS.qq,
    externalId: disstid,
    name: name || 'QQ 音乐歌单',
    creator,
    coverUrl: coverUrl || deduped[0]?.coverUrl || '',
    songs: deduped,
    totalCount,
    dedupedCount: Math.max(0, collected.length - deduped.length),
    truncated: totalCount > maxSongs,
  }
}

async function fetchQqViaLegacyFcg(
  disstid: string,
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ImportedPlaylistPreview | null> {
  const json = await fetchJson(
    fetchFn,
    `https://c.y.qq.com/v8/fcg-bin/fcg_v8_playlist_cp.fcg?id=${encodeURIComponent(disstid)}&format=json&newsong=1&platform=jqspaframe.json`,
    {
      method: 'GET',
      headers: {
        Referer: 'https://y.qq.com/',
        'User-Agent': DESKTOP_UA,
      },
    },
    timeoutMs,
    signal,
  )

  const data = isRecord(json['data']) ? json['data'] : json
  const cdlist = Array.isArray(data['cdlist']) ? data['cdlist'].filter(isRecord) : []
  const cd = cdlist[0]
  if (cd == null) return null

  const songlist = Array.isArray(cd['songlist']) ? cd['songlist'].filter(isRecord) : []
  const declaredTotal = Math.max(asInt(cd['songnum']), songlist.length)
  const limited = songlist.slice(0, maxSongs)
  const collected = limited.map(mapQqSong).filter((song): song is Song => song != null)
  if (collected.length === 0) return null

  const deduped = dedupeSongsById(collected)
  return {
    platform: 'qq',
    platformLabel: IMPORT_PLATFORM_LABELS.qq,
    externalId: disstid,
    name: asString(cd['dissname']).trim() || 'QQ 音乐歌单',
    creator: asString(cd['nickname']).trim(),
    coverUrl: upgradeHttps(asString(cd['logo'])) || deduped[0]?.coverUrl || '',
    songs: deduped,
    totalCount: declaredTotal,
    dedupedCount: Math.max(0, collected.length - deduped.length),
    truncated: declaredTotal > maxSongs,
  }
}

async function fetchQqPlaylist(
  disstid: string,
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (progress: PlaylistImportProgress) => void,
): Promise<ImportedPlaylistPreview> {
  onProgress?.({ stage: 'fetching_info', platform: 'qq' })
  let primary: ImportedPlaylistPreview | null = null
  try {
    primary = await fetchQqViaMusicu(disstid, maxSongs, fetchFn, timeoutMs, signal, onProgress)
  } catch (error) {
    if (signal?.aborted) throw error
  }
  if (primary != null) return primary

  const fallback = await fetchQqViaLegacyFcg(disstid, maxSongs, fetchFn, timeoutMs, signal)
  if (fallback != null) return fallback

  throw new PlaylistImportError(
    'private_or_not_found',
    '未获取到 QQ 音乐歌单，请确认链接有效且歌单已设为「公开」',
  )
}

// ---------- 酷狗音乐歌单拉取 ----------

function splitKugouFilename(filename: string): { artist: string; title: string } {
  const cleaned = filename.replace(/\.(mp3|flac|m4a|wav)$/i, '').trim()
  const parts = cleaned.split(/\s+-\s+/).map((part) => part.trim()).filter(Boolean)
  if (parts.length >= 2) {
    return { artist: parts[0], title: parts.slice(1).join(' - ') }
  }
  return { artist: '', title: cleaned }
}

function mapKugouSong(raw: Record<string, unknown>): Song | null {
  const hash = (
    asString(raw['hash']) ||
    asString(raw['320hash']) ||
    asString(raw['sqhash'])
  ).trim()
  if (hash === '') return null

  const filename = asString(raw['filename']) || asString(raw['name'])
  const fromFilename = splitKugouFilename(filename)
  const title = (asString(raw['songname']) || asString(raw['song_name']) || fromFilename.title).trim()
  if (title === '') return null

  const artist = (
    asString(raw['singername']) ||
    asString(raw['author_name']) ||
    fromFilename.artist ||
    '未知艺人'
  ).trim()

  const transParam = isRecord(raw['trans_param']) ? raw['trans_param'] : null
  const rawCover = (
    (transParam ? asString(transParam['union_cover']) : '') ||
    asString(raw['imgurl']) ||
    asString(raw['cover'])
  ).trim()
  const coverUrl = rawCover !== '' ? upgradeHttps(rawCover.replace('{size}', '400')) : ''

  // 酷狗 timelen 固定为毫秒；duration 多数为秒（极少数接口返回毫秒 >= 10000）
  const timelenMs = asInt(raw['timelen'])
  const rawSecOrMs = asInt(raw['duration'])
  let duration = 0
  if (timelenMs > 0) {
    duration = timelenMs
  } else if (rawSecOrMs > 0) {
    duration = rawSecOrMs >= 10_000 ? rawSecOrMs : rawSecOrMs * 1000
  }

  return songFromJson({
    id: `meting:kugou:${hash}`,
    title,
    artist,
    album: (asString(raw['album_name']) || asString(raw['remark'])).trim(),
    duration,
    coverUrl,
    source: 'meting-kugou',
    sourceLabel: '酷狗音乐',
    resultType: 'song',
  })
}

async function fetchKugouSpecialPlaylist(
  specialId: string,
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (progress: PlaylistImportProgress) => void,
): Promise<ImportedPlaylistPreview | null> {
  let name = ''
  let creator = ''
  let coverUrl = ''
  let declaredTotal = 0
  const collected: Song[] = []

  // 第 1 页优先用 m.kugou.com（Mobile UA 返回完整 JSON，含歌单名与封面）
  try {
    const mobileJson = await fetchJson(
      fetchFn,
      `https://m.kugou.com/plist/list/${encodeURIComponent(specialId)}?json=true`,
      { method: 'GET', headers: { 'User-Agent': MOBILE_UA } },
      timeoutMs,
      signal,
    )
    const infoList = isRecord(mobileJson['info']) && isRecord(mobileJson['info']['list'])
      ? mobileJson['info']['list']
      : null
    if (infoList != null) {
      name = asString(infoList['specialname']).trim()
      creator = asString(infoList['nickname']).trim()
      coverUrl = upgradeHttps(asString(infoList['imgurl']).replace('{size}', '400'))
    }
    const listWrap = isRecord(mobileJson['list']) && isRecord(mobileJson['list']['list'])
      ? mobileJson['list']['list']
      : null
    if (listWrap != null) {
      declaredTotal = asInt(listWrap['total'])
      const items = Array.isArray(listWrap['info']) ? listWrap['info'].filter(isRecord) : []
      for (const item of items) {
        if (collected.length >= maxSongs) break
        const song = mapKugouSong(item)
        if (song != null) collected.push(song)
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error
  }

  // 若未取齐（或移动端接口失败），走 mobilecdn 分页补齐。
  // 注意：m.kugou.com 第 1 页通常不足 100 首（约 30 首），必须从 page=1 起拉并按 seenHashes 去重，
  // 不能从 page=2 跳拉，否则会静默丢掉第 31~100 首；同时加硬页数上限与空增断路防死循环。
  // 说明：mobilecdn.kugou.com 上游证书不含该域名（TLS 会报 WRONG_PRINCIPAL），故保留明文 HTTP。
  const needMobileCdn =
    collected.length === 0 || (declaredTotal > collected.length && collected.length < maxSongs)
  if (needMobileCdn) {
    const seenHashes = new Set(collected.map((s) => s.id))
    const maxPages = Math.ceil(maxSongs / KUGOU_PAGE_SIZE) + 2
    for (let page = 1; page <= maxPages && collected.length < maxSongs; page++) {
      const json = await fetchJson(
        fetchFn,
        `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${encodeURIComponent(specialId)}&area_code=1&page=${page}&plat=2&pagesize=${KUGOU_PAGE_SIZE}&version=8990`,
        { method: 'GET', headers: { 'User-Agent': MOBILE_UA } },
        timeoutMs,
        signal,
      )
      const data = isRecord(json['data']) ? json['data'] : null
      if (data == null) break
      const pageTotal = asInt(data['total'])
      if (pageTotal > declaredTotal) declaredTotal = pageTotal
      const items = Array.isArray(data['info']) ? data['info'].filter(isRecord) : []
      if (items.length === 0) break

      let addedThisPage = 0
      for (const item of items) {
        if (collected.length >= maxSongs) break
        const song = mapKugouSong(item)
        if (song == null || seenHashes.has(song.id)) continue
        seenHashes.add(song.id)
        collected.push(song)
        addedThisPage += 1
      }

      onProgress?.({
        stage: 'fetching_tracks',
        platform: 'kugou',
        loaded: collected.length,
        total: Math.min(Math.max(declaredTotal, collected.length), maxSongs),
      })
      if (addedThisPage === 0) break
      if (items.length < KUGOU_PAGE_SIZE) break
      if (declaredTotal > 0 && collected.length >= Math.min(declaredTotal, maxSongs)) break
    }
  }

  if (collected.length === 0) return null
  const deduped = dedupeSongsById(collected)
  const totalCount = Math.max(declaredTotal, collected.length)

  return {
    platform: 'kugou',
    platformLabel: IMPORT_PLATFORM_LABELS.kugou,
    externalId: specialId,
    name: name || '酷狗歌单',
    creator,
    coverUrl: coverUrl || deduped[0]?.coverUrl || '',
    songs: deduped,
    totalCount,
    dedupedCount: Math.max(0, collected.length - deduped.length),
    truncated: totalCount > maxSongs,
  }
}

async function fetchKugouUserList(
  params: { gcid?: string; listid?: string; uid?: string; name?: string; coverUrl?: string; creator?: string },
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (progress: PlaylistImportProgress) => void,
): Promise<ImportedPlaylistPreview | null> {
  const collected: Song[] = []
  const seenHashes = new Set<string>()
  let declaredTotal = 0
  let name = params.name ?? ''
  let coverUrl = params.coverUrl ?? ''

  const maxPages = Math.ceil(maxSongs / KUGOU_PAGE_SIZE) + 2
  for (let page = 1; page <= maxPages && collected.length < maxSongs; page++) {
    const qs = new URLSearchParams({
      specialid: '0',
      need_sort: '1',
      module: 'CloudMusic',
      clientver: '11409',
      pagesize: String(KUGOU_PAGE_SIZE),
      page: String(page),
      type: '0',
      area_code: '1',
      appid: '1005',
    })
    if (params.gcid) qs.set('global_collection_id', params.gcid)
    if (params.uid) qs.set('userid', params.uid)
    if (params.listid) qs.set('listid', params.listid)

    const json = await fetchJson(
      fetchFn,
      `https://pubsongs.kugou.com/v2/get_other_list_file?${qs.toString()}`,
      { method: 'GET', headers: { 'User-Agent': MOBILE_UA } },
      timeoutMs,
      signal,
    )
    const data = isRecord(json['data']) ? json['data'] : null
    if (data == null) break
    if (name === '') name = asString(data['name'] ?? data['specialname']).trim()
    if (coverUrl === '') {
      const pic = asString(data['pic'] ?? data['imgurl']).trim()
      if (pic !== '') coverUrl = upgradeHttps(pic.replace('{size}', '400'))
    }
    const count = asInt(data['count'] ?? data['total'])
    if (count > declaredTotal) declaredTotal = count

    const info = Array.isArray(data['info']) ? data['info'].filter(isRecord) : []
    if (info.length === 0) break

    let addedThisPage = 0
    for (const item of info) {
      if (collected.length >= maxSongs) break
      const song = mapKugouSong(item)
      if (song == null || seenHashes.has(song.id)) continue
      seenHashes.add(song.id)
      collected.push(song)
      addedThisPage += 1
    }

    onProgress?.({
      stage: 'fetching_tracks',
      platform: 'kugou',
      loaded: collected.length,
      total: Math.min(Math.max(declaredTotal, collected.length), maxSongs),
    })

    if (addedThisPage === 0) break
    if (info.length < KUGOU_PAGE_SIZE) break
    if (declaredTotal > 0 && collected.length >= Math.min(declaredTotal, maxSongs)) break
  }

  if (collected.length === 0) return null
  const deduped = dedupeSongsById(collected)
  const totalCount = Math.max(declaredTotal, collected.length)

  return {
    platform: 'kugou',
    platformLabel: IMPORT_PLATFORM_LABELS.kugou,
    externalId: params.gcid || `${params.uid ?? ''}:${params.listid ?? ''}`,
    name: name || '酷狗歌单',
    creator: params.creator ?? '',
    coverUrl: coverUrl || deduped[0]?.coverUrl || '',
    songs: deduped,
    totalCount,
    dedupedCount: Math.max(0, collected.length - deduped.length),
    truncated: totalCount > maxSongs,
  }
}

async function fetchKugouByCommandCode(
  code: string,
  allowSpecialFallback: boolean,
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (progress: PlaylistImportProgress) => void,
): Promise<ImportedPlaylistPreview | null> {
  let commandData: Record<string, unknown> | null = null
  let commandError: unknown = null
  try {
    const json = await fetchJson(
      fetchFn,
      'https://t.kugou.com/command/',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': MOBILE_UA,
        },
        body: JSON.stringify({
          ...KUGOU_COMMAND_PUBLIC_CLIENT,
          data: code,
        }),
      },
      timeoutMs,
      signal,
    )
    if (asInt(json['status']) === 1 && isRecord(json['data'])) {
      commandData = json['data']
    }
  } catch (error) {
    if (signal?.aborted) throw error
    commandError = error
  }

  if (commandData != null) {
    const info = isRecord(commandData['info']) ? commandData['info'] : commandData
    const name = asString(info['name'] ?? info['specialname']).trim()
    const creator = asString(info['username'] ?? info['nickname']).trim()
    const rawCover = asString(info['imgurl'] ?? info['pic']).trim()
    const coverUrl = rawCover !== '' ? upgradeHttps(rawCover.replace('{size}', '400')) : ''

    const gcid = asString(info['global_collection_id'] ?? info['gcid']).trim()
    const listid = asString(info['list_create_listid'] ?? info['id']).trim()
    const uid = asString(info['list_create_userid'] ?? info['userid']).trim()
    const type = asInt(info['type'])
    const specialId = asString(info['specialid']).trim()

    // 若返回的是官方/精选歌单（type=1 或显式 specialid）
    if (specialId !== '' || (type === 1 && /^\d+$/.test(listid))) {
      const result = await fetchKugouSpecialPlaylist(
        specialId || listid,
        maxSongs,
        fetchFn,
        timeoutMs,
        signal,
        onProgress,
      )
      if (result != null) {
        return {
          ...result,
          name: name || result.name,
          creator: creator || result.creator,
          coverUrl: coverUrl || result.coverUrl,
        }
      }
    }

    // 自建歌单（gcid 或 userid+listid）
    if (gcid !== '' || (uid !== '' && listid !== '')) {
      const result = await fetchKugouUserList(
        { gcid: gcid || undefined, listid: listid || undefined, uid: uid || undefined, name, coverUrl, creator },
        maxSongs,
        fetchFn,
        timeoutMs,
        signal,
        onProgress,
      )
      if (result != null) return result
    }

    // 酷狗码直出歌曲数组（部分轻量分享口令直接带 list/songs）
    let directList: Record<string, unknown>[] = []
    if (Array.isArray(info['list'])) {
      directList = info['list'].filter(isRecord)
    } else if (Array.isArray(commandData['list'])) {
      directList = commandData['list'].filter(isRecord)
    }
    if (directList.length > 0) {
      const mapped = directList
        .slice(0, maxSongs)
        .map(mapKugouSong)
        .filter((s): s is Song => s != null)
      const deduped = dedupeSongsById(mapped)
      if (deduped.length > 0) {
        return {
          platform: 'kugou',
          platformLabel: IMPORT_PLATFORM_LABELS.kugou,
          externalId: code,
          name: name || '酷狗歌单',
          creator,
          coverUrl: coverUrl || deduped[0]?.coverUrl || '',
          songs: deduped,
          totalCount: directList.length,
          dedupedCount: Math.max(0, mapped.length - deduped.length),
          truncated: directList.length > maxSongs,
        }
      }
    }
  }

  if (allowSpecialFallback && /^\d{3,}$/.test(code)) {
    const fallback = await fetchKugouSpecialPlaylist(
      code,
      maxSongs,
      fetchFn,
      timeoutMs,
      signal,
      onProgress,
    )
    if (fallback != null) return fallback
  }

  if (commandError instanceof PlaylistImportError && commandError.code === 'network_error') {
    throw commandError
  }

  return null
}

async function fetchKugouPlaylist(
  ref: Extract<PlaylistImportReference, { kind: 'resolved' }>,
  maxSongs: number,
  fetchFn: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
  onProgress?: (progress: PlaylistImportProgress) => void,
): Promise<ImportedPlaylistPreview> {
  onProgress?.({ stage: 'fetching_info', platform: 'kugou' })

  let preview: ImportedPlaylistPreview | null = null
  const kind = ref.kugouKind ?? 'special'

  if (kind === 'code') {
    preview = await fetchKugouByCommandCode(
      ref.externalId,
      ref.kugouFallbackSpecial === true,
      maxSongs,
      fetchFn,
      timeoutMs,
      signal,
      onProgress,
    )
  } else if (kind === 'gcid') {
    preview = await fetchKugouUserList(
      {
        gcid: ref.externalId,
        uid: ref.extra?.['uid'],
        listid: ref.extra?.['listid'],
      },
      maxSongs,
      fetchFn,
      timeoutMs,
      signal,
      onProgress,
    )
  } else if (kind === 'zlist') {
    preview = await fetchKugouUserList(
      {
        uid: ref.extra?.['uid'],
        listid: ref.extra?.['listid'],
      },
      maxSongs,
      fetchFn,
      timeoutMs,
      signal,
      onProgress,
    )
  } else {
    preview = await fetchKugouSpecialPlaylist(
      ref.externalId,
      maxSongs,
      fetchFn,
      timeoutMs,
      signal,
      onProgress,
    )
  }

  if (preview != null) return preview

  throw new PlaylistImportError(
    'private_or_not_found',
    '未获取到酷狗歌单，请确认酷狗码/链接有效，且歌单已设为公开',
  )
}

// ---------- 统一入口 ----------

/**
 * 一键解析外部平台歌单（网易云 / QQ 音乐 / 酷狗音乐）。
 */
export async function resolveExternalPlaylist(
  rawInput: string,
  options: PlaylistImportOptions = {},
): Promise<ImportedPlaylistPreview> {
  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? PLAYLIST_IMPORT_DEFAULT_TIMEOUT_MS
  const maxSongs = Math.max(
    1,
    Math.min(PLAYLIST_IMPORT_MAX_SONGS, Math.floor(options.maxSongs ?? PLAYLIST_IMPORT_MAX_SONGS)),
  )

  const initial = parsePlaylistImportInput(rawInput, options.preferredPlatform)
  if (initial.kind === 'invalid') {
    throw new PlaylistImportError('invalid_input', initial.reason)
  }
  if (initial.kind === 'ambiguous') {
    throw new PlaylistImportError(
      'ambiguous_platform',
      '检测到纯数字歌单 ID，请先选择来源平台（网易云 / QQ 音乐 / 酷狗）',
    )
  }

  let resolved: Extract<PlaylistImportReference, { kind: 'resolved' }>
  if (initial.kind === 'shortlink') {
    options.onProgress?.({ stage: 'resolving_link', platform: initial.platformHint })
    resolved = await resolveShortlink(
      initial.url,
      initial.platformHint,
      fetchFn,
      timeoutMs,
      options.signal,
    )
  } else {
    resolved = initial
  }

  switch (resolved.platform) {
    case 'netease':
      return fetchNeteasePlaylist(
        resolved.externalId,
        maxSongs,
        fetchFn,
        timeoutMs,
        options.signal,
        options.onProgress,
      )
    case 'qq':
      return fetchQqPlaylist(
        resolved.externalId,
        maxSongs,
        fetchFn,
        timeoutMs,
        options.signal,
        options.onProgress,
      )
    case 'kugou':
      return fetchKugouPlaylist(
        resolved,
        maxSongs,
        fetchFn,
        timeoutMs,
        options.signal,
        options.onProgress,
      )
  }
}
