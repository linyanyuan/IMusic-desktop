/**
 * 外部歌单一键导入 —— Electron 主进程 IPC 桥。
 *
 * 为什么网络解析必须放主进程而不是渲染进程：
 * 1. Chromium 渲染进程 fetch 会静默剥离 `Referer` / `User-Agent` 受限请求头；
 * 2. 渲染进程 `redirect: 'manual'` 会返回 `opaqueredirect`（读不到 302 `Location`），短链展开必然失败；
 * 3. 主进程 `net.fetch` 自动遵循系统代理、无 CORS 拦截，且在 dev 与打包版表现完全一致。
 *
 * 返回结构化联合体（`{ ok: true, preview }` / `{ ok: false, code, message }`），
 * 避免 Electron IPC 序列化异常时丢失 `PlaylistImportError.code`。
 */

import { ipcMain, net, type BrowserWindow } from 'electron'
import {
  PLAYLIST_IMPORT_MAX_SONGS,
  PlaylistImportError,
  resolveExternalPlaylist,
  type ImportPlatform,
  type ImportedPlaylistPreview,
  type PlaylistImportErrorCode,
  type PlaylistImportProgress,
} from '../src/services/playlistImport'

export interface PlaylistImportIpcRequest {
  requestId: string
  rawInput: string
  preferredPlatform?: ImportPlatform
  maxSongs?: number
}

export type PlaylistImportIpcResponse =
  | { ok: true; preview: ImportedPlaylistPreview }
  | { ok: false; code: PlaylistImportErrorCode; message: string; aborted?: boolean }

export interface PlaylistImportProgressEvent extends PlaylistImportProgress {
  requestId: string
}

type FetchLike = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => Promise<Response>

interface ManualClientRequest {
  setHeader: (name: string, value: string) => void
  on: (event: string, listener: (...args: any[]) => void) => unknown
  abort: () => void
  end: () => void
}

type NetRequestFactory = (options: {
  url: string
  method: string
  redirect: 'manual'
}) => ManualClientRequest

function resolveRequestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

function toResponseHeaders(raw: Record<string, string | string[]> | undefined): Headers {
  const headers = new Headers()
  if (raw == null) return headers
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        try {
          headers.append(key, item)
        } catch {
          // 忽略上游非法响应头，避免阻塞短链解析
        }
      }
    } else if (typeof value === 'string') {
      try {
        headers.set(key, value)
      } catch {
        // 忽略上游非法响应头
      }
    }
  }
  return headers
}

function withResponseUrl(res: Response, url: string): Response {
  try {
    Object.defineProperty(res, 'url', { value: url, configurable: true })
  } catch {
    // 忽略只读环境
  }
  return res
}

function createAbortError(signal?: AbortSignal | null): Error {
  if (signal?.reason instanceof Error) return signal.reason
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

/** 清洗上游 statusMessage，仅保留 HTTP reason-phrase 允许的可打印字符，避免 new Response 抛 TypeError */
function sanitizeStatusText(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[^\t\x20-\x7e\xa0-\xff]/g, '')
}

function manualRedirectRequest(
  netRequest: NetRequestFactory,
  url: string,
  init?: Parameters<typeof fetch>[1],
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const signal = init?.signal
    if (signal?.aborted) {
      reject(createAbortError(signal))
      return
    }

    let settled = false
    const req = netRequest({
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      redirect: 'manual',
    })

    const cleanup = () => {
      if (signal != null) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    const succeed = (res: Response) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(res)
    }

    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err instanceof Error ? err : new Error(String(err)))
    }

    const onAbort = () => {
      try {
        req.abort()
      } catch {
        // ignore abort error
      }
      fail(createAbortError(signal))
    }

    if (signal != null) {
      signal.addEventListener('abort', onAbort, { once: true })
    }

    if (init?.headers != null) {
      const reqHeaders = new Headers(init.headers)
      reqHeaders.forEach((value, key) => {
        try {
          req.setHeader(key, value)
        } catch {
          // ignore disallowed header
        }
      })
    }

    // Electron net.fetch 在 redirect: 'manual' 遇到 3xx 时会直接抛 "Redirect was cancelled"；
    // 改用 net.request 监听 redirect 事件并合成标准 3xx Response，同时保留系统代理能力。
    req.on(
      'redirect',
      (
        statusCode: number,
        _method: string,
        redirectUrl: string,
        responseHeaders: Record<string, string | string[]>,
      ) => {
        try {
          const headers = toResponseHeaders(responseHeaders)
          if (typeof redirectUrl === 'string' && redirectUrl.trim() !== '') {
            headers.set('location', redirectUrl.trim())
          }
          const safeStatus =
            typeof statusCode === 'number' && statusCode >= 300 && statusCode <= 399
              ? statusCode
              : 302
          succeed(withResponseUrl(new Response(null, { status: safeStatus, headers }), url))
        } catch (err) {
          fail(err)
        } finally {
          try {
            req.abort()
          } catch {
            // ignore
          }
        }
      },
    )

    req.on('response', (incoming: any) => {
      const chunks: Buffer[] = []
      incoming.on('data', (chunk: Buffer | Uint8Array | string) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })
      incoming.on('end', () => {
        try {
          const status =
            typeof incoming.statusCode === 'number' && incoming.statusCode >= 200 && incoming.statusCode <= 599
              ? incoming.statusCode
              : 200
          const headers = toResponseHeaders(incoming.headers)
          const isNullBody = status === 204 || status === 205 || status === 304
          const body = isNullBody ? null : Buffer.concat(chunks)
          const statusText = sanitizeStatusText(incoming.statusMessage)
          let res: Response
          try {
            res = new Response(body, { status, statusText, headers })
          } catch {
            res = new Response(body, { status, statusText: '', headers })
          }
          succeed(withResponseUrl(res, url))
        } catch (err) {
          fail(err)
        }
      })
      incoming.on('error', (err: unknown) => {
        fail(err)
      })
    })

    req.on('error', (err: unknown) => {
      fail(err)
    })

    req.end()
  })
}

export function createImportHttpFetch(deps?: {
  netFetch?: FetchLike
  netRequest?: NetRequestFactory
  fallbackFetch?: FetchLike
}): FetchLike {
  const netFetch =
    deps?.netFetch ??
    (typeof (net as { fetch?: FetchLike } | undefined)?.fetch === 'function'
      ? ((input, init) => net.fetch(input as any, init as any))
      : undefined)
  const netRequest =
    deps?.netRequest ??
    (typeof (net as { request?: NetRequestFactory } | undefined)?.request === 'function'
      ? (options) => net.request(options) as unknown as ManualClientRequest
      : undefined)
  const fallbackFetch = deps?.fallbackFetch ?? fetch

  return (input, init) => {
    if (init?.redirect === 'manual' && netRequest != null) {
      return manualRedirectRequest(netRequest, resolveRequestUrl(input), init)
    }
    if (netFetch != null) {
      return netFetch(input, init)
    }
    return fallbackFetch(input, init)
  }
}

const importHttpFetch = createImportHttpFetch()

export function registerPlaylistImportIpc(getWindow?: () => BrowserWindow | null): void {
  let activeRequest: { id: string; controller: AbortController } | null = null

  const sendProgress = (
    sender: Electron.WebContents,
    payload: PlaylistImportProgressEvent,
  ): void => {
    if (!sender.isDestroyed()) {
      sender.send('imusic:playlistImportProgress', payload)
      return
    }
    const win = getWindow?.()
    if (win != null && !win.isDestroyed()) {
      win.webContents.send('imusic:playlistImportProgress', payload)
    }
  }

  ipcMain.handle(
    'imusic:playlistImportResolve',
    async (event, req: PlaylistImportIpcRequest): Promise<PlaylistImportIpcResponse> => {
      const requestId = typeof req?.requestId === 'string' ? req.requestId.trim() : ''
      const rawInput = typeof req?.rawInput === 'string' ? req.rawInput : ''
      const preferredPlatform = req?.preferredPlatform
      const maxSongs =
        typeof req?.maxSongs === 'number' && Number.isFinite(req.maxSongs)
          ? req.maxSongs
          : PLAYLIST_IMPORT_MAX_SONGS

      // 每次新解析自动中止上一次残留的在飞请求，防止旧任务继续占网或推脏进度
      if (activeRequest != null) {
        activeRequest.controller.abort()
        activeRequest = null
      }

      const controller = new AbortController()
      const current = { id: requestId || String(Date.now()), controller }
      activeRequest = current

      try {
        const preview = await resolveExternalPlaylist(rawInput, {
          preferredPlatform,
          maxSongs,
          signal: controller.signal,
          fetchFn: importHttpFetch as typeof fetch,
          onProgress: (progress) => {
            if (activeRequest !== current || controller.signal.aborted) return
            sendProgress(event.sender, { ...progress, requestId: current.id })
          },
        })
        return { ok: true, preview }
      } catch (error) {
        if (controller.signal.aborted) {
          return { ok: false, code: 'network_error', message: '已取消解析', aborted: true }
        }
        if (error instanceof PlaylistImportError) {
          return { ok: false, code: error.code, message: error.message }
        }
        return {
          ok: false,
          code: 'upstream_error',
          message: error instanceof Error ? error.message : '解析失败，请稍后重试',
        }
      } finally {
        if (activeRequest === current) {
          activeRequest = null
        }
      }
    },
  )

  ipcMain.handle('imusic:playlistImportCancel', (_event, requestId?: string) => {
    if (activeRequest == null) return { ok: true }
    if (requestId == null || requestId === '' || activeRequest.id === requestId) {
      activeRequest.controller.abort()
      activeRequest = null
    }
    return { ok: true }
  })
}
