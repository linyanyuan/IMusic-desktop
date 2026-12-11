import { session } from 'electron'

export const SOURCE_URL_PATTERNS = [
  // Bilibili 图片/音频 CDN 与 API
  'https://*.hdslb.com/*',
  'https://*.bilivideo.com/*',
  'https://*.bilivideo.cn/*',
  'https://*.akamaized.net/*',
  'https://*.bilibili.com/*',
  // 网易云（ChKSz 音频回源）
  'https://*.music.126.net/*',
  'https://*.163.com/*',
  // QQ 音乐（ChKSz 音频直链与封面 CDN）
  'https://*.qq.com/*',
  'https://*.y.qq.com/*',
  'https://*.qqmusic.qq.com/*',
  'https://*.gtimg.cn/*',
  // 酷狗音乐（ChKSz 音频直链与封面 CDN）
  'https://*.kugou.com/*',
]

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/**
 * 为音源 CDN/API 请求剥离会话 Cookie 并按域名注入 Referer。
 * 纯函数便于单元测试，setupSourceHeaders 直接在 onBeforeSendHeaders 中调用。
 */
export function applySourceRequestHeaders(
  url: string,
  requestHeaders: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { ...requestHeaders }
  // 绝不给 CDN 带会话 Cookie
  delete headers.Cookie
  delete headers.cookie

  const host = hostnameOf(url)
  if (
    /(?:^|\.)(hdslb|bilivideo)\.(com|cn)$|(?:^|\.)akamaized\.net$|(?:^|\.)bilibili\.com$/.test(
      host,
    )
  ) {
    delete headers.referer
    headers.Referer = 'https://www.bilibili.com'
  } else if (/(?:^|\.)music\.126\.net$|(?:^|\.)163\.com$/.test(host)) {
    delete headers.referer
    headers.Referer = 'https://music.163.com'
  } else if (/(?:^|\.)qq\.com$|(?:^|\.)gtimg\.cn$/.test(host)) {
    delete headers.referer
    headers.Referer = 'https://y.qq.com/'
    if (host === 'u.y.qq.com') {
      delete headers.origin
      headers.Origin = 'https://y.qq.com'
    }
  } else if (/(?:^|\.)kugou\.com$/.test(host)) {
    // 酷狗直链与封面无需自定义 Referer；清理本地开发态可能带上的 Referer 避免触发防盗链
    delete headers.Referer
    delete headers.referer
  }
  return headers
}

/**
 * 音源域名请求头注入。
 *
 * 注意：Electron 每个 session 的 webRequest 事件只允许注册一个监听器，
 * 重复调用 onBeforeSendHeaders 会覆盖之前的。因此 CDN 与 API 的请求头
 * 处理必须合并在同一个监听器内（B 站音频 CDN 拿不到 Referer → 403，
 * 这是 Flutter 端无法流播、必须先整首下载的根因）。
 */
export function setupSourceHeaders() {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: SOURCE_URL_PATTERNS },
    (details, callback) => {
      callback({
        requestHeaders: applySourceRequestHeaders(details.url, details.requestHeaders),
      })
    },
  )
}
