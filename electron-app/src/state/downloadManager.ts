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
import { getServices } from '../services/runtime'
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
  error: string | null
  createdAt: number
}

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

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim()
  const raw = String(error ?? '').trim()
  return raw.length > 0 ? raw : '下载失败'
}

function handleCacheProgress(progress: CacheDownloadProgress): void {
  const index = tasks.findIndex((t) => t.id === progress.id)
  if (index < 0) return
  const current = tasks[index]
  if (!isRunningStage(current.stage)) return

  const nextStage: DownloadTaskStage =
    progress.stage === 'verifying' ? 'verifying' : 'downloading'
  const nextReceived =
    Number.isFinite(progress.received) && progress.received > 0 ? progress.received : 0
  const nextTotal =
    progress.total != null && Number.isFinite(progress.total) && progress.total > 0
      ? progress.total
      : null

  if (
    current.stage === nextStage &&
    current.received === nextReceived &&
    current.total === nextTotal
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
        }
      : t,
  )
  publish()
}

function ensureProgressSubscription(): void {
  if (progressUnsub != null) return
  const bridge = deps.getApi()
  if (bridge?.onCacheProgress == null) return
  progressUnsub = bridge.onCacheProgress(handleCacheProgress)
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

  updateTask(task.id, (t) => ({
    ...t,
    stage: 'resolving',
    received: 0,
    total: null,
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

    updateTask(task.id, (t) => ({
      ...t,
      stage: 'downloading',
      received: 0,
      total: null,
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

    tasks = tasks.filter((t) => t.id !== task.id)
    publish()
    deps.notify(`已下载：${task.song.title}`)
    void refreshCompletedDownloads()
  } catch (error) {
    if (isStale()) return
    updateTask(task.id, (t) => ({
      ...t,
      stage: 'failed',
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
 * - 已在队列或执行中：跳过；
 * - 曾失败或已取消：重置为 queued 并重新调度；
 * - 未显式指定 quality 时实时读取设置中的 downloadQuality。
 */
export function enqueueDownloadSong(song: Song, quality?: DownloadQuality): void {
  ensureProgressSubscription()
  const id = songKey(song)
  if (id === '') return

  const existing = tasks.find((t) => t.id === id)
  if (existing != null && isActiveStage(existing.stage)) return

  const resolvedQuality = normalizeDownloadQuality(quality ?? deps.getDefaultQuality())
  const nextTask: DownloadManagerTask = {
    id,
    song,
    quality: resolvedQuality,
    stage: 'queued',
    received: 0,
    total: null,
    error: null,
    createdAt: deps.now(),
  }

  tasks = [...tasks.filter((t) => t.id !== id), nextTask]
  publish()
  pumpQueue()
}

/**
 * 批量加入下载队列：跳过空 id、已在队列中的活跃任务以及已完成曲目；
 * 失败/取消任务会被重置入队。返回实际新增/重试入队的条数。
 */
export function enqueueDownloadBatch(
  songs: readonly Song[],
  quality?: DownloadQuality,
): number {
  ensureProgressSubscription()
  const resolvedQuality = normalizeDownloadQuality(quality ?? deps.getDefaultQuality())
  const completedIds = new Set(completed.map((item) => item.id))

  let addedCount = 0
  let nextTasks = [...tasks]
  let tick = deps.now()

  for (const song of songs) {
    const id = songKey(song)
    if (id === '' || completedIds.has(id)) continue

    const existing = nextTasks.find((t) => t.id === id)
    if (existing != null && isActiveStage(existing.stage)) continue

    nextTasks = [
      ...nextTasks.filter((t) => t.id !== id),
      {
        id,
        song,
        quality: resolvedQuality,
        stage: 'queued',
        received: 0,
        total: null,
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

  tasks = tasks.map((t) =>
    t.id === songId ? { ...t, stage: 'cancelled' as const, error: null } : t,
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

  updateTask(songId, (t) => ({
    ...t,
    stage: 'queued',
    received: 0,
    total: null,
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
    return {
      ...t,
      stage: 'queued' as const,
      received: 0,
      total: null,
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
      next.push({ ...task, stage: 'cancelled', error: null })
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
  deps = { ...defaultDeps(), ...overrides }
}

/** 仅供单元测试重置全部模块级状态 */
export function __resetDownloadManagerForTests(): void {
  progressUnsub?.()
  progressUnsub = null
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
