/**
 * 音频缓存 —— 移植 BiliMusic downloads.ts 的完整性设计：
 * - 下载到 .part 临时文件 → 完整性校验（size>0 + 容器头 + sha256 receipt）→ 原子 rename
 * - 命中前复检：文件不存在 / size 为 0 / 容器头不符 / receipt 不一致 → 视为未命中重下
 * - 防半截文件被当缓存命中（Flutter 版只有 size>0 检查的加固）
 * - 元数据索引 cache-index.json：离线缓存列表（标题/歌手/音源/大小/入库时间）
 */

import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { copyFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { enqueueDownload } from './downloadQueue'

const LEGACY_EXT = '.m4a'
const AUDIO_EXTS = ['.flac', '.mp3', '.m4a'] as const
const PART_SUFFIX = '.part'
const RECEIPT_SUFFIX = '.sha256'
const MAX_FILENAME_BASE_BYTES = 180
const MAX_TAGGED_BASE_BYTES = MAX_FILENAME_BASE_BYTES - 12
const LEGACY_HASH_AUDIO_RE = /^[a-f0-9]{64}\.(?:flac|mp3|m4a)$/i
const OWNED_PART_RE = /^([a-f0-9]{64})(?:\.(?:flac|mp3|m4a))?\.part$/i
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
const SAFE_BASENAME_RE = /^[^/\\]+$/

export type AudioContainerKind = 'mp4' | 'mp3' | 'flac'

/** 本地缓存协议 scheme（cacheProtocol.ts 用它注册特权协议，audioUrlFor 用它拼 URL） */
export const AUDIO_SCHEME = 'imusic-audio'

/** 用户可在设置页指定缓存目录；为 null 时用 userData/audio-cache */
let directoryOverride: string | null = null

export interface CacheDirectorySwitchResult {
  directory: string
  previousDirectory?: string
  moved: number
  skipped: number
  failed: number
}

/** 防止并发切换下载目录引发两次迁移竞争 */
let activeDirectorySwitch: Promise<CacheDirectorySwitchResult> | null = null
/** 切换迁移进行中时的旧/新目录对，供读路径双目录回退，避免已搬走歌曲返回 410 */
let activeMigrationDirs: { from: string; to: string } | null = null

function assertNotSwitchingDirectory(): void {
  if (activeDirectorySwitch != null) {
    throw new Error('正在切换下载目录，请稍后重试')
  }
}

function isSameDirectoryPath(a: string, b: string): boolean {
  const ra = resolve(a)
  const rb = resolve(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function pickAvailableDestFileName(
  toDir: string,
  desiredName: string,
  reservedLower: Set<string>,
): string {
  const safeName = isSafeRelativeFileName(desiredName) ? desiredName : basename(desiredName)
  if (!reservedLower.has(safeName.toLowerCase()) && !existsSync(join(toDir, safeName))) {
    reservedLower.add(safeName.toLowerCase())
    return safeName
  }
  const ext = extname(safeName)
  const stem = ext !== '' ? safeName.slice(0, -ext.length) : safeName
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${stem} (${n})${ext}`
    if (!reservedLower.has(candidate.toLowerCase()) && !existsSync(join(toDir, candidate))) {
      reservedLower.add(candidate.toLowerCase())
      return candidate
    }
  }
  const fallback = `${stem}-${Date.now()}${ext}`
  reservedLower.add(fallback.toLowerCase())
  return fallback
}

async function moveFileSafe(srcPath: string, destPath: string): Promise<void> {
  try {
    await rename(srcPath, destPath)
    return
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'EBUSY') {
      throw err
    }
  }

  // 跨盘（EXDEV）或目标分区无法直接 rename 时，先复制到临时文件并校验字节数再原子替换
  const tmpDest = `${destPath}.moving.tmp`
  try {
    const srcStat = await stat(srcPath)
    await copyFile(srcPath, tmpDest)
    const tmpStat = await stat(tmpDest)
    if (tmpStat.size !== srcStat.size) {
      throw new Error('迁移文件大小校验不一致')
    }
    await rename(tmpDest, destPath)
  } catch (err) {
    await rm(tmpDest, { force: true }).catch(() => undefined)
    throw err
  }

  // 新目录已原子落盘后再删除源文件；若旧文件正被播放器占用（EBUSY），仅告警不回滚新副本
  try {
    await rm(srcPath, { force: true })
  } catch (err) {
    console.warn(`[audioCache] 源文件已复制到新目录但暂无法删除旧文件 (${srcPath}):`, err)
  }
}

/**
 * 将本应用托管的已下载歌曲文件与 `cache-index.json` 从 `fromDir` 安全迁移到 `toDir`：
 * - 仅搬迁索引登记或旧版 64 位哈希命名的本应用音频文件，绝不触碰用户自有文件；
 * - 支持跨磁盘搬迁（EXDEV 回退临时文件复制 + 字节校验 + 原子 rename）；
 * - 若目标目录已有其他已下载歌曲，自动合并索引且遇同名文件自动编号避让；
 * - 先原子写目标索引，再清理源索引，确保中途异常不丢元数据。
 */
export async function migrateCacheDirectoryIn(
  fromDir: string,
  toDir: string,
): Promise<Omit<CacheDirectorySwitchResult, 'directory'>> {
  const normFrom = resolve(fromDir)
  const normTo = resolve(toDir)
  if (isSameDirectoryPath(normFrom, normTo)) {
    return { moved: 0, skipped: 0, failed: 0 }
  }

  await mkdir(normTo, { recursive: true })
  if (!existsSync(normFrom)) {
    return { moved: 0, skipped: 0, failed: 0 }
  }

  const fromIndex = readCacheIndex(normFrom)
  const toIndex = readCacheIndex(normTo)
  const reservedLower = new Set<string>()
  try {
    for (const name of readdirSync(normTo)) {
      reservedLower.add(name.toLowerCase())
    }
  } catch {
    /* ignore */
  }

  const remainingFromIndex: CacheIndex = {}
  const movedSourceNamesLower = new Set<string>()
  let moved = 0
  let skipped = 0
  let failed = 0
  let toIndexDirty = false

  for (const [key, entry] of Object.entries(fromIndex)) {
    const srcPath = resolveCacheFileIn(normFrom, key, fromIndex)
    if (srcPath == null || !fileHasContent(srcPath)) continue

    const srcName = basename(srcPath)
    const existingTargetPath = resolveCacheFileIn(normTo, key, toIndex)
    if (existingTargetPath != null && fileHasContent(existingTargetPath)) {
      remainingFromIndex[key] = entry
      skipped += 1
      continue
    }

    const desiredName =
      entry.fileName != null && isSafeRelativeFileName(entry.fileName) ? entry.fileName : srcName
    const destFileName = pickAvailableDestFileName(normTo, desiredName, reservedLower)
    const destPath = join(normTo, destFileName)

    try {
      await moveFileSafe(srcPath, destPath)
      const oldReceipt = receiptPathFor(srcPath)
      if (existsSync(oldReceipt)) {
        await moveFileSafe(oldReceipt, receiptPathFor(destPath)).catch(() => undefined)
      }
      toIndex[key] = { ...entry, fileName: destFileName }
      toIndexDirty = true
      // 每完成一首即原子更新目标索引：既防中途异常产生孤儿文件，也让迁移期间播放双目录查找立刻命中
      writeCacheIndex(normTo, toIndex)
      movedSourceNamesLower.add(srcName.toLowerCase())
      moved += 1
    } catch (err) {
      console.warn(`[audioCache] 迁移音频文件失败 (${srcName}):`, err)
      remainingFromIndex[key] = entry
      failed += 1
    }
  }

  // 兼容极早期未入索引的 64 位哈希音频文件（排除已搬走及留在源索引中的条目，含无 fileName 的旧版条目）
  const remainingFromNames = new Set<string>()
  for (const [key, entry] of Object.entries(remainingFromIndex)) {
    if (entry.fileName != null) remainingFromNames.add(entry.fileName.toLowerCase())
    const remainingPath = resolveCacheFileIn(normFrom, key, fromIndex)
    if (remainingPath != null) remainingFromNames.add(basename(remainingPath).toLowerCase())
  }
  let sourceNames: string[] = []
  try {
    sourceNames = readdirSync(normFrom)
  } catch {
    sourceNames = []
  }
  for (const name of sourceNames) {
    if (!LEGACY_HASH_AUDIO_RE.test(name)) continue
    const lower = name.toLowerCase()
    if (movedSourceNamesLower.has(lower) || remainingFromNames.has(lower)) continue
    const srcPath = join(normFrom, name)
    if (!fileHasContent(srcPath)) continue
    const destPath = join(normTo, name)
    if (reservedLower.has(lower) || existsSync(destPath)) {
      skipped += 1
      continue
    }
    try {
      await moveFileSafe(srcPath, destPath)
      reservedLower.add(lower)
      const oldReceipt = receiptPathFor(srcPath)
      if (existsSync(oldReceipt)) {
        await moveFileSafe(oldReceipt, receiptPathFor(destPath)).catch(() => undefined)
      }
      moved += 1
    } catch (err) {
      console.warn(`[audioCache] 迁移旧版缓存文件失败 (${name}):`, err)
      failed += 1
    }
  }

  if (toIndexDirty) {
    writeCacheIndex(normTo, toIndex)
  }

  if (Object.keys(remainingFromIndex).length > 0) {
    writeCacheIndex(normFrom, remainingFromIndex)
  } else if (existsSync(cacheIndexPathIn(normFrom))) {
    try {
      rmSync(cacheIndexPathIn(normFrom), { force: true })
    } catch {
      /* ignore */
    }
    try {
      rmSync(cacheIndexTmpPathIn(normFrom), { force: true })
    } catch {
      /* ignore */
    }
  }

  return { moved, skipped, failed }
}

/**
 * 用户主动切换下载目录：先校验无进行中下载，再将旧目录已下载歌曲迁移至新目录并切换生效路径。
 */
export async function switchCacheDirectory(
  dir: string | null,
): Promise<CacheDirectorySwitchResult> {
  if (activeDirectorySwitch != null) {
    throw new Error('正在迁移下载目录，请稍候完成')
  }
  if (collectActiveDownloadKeys().size > 0) {
    throw new Error('存在进行中的下载任务，请等待完成或取消后再切换下载目录')
  }

  const fromDir = cacheDir()
  const trimmed = dir?.trim() ?? ''
  const nextOverride = trimmed === '' ? null : trimmed
  const targetDir = nextOverride ?? join(app.getPath('userData'), 'audio-cache')

  activeMigrationDirs = { from: fromDir, to: targetDir }
  const run = (async (): Promise<CacheDirectorySwitchResult> => {
    const stats = await migrateCacheDirectoryIn(fromDir, targetDir)
    if (stats.moved === 0 && stats.failed > 0) {
      throw new Error(
        `有 ${stats.failed} 首歌曲迁移失败，已保留原下载目录（${fromDir}），请检查磁盘空间或文件占用后重试`,
      )
    }
    directoryOverride = nextOverride
    return {
      directory: cacheDir(),
      previousDirectory: fromDir,
      ...stats,
    }
  })()

  activeDirectorySwitch = run
  try {
    return await run
  } finally {
    activeMigrationDirs = null
    activeDirectorySwitch = null
  }
}

/** 设置页下发缓存目录（仅同步生效路径、不搬迁文件，供冷启动初始化使用）。返回最终生效的目录 */
export function setCacheDirectory(dir: string | null): string {
  const trimmed = dir?.trim() ?? ''
  directoryOverride = trimmed === '' ? null : trimmed
  return cacheDir()
}

function cacheDir(): string {
  const dir = directoryOverride ?? join(app.getPath('userData'), 'audio-cache')
  mkdirSync(dir, { recursive: true })
  return dir
}

/** id 里可能带 : ? 等非法文件名字符 → sha256 索引键 / 协议 token */
export function cacheKeyFor(id: string): string {
  return createHash('sha256').update(id).digest('hex')
}

/** 由缓存 id 生成渲染层可用的协议 URL（token = cache key，渲染层看不到真实路径） */
export function audioUrlFor(id: string): string {
  return `${AUDIO_SCHEME}://local/${cacheKeyFor(id)}`
}

/** 按嗅探到的音频容器返回真实扩展名 */
export function extensionForKind(kind: AudioContainerKind): '.flac' | '.mp3' | '.m4a' {
  switch (kind) {
    case 'flac':
      return '.flac'
    case 'mp3':
      return '.mp3'
    case 'mp4':
      return '.m4a'
  }
}

export function isAudioFileName(name: string): boolean {
  const lower = name.toLowerCase()
  return AUDIO_EXTS.some((ext) => lower.endsWith(ext))
}

function buildFileNameToKeyMap(index: CacheIndex): Map<string, string> {
  const map = new Map<string, string>()
  for (const [key, entry] of Object.entries(index)) {
    if (entry.fileName != null) {
      map.set(entry.fileName.toLowerCase(), key)
    }
  }
  return map
}

/** 仅将索引登记或旧版 64 位哈希命名的音频文件视为本应用托管的缓存文件，防止误删/误统计用户自有音乐 */
export function isOwnedCacheAudioFile(
  name: string,
  fileNameToKey: ReadonlyMap<string, string>,
): boolean {
  if (!isAudioFileName(name)) return false
  return fileNameToKey.has(name.toLowerCase()) || LEGACY_HASH_AUDIO_RE.test(name)
}

/** 按 UTF-8 字节上限安全截断，按码点遍历避免劈断 UTF-16 代理对（emoji 等） */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0 || input === '') return ''
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input
  let out = ''
  let used = 0
  for (const ch of input) {
    const charBytes = Buffer.byteLength(ch, 'utf8')
    if (used + charBytes > maxBytes) break
    out += ch
    used += charBytes
  }
  return out
}

function isSafeRelativeFileName(name: string | undefined): name is string {
  if (typeof name !== 'string') return false
  const trimmed = name.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return false
  // SAFE_BASENAME_RE 已禁止任何路径分隔符 (/ 与 \) 且上方已排除 '.' 与 '..'，
  // 合法歌名可能包含省略号（如 "Wait... What - Artist.flac"），不应误拦截内部连续点号。
  if (!SAFE_BASENAME_RE.test(trimmed)) return false
  return true
}

/** 清理非法文件名字符，兼容 Windows / macOS / Linux 文件系统 */
export function sanitizeDownloadFileName(raw: string): string {
  let cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .replace(/^[. ]+/g, '')
  if (cleaned === '') return ''
  if (Buffer.byteLength(cleaned, 'utf8') > MAX_FILENAME_BASE_BYTES) {
    cleaned = truncateUtf8Bytes(cleaned, MAX_FILENAME_BASE_BYTES).replace(/[. ]+$/g, '')
  }
  if (cleaned === '') return ''
  if (WINDOWS_RESERVED_NAME.test(cleaned)) {
    cleaned = `${cleaned}_`
  }
  return cleaned
}

/** 生成人类可读且防冲突的下载文件名（如「天龙八部之宿敌 - 许嵩.flac」） */
export function buildDownloadFileName(
  dir: string,
  cacheKey: string,
  ext: '.flac' | '.mp3' | '.m4a',
  meta?: CacheTrackMeta,
  index?: CacheIndex,
  ownedPath?: string | null,
): string {
  const title = sanitizeDownloadFileName(meta?.title ?? '')
  const artist = sanitizeDownloadFileName(meta?.artist ?? '')
  const rawBase =
    title !== '' && artist !== ''
      ? `${title} - ${artist}`
      : title !== ''
        ? title
        : cacheKey
  const base = sanitizeDownloadFileName(rawBase) || cacheKey

  const knownIndex = index ?? readCacheIndex(dir)
  const ownedByOther = (candidate: string): boolean => {
    const lower = candidate.toLowerCase()
    for (const [k, entry] of Object.entries(knownIndex)) {
      if (k === cacheKey) continue
      if (entry.fileName != null && entry.fileName.toLowerCase() === lower) {
        return true
      }
    }
    const candidatePath = join(dir, candidate)
    if (ownedPath != null && candidatePath.toLowerCase() === ownedPath.toLowerCase()) {
      return false
    }
    return existsSync(candidatePath)
  }

  const primary = `${base}${ext}`
  if (!ownedByOther(primary)) return primary

  const shortTag = cacheKey.slice(0, 6)
  const trimmedBase = truncateUtf8Bytes(base, MAX_TAGGED_BASE_BYTES).replace(/[. ]+$/g, '')
  if (trimmedBase !== '') {
    const tagged = `${trimmedBase} (${shortTag})${ext}`
    if (!ownedByOther(tagged)) return tagged
  }
  return `${cacheKey}${ext}`
}

/** 定位某条缓存的真实磁盘路径：优先走索引里的可读 fileName，其次回落旧版 <token>.<ext> */
export function resolveCacheFileIn(
  dir: string,
  token: string,
  index?: CacheIndex,
): string | null {
  const entry = (index ?? readCacheIndex(dir))[token]
  if (entry?.fileName != null && isSafeRelativeFileName(entry.fileName)) {
    const indexedPath = join(dir, entry.fileName)
    if (existsSync(indexedPath)) return indexedPath
  }
  for (const ext of AUDIO_EXTS) {
    const legacy = join(dir, `${token}${ext}`)
    if (existsSync(legacy)) return legacy
  }
  return null
}

function partPathForTokenIn(dir: string, token: string): string {
  return join(dir, `${token}${PART_SUFFIX}`)
}

export function cachePathFor(id: string): string {
  return cachePathForToken(cacheKeyFor(id))
}

/** 已经是 cache key（token）时直接解析真实路径；协议层用它，保证与 getOrDownload 同目录 */
export function cachePathForToken(token: string): string {
  const dir = cacheDir()
  const primary = resolveCacheFileIn(dir, token)
  if (primary != null) return primary
  if (activeMigrationDirs != null && !isSameDirectoryPath(dir, activeMigrationDirs.to)) {
    const migrated = resolveCacheFileIn(activeMigrationDirs.to, token)
    if (migrated != null) return migrated
  }
  return cachePathForTokenIn(dir, token)
}

/** 纯函数版：显式给缓存目录的旧版哈希路径，便于单测兼容 */
export function cachePathForTokenIn(dir: string, token: string): string {
  return join(dir, `${token}${LEGACY_EXT}`)
}

function receiptPathFor(filePath: string): string {
  return `${filePath}${RECEIPT_SUFFIX}`
}

// ---------------- 完整性校验 ----------------

/** 容器头嗅探：FLAC 期望前 4 字节 fLaC；MP4/M4A 期望 offset4 起是 ftyp；MP3 期望 ID3 或帧同步 0xFF 0xEx */
export async function sniffContainerKind(
  filePath: string,
): Promise<'mp4' | 'mp3' | 'flac' | 'unknown'> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(filePath, 'r')
  } catch {
    return 'unknown'
  }
  try {
    const buf = Buffer.alloc(12)
    const { bytesRead } = await handle.read(buf, 0, 12, 0)
    if (bytesRead < 4) return 'unknown'
    if (buf.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac'
    if (bytesRead >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4'
    if (bytesRead >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3'
    if (bytesRead >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3'
    return 'unknown'
  } finally {
    await handle.close()
  }
}

/** 将嗅探到的容器类型映射为展示用格式标签 */
export function formatLabelForKind(
  kind: 'mp4' | 'mp3' | 'flac' | 'unknown' | undefined,
): string {
  switch (kind) {
    case 'flac':
      return 'FLAC'
    case 'mp3':
      return 'MP3'
    case 'mp4':
      return 'M4A'
    default:
      return ''
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve())
    stream.on('error', reject)
  })
  return hash.digest('hex')
}

export interface IntegrityReport {
  ok: boolean
  reason?: string
  sha256?: string
  /** 嗅探出的容器类型（ok=true 时用于挑正确 MIME） */
  kind?: 'mp4' | 'mp3' | 'flac'
}

export interface VerifyFileOptions {
  /** 从 cache-index.json 读取的预期 sha256；提供时不再依赖/写入磁盘 .sha256 杂文件 */
  expectedSha256?: string
  /** 为 true 时不落盘 .sha256 文件 */
  skipWriteReceipt?: boolean
}

/** 校验一个已完成文件；ok=false 时给出原因。异步 IO，不阻塞主进程事件循环 */
export async function verifyCachedFile(
  filePath: string,
  opts?: VerifyFileOptions,
): Promise<IntegrityReport> {
  let size: number
  try {
    size = (await stat(filePath)).size
  } catch {
    return { ok: false, reason: 'missing' }
  }
  if (size <= 0) return { ok: false, reason: 'empty' }

  const kind = await sniffContainerKind(filePath)
  if (kind === 'unknown') return { ok: false, reason: 'bad-container-header' }

  const actual = await sha256File(filePath)
  if (opts?.expectedSha256 != null && /^[a-f0-9]{64}$/i.test(opts.expectedSha256)) {
    if (opts.expectedSha256.toLowerCase() !== actual) {
      return { ok: false, reason: 'sha256-mismatch' }
    }
    return { ok: true, sha256: actual, kind }
  }

  const receiptPath = receiptPathFor(filePath)
  let expected: string | null = null
  try {
    expected = (await readFile(receiptPath, 'utf8')).trim()
  } catch {
    expected = null
  }
  if (expected !== null) {
    if (expected !== actual) return { ok: false, reason: 'sha256-mismatch' }
    return { ok: true, sha256: actual, kind }
  }
  // 无 receipt（旧缓存）：未禁用时补写一份，本次视为可信（内容头已对）
  if (opts?.skipWriteReceipt !== true) {
    await writeFile(receiptPath, actual, 'utf8')
  }
  return { ok: true, sha256: actual, kind }
}

/** 协议层专用：按 token 解析真实路径、校验完整性并返回 MIME */
export async function resolveVerifiedAudioByTokenIn(
  dir: string,
  token: string,
): Promise<{ path: string; kind: AudioContainerKind } | null> {
  const index = readCacheIndex(dir)
  const filePath = resolveCacheFileIn(dir, token, index)
  if (filePath == null) return null
  const expectedSha256 = index[token]?.sha256
  const report = await verifyCachedFile(
    filePath,
    expectedSha256 != null ? { expectedSha256, skipWriteReceipt: true } : undefined,
  )
  if (!report.ok || report.kind == null) return null
  return { path: filePath, kind: report.kind }
}

export async function resolveVerifiedAudioByToken(
  token: string,
): Promise<{ path: string; kind: AudioContainerKind } | null> {
  const dir = cacheDir()
  const primary = await resolveVerifiedAudioByTokenIn(dir, token)
  if (primary != null) return primary
  if (activeMigrationDirs != null && !isSameDirectoryPath(dir, activeMigrationDirs.to)) {
    return resolveVerifiedAudioByTokenIn(activeMigrationDirs.to, token)
  }
  return null
}

// ---------------- 下载 + 入库 ----------------

export interface CacheEntry {
  id: string
  path: string
  bytes: number
  format?: string
}

export type CacheAudioQuality = 'lossless' | 'high' | 'standard'

/** 缓存曲目的元信息（离线缓存列表用）；不传时索引里只留空标题 */
export interface CacheTrackMeta {
  title: string
  artist: string
  source: string
  format?: string
  quality?: CacheAudioQuality
  coverUrl?: string
}

export interface CacheDownloadProgress {
  id: string
  received: number
  total: number | null
  stage: 'downloading' | 'verifying'
}

/** 同一 id 的并发请求共享同一下载任务，避免两个写入者争抢同一个 .part */
const inflight = new Map<string, Promise<CacheEntry>>()
/** 活跃下载任务的中止控制器，用于按 id 取消排队或进行中的下载 */
const activeDownloadControllers = new Map<string, AbortController>()

function createCancelledError(): Error {
  const err = new Error('下载已取消')
  err.name = 'AbortError'
  return err
}

function broadcastCacheProgress(payload: CacheDownloadProgress): void {
  const windows = BrowserWindow?.getAllWindows?.()
  if (!Array.isArray(windows)) return
  for (const win of windows) {
    if (!win.isDestroyed()) {
      win.webContents.send('imusic:cacheProgress', payload)
    }
  }
}

/** 取消排队中或进行中的单曲下载；返回是否命中活跃任务 */
export function cancelDownload(id: string): boolean {
  const controller = activeDownloadControllers.get(id)
  if (controller == null) return false
  activeDownloadControllers.delete(id)
  controller.abort(createCancelledError())
  // 尽力清理 .part；若写流尚未关闭导致 EBUSY，performDownload 的 catch 会再次清理
  const key = cacheKeyFor(id)
  const dir = cacheDir()
  for (const candidate of [partPathForTokenIn(dir, key), `${cachePathForTokenIn(dir, key)}${PART_SUFFIX}`]) {
    try {
      rmSync(candidate, { force: true })
    } catch {
      // ignore
    }
  }
  return true
}

function qualityRank(q: CacheAudioQuality | undefined): number {
  switch (q) {
    case 'lossless':
      return 3
    case 'high':
      return 2
    case 'standard':
      return 1
    default:
      return 0
  }
}

/** 已有缓存是否需要按本次请求的更高音质重新下载（例如旧版在线缓存的 M4A 升级为无损 FLAC） */
function shouldUpgradeCachedFile(
  existingKind: AudioContainerKind | undefined,
  existingEntry: CachedTrack | undefined,
  requestedMeta: CacheTrackMeta | undefined,
): boolean {
  const requestedQuality = requestedMeta?.quality
  if (requestedQuality == null) return false
  const existingRank = qualityRank(existingEntry?.quality)
  const requestedRank = qualityRank(requestedQuality)
  if (requestedRank > existingRank) {
    // 已有文件本身已经是 FLAC 时无需重复下载
    if (existingKind === 'flac') return false
    return true
  }
  return false
}

/** 命中返回路径；未命中/损坏/需升级音质则重下。headers 由调用方传入（B 站 Referer）。
 *  同一 id 的并发调用会被串行化（复用同一下载 Promise）。
 *  meta 可选：给了就写进元数据索引（离线缓存列表），旧调用不传也能用。 */
export function getOrDownload(
  id: string,
  url: string,
  headers: Record<string, string>,
  meta?: CacheTrackMeta,
): Promise<CacheEntry> {
  if (activeDirectorySwitch != null) {
    return Promise.reject(new Error('正在切换下载目录，请稍后重试'))
  }
  const existing = inflight.get(id)
  if (existing != null) return existing
  const task = performDownload(id, url, headers, meta).finally(() => {
    inflight.delete(id)
  })
  inflight.set(id, task)
  return task
}

async function performDownload(
  id: string,
  url: string,
  headers: Record<string, string>,
  meta?: CacheTrackMeta,
): Promise<CacheEntry> {
  const dir = cacheDir()
  const key = cacheKeyFor(id)
  const controller = new AbortController()
  activeDownloadControllers.set(id, controller)

  try {
    const initialIndex = readCacheIndex(dir)
    const existingEntry = initialIndex[key]
    const existingPath = resolveCacheFileIn(dir, key, initialIndex)

    if (existingPath != null) {
      const existingReport = await verifyCachedFile(
        existingPath,
        existingEntry?.sha256 != null
          ? { expectedSha256: existingEntry.sha256, skipWriteReceipt: true }
          : { skipWriteReceipt: true },
      ).catch(() => ({ ok: false }) as IntegrityReport)

      if (
        existingReport.ok &&
        existingReport.kind != null &&
        !shouldUpgradeCachedFile(existingReport.kind, existingEntry, meta)
      ) {
        const ext = extensionForKind(existingReport.kind)
        let activePath = existingPath
        let activeFileName = existingEntry?.fileName
        const isLegacyHashPath =
          activePath.toLowerCase() === join(dir, `${key}${LEGACY_EXT}`).toLowerCase() ||
          activePath.toLowerCase() === join(dir, `${key}${ext}`).toLowerCase()

        // 若已有缓存仍是旧版哈希文件名或后缀不匹配，趁命中直接迁移为可读文件名 + 真实后缀
        if (
          (isLegacyHashPath || !activePath.toLowerCase().endsWith(ext)) &&
          nonEmpty(meta?.title ?? existingEntry?.title) != null
        ) {
          const targetName = buildDownloadFileName(
            dir,
            key,
            ext,
            meta ?? {
              title: existingEntry?.title ?? '',
              artist: existingEntry?.artist ?? '',
              source: existingEntry?.source ?? '',
            },
            initialIndex,
            existingPath,
          )
          const targetPath = join(dir, targetName)
          if (targetPath !== existingPath) {
            try {
              renameSync(existingPath, targetPath)
              activePath = targetPath
              activeFileName = targetName
              try {
                rmSync(receiptPathFor(existingPath), { force: true })
              } catch {
                // 旧 receipt 清理失败不影响已成功迁移的文件
              }
            } catch {
              // 文件被占用等情况不阻断播放，保留原路径
              activeFileName = existingEntry?.fileName ?? basename(activePath)
            }
          } else {
            activePath = targetPath
            activeFileName = targetName
          }
        } else if (activeFileName == null) {
          activeFileName = basename(activePath)
        }

        const bytes = statSync(activePath).size
        const format = formatLabelForKind(existingReport.kind)
        recordCacheEntry(dir, id, bytes, meta, {
          detectedFormat: format,
          fileName: activeFileName,
          sha256: existingReport.sha256,
        })
        return { id, path: activePath, bytes, ...(format ? { format } : {}) }
      }

      if (controller.signal.aborted) {
        throw createCancelledError()
      }

      // 损坏文件立即清掉；有效但准备升级音质的旧文件留到新文件原子落盘后再清，防止升级失败丢失原离线曲目
      if (!existingReport.ok) {
        rmSync(existingPath, { force: true })
        rmSync(receiptPathFor(existingPath), { force: true })
      }
    }

    if (controller.signal.aborted) {
      throw createCancelledError()
    }

    const partPath = partPathForTokenIn(dir, key)
    rmSync(partPath, { force: true })

    let result
    try {
      result = await enqueueDownload({
        url,
        headers,
        destPath: partPath,
        signal: controller.signal,
        onProgress: (received, total) => {
          broadcastCacheProgress({ id, received, total, stage: 'downloading' })
        },
      })
    } catch (e) {
      // 下载失败或取消不留半截 .part
      rmSync(partPath, { force: true })
      throw e
    }
    if (controller.signal.aborted) {
      rmSync(partPath, { force: true })
      throw createCancelledError()
    }
    if (result.bytes <= 0) {
      rmSync(partPath, { force: true })
      throw new Error('下载的音频文件为空')
    }

    broadcastCacheProgress({
      id,
      received: result.bytes,
      total: result.bytes,
      stage: 'verifying',
    })

    const kind = await sniffContainerKind(partPath)
    if (kind === 'unknown') {
      rmSync(partPath, { force: true })
      throw new Error('下载的音频文件格式校验失败')
    }

    const digest = await sha256File(partPath)
    if (controller.signal.aborted) {
      rmSync(partPath, { force: true })
      throw createCancelledError()
    }

    const format = formatLabelForKind(kind)
    const ext = extensionForKind(kind)
    const latestIndex = readCacheIndex(dir)
    const finalFileName = buildDownloadFileName(dir, key, ext, meta, latestIndex, existingPath)
    const finalPath = join(dir, finalFileName)

    renameSync(partPath, finalPath)
    // 校验哈希即将写入 cache-index.json，清理残留旧文件与旧 .sha256 杂文件均为 best-effort，不阻断新索引落盘
    try {
      rmSync(receiptPathFor(finalPath), { force: true })
    } catch {
      // ignore
    }
    if (existingPath != null && existingPath.toLowerCase() !== finalPath.toLowerCase()) {
      try {
        rmSync(existingPath, { force: true })
      } catch {
        // ignore
      }
      try {
        rmSync(receiptPathFor(existingPath), { force: true })
      } catch {
        // ignore
      }
    }

    recordCacheEntry(dir, id, result.bytes, meta, {
      detectedFormat: format,
      fileName: finalFileName,
      sha256: digest,
      overwriteQuality: true,
    })
    return { id, path: finalPath, bytes: result.bytes, format }
  } finally {
    if (activeDownloadControllers.get(id) === controller) {
      activeDownloadControllers.delete(id)
    }
  }
}

// ---------------- 元数据索引 ----------------
//
// 索引读写函数都是纯函数（目录显式传入），只有下面的薄封装才用 electron 的 cacheDir()，
// 这样 node --test 能直接测（见 tests/audio-cache-index.test.ts）。

export interface CachedTrack {
  id: string
  title: string
  artist: string
  source: string
  bytes: number
  /** 入库时间（epoch ms） */
  cachedAt: number
  /** 嗅探到的音频格式标签（如 FLAC / MP3 / M4A），旧索引缺省 */
  format?: string
  /** 下载时请求的音质档位，旧索引缺省 */
  quality?: CacheAudioQuality
  /** 封面 URL（离线列表展示用），旧索引缺省 */
  coverUrl?: string
  /** 实际落盘的相对文件名（如「天龙八部之宿敌 - 许嵩.flac」），旧索引缺省 */
  fileName?: string
  /** 文件内容 sha256 校验值，旧索引缺省（旧索引走独立 .sha256 文件） */
  sha256?: string
}

/** cacheKey（cacheKeyFor(id)）→ 元数据 */
export type CacheIndex = Record<string, CachedTrack>

/** 缓存目录下的索引文件名 */
export const CACHE_INDEX_FILE = 'cache-index.json'

/** 原子替换用的临时文件名（与索引同目录，renameSync 才能保证原子） */
export const CACHE_INDEX_TMP_FILE = `${CACHE_INDEX_FILE}.tmp`

export function cacheIndexPathIn(dir: string): string {
  return join(dir, CACHE_INDEX_FILE)
}

function cacheIndexTmpPathIn(dir: string): string {
  return join(dir, CACHE_INDEX_TMP_FILE)
}

function isValidQuality(value: unknown): value is CacheAudioQuality {
  return value === 'lossless' || value === 'high' || value === 'standard'
}

function isCachedTrack(value: unknown): value is CachedTrack {
  if (value == null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (
    typeof v.id !== 'string' ||
    typeof v.title !== 'string' ||
    typeof v.artist !== 'string' ||
    typeof v.source !== 'string' ||
    typeof v.bytes !== 'number' ||
    typeof v.cachedAt !== 'number'
  ) {
    return false
  }
  if (v.format !== undefined && typeof v.format !== 'string') return false
  if (v.quality !== undefined && !isValidQuality(v.quality)) return false
  if (v.coverUrl !== undefined && typeof v.coverUrl !== 'string') return false
  if (v.fileName !== undefined && !isSafeRelativeFileName(v.fileName as string)) return false
  if (v.sha256 !== undefined && (typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(v.sha256))) {
    return false
  }
  return true
}

/** 读索引。文件缺失 / JSON 损坏 / 结构不符一律按空索引处理 ——
 *  索引只是离线列表的展示数据，不该因为它坏掉就让播放失败 */
export function readCacheIndex(dir: string): CacheIndex {
  let raw: string
  try {
    raw = readFileSync(cacheIndexPathIn(dir), 'utf8')
  } catch {
    return {}
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {}
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const index: CacheIndex = {}
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (isCachedTrack(value)) index[key] = value
  }
  return index
}

/** 写索引：先写同目录临时文件再 renameSync 原子替换。
 *  直接覆盖写的话，进程崩溃/写到一半会把 cache-index.json 截断成坏 JSON，
 *  而 readCacheIndex 对坏文件按空索引容错 → 已缓存曲目的标题/歌手会静默全部丢失
 *  （播放路径不会重新记录，只有重新下载才会恢复）。 */
export function writeCacheIndex(dir: string, index: CacheIndex): void {
  mkdirSync(dir, { recursive: true })
  const tmpPath = cacheIndexTmpPathIn(dir)
  writeFileSync(tmpPath, JSON.stringify(index, null, 2), 'utf8')
  renameSync(tmpPath, cacheIndexPathIn(dir))
}

/** 在调用方已读出的索引对象上落一条并写盘。
 *  调用方手里已有最新索引时用它，避免再整表读一次（命中路径每次播放都会走到）。 */
function writeIndexEntry(
  dir: string,
  index: CacheIndex,
  cacheKey: string,
  entry: CachedTrack,
): void {
  index[cacheKey] = entry
  writeCacheIndex(dir, index)
}

export function upsertCacheIndexEntry(
  dir: string,
  cacheKey: string,
  entry: CachedTrack,
): void {
  const index = readCacheIndex(dir)
  writeIndexEntry(dir, index, cacheKey, entry)
}

/** 批量删索引项：整表只读改一次。用于清理一批过期缓存，
 *  避免 N 个文件触发 N 次 readFileSync + JSON.parse + 整表写（清理在启动路径的主线程上）。
 *  返回实际被删掉的条目数；一个都没命中时不写盘。 */
export function removeCacheIndexEntries(
  dir: string,
  cacheKeys: readonly string[],
): number {
  if (cacheKeys.length === 0) return 0
  const index = readCacheIndex(dir)
  let removed = 0
  for (const cacheKey of cacheKeys) {
    if (!(cacheKey in index)) continue
    delete index[cacheKey]
    removed += 1
  }
  if (removed > 0) writeCacheIndex(dir, index)
  return removed
}

export function removeCacheIndexEntry(dir: string, cacheKey: string): void {
  removeCacheIndexEntries(dir, [cacheKey])
}

/** 轻量命中检查：文件存在且不为空（不做 sha256，播前调用要快） */
function fileHasContent(filePath: string): boolean {
  try {
    return statSync(filePath).size > 0
  } catch {
    return false
  }
}

/** 剔除「文件已不在/为空」的索引项并落盘；返回剔除后的索引 */
export function pruneCacheIndex(dir: string): CacheIndex {
  const index = readCacheIndex(dir)
  const kept: CacheIndex = {}
  let dropped = false
  for (const [key, entry] of Object.entries(index)) {
    const filePath = resolveCacheFileIn(dir, key, index)
    if (filePath != null && fileHasContent(filePath)) kept[key] = entry
    else dropped = true
  }
  if (dropped) writeCacheIndex(dir, kept)
  return kept
}

function sameTrack(a: CachedTrack, b: CachedTrack): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.source === b.source &&
    a.bytes === b.bytes &&
    a.cachedAt === b.cachedAt &&
    a.format === b.format &&
    a.quality === b.quality &&
    a.coverUrl === b.coverUrl &&
    a.fileName === b.fileName &&
    a.sha256 === b.sha256
  )
}

function nonEmpty(value: string | undefined): string | undefined {
  return value != null && value !== '' ? value : undefined
}

/** 落一条索引项；不带 meta 时保留索引里已有的标题与扩展字段（避免旧调用把字段抹空）。
 *  命中路径每次播放都会调到这里，所以无变化时不写盘（同步写会阻塞主进程）。 */
function recordCacheEntry(
  dir: string,
  id: string,
  bytes: number,
  meta?: CacheTrackMeta,
  extra?: {
    detectedFormat?: string
    fileName?: string
    sha256?: string
    overwriteQuality?: boolean
  },
): void {
  const key = cacheKeyFor(id)
  // 整表只读一次：下面用同一个索引对象落盘，不再让 upsert 重读一遍
  const index = readCacheIndex(dir)
  const existing = index[key]
  const format = extra?.overwriteQuality
    ? nonEmpty(extra.detectedFormat) ?? nonEmpty(meta?.format) ?? nonEmpty(existing?.format)
    : nonEmpty(extra?.detectedFormat) ?? nonEmpty(existing?.format) ?? nonEmpty(meta?.format)
  const quality = extra?.overwriteQuality
    ? meta?.quality ?? existing?.quality
    : existing?.quality ?? meta?.quality
  const coverUrl = nonEmpty(meta?.coverUrl) ?? nonEmpty(existing?.coverUrl)
  const fileName = nonEmpty(extra?.fileName) ?? nonEmpty(existing?.fileName)
  const sha256 = nonEmpty(extra?.sha256) ?? nonEmpty(existing?.sha256)
  const entry: CachedTrack = {
    id,
    title: nonEmpty(meta?.title) ?? existing?.title ?? '',
    artist: nonEmpty(meta?.artist) ?? existing?.artist ?? '',
    source: nonEmpty(meta?.source) ?? existing?.source ?? '',
    bytes,
    cachedAt: extra?.overwriteQuality ? Date.now() : existing?.cachedAt ?? Date.now(),
    ...(format !== undefined ? { format } : {}),
    ...(quality !== undefined ? { quality } : {}),
    ...(coverUrl !== undefined ? { coverUrl } : {}),
    ...(fileName !== undefined ? { fileName } : {}),
    ...(sha256 !== undefined ? { sha256 } : {}),
  }
  if (existing != null && sameTrack(existing, entry)) return
  writeIndexEntry(dir, index, key, entry)
}

// ---------------- 离线缓存（渲染层用的薄封装） ----------------

/** 播放前的轻量命中检查：只 stat 一次文件，不做 sha256（真正的完整性校验由
 *  imusic-audio:// 流式读取时的 verifyCachedFile 完成）。命中返回协议 URL 与字节数 */
export function lookupCachedIn(
  dir: string,
  id: string,
): { url: string; bytes: number } | null {
  try {
    const filePath = resolveCacheFileIn(dir, cacheKeyFor(id))
    if (filePath == null) return null
    const bytes = statSync(filePath).size
    if (bytes <= 0) return null
    return { url: audioUrlFor(id), bytes }
  } catch {
    return null
  }
}

export function lookupCached(id: string): { url: string; bytes: number } | null {
  const dir = cacheDir()
  const primary = lookupCachedIn(dir, id)
  if (primary != null) return primary
  if (activeMigrationDirs != null && !isSameDirectoryPath(dir, activeMigrationDirs.to)) {
    return lookupCachedIn(activeMigrationDirs.to, id)
  }
  return null
}

/** 离线缓存列表，按入库时间倒序；文件已不在的项顺手从索引剔除且不返回 */
export function listCachedIn(dir: string): CachedTrack[] {
  return Object.values(pruneCacheIndex(dir)).sort((a, b) => b.cachedAt - a.cachedAt)
}

export function listCached(): CachedTrack[] {
  return listCachedIn(cacheDir())
}

/** 删缓存文件 + 校验 receipt + 索引项；返回之前是否真有缓存文件 */
export function removeCachedIn(dir: string, id: string): boolean {
  const key = cacheKeyFor(id)
  const index = readCacheIndex(dir)
  const filePath = resolveCacheFileIn(dir, key, index) ?? cachePathForTokenIn(dir, key)
  const existed = existsSync(filePath)
  rmSync(filePath, { force: true })
  rmSync(receiptPathFor(filePath), { force: true })
  removeCacheIndexEntry(dir, key)
  return existed
}

export function removeCached(id: string): boolean {
  assertNotSwitchingDirectory()
  return removeCachedIn(cacheDir(), id)
}

/** 下载并入库（getOrDownload 的包装）：成功返回可直接喂给 <audio> 的协议 URL */
export async function downloadToCache(
  meta: { id: string } & CacheTrackMeta,
  url: string,
  headers: Record<string, string>,
): Promise<{ url: string; bytes: number; format?: string }> {
  const entry = await getOrDownload(meta.id, url, headers, meta)
  return {
    url: audioUrlFor(meta.id),
    bytes: entry.bytes,
    ...(entry.format !== undefined ? { format: entry.format } : {}),
  }
}

/** 在系统文件管理器中打开当前缓存/下载目录；返回是否成功 */
export async function openCacheDirectory(): Promise<boolean> {
  const err = await shell.openPath(cacheDir())
  return err === ''
}

/** 在系统文件管理器中选中某曲缓存文件；若文件不存在则返回 false */
export function revealCachedItem(id: string): boolean {
  const filePath = cachePathFor(id)
  if (!existsSync(filePath)) return false
  shell.showItemInFolder(filePath)
  return true
}

// ---------------- 统计/清理 ----------------

function collectActiveDownloadKeys(): Set<string> {
  const keys = new Set<string>()
  for (const id of activeDownloadControllers.keys()) {
    keys.add(cacheKeyFor(id).toLowerCase())
  }
  for (const id of inflight.keys()) {
    keys.add(cacheKeyFor(id).toLowerCase())
  }
  return keys
}

function ownedKeyForAudioName(
  name: string,
  fileNameToKey: ReadonlyMap<string, string>,
): string | null {
  const mapped = fileNameToKey.get(name.toLowerCase())
  if (mapped != null) return mapped
  if (!LEGACY_HASH_AUDIO_RE.test(name)) return null
  const ext = AUDIO_EXTS.find((candidate) => name.toLowerCase().endsWith(candidate))
  return ext != null ? name.slice(0, -ext.length).toLowerCase() : null
}

export function cacheStatsIn(dir: string): { fileCount: number; totalBytes: number; directory: string } {
  if (!existsSync(dir)) return { fileCount: 0, totalBytes: 0, directory: dir }
  const index = readCacheIndex(dir)
  const fileNameToKey = buildFileNameToKeyMap(index)
  let fileCount = 0
  let totalBytes = 0
  for (const name of readdirSync(dir)) {
    if (!isOwnedCacheAudioFile(name, fileNameToKey)) continue
    try {
      const st = statSync(join(dir, name))
      if (!st.isFile()) continue
      fileCount += 1
      totalBytes += st.size
    } catch {
      // 文件可能在统计期间被并发删除
    }
  }
  return { fileCount, totalBytes, directory: dir }
}

export function cacheStats(): { fileCount: number; totalBytes: number; directory: string } {
  return cacheStatsIn(cacheDir())
}

export function clearCacheIn(
  dir: string,
  activeKeys?: ReadonlySet<string>,
): { removed: number; freedBytes: number } {
  if (!existsSync(dir)) return { removed: 0, freedBytes: 0 }
  const activeKeySet = new Set<string>()
  if (activeKeys != null) {
    for (const k of activeKeys) activeKeySet.add(k.toLowerCase())
  }

  const index = readCacheIndex(dir)
  const fileNameToKey = buildFileNameToKeyMap(index)
  let removed = 0
  let freedBytes = 0
  const removedKeys = new Set<string>()

  for (const name of readdirSync(dir)) {
    if (name === CACHE_INDEX_FILE || name === CACHE_INDEX_TMP_FILE) continue
    const p = join(dir, name)

    if (isOwnedCacheAudioFile(name, fileNameToKey)) {
      const key = ownedKeyForAudioName(name, fileNameToKey)
      if (key != null && activeKeySet.has(key.toLowerCase())) continue
      let size = 0
      try {
        const st = statSync(p)
        if (!st.isFile()) continue
        size = st.size
      } catch {
        continue
      }
      try {
        rmSync(p, { force: true })
      } catch {
        continue
      }
      try {
        rmSync(receiptPathFor(p), { force: true })
      } catch {
        // ignore
      }
      freedBytes += size
      removed += 1
      if (key != null) removedKeys.add(key)
      continue
    }

    if (name.toLowerCase().endsWith(RECEIPT_SUFFIX)) {
      const baseAudioName = name.slice(0, -RECEIPT_SUFFIX.length)
      if (isOwnedCacheAudioFile(baseAudioName, fileNameToKey)) {
        const key = ownedKeyForAudioName(baseAudioName, fileNameToKey)
        if (key != null && activeKeySet.has(key.toLowerCase())) continue
        try {
          rmSync(p, { force: true })
        } catch {
          // ignore
        }
      }
      continue
    }

    const partMatch = OWNED_PART_RE.exec(name)
    if (partMatch != null) {
      const token = partMatch[1].toLowerCase()
      if (activeKeySet.has(token)) continue
      try {
        rmSync(p, { force: true })
      } catch {
        // ignore
      }
    }
  }

  const remaining: CacheIndex = {}
  for (const [key, entry] of Object.entries(index)) {
    if (removedKeys.has(key)) continue
    if (activeKeySet.has(key.toLowerCase()) || resolveCacheFileIn(dir, key, index) != null) {
      remaining[key] = entry
    }
  }
  if (Object.keys(remaining).length > 0) {
    writeCacheIndex(dir, remaining)
  } else {
    try {
      rmSync(cacheIndexPathIn(dir), { force: true })
    } catch {
      // ignore
    }
    if (activeKeySet.size === 0) {
      try {
        rmSync(cacheIndexTmpPathIn(dir), { force: true })
      } catch {
        // ignore
      }
    }
  }

  return { removed, freedBytes }
}

export function clearCache(): { removed: number; freedBytes: number } {
  assertNotSwitchingDirectory()
  return clearCacheIn(cacheDir(), collectActiveDownloadKeys())
}

/** 按 mtime 清理超过 maxAgeMs 的本应用托管缓存条目（不触碰用户自有音乐文件） */
export function clearExpiredIn(dir: string, maxAgeMs: number): { removed: number } {
  if (!existsSync(dir)) return { removed: 0 }
  const cutoff = Date.now() - maxAgeMs
  const index = readCacheIndex(dir)
  const fileNameToKey = buildFileNameToKeyMap(index)
  let removed = 0
  const expiredKeys: string[] = []
  for (const name of readdirSync(dir)) {
    if (!isOwnedCacheAudioFile(name, fileNameToKey)) continue
    const p = join(dir, name)
    let mtimeMs: number
    try {
      const st = statSync(p)
      if (!st.isFile()) continue
      mtimeMs = st.mtimeMs
    } catch {
      continue
    }
    if (mtimeMs < cutoff) {
      try {
        rmSync(p, { force: true })
      } catch {
        continue
      }
      try {
        rmSync(receiptPathFor(p), { force: true })
      } catch {
        // ignore
      }
      const key = ownedKeyForAudioName(name, fileNameToKey)
      if (key != null) expiredKeys.push(key)
      removed += 1
    }
  }
  removeCacheIndexEntries(dir, expiredKeys)
  return { removed }
}

export function clearExpired(maxAgeMs: number): { removed: number } {
  assertNotSwitchingDirectory()
  return clearExpiredIn(cacheDir(), maxAgeMs)
}

/** 作废某曲缓存（文件 + receipt + 索引项）；返回之前是否存在 */
export function invalidate(id: string): boolean {
  return removeCached(id)
}

// ---------------- IPC ----------------

/** 参数校验：IPC 入参来自渲染层，类型不对要立刻抛中文错误，别让非法值渗进文件路径 */
function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(`${label} 必须是非空字符串`)
  }
  return value
}

/** headers：null/undefined 视为 {}；其余必须是字符串字典 */
function requireStringRecord(value: unknown, label: string): Record<string, string> {
  if (value == null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} 必须是字符串字典`)
  }
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'string') throw new Error(`${label}.${key} 必须是字符串`)
    out[key] = entry
  }
  return out
}

/** meta：id 必填非空字符串；title/artist/source 允许缺省（按空串处理），给了就必须是字符串；
 *  coverUrl 与 quality 可选，给了需满足对应字符串格式校验 */
function requireTrackMeta(value: unknown): { id: string } & CacheTrackMeta {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('meta 必须是包含 id/title/artist/source 的对象')
  }
  const v = value as Record<string, unknown>
  const text = (field: 'title' | 'artist' | 'source'): string => {
    const raw = v[field]
    if (raw == null) return ''
    if (typeof raw !== 'string') throw new Error(`meta.${field} 必须是字符串`)
    return raw
  }
  let coverUrl: string | undefined
  if (v.coverUrl != null) {
    if (typeof v.coverUrl !== 'string') throw new Error('meta.coverUrl 必须是字符串')
    if (v.coverUrl !== '') coverUrl = v.coverUrl
  }
  let quality: CacheAudioQuality | undefined
  if (v.quality != null) {
    if (!isValidQuality(v.quality)) {
      throw new Error('meta.quality 必须是 lossless / high / standard 之一')
    }
    quality = v.quality
  }
  return {
    id: requireString(v.id, 'meta.id'),
    title: text('title'),
    artist: text('artist'),
    source: text('source'),
    ...(coverUrl !== undefined ? { coverUrl } : {}),
    ...(quality !== undefined ? { quality } : {}),
  }
}

export function registerAudioCacheHandlers(): void {
  ipcMain.handle(
    'imusic:cacheGetOrDownload',
    async (_e, id: string, url: string, headers: Record<string, string>) => {
      const entry = await getOrDownload(id, url, headers ?? {})
      return entry
    },
  )
  ipcMain.handle('imusic:cacheInvalidate', (_e, id: string) => invalidate(id))
  ipcMain.handle('imusic:cacheStats', () => cacheStats())
  ipcMain.handle('imusic:cacheSetDirectory', (_e, dir: string | null) =>
    setCacheDirectory(dir),
  )
  ipcMain.handle('imusic:cacheSwitchDirectory', (_e, dir: string | null) =>
    switchCacheDirectory(dir),
  )
  ipcMain.handle('imusic:cacheClear', () => clearCache())
  ipcMain.handle('imusic:cacheClearExpired', (_e, maxAgeMs: number) =>
    clearExpired(maxAgeMs),
  )

  // ---- 离线缓存（讲求命中速度：lookup 只 stat，不做 sha256） ----
  ipcMain.handle('imusic:cacheLookup', (_e, id: unknown) => lookupCached(requireString(id, 'id')))
  ipcMain.handle('imusic:cacheList', () => listCached())
  ipcMain.handle('imusic:cacheRemove', (_e, id: unknown) =>
    removeCached(requireString(id, 'id')),
  )
  ipcMain.handle(
    'imusic:cacheDownload',
    async (_e, meta: unknown, url: unknown, headers: unknown) => {
      const track = requireTrackMeta(meta)
      return downloadToCache(
        track,
        requireString(url, 'url'),
        requireStringRecord(headers, 'headers'),
      )
    },
  )
  ipcMain.handle('imusic:cacheCancelDownload', (_e, id: unknown) =>
    cancelDownload(requireString(id, 'id')),
  )
  ipcMain.handle('imusic:cachePickDirectory', async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择下载目录',
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })
  ipcMain.handle('imusic:cacheOpenDirectory', () => openCacheDirectory())
  ipcMain.handle('imusic:cacheRevealItem', (_e, id: unknown) =>
    revealCachedItem(requireString(id, 'id')),
  )
}
