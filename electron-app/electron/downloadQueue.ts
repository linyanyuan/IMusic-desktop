/**
 * 全局下载队列 —— 移植 BiliMusic 的风控策略：
 * - 全局 2 并发上限（防 B 站 412/429）
 * - 重定向逐跳校验（最多 5 跳，仅允许 http/https）
 * - 使用 Node 内置 fetch（undici），不带 Electron session Cookie
 */

export interface DownloadTask {
  url: string
  headers?: Record<string, string>
  destPath: string // 调用方给的 .part 临时路径
  /** 可选外部中止信号（支持排队前、排队中与下载中取消） */
  signal?: AbortSignal
  /** 下载进度回调（已按字节/时间节流，结束时补报最终字节数） */
  onProgress?: (received: number, total: number | null) => void
}

export interface DownloadResult {
  bytes: number
  finalUrl: string
}

type QueuedJob = {
  task: DownloadTask
  resolve: (r: DownloadResult) => void
  reject: (e: Error) => void
  detachAbort?: () => void
}

const MAX_CONCURRENT = 2
const MAX_REDIRECTS = 5
/** 无数据流入的空闲超时：连接挂死时释放并发槽，不让整个队列卡住 */
const STALL_TIMEOUT_MS = 60_000
/** 进度回调最小时间间隔（ms） */
const PROGRESS_MIN_INTERVAL_MS = 120

const queue: QueuedJob[] = []
let running = 0

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason
  const message =
    typeof reason === 'string' && reason.length > 0
      ? reason
      : reason instanceof Error && reason.message.length > 0
        ? reason.message
        : '下载已取消'
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

/** 排队下载；全局最多 2 个并发 */
export function enqueueDownload(task: DownloadTask): Promise<DownloadResult> {
  if (task.signal?.aborted) {
    return Promise.reject(createAbortError(task.signal.reason))
  }
  return new Promise<DownloadResult>((resolve, reject) => {
    const job: QueuedJob = { task, resolve, reject }
    const signal = task.signal
    if (signal != null) {
      const onQueuedAbort = () => {
        const idx = queue.indexOf(job)
        if (idx !== -1) {
          queue.splice(idx, 1)
          job.detachAbort = undefined
          reject(createAbortError(signal.reason))
        }
      }
      signal.addEventListener('abort', onQueuedAbort, { once: true })
      job.detachAbort = () => {
        signal.removeEventListener('abort', onQueuedAbort)
        job.detachAbort = undefined
      }
    }
    queue.push(job)
    pump()
  })
}

function pump(): void {
  while (running < MAX_CONCURRENT && queue.length > 0) {
    const job = queue.shift()
    if (job == null) return
    job.detachAbort?.()
    if (job.task.signal?.aborted) {
      job.reject(createAbortError(job.task.signal.reason))
      continue
    }
    running += 1
    void downloadWithRedirectValidation(job.task)
      .then(job.resolve, job.reject)
      .finally(() => {
        running -= 1
        pump()
      })
  }
}

/** 逐跳跟随重定向并校验协议与跳数 */
async function downloadWithRedirectValidation(
  task: DownloadTask,
): Promise<DownloadResult> {
  let url = task.url
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (task.signal?.aborted) {
      throw createAbortError(task.signal.reason)
    }

    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const armWatchdog = () => {
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => controller.abort(new Error('下载超时无响应')), STALL_TIMEOUT_MS)
    }
    const onExternalAbort = () => {
      controller.abort(createAbortError(task.signal?.reason))
    }
    if (task.signal != null) {
      if (task.signal.aborted) {
        onExternalAbort()
      } else {
        task.signal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }
    armWatchdog()

    try {
      const res = await fetch(url, {
        redirect: 'manual',
        headers: task.headers ?? {},
        signal: controller.signal,
      })

      if (isRedirect(res.status)) {
        const location = res.headers.get('location')
        if (location == null || location === '') {
          throw new Error(`重定向响应缺少目标地址（状态码 ${res.status}）`)
        }
        const next = new URL(location, url)
        if (next.protocol !== 'https:' && next.protocol !== 'http:') {
          throw new Error(`拒绝重定向到不安全协议：${next.protocol}`)
        }
        // 重定向响应体不会被读取：主动取消，避免 undici 连接泄漏
        await res.body?.cancel().catch(() => undefined)
        url = next.toString()
        continue
      }

      if (!res.ok) {
        if (res.status === 401) throw new Error('下载无权限访问（状态码 401）')
        if (res.status === 403) throw new Error('音源拒绝下载访问（状态码 403）')
        if (res.status === 404) throw new Error('未找到音频资源（状态码 404）')
        if (res.status === 429) throw new Error('下载请求过于频繁，请稍后再试（状态码 429）')
        if (res.status >= 500) {
          throw new Error(`音源服务暂时不可用（状态码 ${res.status}），请稍后重试`)
        }
        throw new Error(`下载请求失败（状态码 ${res.status}）`)
      }
      if (res.body == null) {
        throw new Error('下载响应内容为空')
      }

      // 只有未压缩传输才能用 Content-Length 校验完整性（压缩会被自动解码，长度对不上）
      const contentEncoding = res.headers.get('content-encoding')
      const declaredLength = Number(res.headers.get('content-length') ?? '')
      const total =
        contentEncoding == null && Number.isFinite(declaredLength) && declaredLength > 0
          ? declaredLength
          : null

      const { createWriteStream } = await import('node:fs')
      const { Readable, Transform } = await import('node:stream')
      const { pipeline } = await import('node:stream/promises')

      // SAFETY: Node18+ 的 undici fetch body 是 web ReadableStream，与 node:stream/web 结构一致，
      // Readable.fromWeb 官方接受该类型；TS 的 DOM lib 与 node:stream/web 类型名义不同但运行时可互转。
      const nodeStream = Readable.fromWeb(
        res.body as unknown as import('node:stream/web').ReadableStream,
      )

      let received = 0
      let lastReportedBytes = 0
      let lastReportedAt = Date.now()
      let reportedFirstChunk = false
      task.onProgress?.(0, total)

      // 用 Transform 串入 pipeline，避免直接挂 nodeStream.on('data') 触发 flowing 模式竞态；
      // 首块 >0 立即上报，之后按 120ms 时间节流（不按 64KB 洪泛 IPC），收尾补报最终字节数。
      const progressTransform = new Transform({
        transform(chunk: Buffer | Uint8Array | string, _encoding, callback) {
          armWatchdog()
          received += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
          if (task.onProgress != null && received > 0) {
            const now = Date.now()
            if (!reportedFirstChunk || now - lastReportedAt >= PROGRESS_MIN_INTERVAL_MS) {
              reportedFirstChunk = true
              lastReportedBytes = received
              lastReportedAt = now
              task.onProgress(received, total)
            }
          }
          callback(null, chunk)
        },
      })

      await pipeline(nodeStream, progressTransform, createWriteStream(task.destPath), {
        signal: controller.signal,
      })
      if (task.onProgress != null && received !== lastReportedBytes) {
        lastReportedBytes = received
        task.onProgress(received, total)
      }

      const { stat } = await import('node:fs/promises')
      const bytes = (await stat(task.destPath)).size
      if (
        contentEncoding == null &&
        Number.isFinite(declaredLength) &&
        declaredLength > 0 &&
        bytes !== declaredLength
      ) {
        throw new Error(`文件下载不完整（已下载 ${bytes}/${declaredLength} 字节）`)
      }
      return { bytes, finalUrl: url }
    } catch (err) {
      if (task.signal?.aborted) {
        throw createAbortError(task.signal.reason)
      }
      throw err
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (task.signal != null) {
        task.signal.removeEventListener('abort', onExternalAbort)
      }
    }
  }
  throw new Error(`下载重定向次数过多（超过 ${MAX_REDIRECTS} 次）`)
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}
