/**
 * 面向用户的中文错误提示归一化工具。
 *
 * 目标：
 * - 统一清理 JS / Electron IPC 异常前缀（如 `Error: `、`Error invoking remote method ...`）；
 * - 将网络、媒体、下载、文件系统及底层服务抛出的英文异常（含夹杂中文路径/歌名的英文报错）翻译为自然中文；
 * - 兜底拦截未匹配的纯英文错误，确保界面提示与全局通知不再出现英文报错。
 */

export interface MediaErrorLike {
  readonly code?: number | null
}

/** 将 HTMLMediaElement.error.code 转换为清晰的中文说明 */
export function describeAudioMediaError(mediaError?: MediaErrorLike | null): string {
  switch (mediaError?.code) {
    case 1:
      return '音频加载已中断'
    case 2:
      return '网络异常，音频加载失败'
    case 3:
      return '音频解码失败'
    case 4:
      return '音频源不可用或暂不支持播放'
    default:
      return '音频加载失败'
  }
}

export const CJK_RE = /[\u4e00-\u9fff]/
const IPC_PREFIX_RE = /^Error invoking remote method ['"][^'"]+['"]:\s*/i
const ERROR_PREFIX_RE =
  /^(?:(?:Uncaught\s+)?(?:TypeError|RangeError|SyntaxError|ReferenceError|URIError|DOMException|ApiError|ChkszApiError|PlaylistImportError|Error)):\s*/i

function withNonGenericErrorName(name: unknown, message: string): string {
  if (typeof name !== 'string') return message
  const trimmedName = name.trim()
  if (trimmedName === '' || trimmedName === 'Error') return message
  const prefix = `${trimmedName}: `
  return message.startsWith(prefix) ? message : `${prefix}${message}`
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return withNonGenericErrorName(error.name, error.message)
  }
  if (typeof error === 'string') return error
  if (error != null && typeof error === 'object' && 'message' in error) {
    const record = error as { message?: unknown; name?: unknown }
    return withNonGenericErrorName(record.name, String(record.message ?? ''))
  }
  return String(error ?? '')
}

function stripNoisePrefixes(input: string): string {
  let text = input.trim()
  for (let i = 0; i < 6; i++) {
    const next = text.replace(IPC_PREFIX_RE, '').replace(ERROR_PREFIX_RE, '').trim()
    if (next === text) break
    text = next
  }
  return text
}

function describeHttpStatus(status: number): string {
  if (status === 401) return '登录已失效或无权限访问（状态码 401）'
  if (status === 403) return '音源拒绝访问（状态码 403）'
  if (status === 404) return '未找到请求的资源（状态码 404）'
  if (status === 408) return '请求超时（状态码 408），请稍后重试'
  if (status === 429) return '请求过于频繁，请稍后再试（状态码 429）'
  if (status >= 500) return `服务暂时不可用（状态码 ${status}），请稍后重试`
  return `网络请求失败（状态码 ${status}）`
}

function findChineseMessageInJson(value: unknown, depth = 0): string | null {
  if (depth > 4 || value == null) return null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed !== '' && CJK_RE.test(trimmed) ? trimmed : null
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findChineseMessageInJson(item, depth + 1)
      if (hit != null) return hit
    }
    return null
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    for (const key of ['message', 'error', 'msg', 'detail']) {
      if (key in record) {
        const hit = findChineseMessageInJson(record[key], depth + 1)
        if (hit != null) return hit
      }
    }
  }
  return null
}

function tryExtractJsonChineseMessage(body: string): string | null {
  const trimmed = body.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null
  try {
    return findChineseMessageInJson(JSON.parse(trimmed))
  } catch {
    return null
  }
}

/** 匹配 API request failed with status NNN[: body]（先于冒号拆分执行，防止 JSON 被拆碎） */
function translateApiRequestError(text: string): string | null {
  const apiMatch = text.match(/^API request failed with status (\d{3})(?::\s*([\s\S]*))?$/i)
  if (apiMatch == null) return null
  const status = Number(apiMatch[1])
  const body = apiMatch[2]?.trim() ?? ''
  const jsonMsg = tryExtractJsonChineseMessage(body)
  if (jsonMsg != null) return jsonMsg
  if (body !== '' && !/^[[{<]/.test(body) && CJK_RE.test(body) && body.length <= 200) return body
  return describeHttpStatus(status)
}

/**
 * 匹配标准英文技术异常（即使其中夹带了中文文件名、歌名或 URL 路径也能正确翻译，不泄漏原文）。
 * 注意：对于已经完整中文化、仅在括号内带 `(HTTP 502)` 这类标注的文案，调用方应先保留中文主体。
 */
function translateKnownEnglishError(raw: string): string | null {
  const text = stripNoisePrefixes(raw)
  if (text === '') return null

  const apiTranslated = translateApiRequestError(text)
  if (apiTranslated != null) return apiTranslated

  if (/^start-failed$/i.test(text)) return '无法加载音频流'
  if (/^audio error event$/i.test(text) || /^audio metadata error$/i.test(text)) {
    return '音频源加载失败'
  }
  if (/^stalled\s+\d+s$/i.test(text)) return '网络缓冲超时'
  if (/^startPlayback timeout/i.test(text)) return '音频起播超时，请检查网络或重试'
  if (/^waitForMetadata timeout/i.test(text)) return '音频加载超时，请稍后重试'
  if (/^resume:\s*/i.test(text)) {
    const rest = text.replace(/^resume:\s*/i, '').trim()
    const mapped = translateKnownEnglishError(rest)
    return mapped ?? '恢复播放失败'
  }

  // HTTP status errors（仅匹配 `HTTP 403` / `HTTP 403 for ...` 开头形态，不误伤 `ChKSz 请求失败 (HTTP 502)` 等完整中文提示）
  const httpHeadMatch = text.match(/^HTTP\s+(\d{3})(?:\s+for\s+\S.*)?$/i)
  if (httpHeadMatch != null) {
    return describeHttpStatus(Number(httpHeadMatch[1]))
  }

  // Network / fetch / TLS / DNS
  if (
    /\b(?:Failed to fetch|Load failed|fetch failed|NetworkError|net::ERR_INTERNET_DISCONNECTED|net::ERR_NETWORK_CHANGED)\b/i.test(
      text,
    )
  ) {
    return '网络连接失败，请检查网络后重试'
  }
  if (/\b(?:ERR_CONNECTION_REFUSED|ECONNREFUSED)\b/i.test(text)) {
    return '无法连接服务器，请稍后重试'
  }
  if (/\b(?:ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN)\b/i.test(text)) {
    return '域名解析失败，请检查网络连接'
  }
  if (
    /\b(?:ERR_TIMED_OUT|ETIMEDOUT|Request timed out)\b/i.test(text) ||
    /\btimeout\s*(?:after|\()\s*\d+\s*ms\)?/i.test(text)
  ) {
    return '请求超时，请稍后重试'
  }
  // 注意：ERR_SSL_ / ERR_CERT_ / CERT_ 后接字母，不能在末尾加 \b
  if (/\b(?:ERR_SSL_|ERR_CERT_|CERT_|UNABLE_TO_VERIFY_LEAF_SIGNATURE)/i.test(text)) {
    return '安全连接失败，请检查网络或代理设置'
  }
  if (
    /\b(?:ECONNRESET|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|socket hang up|EPIPE)\b/i.test(
      text,
    )
  ) {
    return '网络连接中断，请稍后重试'
  }

  // Media / playback
  if (/\b(?:NotAllowedError|user didn't interact with the document)\b/i.test(text)) {
    return '播放受限，请点击播放按钮重试'
  }
  if (/\b(?:NotSupportedError|no supported sources?)\b/i.test(text)) {
    return '音频源不可用或暂不支持播放'
  }

  // Abort / cancel（先识别因超时触发的中止，避免把超时误报为「操作已取消」）
  if (
    /(?:The operation was aborted due to timeout|signal timed out|\bTimeoutError\b)/i.test(text)
  ) {
    return '请求超时，请稍后重试'
  }
  if (
    /\b(?:The operation was aborted|signal is aborted|Download aborted|The user aborted|AbortError)\b/i.test(
      text,
    )
  ) {
    return '操作已取消'
  }

  // Download / cache
  if (/\bdownloaded empty file\b/i.test(text)) return '下载的音频文件为空，请重试'
  if (/\bcontainer-header check\b/i.test(text)) return '下载的音频文件格式异常，请重试'
  if (/\bdownload stalled\b/i.test(text)) return '下载长时间无响应，已自动中止'
  if (/\bempty response body\b/i.test(text)) return '服务器返回空内容'
  if (/\bincomplete download\b/i.test(text)) return '文件下载不完整，请重试'
  if (/\btoo many redirects\b/i.test(text)) return '重定向次数过多，下载失败'
  if (/\bredirect \d+ without Location\b/i.test(text)) return '重定向响应缺少目标地址'
  if (/\brefusing redirect to\b/i.test(text)) return '拒绝跳转到不安全的协议地址'

  // Library / service
  if (/\bPlaylist no longer exists\b/i.test(text)) return '歌单不存在或已被删除'
  if (/\bAccount library changed\b/i.test(text)) return '账号曲库状态已变更，请重试'
  if (/\bSong add was cancelled\b/i.test(text)) return '添加歌曲已取消'
  if (/\b(?:Invalid JSON|Unexpected token|Unexpected end of JSON)\b/i.test(text)) {
    return '接口返回数据格式异常'
  }
  if (/\b(?:invalid (?:chksz|gdstudio)|Expected meting)\b/i.test(text)) {
    return '歌曲标识无效，无法加载'
  }

  // Filesystem（即使路径中包含中文目录/文件名，依然优先翻译为中文）
  if (/\bENOSPC\b/.test(text)) return '磁盘空间不足'
  if (/\b(?:EACCES|EPERM)\b/.test(text)) return '没有访问或写入该路径的权限'
  if (/\bEBUSY\b/.test(text)) return '文件正在被占用，请稍后重试'
  if (/\bENOENT\b/.test(text)) return '文件或目录不存在'

  // 兜底：纯英文片段里若含 HTTP 状态码也映射
  if (!CJK_RE.test(text)) {
    const httpAny = text.match(/\bHTTP\s+(\d{3})\b/i)
    if (httpAny != null) return describeHttpStatus(Number(httpAny[1]))
  }

  return null
}

/** 仅在中文冒号或英文冒号后跟空白时拆分嵌套异常，避免切坏 URL 端口、Windows 盘符或时间格式 */
function splitErrorChain(cleaned: string): string[] {
  return cleaned
    .split(/：|:\s+/)
    .map((part) => stripNoisePrefixes(part))
    .filter((part) => part !== '')
}

/**
 * 将任意异常/文本转换为面向用户的纯中文提示。
 *
 * - 先整体识别标准英文技术异常（含带中文 JSON 体的 `ApiError`、带中文路径的 `ENOENT` / `HTTP 403 for ...`）；
 * - 若为中英混合的嵌套异常链（如 `无法获取播放地址: Error: 获取播放地址失败: Error: HTTP 403 for ...`），
 *   按层级剥离 `Error:` 并将英文底层原因翻译为中文；
 * - 若最终文本不含任何中文字符，返回中文 `fallback`。
 */
export function formatUserError(
  error: unknown,
  fallback = '操作失败，请稍后重试',
): string {
  const cleaned = stripNoisePrefixes(extractErrorMessage(error))
  if (cleaned === '') return fallback

  // 1) 整体直接命中已知英文技术异常（优先于 CJK 判断，避免中文 JSON 体/路径/URL 绕过翻译）
  const wholeMapped = translateKnownEnglishError(cleaned)
  if (wholeMapped != null) return wholeMapped

  // 2) 未命中已知映射的纯英文文本，直接回退中文 fallback
  if (!CJK_RE.test(cleaned)) return fallback

  // 2.5) 若嵌套链尾部包含 `API request failed with status NNN[: body]`，先整体翻译 API 片段，避免冒号拆分撕碎 JSON 体
  const embeddedApiIdx = cleaned.search(/API request failed with status \d{3}/i)
  if (embeddedApiIdx > 0) {
    const apiTail = cleaned.slice(embeddedApiIdx)
    const apiTranslated = translateApiRequestError(apiTail)
    if (apiTranslated != null) {
      const prefixParts = splitErrorChain(cleaned.slice(0, embeddedApiIdx).replace(/[:：\s]+$/, ''))
      const outer = prefixParts.find((part) => CJK_RE.test(part))
      if (outer != null && outer !== apiTranslated) {
        return `${outer}：${apiTranslated}`
      }
      return apiTranslated
    }
  }

  // 3) 拆分中英混合嵌套异常链，翻译英文片段并保留外层中文语境
  const parts = splitErrorChain(cleaned)
  const normalizedParts: string[] = []
  for (const part of parts) {
    const translated = translateKnownEnglishError(part)
    const resolved =
      translated ?? (CJK_RE.test(part) && !/^[[{<]/.test(part) ? part : null)
    if (resolved == null || resolved === '') continue
    if (normalizedParts[normalizedParts.length - 1] === resolved) continue
    normalizedParts.push(resolved)
  }

  if (normalizedParts.length === 0) return fallback
  const compact =
    normalizedParts.length > 2
      ? [normalizedParts[0], normalizedParts[normalizedParts.length - 1]]
      : normalizedParts
  const joined = compact.join('：')
  return CJK_RE.test(joined) ? joined : fallback
}
