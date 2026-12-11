/**
 * 桌面端更新检查 / 下载 / 安装 —— 移植自 Flutter lib/services/update_service.dart。
 *
 * 放在主进程的原因：Electron 渲染进程没有 fs / child_process 权限（contextIsolation
 * + sandbox），而更新检查要落盘、要算 sha256、要拉起安装器。渲染层只通过 IPC 拿到
 * 状态机（见 src/state/update.ts）。
 *
 * 契约与 Dart 端保持一致：
 *   GET {base}/releases/latest/download/desktop-update.json
 *   { "version": "1.0.1+2", "downloadUrl": "https://.../IMusic-Setup-1.0.1.exe",
 *     "sha256": "<64 位 hex>", "changelog": "..." }
 *
 * 版本比较复用 pub_semver 语义（Dart 端用的就是它）：先 major/minor/patch，再
 * pre-release，最后 **build 部分也参与比较**（`1.0.1+2 > 1.0.1+1 > 1.0.1`）。
 * 这点与严格 SemVer 不同，但对「每次打包 build 号自增」的桌面发布更有用，且必须
 * 与 Flutter 端行为一致，否则两端会出现「一端提示更新、另一端不提示」。
 */
import { app, BrowserWindow, ipcMain, net } from 'electron'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  createReadStream,
  createWriteStream,
  existsSync,
} from 'node:fs'
import { promises as fsp } from 'node:fs'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import os from 'node:os'
import path from 'node:path'
import { computeDiffOperations, downloadBytes, parseBlockmap } from './blockmapDiff'
import { downloadDifferential } from './differentialDownload'
import { ZIP_UPDATER_SCRIPT } from './zipUpdaterScript'

/**
 * 更新清单的默认来源。
 *
 * 打包发布走 GitHub Releases（见 .github/workflows/release-windows.yml），manifest 由
 * workflow 生成：{repo}/releases/download/{tag}/desktop-update.json。安装包地址同样
 * 指向 GitHub 的 release asset。
 *
 * 仍可用 IMUSIC_UPDATE_BASE_URL 覆盖（自建服务器 / QA 本地假服务）。
 */
export const DEFAULT_UPDATE_BASE_URL = 'https://github.com/linyanyuan/IMusic-desktop'
const UPDATE_MANIFEST_PATH = '/releases/latest/download/desktop-update.json'

/**
 * 下载域名白名单里始终放行的 host。
 *
 * GitHub 的 release asset 会 302 到 objects.githubusercontent.com，浏览器/Node 的
 * fetch 自动跟随重定向，而域名校验只针对 manifest 里的原始 URL，所以真正需要放行的
 * 是 github.com（清单与 asset 地址）。这里显式列出，避免有人把 baseUrl 改成别的
 * GitHub 镜像时漏掉。
 */
const ALWAYS_ALLOWED_HOSTS = ['github.com']

/** 进程内静默检查的节流窗口（4 小时）；冷启动每次都会立即检查，避免发版当天重启收不到更新 */
export const AUTO_CHECK_THROTTLE_MS = 4 * 60 * 60 * 1000
/** manifest 请求总超时 */
const MANIFEST_TIMEOUT_MS = 30_000
/** 下载空闲看门狗：连续这么久没有新数据就中止（对应 Dio 的 receiveTimeout 意图） */
const DOWNLOAD_IDLE_TIMEOUT_MS = 60_000
/** 进度上报时间节流间隔（ms），避免 1MB 粗粒度步进在慢速网络下显得卡死 */
const PROGRESS_THROTTLE_MS = 120

export type UpdateProgressPhase = 'preparing' | 'downloading' | 'verifying'
export type UpdateDownloadMode = 'diff' | 'full'

export interface UpdateProgress {
  received: number
  total: number | null
  phase: UpdateProgressPhase
  mode: UpdateDownloadMode
  speedBytesPerSec: number | null
}

export interface UpdateManifest {
  version: string
  downloadUrl: string
  sha256: string
  changelog: string | null
  /** 差量更新：新版本安装包的 blockmap 地址；null/缺失 → 全量下载 */
  blockmapUrl?: string | null
  /** 差量更新：安装包明文字节数（进度条用，可选） */
  size?: number | null
}

interface ParsedVersion {
  major: number
  minor: number
  patch: number
  preRelease: (number | string)[]
  build: (number | string)[]
}

// ---------------------------------------------------------------------------
// 版本比较（pub_semver 的子集移植）
// ---------------------------------------------------------------------------

const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

function splitParts(text: string): (number | string)[] {
  return text
    .split('.')
    .filter((part) => part.length > 0)
    .map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
}

export function parseVersion(text: string): ParsedVersion | null {
  const match = VERSION_RE.exec(text.trim())
  if (match == null) return null
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    preRelease: match[4] != null ? splitParts(match[4]) : [],
    build: match[5] != null ? splitParts(match[5]) : [],
  }
}

/** 对应 pub_semver 的 _compareLists（SemVer 规则 12） */
function compareLists(a: (number | string)[], b: (number | string)[]): number {
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i++) {
    const aPart = i < a.length ? a[i] : null
    const bPart = i < b.length ? b[i] : null
    if (aPart === bPart) continue
    // 缺失的部分排在存在的部分之前
    if (aPart == null) return -1
    if (bPart == null) return 1
    const aNum = typeof aPart === 'number'
    const bNum = typeof bPart === 'number'
    // 数字排在字符串之前
    if (aNum && bNum) return aPart < bPart ? -1 : 1
    if (aNum) return -1
    if (bNum) return 1
    return String(aPart) < String(bPart) ? -1 : 1
  }
  return 0
}

export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1

  const aPre = a.preRelease.length > 0
  const bPre = b.preRelease.length > 0
  if (!aPre && bPre) return 1
  if (!bPre && aPre) return -1
  const preComparison = compareLists(a.preRelease, b.preRelease)
  if (preComparison !== 0) return preComparison

  const aBuild = a.build.length > 0
  const bBuild = b.build.length > 0
  if (!aBuild && bBuild) return -1
  if (!bBuild && aBuild) return 1
  return compareLists(a.build, b.build)
}

/** 无法解析的版本一律视为「无更新」（与 Dart 端 catch 后返回 false 一致） */
export function isUpdateAvailable(current: string, remote: string): boolean {
  const currentParsed = parseVersion(current)
  const remoteParsed = parseVersion(remote)
  if (currentParsed == null || remoteParsed == null) return false
  return compareVersions(remoteParsed, currentParsed) > 0
}

// ---------------------------------------------------------------------------
// manifest 解析
// ---------------------------------------------------------------------------

function readString(json: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = json[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return ''
}

/**
 * 读一个可选的 http(s) 地址字段：不是合法的 http/https 字符串就归一化成 null。
 *
 * 差量更新的 blockmapUrl 来自远端 manifest，**不能**让它把请求引到 file:// 之类的协议；
 * 域名白名单仍由 `assertAllowedUrl` 在真正发请求时把关（这里只做协议与形态过滤）。
 */
function readOptionalUrl(json: Record<string, unknown>, ...keys: string[]): string | null {
  const value = readString(json, ...keys)
  return /^https?:\/\/[^\s]+$/i.test(value) ? value : null
}

/** 读一个可选的正整数字段（兼容写成字符串的 manifest），否则 null。 */
function readOptionalPositiveInt(json: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = json[key]
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      const parsed = Number.parseInt(value.trim(), 10)
      if (parsed > 0) return parsed
    }
  }
  return null
}

/**
 * 兼容 snake_case（服务端两种命名都出现过）。
 *
 * `blockmapUrl` / `size` 是差量更新用的**可选**字段：老清单没有它们也照样合法
 * （见 `manifestIsValid`，那里刻意不强制要求），缺失时差量逻辑自动跳过。
 */
export function parseManifest(raw: unknown): UpdateManifest | null {
  if (raw == null || typeof raw !== 'object') return null
  const json = raw as Record<string, unknown>
  const version = readString(json, 'version')
  const downloadUrl = readString(json, 'downloadUrl', 'download_url')
  const sha256 = readString(json, 'sha256')
  const changelog = readString(json, 'changelog', 'change_log')
  return {
    version,
    downloadUrl,
    sha256,
    changelog: changelog.length > 0 ? changelog : null,
    blockmapUrl: readOptionalUrl(json, 'blockmapUrl', 'blockmap_url'),
    size: readOptionalPositiveInt(json, 'size'),
  }
}

export function manifestIsValid(manifest: UpdateManifest | null): manifest is UpdateManifest {
  if (manifest == null) return false
  if (parseVersion(manifest.version) == null) return false
  if (!/^https?:\/\/[^\s]+$/.test(manifest.downloadUrl)) return false
  return /^[0-9a-fA-F]{64}$/.test(manifest.sha256)
}

/** 与 Dart 端 _installerName 一致：IMusic-Setup-{version}-{arch}.exe */
export function installerFileName(manifest: UpdateManifest): string {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const version = manifest.version.split('+')[0]
  return `IMusic-Setup-${version}-${arch}.exe`
}

// ---------------------------------------------------------------------------
// 差量更新的本地缓存
//
// 差量下载需要「上一个版本的安装包 + 它的 blockmap」当旧包。用户不会自己留着旧安装
// 包，所以只能由更新器在**下载成功后**把这两份文件复制到 `update-cache/`，下次更新时
// 拿来比对。目录清理只针对本模块写的 `installer-*`，别的文件一概不碰。
// ---------------------------------------------------------------------------

/** 更新缓存目录（与临时下载目录分开：这里存的是「下次差量要用的旧包」） */
function updateCacheDir(): string {
  return path.join(app.getPath('userData'), 'update-cache')
}

/**
 * 版本号归一化：缓存文件名一律**去掉 +build 段**。
 *
 * 两边写法必须统一：`app.getVersion()` 取 package.json 的 version（`2.3.13`），而远端
 * manifest 的 version 可能带 build 号（`2.3.13+5`）。不归一化就会「写入
 * installer-2.3.13+5.exe、下次却去找 installer-2.3.13.exe」，差量永远不命中。
 */
function normalizeCacheVersion(version: string): string {
  return version.split('+')[0].replace(/[^0-9A-Za-z._-]/g, '')
}

/** 某个版本在缓存目录里的两个文件：安装包本体 + 它的 blockmap */
function cacheFilePaths(
  version: string,
  extension: string,
): { installer: string; blockmap: string } {
  const base = path.join(updateCacheDir(), `installer-${normalizeCacheVersion(version)}${extension}`)
  return { installer: base, blockmap: `${base}.blockmap` }
}

/** 删掉缓存目录里属于**其它版本**的 installer-*（及任何中断遗留的 *.tmp） */
async function pruneUpdateCache(keepVersion: string): Promise<void> {
  const keepPrefix = `installer-${normalizeCacheVersion(keepVersion)}`
  const dir = updateCacheDir()
  let entries: string[]
  try {
    entries = await fsp.readdir(dir)
  } catch {
    return
  }
  for (const name of entries) {
    if (!name.startsWith('installer-')) continue
    if (!name.endsWith('.tmp') && name.startsWith(keepPrefix)) continue
    await fsp.rm(path.join(dir, name), { force: true, recursive: true }).catch(() => undefined)
  }
}

/** 流式算文件的 sha256（差量路径拼出来的是本地文件，不需要边下边算） */
async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 「这次压根不该试差量」的内部标记（不是错误，不打 warn 日志） */
const DIFFERENTIAL_SKIPPED = 'skip'

type DifferentialAttempt =
  | { ok: true; downloaded: number; blockmapRaw: Uint8Array | null }
  | { ok: false; reason: string; blockmapRaw: Uint8Array | null }

// ---------------------------------------------------------------------------
// 服务本体
// ---------------------------------------------------------------------------

type ProgressListener = (progress: UpdateProgress) => void

/**
 * 统一的下载进度节流 + EMA 速率平滑器（差量与全量路径共用，避免两处逻辑漂移）。
 */
function createProgressReporter(
  mode: UpdateDownloadMode,
  onProgress?: ProgressListener,
): (received: number, total: number | null, force?: boolean) => void {
  let lastReportTime = 0
  let lastSpeedTime = Date.now()
  let lastSpeedBytes = 0
  let smoothedSpeed: number | null = null

  return (received: number, total: number | null, force = false) => {
    const now = Date.now()
    if (!force && now - lastReportTime < PROGRESS_THROTTLE_MS) return
    const dtMs = now - lastSpeedTime
    if (dtMs >= 250) {
      const instant = ((received - lastSpeedBytes) * 1000) / dtMs
      if (instant >= 0 && Number.isFinite(instant)) {
        smoothedSpeed = smoothedSpeed == null ? instant : smoothedSpeed * 0.65 + instant * 0.35
      }
      lastSpeedTime = now
      lastSpeedBytes = received
    }
    lastReportTime = now
    const safeReceived = total != null && total > 0 ? Math.min(received, total) : received
    onProgress?.({
      received: safeReceived,
      total,
      phase: 'downloading',
      mode,
      speedBytesPerSec:
        smoothedSpeed != null && smoothedSpeed > 0 ? Math.round(smoothedSpeed) : null,
    })
  }
}

/**
 * 清单拉取失败的用户可读原因。
 *
 * 为什么必须把「拉不到清单」和「已是最新」分开：清单地址是 GitHub Releases 的
 * `latest/download` 链接，**私有仓库**对匿名请求返回 404。此前一律静默当 null，
 * 于是设置页「检查更新」会显示「已是最新」，而实际上是根本没取到清单（真实踩坑：
 * 2.3.5 检测不到 2.3.6）。status 为 null 表示请求本身抛错（断网/超时/域名被拒）。
 */
export function describeManifestFailure(status: number | null, error?: unknown): string {
  if (status != null) return `无法获取更新信息（HTTP ${status}）`
  const detail = error instanceof Error ? error.message : String(error ?? '')
  return detail === '' ? '无法连接更新服务器' : `无法连接更新服务器：${detail}`
}

/**
 * 更新流量的 HTTP 出口：优先走 Chromium 网络栈（net.fetch），纯 Node 环境回退到全局 fetch。
 *
 * 为什么不能用 Node 的 fetch：它**不读系统代理设置**。国内网络下 github.com 直连会
 * 10s 超时，于是更新检查恒报失败（真实踩坑：仓库改成 public 后本机仍
 * 「无法连接更新服务器：fetch failed」，而 net.fetch 走系统代理返回 200）。net.fetch
 * 与浏览器同一条链路，系统代理/证书/HTTP2 都由 Chromium 统一处理。
 * 单测（纯 Node，没有 net）里回退到全局 fetch，便于注入假响应。
 */
export function updateHttpFetch(url: string, init: RequestInit): Promise<Response> {
  const netFetch = (net as { fetch?: typeof fetch } | undefined)?.fetch
  if (typeof netFetch === 'function') return netFetch.call(net, url, init)
  return fetch(url, init)
}

export class UpdateService {
  private readonly baseUrl: string
  private downloadAbort: AbortController | null = null
  private downloading = false
  private installing = false
  /** 最近一次拉清单的失败原因；成功或尚未拉取时为 null */
  private manifestError: string | null = null
  /** 当前进程内最近一次成功检查的时间戳（冷启动为 null，确保重启即可检测到新版本） */
  private lastAutoCheckAt: number | null = null
  /** 下载完成后的差量旧包缓存任务（供 installAndQuit 退出前限时收尾，避免 app.exit 截断复制） */
  private pendingCacheTask: Promise<void> | null = null

  constructor(baseUrl?: string) {
    // 供 QA 用本地假 manifest 服务替换上游
    this.baseUrl =
      baseUrl ?? process.env.IMUSIC_UPDATE_BASE_URL ?? DEFAULT_UPDATE_BASE_URL
  }

  get currentVersion(): string {
    return app.getVersion()
  }

  get manifestUrl(): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${UPDATE_MANIFEST_PATH}`
  }

  /** 最近一次拉清单的失败原因（供 check() 区分「拉不到」与「已是最新」） */
  get lastManifestError(): string | null {
    return this.manifestError
  }

  /**
   * 出站地址白名单。
   *
   * 更新器会下载并**执行**拿到的东西，所以下载地址不能被远端 manifest 随便指向
   * 任意域名（否则 manifest 被篡改/MITM 就等于任意代码执行）。除了发布服务器本身
   * 的域名，只能用 IMUSIC_UPDATE_ALLOWED_HOSTS 显式追加（逗号分隔，QA 用本地
   * 假服务时需要）。这里比 Dart 端严格，是有意的。
   */
  private allowedHosts(): Set<string> {
    const hosts = new Set<string>()
    // 发布域名（GitHub Releases）始终放行
    for (const host of ALWAYS_ALLOWED_HOSTS) hosts.add(host)
    try {
      hosts.add(new URL(this.baseUrl).hostname.toLowerCase())
    } catch {
      // baseUrl 非法时白名单为空 → 所有请求都会被拒
    }
    for (const entry of (process.env.IMUSIC_UPDATE_ALLOWED_HOSTS ?? '').split(',')) {
      const host = entry.trim().toLowerCase()
      if (host.length > 0) hosts.add(host)
    }
    return hosts
  }

  private assertAllowedUrl(rawUrl: string, purpose: string): string {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      throw new Error(`${purpose}地址无效：${rawUrl}`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`${purpose}协议不被允许：${url.protocol}`)
    }
    const host = url.hostname.toLowerCase()
    if (!this.allowedHosts().has(host)) {
      throw new Error(`${purpose}域名不在白名单内：${host}`)
    }
    return url.toString()
  }

  private shouldAutoCheck(): boolean {
    if (this.lastAutoCheckAt == null) return true
    return Date.now() - this.lastAutoCheckAt >= AUTO_CHECK_THROTTLE_MS
  }

  /** 拉取远端 manifest；失败时记录原因并返回 null（自动检查忽略原因，手动检查会展示） */
  async fetchManifest(options: { manual?: boolean } = {}): Promise<UpdateManifest | null> {
    if (!options.manual && !this.shouldAutoCheck()) return null
    try {
      const manifestUrl = this.assertAllowedUrl(this.manifestUrl, '更新清单')
      const response = await updateHttpFetch(manifestUrl, {
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) {
        this.manifestError = describeManifestFailure(response.status)
        return null
      }
      const manifest = parseManifest(await response.json())
      if (!manifestIsValid(manifest)) {
        this.manifestError = '更新清单格式无效'
        return null
      }
      this.manifestError = null
      this.lastAutoCheckAt = Date.now()
      return manifest
    } catch (error) {
      this.manifestError = describeManifestFailure(null, error)
      return null
    }
  }

  /** 检查更新：返回远端版本 / 是否有更新 / 当前版本（拉取失败时带 error 原因） */
  async check(manual: boolean): Promise<{
    currentVersion: string
    remote: UpdateManifest | null
    available: boolean
    error: string | null
  }> {
    const currentVersion = this.currentVersion
    const remote = await this.fetchManifest({ manual })
    return {
      currentVersion,
      remote,
      available: remote != null && isUpdateAvailable(currentVersion, remote.version),
      error: remote == null ? this.manifestError : null,
    }
  }

  /**
   * 试一次差量下载（只下变化的块）。
   *
   * 返回 `ok:true` 时 `partialPath` 已是完整的新安装包（sha256 由调用方统一校验）；
   * 其余情况一律返回失败原因，调用方据此回退全量。`DIFFERENTIAL_SKIPPED` 表示
   * 「本来就不具备差量条件」（清单没有 blockmapUrl / 本地没有旧包），不算故障。
   */
  private async attemptDifferentialDownload(options: {
    manifest: UpdateManifest
    extension: string
    downloadUrl: string
    partialPath: string
    controller: AbortController
    onProgress?: ProgressListener
    armIdleWatchdog: () => void
  }): Promise<DifferentialAttempt> {
    const { manifest, extension, downloadUrl, partialPath, controller, onProgress } = options
    const { armIdleWatchdog } = options

    if (manifest.blockmapUrl == null || manifest.blockmapUrl.trim() === '') {
      return { ok: false, reason: DIFFERENTIAL_SKIPPED, blockmapRaw: null }
    }

    // 差量的前提：本地还留着「当前运行版本」的安装包与它的 blockmap（上次更新时写的）
    const cached = cacheFilePaths(app.getVersion(), extension)
    if (!existsSync(cached.installer) || !existsSync(cached.blockmap)) {
      return { ok: false, reason: DIFFERENTIAL_SKIPPED, blockmapRaw: null }
    }

    // 新版本 blockmap 是小文件（约一两百 KB）；拉不到就直接回退全量
    let newBlockmapRaw: Uint8Array
    try {
      const blockmapTarget = this.assertAllowedUrl(manifest.blockmapUrl, '差量清单')
      const response = await updateHttpFetch(blockmapTarget, { signal: controller.signal })
      if (!response.ok) {
        return { ok: false, reason: `拉取差量清单失败：HTTP ${response.status}`, blockmapRaw: null }
      }
      newBlockmapRaw = new Uint8Array(await response.arrayBuffer())
    } catch (error) {
      return { ok: false, reason: `拉取差量清单失败：${errorText(error)}`, blockmapRaw: null }
    }

    try {
      const oldBlockmapRaw = new Uint8Array(await fsp.readFile(cached.blockmap))

      // 先算一遍收益写日志（纯计算）：不划算时 `downloadDifferential` 会直接拒绝，
      // 这里提前把数字打出来，排查「为什么没走差量」时不用再加日志。
      const oldMap = parseBlockmap(oldBlockmapRaw)
      const newMap = parseBlockmap(newBlockmapRaw)
      let plannedDownloadBytes = 0
      if (oldMap != null && newMap != null) {
        plannedDownloadBytes = downloadBytes(computeDiffOperations(oldMap, newMap))
        const percent = Math.round((plannedDownloadBytes / newMap.totalSize) * 1000) / 10
        console.log(
          `[update] 差量下载：需下载 ${plannedDownloadBytes} 字节（${percent}%），共 ${newMap.file.sizes.length} 块`,
        )
      }

      let completedDownloaded = 0
      const reportDiff = createProgressReporter('diff', onProgress)
      const emitDiffProgress = (liveBytes: number, force = false) => {
        const totalForBar = plannedDownloadBytes > 0 ? plannedDownloadBytes : null
        reportDiff(liveBytes, totalForBar, force)
      }

      const outcome = await downloadDifferential({
        oldInstallerPath: cached.installer,
        oldBlockmapRaw,
        newBlockmapRaw,
        targetPath: partialPath,
        fetchRange: async (start, end) => {
          armIdleWatchdog()
          const response = await updateHttpFetch(downloadUrl, {
            headers: { Range: `bytes=${start}-${end}` },
            signal: controller.signal,
          })
          // 200 意味着服务器/代理忽略了 Range（会把整个安装包返回），差量就没意义了。
          // 直接抛错让上层降级，绝不能把整包当「一个区间的字节」写进拼接结果。
          if (response.status !== 206) {
            throw new Error(`服务器未返回 206（HTTP ${response.status}），无法差量下载`)
          }
          let buffer: Buffer
          if (response.body != null && typeof response.body.getReader === 'function') {
            const reader = response.body.getReader()
            const parts: Uint8Array[] = []
            let chunkReceived = 0
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              if (value != null && value.byteLength > 0) {
                parts.push(value)
                chunkReceived += value.byteLength
                armIdleWatchdog()
                emitDiffProgress(completedDownloaded + chunkReceived)
              }
            }
            buffer = Buffer.concat(parts)
          } else {
            buffer = Buffer.from(await response.arrayBuffer())
            armIdleWatchdog()
          }
          completedDownloaded += buffer.byteLength
          return buffer
        },
        onDownloadProgress: (downloaded, planned) => {
          if (planned > 0 && plannedDownloadBytes === 0) plannedDownloadBytes = planned
          completedDownloaded = downloaded
          emitDiffProgress(downloaded, true)
        },
        signal: controller.signal,
      })

      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason, blockmapRaw: newBlockmapRaw }
      }
      console.log(
        `[update] 差量下载完成：下载 ${outcome.downloaded} 字节 / 共 ${outcome.total}，${outcome.operations} 段`,
      )
      return { ok: true, downloaded: outcome.downloaded, blockmapRaw: newBlockmapRaw }
    } catch (error) {
      return { ok: false, reason: errorText(error), blockmapRaw: newBlockmapRaw }
    }
  }

  /**
   * 全量下载：流式落盘 + 边下边算 sha256，返回摘要。
   *
   * 校验与改名不在这里做（差量与全量共用 `download()` 里那一段），所以本方法只负责
   * 「把字节写进 partialPath」并给出摘要。
   */
  private async downloadFullPackage(options: {
    downloadUrl: string
    partialPath: string
    manifestSize?: number | null
    controller: AbortController
    onProgress?: ProgressListener
    armIdleWatchdog: () => void
  }): Promise<{ digest: string; received: number; total: number }> {
    const { downloadUrl, partialPath, manifestSize, controller, onProgress, armIdleWatchdog } =
      options
    const response = await updateHttpFetch(downloadUrl, { signal: controller.signal })
    if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
    const totalHeader = response.headers.get('content-length')?.trim() ?? ''
    const headerSize = /^\d+$/.test(totalHeader) ? Number.parseInt(totalHeader, 10) : null
    const total =
      (headerSize != null && headerSize > 0 ? headerSize : null) ??
      (manifestSize != null && manifestSize > 0 ? manifestSize : null)
    if (response.body == null) throw new Error('下载失败：响应体为空')

    const hash = createHash('sha256')
    let received = 0
    const reportFull = createProgressReporter('full', onProgress)
    reportFull(0, total, true)

    const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0])
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk)
        received += chunk.length
        armIdleWatchdog()
        reportFull(received, total)
        callback(null, chunk)
      },
    })

    await pipeline(source, meter, createWriteStream(partialPath))
    const finalTotal = total ?? received
    onProgress?.({
      received,
      total: finalTotal,
      phase: 'downloading',
      mode: 'full',
      speedBytesPerSec: null,
    })
    return { digest: hash.digest('hex'), received, total: finalTotal }
  }

  /**
   * 把「这次下好的安装包 + 新版本 blockmap」留在 `update-cache/`，供下一次差量当旧包。
   *
   * 全部失败只记日志：缓存写不进去最多让下次多下 88MB，**绝不能让本次更新失败**。
   */
  private async cacheInstallerForNextUpdate(options: {
    manifest: UpdateManifest
    finalPath: string
    extension: string
    blockmapRaw: Uint8Array | null
  }): Promise<void> {
    const { manifest, finalPath, extension, blockmapRaw } = options
    let installerTmp: string | null = null
    let blockmapTmp: string | null = null
    try {
      await fsp.mkdir(updateCacheDir(), { recursive: true })
      const cached = cacheFilePaths(manifest.version, extension)

      // 原子写：先 .tmp 再 rename，避免「缓存里出现半个安装包」被下次差量当成旧包
      installerTmp = `${cached.installer}.tmp`
      await fsp.copyFile(finalPath, installerTmp)
      await fsp.rm(cached.installer, { force: true })
      await fsp.rename(installerTmp, cached.installer)
      installerTmp = null

      let raw = blockmapRaw
      if (raw == null && manifest.blockmapUrl != null) {
        // 全量路径手上没有 blockmap 字节，补下一次（失败就当没有，下次还是全量）
        try {
          const blockmapTarget = this.assertAllowedUrl(manifest.blockmapUrl, '差量清单')
          const response = await updateHttpFetch(blockmapTarget, {
            signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
          })
          if (response.ok) raw = new Uint8Array(await response.arrayBuffer())
        } catch {
          raw = null
        }
      }
      if (raw != null) {
        blockmapTmp = `${cached.blockmap}.tmp`
        await fsp.writeFile(blockmapTmp, raw)
        await fsp.rm(cached.blockmap, { force: true })
        await fsp.rename(blockmapTmp, cached.blockmap)
        blockmapTmp = null
      }

      await pruneUpdateCache(manifest.version)
    } catch (error) {
      if (installerTmp != null) await fsp.rm(installerTmp, { force: true }).catch(() => undefined)
      if (blockmapTmp != null) await fsp.rm(blockmapTmp, { force: true }).catch(() => undefined)
      console.warn('[update] 写入差量缓存失败（不影响本次更新）：', errorText(error))
    }
  }

  /** 下载安装包到临时目录并校验 sha256；返回本地路径 */
  async download(manifest: UpdateManifest, onProgress?: ProgressListener): Promise<string> {
    if (!manifestIsValid(manifest)) throw new Error('更新清单无效，无法下载')
    if (this.downloading) throw new Error('已有下载任务进行中')

    const extension = installerExtension(manifest.downloadUrl)
    const dir = path.join(os.tmpdir(), 'imusic-updates')
    await fsp.mkdir(dir, { recursive: true })
    const fileName = extension === '.exe' ? installerFileName(manifest) : `imusic-update-${manifest.version}${extension}`
    const finalPath = path.join(dir, fileName)
    const partialPath = `${finalPath}.part`

    const controller = new AbortController()
    this.downloadAbort = controller
    this.downloading = true

    // 空闲看门狗：Dio 的 receiveTimeout 是「两个数据块之间」的超时，
    // 不是整个下载的总时长，这里用同样的语义。
    let idleTimer: NodeJS.Timeout | null = null
    const armIdleWatchdog = () => {
      if (idleTimer != null) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => controller.abort(new Error('下载超时：长时间没有数据')), DOWNLOAD_IDLE_TIMEOUT_MS)
    }
    const clearIdleWatchdog = () => {
      if (idleTimer != null) clearTimeout(idleTimer)
      idleTimer = null
    }

    try {
      armIdleWatchdog()
      const downloadUrl = this.assertAllowedUrl(manifest.downloadUrl, '安装包下载')
      onProgress?.({
        received: 0,
        total: manifest.size ?? null,
        phase: 'preparing',
        mode: 'full',
        speedBytesPerSec: null,
      })

      // ---- ① 先试差量下载：只下变化的块（任何失败都静默回退全量） ----
      const attempt = await this.attemptDifferentialDownload({
        manifest,
        extension,
        downloadUrl,
        partialPath,
        controller,
        onProgress,
        armIdleWatchdog,
      })

      let digest: string
      let verifyMode: UpdateDownloadMode
      let verifyTotal: number | null
      if (attempt.ok) {
        verifyMode = 'diff'
        verifyTotal = attempt.downloaded > 0 ? attempt.downloaded : (manifest.size ?? null)
        onProgress?.({
          received: verifyTotal ?? 0,
          total: verifyTotal,
          phase: 'verifying',
          mode: verifyMode,
          speedBytesPerSec: null,
        })
        digest = await sha256OfFile(partialPath)
      } else {
        // 用户取消 / 看门狗超时已经把这个 AbortController 废了：别再回退全量，
        // 那只会再立刻失败一次，还把取消原因搅成「下载失败」。
        if (controller.signal.aborted) throw new Error(attempt.reason)
        if (attempt.reason !== DIFFERENTIAL_SKIPPED) {
          console.warn('[update] 差量下载失败，回退全量：', attempt.reason)
          onProgress?.({
            received: 0,
            total: manifest.size ?? null,
            phase: 'preparing',
            mode: 'full',
            speedBytesPerSec: null,
          })
        }
        // 差量半成品必须清掉：写流用 'w' 会截断，但残留文件仍会误导排查
        await fsp.rm(partialPath, { force: true }).catch(() => undefined)
        const full = await this.downloadFullPackage({
          downloadUrl,
          partialPath,
          manifestSize: manifest.size,
          controller,
          onProgress,
          armIdleWatchdog,
        })
        digest = full.digest
        verifyMode = 'full'
        verifyTotal = full.total
        onProgress?.({
          received: full.received,
          total: verifyTotal,
          phase: 'verifying',
          mode: verifyMode,
          speedBytesPerSec: null,
        })
      }
      clearIdleWatchdog()

      // ---- ② sha256 校验（差量与全量共用同一段）----
      if (digest.toLowerCase() !== manifest.sha256.toLowerCase()) {
        await fsp.rm(partialPath, { force: true })
        throw new Error('安装包校验失败（sha256 不匹配），已删除下载文件')
      }

      // 校验通过后才落到最终文件名：.part 不会被当成可安装的包
      await fsp.rm(finalPath, { force: true })
      await fsp.rename(partialPath, finalPath)

      // ---- ③ 留作下一版差量的旧包：后台异步落盘，同时保存任务句柄供 installAndQuit 退出前限时等待 ----
      const cacheTask = this.cacheInstallerForNextUpdate({
        manifest,
        finalPath,
        extension,
        blockmapRaw: attempt.blockmapRaw,
      }).finally(() => {
        if (this.pendingCacheTask === cacheTask) this.pendingCacheTask = null
      })
      this.pendingCacheTask = cacheTask

      return finalPath
    } catch (error) {
      clearIdleWatchdog()
      await fsp.rm(partialPath, { force: true }).catch(() => undefined)
      throw error
    } finally {
      clearIdleWatchdog()
      this.downloading = false
      this.downloadAbort = null
    }
  }

  /** 取消进行中的下载（用户关闭更新弹窗） */
  cancelDownload(): void {
    this.downloadAbort?.abort(new Error('用户取消下载'))
  }

  /**
   * 拉起安装器并退出当前进程。
   * .exe → 直接执行（NSIS）；.msi → msiexec；.zip → PowerShell 绿色包更新脚本。
   */
  async installAndQuit(filePath: string): Promise<void> {
    if (this.installing) return
    this.installing = true
    try {
      // 若差量缓存拷贝仍在进行，限时最多等 2.5s 让本地落盘收尾，避免 app.exit(0) 截断复制留 .tmp
      if (this.pendingCacheTask != null) {
        let timer: NodeJS.Timeout | null = null
        try {
          await Promise.race([
            this.pendingCacheTask.catch(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2500)
            }),
          ])
        } finally {
          if (timer != null) clearTimeout(timer)
        }
      }
      const extension = path.extname(filePath).toLowerCase()
      if (extension === '.exe') {
        const installer = spawn(filePath, [], { detached: true, stdio: 'ignore' })
        installer.unref()
        setTimeout(() => app.exit(0), 300)
        return
      }
      if (extension === '.msi') {
        const installer = spawn('msiexec.exe', ['/i', filePath], { detached: true, stdio: 'ignore' })
        installer.unref()
        app.exit(0)
        return
      }
      if (extension === '.zip') {
        await this.runZipUpdater(filePath)
        return
      }
      throw new Error(`不支持的安装包类型: ${extension}`)
    } catch (error) {
      this.installing = false
      throw error
    }
  }

  /** 绿色包更新：脚本会等当前进程退出、覆盖安装目录、再拉起新版本 */
  private async runZipUpdater(zipPath: string): Promise<void> {
    if (process.platform !== 'win32') {
      throw new Error('绿色包（zip）更新仅支持 Windows')
    }
    const targetDir = path.dirname(process.execPath)
    const exeName = path.basename(process.execPath)
    const scriptPath = path.join(os.tmpdir(), `imusic-updater-${Date.now()}.ps1`)
    await fsp.writeFile(scriptPath, ZIP_UPDATER_SCRIPT, 'utf8')

    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        scriptPath,
        '-ZipPath',
        zipPath,
        '-TargetDir',
        targetDir,
        '-ExePath',
        process.execPath,
        '-CurrentPid',
        String(process.pid),
        '-ExeName',
        exeName,
      ],
      { detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )

    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })

    // 脚本前 800ms 的快速失败（参数错误等）应当报给用户，而不是静默退出应用
    const exitedEarly = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 800)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })

    if (exitedEarly) {
      throw new Error(`更新脚本启动失败：${stderr.trim() || '未知错误'}`)
    }
    child.unref()
    app.exit(0)
  }
}

/** 从下载地址推断安装包类型；不支持的扩展名直接报错（与 Dart 端一致） */
export function installerExtension(url: string): '.exe' | '.msi' | '.zip' {
  const pathname = (() => {
    try {
      return new URL(url).pathname
    } catch {
      return url
    }
  })().toLowerCase()
  if (pathname.endsWith('.exe')) return '.exe'
  if (pathname.endsWith('.msi')) return '.msi'
  if (pathname.endsWith('.zip')) return '.zip'
  throw new Error('不支持的安装包类型（仅支持 .exe / .msi / .zip）')
}

// ---------------------------------------------------------------------------
// IPC 注册
// ---------------------------------------------------------------------------

let service: UpdateService | null = null

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload)
  }
}

export function registerUpdateIpc(getWindow?: () => BrowserWindow | null): UpdateService {
  service = new UpdateService()
  const svc = service

  ipcMain.handle('imusic:updateInfo', () => ({
    currentVersion: svc.currentVersion,
    manifestUrl: svc.manifestUrl,
  }))

  ipcMain.handle('imusic:updateCheck', async (_event, manual: boolean) => {
    const result = await svc.check(manual === true)
    return result
  })

  ipcMain.handle('imusic:updateDownload', async (_event, manifest: UpdateManifest) => {
    const filePath = await svc.download(manifest, (progress) => {
      broadcast('imusic:updateProgress', progress)
    })
    return { filePath }
  })

  ipcMain.handle('imusic:updateInstall', async (_event, filePath: string) => {
    await svc.installAndQuit(filePath)
    return { ok: true }
  })

  ipcMain.handle('imusic:updateCancel', () => {
    svc.cancelDownload()
    return { ok: true }
  })

  // getWindow 目前只用于日志/未来扩展；保留参数以对齐其他 register* 的签名
  void getWindow
  return svc
}

export function currentUpdateService(): UpdateService | null {
  return service
}
