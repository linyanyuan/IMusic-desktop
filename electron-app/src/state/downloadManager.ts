/**
 * 全局下载队列状态机 —— 模块级 store + useSyncExternalStore。
 *
 * 职责：
 * - 管理全局下载任务队列（最多 2 并发执行：resolving → downloading → verifying → 完成移除并刷新 completed）；
 * - 惰性订阅主进程 `window.imusicAPI.onCacheProgress` 实时回写下载进度与阶段；
 * - 统一单曲/批量入队去重、取消、重试与已完成缓存管理；
 * - 支持依赖注入，便于在纯 Node 环境下做全分支单测。
 */

import { useSyncExternalStore } from 'react'
import type { DownloadQuality, PlaybackUrl, Song } from '../services/models'
import { normalizeDownloadQuality } from '../services/appSettings'
import { detectVersionKinds } from '../services/lyricMatch'
import { getServices } from '../services/runtime'
import {
  normalizeArtistTokens,
  normalizeSearchDedupeText,
} from '../services/unifiedSearch'
import { chainDownloadHeaders } from './offlineCache'
import { showNotice } from './notice'

export type DownloadTaskStage =
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'verifying'
  | 'failed'
  | 'cancelled'

export interface DownloadManagerTask {
  id: string
  song: Song
  quality: DownloadQuality
  stage: DownloadTaskStage
  received: number
  total: number | null
  /** 严格单调递增的展示进度（0–100，始于 0，绝不倒退或来回跳动） */
  percent: number
  /** 实时下载速率（bytes/sec，EMA 平滑；非下载态为 0） */
  speedBps: number
  error: string | null
  createdAt: number
}

export type EnqueueDownloadStatus =
  | 'queued'
  | 'already_downloading'
  | 'already_downloaded'
  | 'invalid'

export interface DownloadManagerSnapshot {
  tasks: DownloadManagerTask[]
  completed: CachedTrack[]
  activeCount: number
  failedCount: number
  totalCompletedBytes: number
  loadingCompleted: boolean
}

export interface DownloadManagerDeps {
  getApi: () => Window['imusicAPI'] | undefined
  getDefaultQuality: () => DownloadQuality
  resolveDownloadUrl: (song: Song, quality: DownloadQuality) => Promise<PlaybackUrl>
  notify: (message: string) => void
  now: () => number
}

const MAX_CONCURRENCY = 2

export function downloadQualityLabel(q: DownloadQuality): string {
  switch (q) {
    case 'lossless':
      return '无损 FLAC'
    case 'high':
      return '极高 320k'
    case 'standard':
      return '标准 128k'
  }
}

export function downloadQualityShortLabel(q: DownloadQuality): string {
  switch (q) {
    case 'lossless':
      return 'FLAC'
    case 'high':
      return '320K'
    case 'standard':
      return '128K'
  }
}

export function downloadStageLabel(stage: DownloadTaskStage): string {
  switch (stage) {
    case 'queued':
      return '排队中'
    case 'resolving':
      return '解析直链…'
    case 'downloading':
      return '下载中'
    case 'verifying':
      return '校验入库…'
    case 'failed':
      return '下载失败'
    case 'cancelled':
      return '已取消'
  }
}

export function isRunningStage(stage: DownloadTaskStage): boolean {
  return stage === 'resolving' || stage === 'downloading' || stage === 'verifying'
}

function isActiveStage(stage: DownloadTaskStage): boolean {
  return stage === 'queued' || isRunningStage(stage)
}

function defaultDeps(): DownloadManagerDeps {
  return {
    getApi: () => (typeof window === 'undefined' ? undefined : window.imusicAPI),
    getDefaultQuality: () => getServices().settings.downloadQuality,
    resolveDownloadUrl: (song, quality) => getServices().music.getDownloadUrl(song, quality),
    notify: (message) => showNotice(message),
    now: () => Date.now(),
  }
}

let deps: DownloadManagerDeps = defaultDeps()
let tasks: DownloadManagerTask[] = []
let completed: CachedTrack[] = []
let loadingCompleted = false

/** 正在执行中的任务表：songId -> 本次运行 token（取消后立刻移除，防止旧异步收尾污染新重试） */
const runningRuns = new Map<string, number>()
/** 已被主动取消的运行 token 集合 */
const cancelledRuns = new Set<number>()
let runSeq = 0
let refreshSeq = 0

let progressUnsub: (() => void) | null = null
let subscribedBridge: Window['imusicAPI'] | null = null
/** 每个任务上次用于计算实时网速的采样点 */
const speedSamples = new Map<string, { at: number; bytes: number }>()
const listeners = new Set<() => void>()

function buildSnapshot(): DownloadManagerSnapshot {
  let activeCount = 0
  let failedCount = 0
  for (const task of tasks) {
    if (isActiveStage(task.stage)) activeCount += 1
    else if (task.stage === 'failed') failedCount += 1
  }
  let totalCompletedBytes = 0
  for (const item of completed) {
    if (Number.isFinite(item.bytes) && item.bytes > 0) {
      totalCompletedBytes += item.bytes
    }
  }
  return {
    tasks: [...tasks],
    completed: [...completed],
    activeCount,
    failedCount,
    totalCompletedBytes,
    loadingCompleted,
  }
}

let snapshot: DownloadManagerSnapshot = buildSnapshot()

function publish(): void {
  snapshot = buildSnapshot()
  for (const listener of listeners) listener()
}

export function getDownloadManagerState(): DownloadManagerSnapshot {
  return snapshot
}

export function subscribeDownloadManager(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useDownloadManager(): DownloadManagerSnapshot {
  return useSyncExternalStore(
    subscribeDownloadManager,
    getDownloadManagerState,
    getDownloadManagerState,
  )
}

function songKey(song: Song): string {
  return song.id?.toString().trim() ?? ''
}

function versionSignatureOf(title: string): string {
  return Array.from(detectVersionKinds(title)).sort().join(',')
}

function sameTrackIdentity(
  a: { id?: string; title?: string; artist?: string },
  b: { id?: string; title?: string; artist?: string },
): boolean {
  const idA = a.id?.trim() ?? ''
  const idB = b.id?.trim() ?? ''
  if (idA !== '' && idB !== '' && idA === idB) return true

  const titleA = a.title?.trim() ?? ''
  const titleB = b.title?.trim() ?? ''
  const normTitleA = normalizeSearchDedupeText(titleA)
  const normTitleB = normalizeSearchDedupeText(titleB)
  if (normTitleA === '' || normTitleA !== normTitleB) return false
  if (versionSignatureOf(titleA) !== versionSignatureOf(titleB)) return false

  const artistsA = normalizeArtistTokens(a.artist ?? '').filter((t) => t !== '未知艺人' && t !== '未知歌手')
  const artistsB = normalizeArtistTokens(b.artist ?? '').filter((t) => t !== '未知艺人' && t !== '未知歌手')
  if (artistsA.length === 0 || artistsB.length === 0) return false
  const setA = new Set(artistsA)
  const setB = new Set(artistsB)
  if (setA.size !== setB.size) return false
  for (const token of setA) {
    if (!setB.has(token)) return false
  }
  return true
}

/** 按严格 ID 或跨音源「同歌名+同歌手+同版本」查找已下载记录 */
export function findDownloadedMatch(
  song: Pick<Song, 'id' | 'title' | 'artist'>,
): CachedTrack | null {
  const id = song.id?.toString().trim() ?? ''
  if (id !== '') {
    const exact = completed.find((item) => item.id === id)
    if (exact != null) return exact
  }
  return completed.find((item) => sameTrackIdentity(item, song)) ?? null
}

/** 按严格 ID 或跨音源「同歌名+同歌手+同版本」查找当前活跃下载任务 */
export function findActiveDownloadMatch(
  song: Pick<Song, 'id' | 'title' | 'artist'>,
): DownloadManagerTask | null {
  const id = song.id?.toString().trim() ?? ''
  if (id !== '') {
    const exact = tasks.find((t) => t.id === id && isActiveStage(t.stage))
    if (exact != null) return exact
  }
  return tasks.find((t) => isActiveStage(t.stage) && sameTrackIdentity(t.song, song)) ?? null
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim()
  const raw = String(error ?? '').trim()
  return raw.length > 0 ? raw : '下载失败'
}

function handleCacheProgress(progress: CacheDownloadProgress): void {
  const index = tasks.findIndex((t) => t.id === progress.id)
  if (index < 0) return
  const current = tasks[index]
  // 仅在主进程下载/校验阶段消费进度；queued / resolving / failed / cancelled 一律忽略，
  // 避免旧取消任务晚到的进度包污染重试后的新任务
  if (current.stage !== 'downloading' && current.stage !== 'verifying') return

  const nextStage: DownloadTaskStage =
    progress.stage === 'verifying' ? 'verifying' : 'downloading'
  const rawReceived =
    Number.isFinite(progress.received) && progress.received > 0 ? progress.received : 0
  const validTotal =
    progress.total != null && Number.isFinite(progress.total) && progress.total > 0
      ? progress.total
      : null

  // 主进程每次新下载开始都会发首帧 received === 0（stage: 'downloading'）；
  // 若当前已持有非零进度或处于 verifying（例如旧取消任务晚到帧导致），视为新一轮 attempt 重启并回零，避免锁死新进度条
  const isAttemptRestart =
    rawReceived === 0 &&
    nextStage === 'downloading' &&
    (current.received > 0 || current.percent > 0 || current.stage === 'verifying')

  if (isAttemptRestart) {
    speedSamples.delete(progress.id)
  }

  const baseReceived = isAttemptRestart ? 0 : current.received
  const basePercent = isAttemptRestart ? 0 : current.percent
  const nextReceived = Math.max(baseReceived, rawReceived)
  const nextTotal = isAttemptRestart ? validTotal : (validTotal ?? current.total)

  let nextPercent = basePercent
  if (nextStage === 'verifying') {
    nextPercent = 100
  } else if (nextTotal != null && nextTotal > 0) {
    const computed = Math.min(100, Math.max(0, Math.round((nextReceived / nextTotal) * 1000) / 10))
    nextPercent = Math.max(basePercent, computed)
  }

  let nextSpeedBps = isAttemptRestart ? 0 : current.speedBps
  if (nextStage === 'verifying') {
    nextSpeedBps = 0
    speedSamples.delete(progress.id)
  } else {
    const now = deps.now()
    const prev = speedSamples.get(progress.id)
    if (prev == null) {
      speedSamples.set(progress.id, { at: now, bytes: nextReceived })
      nextSpeedBps = 0
    } else {
      const dtMs = now - prev.at
      const deltaBytes = nextReceived - prev.bytes
      if (dtMs >= 100 && deltaBytes > 0) {
        const instant = (deltaBytes * 1000) / dtMs
        nextSpeedBps =
          current.speedBps > 0 ? Math.round(current.speedBps * 0.65 + instant * 0.35) : Math.round(instant)
        speedSamples.set(progress.id, { at: now, bytes: nextReceived })
      }
    }
  }

  if (
    current.stage === nextStage &&
    current.received === nextReceived &&
    current.total === nextTotal &&
    current.percent === nextPercent &&
    current.speedBps === nextSpeedBps
  ) {
    return
  }

  tasks = tasks.map((t, idx) =>
    idx === index
      ? {
          ...t,
          stage: nextStage,
          received: nextReceived,
          total: nextTotal,
          percent: nextPercent,
          speedBps: nextSpeedBps,
        }
      : t,
  )
  publish()
}

function ensureProgressSubscription(): void {
  const bridge = deps.getApi()
  if (bridge?.onCacheProgress == null) return
  if (progressUnsub != null && subscribedBridge === bridge) return
  progressUnsub?.()
  progressUnsub = bridge.onCacheProgress(handleCacheProgress)
  subscribedBridge = bridge
}

function updateTask(
  songId: string,
  updater: (task: DownloadManagerTask) => DownloadManagerTask,
): boolean {
  let changed = false
  tasks = tasks.map((task) => {
    if (task.id !== songId) return task
    changed = true
    return updater(task)
  })
  if (changed) publish()
  return changed
}

function pumpQueue(): void {
  while (runningRuns.size < MAX_CONCURRENCY) {
    const next = tasks.find((t) => t.stage === 'queued')
    if (next == null) break
    void startTask(next)
  }
}

async function startTask(task: DownloadManagerTask): Promise<void> {
  const token = ++runSeq
  runningRuns.set(task.id, token)

  speedSamples.delete(task.id)
  updateTask(task.id, (t) => ({
    ...t,
    stage: 'resolving',
    received: 0,
    total: null,
    percent: 0,
    speedBps: 0,
    error: null,
  }))

  const isStale = (): boolean =>
    cancelledRuns.has(token) || runningRuns.get(task.id) !== token

  try {
    const bridge = deps.getApi()
    if (bridge?.cacheDownload == null) {
      throw new Error('离线缓存不可用：当前环境没有 imusicAPI')
    }

    const playUrl = await deps.resolveDownloadUrl(task.song, task.quality)
    if (isStale()) return

    speedSamples.delete(task.id)
    updateTask(task.id, (t) => ({
      ...t,
      stage: 'downloading',
      received: 0,
      total: null,
      percent: 0,
      speedBps: 0,
    }))

    await bridge.cacheDownload(
      {
        id: task.id,
        title: task.song.title,
        artist: task.song.artist,
        source: task.song.source,
        coverUrl: task.song.coverUrl || playUrl.coverUrl || undefined,
        quality: task.quality,
      },
      playUrl.url,
      chainDownloadHeaders(task.song, playUrl.headers),
    )

    if (isStale()) return

    speedSamples.delete(task.id)
    tasks = tasks.filter((t) => t.id !== task.id)
    publish()
    deps.notify(`已下载：${task.song.title}`)
    void refreshCompletedDownloads()
  } catch (error) {
    if (isStale()) return
    speedSamples.delete(task.id)
    updateTask(task.id, (t) => ({
      ...t,
      stage: 'failed',
      speedBps: 0,
      error: errorMessage(error),
    }))
  } finally {
    cancelledRuns.delete(token)
    if (runningRuns.get(task.id) === token) {
      runningRuns.delete(task.id)
    }
    pumpQueue()
  }
}

/** 刷新已完成离线缓存列表 */
export async function refreshCompletedDownloads(): Promise<void> {
  ensureProgressSubscription()
  const bridge = deps.getApi()
  if (bridge?.cacheList == null) {
    if (loadingCompleted) {
      loadingCompleted = false
      publish()
    }
    return
  }

  const seq = ++refreshSeq
  if (!loadingCompleted) {
    loadingCompleted = true
    publish()
  }

  try {
    const list = await bridge.cacheList()
    if (seq !== refreshSeq) return
    completed = Array.isArray(list) ? list : []
    loadingCompleted = false
    publish()
  } catch {
    if (seq !== refreshSeq) return
    loadingCompleted = false
    publish()
  }
}

/**
 * 单曲加入下载队列：
 * - 已在队列或执行中（含跨音源同曲）：跳过；
 * - 已下载到本地（含跨音源同曲）：跳过，避免重复下载；
 * - 曾失败或已取消：重置为 queued 并重新调度；
 * - 未显式指定 quality 时实时读取设置中的 downloadQuality。
 */
export function enqueueDownloadSong(
  song: Song,
  quality?: DownloadQuality,
): EnqueueDownloadStatus {
  ensureProgressSubscription()
  const id = songKey(song)
  if (id === '') return 'invalid'

  if (findActiveDownloadMatch(song) != null) return 'already_downloading'
  const resolvedQuality = normalizeDownloadQuality(quality ?? deps.getDefaultQuality())
  const existingDownloaded = findDownloadedMatch(song)
  if (
    existingDownloaded != null &&
    (quality == null ||
      existingDownloaded.quality == null ||
      existingDownloaded.quality === resolvedQuality)
  ) {
    return 'already_downloaded'
  }
  const nextTask: DownloadManagerTask = {
    id,
    song,
    quality: resolvedQuality,
    stage: 'queued',
    received: 0,
    total: null,
    percent: 0,
    speedBps: 0,
    error: null,
    createdAt: deps.now(),
  }

  tasks = [...tasks.filter((t) => t.id !== id), nextTask]
  publish()
  pumpQueue()
  return 'queued'
}

/**
 * 批量加入下载队列：跳过空 id、已在队列中的活跃任务以及已完成曲目（均支持跨音源同曲去重）；
 * 失败/取消任务会被重置入队。返回实际新增/重试入队的条数。
 */
export function enqueueDownloadBatch(
  songs: readonly Song[],
  quality?: DownloadQuality,
): number {
  ensureProgressSubscription()
  const resolvedQuality = normalizeDownloadQuality(quality ?? deps.getDefaultQuality())

  let addedCount = 0
  let nextTasks = [...tasks]
  let tick = deps.now()

  for (const song of songs) {
    const id = songKey(song)
    if (id === '') continue
    if (findDownloadedMatch(song) != null) continue

    const activeDuplicate = nextTasks.find(
      (t) => isActiveStage(t.stage) && (t.id === id || sameTrackIdentity(t.song, song)),
    )
    if (activeDuplicate != null) continue

    nextTasks = [
      ...nextTasks.filter((t) => t.id !== id),
      {
        id,
        song,
        quality: resolvedQuality,
        stage: 'queued',
        received: 0,
        total: null,
        percent: 0,
        speedBps: 0,
        error: null,
        createdAt: tick,
      },
    ]
    addedCount += 1
    tick += 1
  }

  if (addedCount > 0) {
    tasks = nextTasks
    publish()
    pumpQueue()
  }
  return addedCount
}

/**
 * 取消或移除单个下载任务：
 * - queued / failed / cancelled：直接从任务列表移除；
 * - resolving / downloading / verifying：标记中止、通知主进程取消并释放并发槽。
 */
export function cancelDownloadTask(songId: string): void {
  const target = tasks.find((t) => t.id === songId)
  if (target == null) return

  if (target.stage === 'queued' || target.stage === 'failed' || target.stage === 'cancelled') {
    tasks = tasks.filter((t) => t.id !== songId)
    publish()
    return
  }

  const token = runningRuns.get(songId)
  if (token != null) {
    cancelledRuns.add(token)
    runningRuns.delete(songId)
  }

  speedSamples.delete(songId)
  tasks = tasks.map((t) =>
    t.id === songId ? { ...t, stage: 'cancelled' as const, speedBps: 0, error: null } : t,
  )
  publish()

  const cancelPromise = deps.getApi()?.cacheCancelDownload?.(songId)
  if (cancelPromise != null) {
    void cancelPromise.catch(() => undefined)
  }
  pumpQueue()
}

/** 重试单条失败/已取消任务 */
export function retryDownloadTask(songId: string): void {
  ensureProgressSubscription()
  const target = tasks.find((t) => t.id === songId)
  if (target == null) return
  if (target.stage !== 'failed' && target.stage !== 'cancelled') return

  speedSamples.delete(songId)
  updateTask(songId, (t) => ({
    ...t,
    stage: 'queued',
    received: 0,
    total: null,
    percent: 0,
    speedBps: 0,
    error: null,
  }))
  pumpQueue()
}

/** 重试全部失败/已取消任务 */
export function retryAllFailedDownloads(): void {
  ensureProgressSubscription()
  let changed = false
  tasks = tasks.map((t) => {
    if (t.stage !== 'failed' && t.stage !== 'cancelled') return t
    changed = true
    speedSamples.delete(t.id)
    return {
      ...t,
      stage: 'queued' as const,
      received: 0,
      total: null,
      percent: 0,
      speedBps: 0,
      error: null,
    }
  })
  if (!changed) return
  publish()
  pumpQueue()
}

/** 清理全部失败/已取消记录 */
export function clearFailedDownloads(): void {
  const next = tasks.filter((t) => t.stage !== 'failed' && t.stage !== 'cancelled')
  if (next.length === tasks.length) return
  tasks = next
  publish()
}

/** 取消全部排队中与执行中的下载任务 */
export function cancelAllActiveDownloads(): void {
  const toCancelIds: string[] = []
  const next: DownloadManagerTask[] = []
  let changed = false

  for (const task of tasks) {
    if (task.stage === 'queued') {
      changed = true
      continue
    }
    if (isRunningStage(task.stage)) {
      changed = true
      const token = runningRuns.get(task.id)
      if (token != null) {
        cancelledRuns.add(token)
        runningRuns.delete(task.id)
      }
      toCancelIds.push(task.id)
      speedSamples.delete(task.id)
      next.push({ ...task, stage: 'cancelled', speedBps: 0, error: null })
      continue
    }
    next.push(task)
  }

  if (!changed) return
  tasks = next
  publish()

  const cancelFn = deps.getApi()?.cacheCancelDownload
  if (cancelFn != null) {
    for (const id of toCancelIds) {
      void cancelFn(id).catch(() => undefined)
    }
  }
}

/** 删除一条已完成缓存并刷新已完成列表 */
export async function removeCompletedDownload(songId: string): Promise<boolean> {
  const bridge = deps.getApi()
  if (bridge?.cacheRemove == null) return false
  const removed = await bridge.cacheRemove(songId)
  await refreshCompletedDownloads()
  return removed
}

/** 清空全部已完成缓存并刷新已完成列表 */
export async function clearAllCompletedDownloads(): Promise<{
  removed: number
  freedBytes: number
} | null> {
  const bridge = deps.getApi()
  if (bridge?.cacheClear == null) return null
  const result = await bridge.cacheClear()
  await refreshCompletedDownloads()
  return result
}

/** 仅供单元测试注入假依赖 */
export function __setDownloadManagerDepsForTests(
  overrides: Partial<DownloadManagerDeps>,
): void {
  progressUnsub?.()
  progressUnsub = null
  subscribedBridge = null
  speedSamples.clear()
  deps = { ...defaultDeps(), ...overrides }
}

/** 仅供单元测试重置全部模块级状态 */
export function __resetDownloadManagerForTests(): void {
  progressUnsub?.()
  progressUnsub = null
  subscribedBridge = null
  speedSamples.clear()
  tasks = []
  completed = []
  loadingCompleted = false
  runningRuns.clear()
  cancelledRuns.clear()
  runSeq = 0
  refreshSeq = 0
  deps = defaultDeps()
  publish()
}
