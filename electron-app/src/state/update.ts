/**
 * 更新检查状态机 —— 对应 Flutter 端 lib/desktop/update/update_providers.dart
 * 的 UpdateCheckState + UpdateActions。
 *
 * 真正的网络/落盘/拉起安装器都在主进程（electron/update.ts），这里只保留状态与
 * 动作，用模块级 store + useSyncExternalStore 发布（与 shortcutStatus.ts 同一套
 * 最小发布订阅），这样设置页的「检查更新」和全局更新弹窗读的是同一份状态 ——
 * 对应 Dart 端两个界面 watch 同一个 Riverpod provider。
 */

import { useSyncExternalStore } from 'react'
import { formatUserError } from './errorMessage'

/** 后台定时静默检查更新间隔（6 小时） */
export const BACKGROUND_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

const SKIPPED_UPDATE_VERSION_KEY = 'update_skipped_version'

/** 无 DOM / localStorage 不可用环境下的内存降级槽 */
let memorySkippedVersion: string | null = null

export type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'available'; manifest: UpdateManifest; dismissed?: boolean }
  | {
      kind: 'downloading'
      manifest: UpdateManifest
      received: number
      total: number | null
      phase: UpdateProgressPhase
      mode: UpdateDownloadMode
      speedBytesPerSec: number | null
    }
  | { kind: 'downloaded'; manifest: UpdateManifest; filePath: string; dismissed?: boolean }
  | { kind: 'upToDate' }
  | { kind: 'error'; message: string }

/** 更新弹窗当前是否处于可见态（用于 UpdateDialog 与口味引导弹窗互斥） */
export function isUpdateDialogVisible(s: UpdateState): boolean {
  if (s.kind === 'available' || s.kind === 'downloaded') return s.dismissed !== true
  return s.kind === 'downloading' || s.kind === 'error'
}

/** 侧边栏「设置」是否应展示待更新红点（含点过「稍后」暂缓的新版本/已下载待安装版本） */
export function hasPendingUpdateBadge(s: UpdateState): boolean {
  return s.kind === 'available' || s.kind === 'downloaded'
}

/** 进度比例严格钳制在 [0, 1]；未知总量返回 null */
export function clampProgressRatio(received: number, total: number | null): number | null {
  if (total == null || !Number.isFinite(total) || total <= 0) return null
  if (!Number.isFinite(received) || received <= 0) return 0
  return Math.min(1, Math.max(0, received / total))
}

let state: UpdateState = { kind: 'idle' }
let currentVersion: string | null = null
const listeners = new Set<() => void>()

function publish(next: UpdateState): void {
  state = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function snapshot(): UpdateState {
  return state
}

export function useUpdateState(): UpdateState {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}

/** 仅订阅「是否有待更新红点」的派生布尔值，避免下载进度 8Hz 刷新带动 Sidebar 整栏重渲染 */
export function useHasPendingUpdateBadge(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => hasPendingUpdateBadge(state),
    () => hasPendingUpdateBadge(state),
  )
}

export function useAppVersion(): string | null {
  return useSyncExternalStore(subscribe, () => currentVersion, () => currentVersion)
}

export function currentUpdateState(): UpdateState {
  return state
}

function api(): Window['imusicAPI'] | undefined {
  return typeof window === 'undefined' ? undefined : window.imusicAPI
}

function getLocalStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    if (
      typeof globalThis !== 'undefined' &&
      'localStorage' in globalThis &&
      globalThis.localStorage != null
    ) {
      return globalThis.localStorage
    }
  } catch {
    // 隐私模式或无 DOM 环境走内存降级
  }
  return null
}

/** 读取已跳过的版本号；未设置返回 null */
export function getSkippedUpdateVersion(): string | null {
  const storage = getLocalStorage()
  if (storage != null) {
    try {
      const raw = storage.getItem(SKIPPED_UPDATE_VERSION_KEY)?.trim() ?? ''
      return raw.length > 0 ? raw : null
    } catch {
      return memorySkippedVersion
    }
  }
  return memorySkippedVersion
}

function setSkippedUpdateVersion(version: string): void {
  const trimmed = version.trim()
  if (trimmed === '') return
  memorySkippedVersion = trimmed
  const storage = getLocalStorage()
  if (storage != null) {
    try {
      storage.setItem(SKIPPED_UPDATE_VERSION_KEY, trimmed)
    } catch {
      // 存储配额满等情况静默降级内存
    }
  }
}

/** 清除跳过版本记录 */
export function clearSkippedUpdateVersion(): void {
  memorySkippedVersion = null
  const storage = getLocalStorage()
  if (storage != null) {
    try {
      storage.removeItem(SKIPPED_UPDATE_VERSION_KEY)
    } catch {
      // ignore
    }
  }
}

/** 跳过当前发现的新版本并关闭更新弹窗 */
export function skipCurrentUpdate(): void {
  if (state.kind !== 'available') return
  setSkippedUpdateVersion(state.manifest.version)
  publish({ kind: 'idle' })
}

/** 读取当前版本（启动时调一次即可） */
export async function loadAppVersion(): Promise<string | null> {
  const bridge = api()
  if (bridge?.updateInfo == null) return null
  try {
    const info = await bridge.updateInfo()
    currentVersion = info.currentVersion
    for (const listener of listeners) listener()
    return info.currentVersion
  } catch {
    return null
  }
}

/** 下载进度：来自主进程广播（按 bridge 引用去重，避免单测/重载替换 window.imusicAPI 后丢失订阅） */
let subscribedBridge: Window['imusicAPI'] | null = null
let unsubscribeProgress: (() => void) | null = null
function ensureProgressSubscription(): void {
  const bridge = api()
  if (bridge?.onUpdateProgress == null) return
  if (subscribedBridge === bridge) return
  unsubscribeProgress?.()
  subscribedBridge = bridge
  unsubscribeProgress = bridge.onUpdateProgress((progress) => {
    // 只有正在下载的这一次任务才消费进度（用户取消后到达的尾包要丢弃）
    if (state.kind !== 'downloading') return
    const safeReceived = Number.isFinite(progress.received) ? Math.max(0, progress.received) : 0
    const safeTotal =
      progress.total != null && Number.isFinite(progress.total) && progress.total > 0
        ? progress.total
        : null
    const safeSpeed =
      progress.speedBytesPerSec != null &&
      Number.isFinite(progress.speedBytesPerSec) &&
      progress.speedBytesPerSec > 0
        ? progress.speedBytesPerSec
        : null
    publish({
      ...state,
      received: safeReceived,
      total: safeTotal,
      phase: progress.phase ?? state.phase,
      mode: progress.mode ?? state.mode,
      speedBytesPerSec: safeSpeed,
    })
  })
}

function errorMessage(error: unknown): string {
  return formatUserError(error, '检查更新失败，请稍后重试')
}

/**
 * 检查更新。
 * manual=true 时跳过 24h 节流，并把「已是最新」「检查失败」也反映到状态上
 * （设置页要显示这两种结果）；manual=false 的静默检查失败/无更新都保持 idle。
 */
export async function checkForUpdate(manual: boolean): Promise<void> {
  const bridge = api()
  if (bridge?.updateCheck == null) return
  ensureProgressSubscription()
  if (state.kind === 'checking' || state.kind === 'downloading') return
  // 已有下载完成的安装包等待安装时，后台静默轮询绝不能覆盖/丢失 filePath
  if (!manual && state.kind === 'downloaded') return

  // 静默检查若当前已有暂缓的 available，保持原态不把侧边栏红点闪掉；手动检查照常切 checking
  const preservedAvailable = !manual && state.kind === 'available'
  const previousDownloaded = state.kind === 'downloaded' ? state : null
  if (!preservedAvailable) {
    publish({ kind: 'checking' })
  }
  try {
    const result = await bridge.updateCheck(manual)
    // await 期间用户可能已经重开弹窗并点下「立即下载」或已下载完成：读最新实时状态，绝不覆盖更新的状态
    const live = currentUpdateState()
    if (live.kind === 'downloading') return
    if (!manual && live.kind === 'downloaded') return

    if (result.available && result.remote != null) {
      // 手动检查若发现的仍是已下载完毕的同一版本，直接恢复 downloaded 并弹出安装弹窗，不要求重下
      if (
        previousDownloaded != null &&
        previousDownloaded.manifest.version === result.remote.version
      ) {
        publish({ ...previousDownloaded, dismissed: false })
        return
      }
      if (!manual && result.remote.version === getSkippedUpdateVersion()) {
        if (live.kind === 'checking') publish({ kind: 'idle' })
        return
      }
      // 基于 await 之后的当前实时状态判断是否保持收起（避免把用户刚点开的弹窗重新关掉）
      const keepDismissed =
        !manual &&
        live.kind === 'available' &&
        live.dismissed === true &&
        live.manifest.version === result.remote.version
      publish({ kind: 'available', manifest: result.remote, dismissed: keepDismissed })
      return
    }
    // 拉不到清单 ≠ 已是最新：私有仓库/断网时清单地址会 404，若不区分就会把
    // 「根本没检查到」谎报成「已是最新」（真实踩坑：2.3.5 检测不到 2.3.6）。
    if (manual && result.error != null && result.error !== '') {
      publish({ kind: 'error', message: errorMessage(result.error) })
      return
    }
    if (manual) {
      publish({ kind: 'upToDate' })
    } else if (live.kind === 'checking') {
      publish({ kind: 'idle' })
    }
  } catch (error) {
    const live = currentUpdateState()
    if (live.kind === 'downloading') return
    if (manual) {
      publish({ kind: 'error', message: errorMessage(error) })
    } else if (live.kind === 'checking') {
      publish({ kind: 'idle' })
    }
  }
}

/** 重新打开已点「稍后」暂缓的更新弹窗（不重新走网络） */
export function reopenUpdateDialog(): void {
  if (state.kind === 'available' && state.dismissed === true) {
    publish({ ...state, dismissed: false })
    return
  }
  if (state.kind === 'downloaded' && state.dismissed === true) {
    publish({ ...state, dismissed: false })
  }
}

/** 开始下载（仅在 available 状态有意义） */
export async function downloadUpdate(): Promise<void> {
  const bridge = api()
  if (bridge?.updateDownload == null) return
  ensureProgressSubscription()
  const current = state
  if (current.kind !== 'available') return

  const manifest = current.manifest
  if (getSkippedUpdateVersion() === manifest.version) {
    clearSkippedUpdateVersion()
  }
  const initialTotal =
    manifest.size != null && Number.isFinite(manifest.size) && manifest.size > 0
      ? manifest.size
      : null
  publish({
    kind: 'downloading',
    manifest,
    received: 0,
    total: initialTotal,
    phase: 'preparing',
    mode: 'full',
    speedBytesPerSec: null,
  })
  try {
    const { filePath } = await bridge.updateDownload(manifest)
    // 用户在下载或校验阶段点「取消」后，即使主进程随后返回完成也不得重新拉起弹窗
    if (state.kind !== 'downloading' || state.manifest.version !== manifest.version) return
    publish({ kind: 'downloaded', manifest, filePath, dismissed: false })
  } catch (error) {
    // 用户点「取消」触发的 abort 不应该显示成错误
    if (state.kind !== 'downloading' || state.manifest.version !== manifest.version) return
    publish({ kind: 'error', message: errorMessage(error) })
  }
}

/**
 * 关掉弹窗：
 * - 发现新版本 / 下载完成 → 仅收起弹窗（保留 manifest/filePath，侧边栏红点与设置页入口保持可见）；
 * - 下载中 → 取消下载并回到 idle；
 * - 其余状态 → 回到 idle。
 */
export function dismissUpdate(): void {
  const current = state
  if (current.kind === 'available') {
    publish({ ...current, dismissed: true })
    return
  }
  if (current.kind === 'downloaded') {
    publish({ ...current, dismissed: true })
    return
  }
  if (current.kind === 'downloading') {
    void api()?.updateCancel?.()
  }
  publish({ kind: 'idle' })
}

/** 拉起安装器并退出（主进程成功后进程即退出，这里通常不会走到 resolve） */
export async function installAndQuit(): Promise<void> {
  const bridge = api()
  const current = state
  if (bridge?.updateInstall == null || current.kind !== 'downloaded') return
  try {
    await bridge.updateInstall(current.filePath)
  } catch (error) {
    publish({ kind: 'error', message: errorMessage(error) })
  }
}
