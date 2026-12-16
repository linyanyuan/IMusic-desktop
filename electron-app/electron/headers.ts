import { session } from 'electron'

export type SourceKind = 'bilibili' | 'netease' | 'qq' | 'kugou'

/** 单一来源的音源域名后缀表：同时生成导出通配模式与运行时域名识别逻辑，防止两处漂移 */
const SOURCE_DOMAIN_RULES: ReadonlyArray<{
  kind: SourceKind
  domains: readonly string[]
}> = [
  {
    kind: 'bilibili',
    // Bilibili 图片/音频 CDN 与 API
    domains: ['hdslb.com', 'hdslb.cn', 'bilivideo.com', 'bilivideo.cn', 'akamaized.net', 'bilibili.com'],
  },
  {
    kind: 'netease',
    // 网易云（ChKSz 音频回源）
    domains: ['music.126.net', '163.com'],
  },
  {
    kind: 'qq',
    // QQ 音乐（ChKSz 音频直链与封面 CDN）
    domains: ['qq.com', 'y.qq.com', 'qqmusic.qq.com', 'gtimg.cn'],
  },
  {
    kind: 'kugou',
    // 酷狗音乐（ChKSz 音频直链与封面 CDN）
    domains: ['kugou.com'],
  },
]

export const SOURCE_URL_PATTERNS: string[] = SOURCE_DOMAIN_RULES.flatMap((rule) =>
  rule.domains.map((domain) => `https://*.${domain}/*`),
)

const ALL_HTTP_URL_PATTERNS = ['https://*/*', 'http://*/*']
const MAX_TRACKED_REQUESTS = 2048
const MAX_REDIRECT_TARGETS = 256
const REDIRECT_TARGET_TTL_MS = 30 * 60 * 1000

function parseHttpUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    return parsed
  } catch {
    return null
  }
}

function matchesDomainSuffix(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

function detectSourceKindFromHost(host: string): SourceKind | null {
  if (host === '') return null
  for (const rule of SOURCE_DOMAIN_RULES) {
    if (rule.domains.some((domain) => matchesDomainSuffix(host, domain))) {
      return rule.kind
    }
  }
  return null
}

/** 按域名识别音源归属（用于决定 Referer / Origin / Cookie 策略） */
export function detectSourceKind(url: string): SourceKind | null {
  const parsed = parseHttpUrl(url)
  if (parsed == null) return null
  return detectSourceKindFromHost(parsed.hostname.toLowerCase())
}

/**
 * 追踪合法音源域名发出的 3xx 重定向目标（例如 B 站 `upos-sz-mirrorhw.bilivideo.com`
 * 302 跳转到第三方边缘 CDN `zz12.yirujs.com/upgcxcode/...`），让跳转后的音频流与后续
 * Range 请求也能继承原音源的 Referer 与 Cookie 剥离策略，避免边缘节点返回 403，
 * 同时按 `origin + pathname` 精确限定范围，不向无关站点泄漏 Referer。
 */
export class SourceRedirectTracker {
  private readonly requestSourceById = new Map<number, SourceKind>()
  private readonly redirectTargetSource = new Map<
    string,
    { kind: SourceKind; expiresAt: number }
  >()

  private rememberRequest(requestId: number, kind: SourceKind): void {
    if (this.requestSourceById.has(requestId)) {
      this.requestSourceById.delete(requestId)
    } else if (this.requestSourceById.size >= MAX_TRACKED_REQUESTS) {
      const oldest = this.requestSourceById.keys().next().value
      if (oldest !== undefined) this.requestSourceById.delete(oldest)
    }
    this.requestSourceById.set(requestId, kind)
  }

  private lookupRedirectTargetByKey(key: string, now: number): SourceKind | null {
    if (this.redirectTargetSource.size === 0) return null
    const entry = this.redirectTargetSource.get(key)
    if (entry == null) return null
    if (entry.expiresAt <= now) {
      this.redirectTargetSource.delete(key)
      return null
    }
    // 命中即顺延 TTL 与 LRU 顺序，避免长时间暂停恢复/长音频拖拽后丢失 Referer 授权
    entry.expiresAt = now + REDIRECT_TARGET_TTL_MS
    this.redirectTargetSource.delete(key)
    this.redirectTargetSource.set(key, entry)
    return entry.kind
  }

  private rememberRedirectTargetByKey(key: string, kind: SourceKind, now: number): void {
    if (this.redirectTargetSource.has(key)) {
      this.redirectTargetSource.delete(key)
    } else if (this.redirectTargetSource.size >= MAX_REDIRECT_TARGETS) {
      const oldest = this.redirectTargetSource.keys().next().value
      if (oldest !== undefined) this.redirectTargetSource.delete(oldest)
    }
    this.redirectTargetSource.set(key, { kind, expiresAt: now + REDIRECT_TARGET_TTL_MS })
  }

  /** 请求发出前解析其归属音源；非音源域名且未命中重定向记录返回 null（单次 URL 解析） */
  resolveRequestSource(requestId: number, url: string, now = Date.now()): SourceKind | null {
    const parsed = parseHttpUrl(url)
    if (parsed == null) return null
    const kind =
      detectSourceKindFromHost(parsed.hostname.toLowerCase()) ??
      this.requestSourceById.get(requestId) ??
      this.lookupRedirectTargetByKey(`${parsed.origin}${parsed.pathname}`, now)
    if (kind != null) {
      this.rememberRequest(requestId, kind)
    }
    return kind
  }

  /** 收到 3xx 重定向时，将原音源归属传递到重定向目标（支持多跳重定向） */
  recordRedirect(
    requestId: number,
    fromUrl: string,
    toUrl: string,
    now = Date.now(),
  ): SourceKind | null {
    const parsedFrom = parseHttpUrl(fromUrl)
    if (parsedFrom == null) return null
    const kind =
      detectSourceKindFromHost(parsedFrom.hostname.toLowerCase()) ??
      this.requestSourceById.get(requestId) ??
      this.lookupRedirectTargetByKey(`${parsedFrom.origin}${parsedFrom.pathname}`, now)
    if (kind == null) return null
    const parsedTo = parseHttpUrl(toUrl)
    if (parsedTo == null) return null
    this.rememberRequest(requestId, kind)
    this.rememberRedirectTargetByKey(`${parsedTo.origin}${parsedTo.pathname}`, kind, now)
    return kind
  }

  clearRequest(requestId: number): void {
    this.requestSourceById.delete(requestId)
  }
}

/** 按指定音源策略剥离会话 Cookie 并注入 Referer / Origin；未归属任何音源时原样返回 */
export function applySourceRequestHeadersForKind(
  url: string,
  requestHeaders: Record<string, string>,
  kind: SourceKind | null,
): Record<string, string> {
  if (kind == null) return { ...requestHeaders }
  const headers: Record<string, string> = { ...requestHeaders }
  // 绝不给 CDN 带会话 Cookie
  delete headers.Cookie
  delete headers.cookie

  const host = parseHttpUrl(url)?.hostname.toLowerCase() ?? ''
  if (kind === 'bilibili') {
    delete headers.referer
    headers.Referer = 'https://www.bilibili.com'
  } else if (kind === 'netease') {
    delete headers.referer
    headers.Referer = 'https://music.163.com'
  } else if (kind === 'qq') {
    delete headers.referer
    headers.Referer = 'https://y.qq.com/'
    if (host === 'u.y.qq.com') {
      delete headers.origin
      headers.Origin = 'https://y.qq.com'
    }
  } else if (kind === 'kugou') {
    // 酷狗直链与封面无需自定义 Referer；清理本地开发态可能带上的 Referer 避免触发防盗链
    delete headers.Referer
    delete headers.referer
  }
  return headers
}

/**
 * 为音源 CDN/API 请求剥离会话 Cookie 并按域名注入 Referer。
 * 纯函数便于单元测试，setupSourceHeaders 直接在 onBeforeSendHeaders 中调用。
 */
export function applySourceRequestHeaders(
  url: string,
  requestHeaders: Record<string, string>,
): Record<string, string> {
  return applySourceRequestHeadersForKind(url, requestHeaders, detectSourceKind(url))
}

/**
 * 音源域名请求头注入（含 3xx 跨域名边缘节点重定向 Referer 继承）。
 *
 * 注意：Electron 每个 session 的 webRequest 事件只允许注册一个监听器，
 * 重复调用 onBeforeSendHeaders 会覆盖之前的。因此 CDN 与 API 的请求头
 * 处理必须合并在同一个监听器内（B 站音频 CDN 及 302 跳转的第三方边缘节点
 * 拿不到 Referer 均会返回 403）。
 */
export function setupSourceHeaders() {
  const tracker = new SourceRedirectTracker()
  const webRequest = session.defaultSession.webRequest

  webRequest.onBeforeSendHeaders({ urls: ALL_HTTP_URL_PATTERNS }, (details, callback) => {
    const kind = tracker.resolveRequestSource(details.id, details.url)
    if (kind == null) {
      callback({ requestHeaders: details.requestHeaders })
      return
    }
    callback({
      requestHeaders: applySourceRequestHeadersForKind(details.url, details.requestHeaders, kind),
    })
  })

  webRequest.onBeforeRedirect({ urls: ALL_HTTP_URL_PATTERNS }, (details) => {
    tracker.recordRedirect(details.id, details.url, details.redirectURL)
  })

  webRequest.onCompleted({ urls: ALL_HTTP_URL_PATTERNS }, (details) => {
    tracker.clearRequest(details.id)
  })

  webRequest.onErrorOccurred({ urls: ALL_HTTP_URL_PATTERNS }, (details) => {
    tracker.clearRequest(details.id)
  })
}
