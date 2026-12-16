/**
 * 主进程客户端设备标识与运行环境采集。
 *
 * - 在 `app.getPath('userData')/client-telemetry.json` 原子持久化设备安装级 `installId`
 *   （小写 UUID v4），NSIS 覆盖安装/更新均保留；读写异常安全降级不阻塞启动。
 * - 判定 `installType`（nsis / portable / unknown），并采集清洗后的版本号、系统版本与架构。
 */

import { app, ipcMain } from 'electron'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type ClientInstallType = 'nsis' | 'portable' | 'unknown'

export interface ClientTelemetryInfo {
  installId: string
  appVersion: string
  osVersion: string
  arch: string
  installType: ClientInstallType
  isPackaged: boolean
}

export const CLIENT_TELEMETRY_FILENAME = 'client-telemetry.json'

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const SEMVER_PREFIX_RE = /^(\d+\.\d+\.\d+)/
const UNINSTALLER_RE = /^(?:uninstall.*\.exe|unins\d+\.exe)$/i

let cachedInstallId: string | null = null
let cachedInstallType: ClientInstallType | null = null

export function isValidUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value.trim().toLowerCase())
}

export function generateUuidV4(): string {
  try {
    const id = randomUUID().toLowerCase()
    if (UUID_V4_RE.test(id)) return id
  } catch {
    /* 降级到 randomBytes */
  }
  const bytes = randomBytes(16)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** 清洗版本号：去前缀 v，提取严格 semver `x.y.z`（最多 24 字符）。 */
export function normalizeAppVersion(raw: string): string {
  const cleaned = raw.trim().replace(/^v+/i, '')
  const match = SEMVER_PREFIX_RE.exec(cleaned)
  if (match == null) return ''
  return match[1].length <= 24 ? match[1] : ''
}

function truncateTrim(raw: string, maxLen: number): string {
  const trimmed = raw.trim()
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen)
}

function writeJsonAtomically(filePath: string, payload: Record<string, unknown>): void {
  const dir = path.dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  try {
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    renameSync(tmpPath, filePath)
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true })
    } catch {
      /* 忽略清理失败 */
    }
    throw err
  }
}

/**
 * 从指定目录读取或首次生成并原子落盘 `installId`。
 * 任何磁盘/JSON 异常均安全降级为内存 UUID v4，绝不抛错阻塞启动。
 */
export function resolveOrCreateInstallId(
  userDataDir: string,
  uuidGenerator: () => string = generateUuidV4,
): string {
  const filePath = path.join(userDataDir, CLIENT_TELEMETRY_FILENAME)
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const existing = (parsed as Record<string, unknown>)['installId']
      if (isValidUuidV4(existing)) {
        return existing.trim().toLowerCase()
      }
    }
  } catch {
    /* 首次运行或文件损坏，继续生成新的 installId */
  }

  const candidate = uuidGenerator().trim().toLowerCase()
  const installId = isValidUuidV4(candidate) ? candidate : generateUuidV4()

  try {
    writeJsonAtomically(filePath, {
      installId,
      createdAt: new Date().toISOString(),
    })
  } catch (err) {
    console.warn('[clientIdentity] 写入 client-telemetry.json 失败，降级为内存标识', err)
  }

  return installId
}

export interface DetectInstallTypeOptions {
  isPackaged: boolean
  platform: NodeJS.Platform
  execPath: string
  env: NodeJS.ProcessEnv
  readDirNames?: (dir: string) => string[]
}

/**
 * 判定桌面端安装形态：
 * - 存在 PORTABLE_EXECUTABLE_DIR / PORTABLE_EXECUTABLE_FILE → portable
 * - 非打包开发态或非 Windows → unknown
 * - 打包态 Windows：安装目录含 NSIS 卸载程序（Uninstall*.exe / unins*.exe）→ nsis；
 *   路径显式含 portable → portable；位于系统标准安装目录（Program Files / AppData\Local\Programs）→ nsis；
 *   其余无卸载程序的打包版（如官方 zip 绿色版）→ portable。
 */
export function detectInstallType(opts: DetectInstallTypeOptions): ClientInstallType {
  if (
    (opts.env['PORTABLE_EXECUTABLE_DIR'] ?? '').trim() !== '' ||
    (opts.env['PORTABLE_EXECUTABLE_FILE'] ?? '').trim() !== ''
  ) {
    return 'portable'
  }
  if (!opts.isPackaged || opts.platform !== 'win32') {
    return 'unknown'
  }

  const execPath = opts.execPath.trim()
  if (execPath === '') return 'unknown'

  const exeDir = path.win32.dirname(execPath)
  const listDir = opts.readDirNames ?? ((dir: string) => readdirSync(dir))
  try {
    const entries = listDir(exeDir)
    if (entries.some((name) => UNINSTALLER_RE.test(name))) {
      return 'nsis'
    }
  } catch {
    /* 读取安装目录失败时按路径特征兜底 */
  }

  const normalizedDir = exeDir.replace(/\//g, '\\').toLowerCase()
  if (/(?:^|\\)portable(?:\\|$)/i.test(normalizedDir)) {
    return 'portable'
  }
  if (
    normalizedDir.includes('\\program files\\') ||
    normalizedDir.includes('\\program files (x86)\\') ||
    normalizedDir.includes('\\appdata\\local\\programs\\')
  ) {
    return 'nsis'
  }

  return 'portable'
}

function resolveOsVersion(): string {
  const release = os.release().trim()
  if (process.platform === 'win32') {
    return truncateTrim(release !== '' ? `Windows ${release}` : 'Windows', 64)
  }
  return truncateTrim(`${process.platform} ${release}`.trim(), 64)
}

function getPersistentInstallId(): string {
  if (cachedInstallId !== null) return cachedInstallId
  try {
    cachedInstallId = resolveOrCreateInstallId(app.getPath('userData'))
  } catch (err) {
    console.warn('[clientIdentity] 获取 userData 路径失败，降级为内存标识', err)
    cachedInstallId = generateUuidV4()
  }
  return cachedInstallId
}

export function getClientTelemetryInfo(): ClientTelemetryInfo {
  const isPackaged = Boolean(app.isPackaged)
  const rawVersion = (() => {
    try {
      return app.getVersion()
    } catch {
      return ''
    }
  })()

  return {
    installId: getPersistentInstallId(),
    appVersion: normalizeAppVersion(rawVersion),
    osVersion: resolveOsVersion(),
    arch: truncateTrim(process.arch.toLowerCase(), 32),
    installType: (cachedInstallType ??= detectInstallType({
      isPackaged,
      platform: process.platform,
      execPath: process.execPath,
      env: process.env,
    })),
    isPackaged,
  }
}

export function registerClientIdentityIpc(): void {
  ipcMain.handle('imusic:clientTelemetryInfo', () => getClientTelemetryInfo())
}
