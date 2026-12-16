/**
 * 本地与下载 —— 紧凑列表优先布局：
 * 1. 单行精简顶栏（标题 + 文件数/空间摘要 + 下载我喜欢 / 清空 / 刷新）；
 * 2. 紧凑工具条（下载目录 + 更改目录/打开目录/恢复默认 + 下载音质一键切换）；
 * 3. 主体双子视图（已完成本地文件 / 正在下载队列），让曲目列表在首屏立即可见。
 */

import { useCallback, useEffect, useState } from 'react'
import {
  Download,
  FolderCog,
  FolderOpen,
  Play,
  RefreshCw,
  RotateCcw,
  Shuffle,
  Trash2,
  X,
} from 'lucide-react'
import { Cover } from '../components/Cover'
import { usePlayer } from '../contexts/PlayerContext'
import { useLibrary, useSettings } from '../state/hooks'
import { formatBytes } from '../state/format'
import { formatUserError } from '../state/errorMessage'
import { formatCacheDirectorySwitchMessage } from '../state/offlineCache'
import { showNotice } from '../state/notice'
import { songCover } from '../state/songUtils'
import {
  cancelAllActiveDownloads,
  cancelDownloadTask,
  clearAllCompletedDownloads,
  clearFailedDownloads,
  downloadQualityShortLabel,
  downloadStageLabel,
  enqueueDownloadBatch,
  refreshCompletedDownloads,
  removeCompletedDownload,
  retryAllFailedDownloads,
  retryDownloadTask,
  useDownloadManager,
  type DownloadManagerTask,
} from '../state/downloadManager'
import type { DownloadQuality } from '../services/models'
import type { RawSong } from '../services/musicProvider'

type DownloadSubTab = 'completed' | 'queue'

const QUALITY_OPTIONS: ReadonlyArray<{ id: DownloadQuality; label: string }> = [
  { id: 'lossless', label: '无损 FLAC' },
  { id: 'high', label: '极高 320K' },
  { id: 'standard', label: '标准 128K' },
]

function cachedTrackToRawSong(track: CachedTrack): RawSong {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    source: track.source,
    ...(track.coverUrl != null && track.coverUrl !== '' ? { coverUrl: track.coverUrl } : {}),
  }
}

function formatTaskProgress(task: DownloadManagerTask): {
  percent: number
  statusText: string
} {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(task.percent) ? task.percent : 0))
  const displayPct = Math.round(clamped)

  if (task.stage === 'failed') {
    return {
      percent: clamped,
      statusText: task.error || downloadStageLabel('failed'),
    }
  }
  if (task.stage === 'cancelled') {
    return { percent: clamped, statusText: downloadStageLabel('cancelled') }
  }
  if (task.stage === 'queued') {
    return { percent: 0, statusText: `${downloadStageLabel('queued')} · 0%` }
  }
  if (task.stage === 'resolving') {
    return { percent: 0, statusText: `${downloadStageLabel('resolving')} 0%` }
  }
  if (task.stage === 'verifying') {
    return { percent: 100, statusText: `${downloadStageLabel('verifying')} 100%` }
  }

  const hasTotal = task.total != null && task.total > 0
  const speedPart = task.speedBps > 0 ? ` · ${formatBytes(task.speedBps)}/s` : ''

  if (hasTotal) {
    return {
      percent: clamped,
      statusText: `${formatBytes(task.received)} / ${formatBytes(task.total ?? 0)}${speedPart} · ${displayPct}%`,
    }
  }
  if (task.received > 0) {
    return {
      percent: clamped,
      statusText: `已下载 ${formatBytes(task.received)}${speedPart}`,
    }
  }
  return { percent: 0, statusText: '连接中… 0%' }
}

export function DownloadsView() {
  const library = useLibrary()
  const settings = useSettings()
  const player = usePlayer()
  const downloads = useDownloadManager()
  const liked = library.likedSongs

  const [subTab, setSubTab] = useState<DownloadSubTab>(() =>
    downloads.tasks.length > 0 ? 'queue' : 'completed',
  )
  const [stats, setStats] = useState<{
    fileCount: number
    totalBytes: number
    directory: string
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [pickingDir, setPickingDir] = useState(false)

  const settingsSnapshot = settings.getSnapshot()
  const downloadQuality: DownloadQuality = settingsSnapshot.downloadQuality
  const hasCustomDirectory = settingsSnapshot.cacheDirectory.trim() !== ''

  const refreshStats = useCallback(async () => {
    const api = window.imusicAPI
    if (api == null) return
    try {
      const nextStats = await api.cacheStats()
      setStats(nextStats)
    } catch (e) {
      showNotice(`读取下载目录信息失败：${formatUserError(e, '请稍后重试')}`)
    }
  }, [])

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshCompletedDownloads(), refreshStats()])
  }, [refreshStats])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  // 当已完成曲目列表变化（后台任务完成或单条删除）时，保持顶部统计同步
  useEffect(() => {
    void refreshStats()
  }, [downloads.completed.length, downloads.totalCompletedBytes, refreshStats])

  const applyDirectory = useCallback(
    async (nextDir: string) => {
      if (downloads.activeCount > 0) {
        showNotice('存在进行中的下载任务，请等待完成或取消后再切换下载目录')
        return
      }
      const trimmed = nextDir.trim()
      try {
        const api = window.imusicAPI
        if (api?.cacheSwitchDirectory != null) {
          const result = await api.cacheSwitchDirectory(trimmed === '' ? null : trimmed)
          settings.setCacheDirectory(trimmed)
          await refreshAll()
          showNotice(formatCacheDirectorySwitchMessage(result))
        } else {
          const effective = await api?.cacheSetDirectory(trimmed === '' ? null : trimmed)
          settings.setCacheDirectory(trimmed)
          await refreshAll()
          showNotice(
            effective != null && effective !== ''
              ? `下载目录已切换至 ${effective}`
              : '下载目录已更新',
          )
        }
      } catch (e) {
        showNotice(`切换下载目录失败：${formatUserError(e, '请稍后重试')}`)
      }
    },
    [downloads.activeCount, refreshAll, settings],
  )

  const handleChangeDirectory = async () => {
    if (pickingDir) return
    setPickingDir(true)
    try {
      const picked = await window.imusicAPI?.cachePickDirectory?.()
      if (picked != null && picked.trim() !== '') {
        await applyDirectory(picked)
      }
    } catch (e) {
      showNotice(`选择下载目录失败：${formatUserError(e, '请稍后重试')}`)
    } finally {
      setPickingDir(false)
    }
  }

  const handleResetDirectory = async () => {
    if (pickingDir) return
    setPickingDir(true)
    try {
      await applyDirectory('')
    } finally {
      setPickingDir(false)
    }
  }

  const handleDownloadLiked = () => {
    if (liked.length === 0) return
    const added = enqueueDownloadBatch(liked)
    setSubTab('queue')
    showNotice(
      added > 0
        ? `已将 ${added} 首歌曲加入下载队列`
        : '我喜欢的音乐已全部在本地或下载队列中',
    )
  }

  const handleOpenDirectory = async () => {
    try {
      const ok = await window.imusicAPI?.cacheOpenDirectory?.()
      if (ok === false) {
        showNotice('打开下载目录失败')
      }
    } catch (e) {
      showNotice(`打开下载目录失败：${formatUserError(e, '请稍后重试')}`)
    }
  }

  const handleClearCompleted = async () => {
    if (busy || downloads.completed.length === 0) return
    if (downloads.activeCount > 0) {
      showNotice('存在进行中的下载任务，请等待完成或取消后再清空')
      return
    }
    if (!window.confirm(`清空全部 ${downloads.completed.length} 个本地下载文件？此操作不可恢复。`)) {
      return
    }
    setBusy(true)
    try {
      const result = await clearAllCompletedDownloads()
      if (result != null) {
        showNotice(`已清理 ${result.removed} 个文件，释放 ${formatBytes(result.freedBytes)}`)
      }
      await refreshStats()
    } catch (e) {
      showNotice(`清理失败：${formatUserError(e, '请稍后重试')}`)
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveTrack = async (track: CachedTrack) => {
    if (busy) return
    setBusy(true)
    try {
      const removed = await removeCompletedDownload(track.id)
      await refreshStats()
      showNotice(
        removed ? `已删除《${track.title}》的本地文件` : '未找到本地文件或已被删除',
      )
    } catch (e) {
      showNotice(`删除失败：${formatUserError(e, '请稍后重试')}`)
    } finally {
      setBusy(false)
    }
  }

  const handleRevealTrack = async (id: string) => {
    try {
      const ok = await window.imusicAPI?.cacheRevealItem?.(id)
      if (ok === false) {
        showNotice('未找到对应的本地文件')
      }
    } catch (e) {
      showNotice(`打开文件位置失败：${formatUserError(e, '请稍后重试')}`)
    }
  }

  const playCompletedAt = (index: number) => {
    if (downloads.completed.length === 0) return
    const queue = downloads.completed.map(cachedTrackToRawSong)
    const target = queue[index >= 0 && index < queue.length ? index : 0]
    if (target != null) {
      player.playSong(target, queue)
    }
  }

  const playCompletedShuffled = () => {
    if (downloads.completed.length === 0) return
    const queue = downloads.completed.map(cachedTrackToRawSong)
    for (let i = queue.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1))
      const tmp = queue[i]
      queue[i] = queue[j]
      queue[j] = tmp
    }
    player.playSong(queue[0], queue)
  }

  const currentPlayingId = player.currentSong?.['id']?.toString() ?? null
  const retryableCount = downloads.tasks.filter(
    (t) => t.stage === 'failed' || t.stage === 'cancelled',
  ).length
  const displayedFileCount = stats != null ? stats.fileCount : downloads.completed.length
  const displayedTotalBytes =
    stats != null ? stats.totalBytes : downloads.totalCompletedBytes

  return (
    <div data-testid="downloads-view" className="space-y-4">
      {/* 1. 单行精简顶栏 */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-baseline gap-3">
          <h1 className="text-[26px] font-bold leading-tight tracking-tight text-primary">
            本地与下载
          </h1>
          <span className="truncate text-[12.5px] tabular-nums text-secondary">
            <span data-testid="offline-file-count">{displayedFileCount}</span> 首本地文件 ·{' '}
            <span data-testid="offline-total-bytes">{formatBytes(displayedTotalBytes)}</span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="offline-cache-liked"
            disabled={liked.length === 0}
            onClick={handleDownloadLiked}
            className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
          >
            <Download size={13.5} strokeWidth={1.9} />
            {liked.length === 0 ? '我喜欢的音乐为空' : '下载我喜欢的音乐'}
          </button>
          <button
            type="button"
            disabled={busy || downloads.completed.length === 0 || downloads.activeCount > 0}
            title={
              downloads.activeCount > 0
                ? '存在进行中的下载任务，请等待完成或取消后再清空'
                : undefined
            }
            onClick={() => void handleClearCompleted()}
            className="flex items-center gap-1.5 rounded-full bg-fill px-3 py-1.5 text-[12.5px] text-secondary transition-colors hover:bg-hover hover:text-accent disabled:opacity-40"
          >
            <Trash2 size={13} strokeWidth={1.75} />
            清空
          </button>
          <button
            type="button"
            title="刷新本地文件与目录信息"
            onClick={() => void refreshAll()}
            className="flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[12.5px] text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        </div>
      </div>

      {/* 2. 紧凑工具条：下载目录（可更改/打开）+ 默认下载音质切换 */}
      <div
        data-testid="library-offline"
        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-subtle bg-card/70 px-3.5 py-2.5"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FolderOpen size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
          <span className="shrink-0 text-[12px] font-medium text-secondary">下载目录</span>
          <span
            data-testid="downloads-dir-path"
            className="min-w-0 flex-1 truncate text-[12px] text-primary"
            title={stats?.directory ?? ''}
          >
            {stats?.directory ?? '读取中…'}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="downloads-change-dir"
              disabled={pickingDir}
              onClick={() => void handleChangeDirectory()}
              className="flex items-center gap-1 rounded-md bg-fill px-2.5 py-1 text-[11.5px] font-medium text-primary transition-colors hover:bg-hover disabled:opacity-50"
            >
              <FolderCog size={12} strokeWidth={1.85} className="text-accent" />
              更改目录
            </button>
            <button
              type="button"
              data-testid="downloads-open-dir"
              onClick={() => void handleOpenDirectory()}
              className="rounded-md px-2 py-1 text-[11.5px] text-secondary transition-colors hover:bg-hover hover:text-primary"
            >
              打开
            </button>
            {hasCustomDirectory && (
              <button
                type="button"
                data-testid="downloads-reset-dir"
                disabled={pickingDir}
                onClick={() => void handleResetDirectory()}
                className="rounded-md px-2 py-1 text-[11.5px] text-secondary transition-colors hover:bg-hover hover:text-primary disabled:opacity-50"
              >
                恢复默认
              </button>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[12px] text-secondary">下载音质</span>
          <div className="inline-flex items-center rounded-full bg-fill p-0.5">
            {QUALITY_OPTIONS.map((opt) => {
              const active = downloadQuality === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`downloads-quality-${opt.id}`}
                  onClick={() => settings.setDownloadQuality(opt.id)}
                  className={`rounded-full px-2.5 py-1 text-[11.5px] transition-colors ${
                    active
                      ? 'bg-card font-medium text-primary shadow-sm'
                      : 'text-secondary hover:text-primary'
                  }`}
                >
                  {opt.label}
                </button>
              )
            })}
          </div>
        </div>
      </div>

      {/* 3. 主体区域：已完成 / 正在下载（首屏直出） */}
      <div className="rounded-2xl border border-subtle bg-card/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex items-center gap-1 rounded-full bg-fill p-1">
            <button
              type="button"
              data-testid="downloads-subtab-completed"
              onClick={() => setSubTab('completed')}
              className={`rounded-full px-4 py-1.5 text-[13px] transition-colors ${
                subTab === 'completed'
                  ? 'bg-card font-medium text-primary shadow-sm'
                  : 'text-secondary hover:text-primary'
              }`}
            >
              已完成 ({downloads.completed.length})
            </button>
            <button
              type="button"
              data-testid="downloads-subtab-queue"
              onClick={() => setSubTab('queue')}
              className={`flex items-center gap-1.5 rounded-full px-4 py-1.5 text-[13px] transition-colors ${
                subTab === 'queue'
                  ? 'bg-card font-medium text-primary shadow-sm'
                  : 'text-secondary hover:text-primary'
              }`}
            >
              <span>正在下载 ({downloads.tasks.length})</span>
              {downloads.activeCount > 0 && (
                <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden="true" />
              )}
            </button>
          </div>

          {subTab === 'completed' && downloads.completed.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="downloads-play-all"
                onClick={() => playCompletedAt(0)}
                className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-white transition-colors hover:bg-accent-hover"
              >
                <Play size={13} strokeWidth={2} fill="currentColor" />
                播放全部
              </button>
              <button
                type="button"
                onClick={playCompletedShuffled}
                className="flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12.5px] font-medium text-accent transition-colors hover:bg-hover"
              >
                <Shuffle size={13} strokeWidth={2} />
                随机播放
              </button>
            </div>
          )}

          {subTab === 'queue' && (retryableCount >= 2 || downloads.activeCount >= 2) && (
            <div className="flex flex-wrap items-center gap-2">
              {retryableCount >= 2 && (
                <>
                  <button
                    type="button"
                    data-testid="downloads-retry-all"
                    onClick={() => retryAllFailedDownloads()}
                    className="flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover"
                  >
                    <RotateCcw size={13} strokeWidth={1.85} />
                    全部重试
                  </button>
                  <button
                    type="button"
                    data-testid="downloads-clear-failed"
                    onClick={() => clearFailedDownloads()}
                    className="flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12.5px] text-secondary transition-colors hover:bg-hover hover:text-accent"
                  >
                    <Trash2 size={13} strokeWidth={1.85} />
                    清空失败
                  </button>
                </>
              )}
              {downloads.activeCount >= 2 && (
                <button
                  type="button"
                  data-testid="downloads-cancel-all"
                  onClick={() => cancelAllActiveDownloads()}
                  className="flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12.5px] text-secondary transition-colors hover:bg-hover hover:text-accent"
                >
                  <X size={13} strokeWidth={2} />
                  取消全部
                </button>
              )}
            </div>
          )}
        </div>

        {/* 已完成列表 */}
        {subTab === 'completed' && (
          <div className="mt-4">
            {downloads.completed.length === 0 ? (
              <div className="py-12 text-center text-[13px] text-secondary">
                {downloads.loadingCompleted ? '正在读取本地文件…' : '还没有下载任何歌曲'}
              </div>
            ) : (
              <div data-testid="offline-song-list" className="divide-y divide-subtle">
                {downloads.completed.map((track, index) => {
                  const isCurrent = currentPlayingId != null && currentPlayingId === track.id
                  const formatLabel = (track.format || track.source || '').toUpperCase()
                  const isFlac = formatLabel === 'FLAC'
                  return (
                    <div
                      key={track.id}
                      data-testid="offline-song-row"
                      onClick={() => playCompletedAt(index)}
                      className={`group -mx-2.5 flex cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2 transition-colors hover:bg-hover ${
                        isCurrent ? 'bg-accent/[0.06]' : ''
                      }`}
                    >
                      <div className="relative shrink-0">
                        <Cover
                          src={track.coverUrl ?? ''}
                          size={40}
                          radius="rounded-lg"
                          iconSize={15}
                          seed={track.id || track.title}
                        />
                        <button
                          type="button"
                          aria-label={`播放 ${track.title}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            playCompletedAt(index)
                          }}
                          className="absolute inset-0 flex items-center justify-center rounded-lg bg-primary/45 text-white opacity-0 transition-opacity group-hover:opacity-100"
                        >
                          <Play size={14} strokeWidth={2} fill="currentColor" />
                        </button>
                      </div>

                      <div className="min-w-0 flex-1">
                        <div
                          className={`truncate text-[13.5px] font-medium ${
                            isCurrent ? 'text-accent' : 'text-primary'
                          }`}
                          title={track.fileName || track.title}
                        >
                          {track.title || track.fileName || track.id}
                        </div>
                        <div className="truncate text-[12px] text-secondary" title={track.artist}>
                          {track.artist || '未知歌手'}
                        </div>
                      </div>

                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-semibold uppercase tracking-wide ${
                          isFlac ? 'bg-accent/10 text-accent' : 'bg-fill text-secondary'
                        }`}
                      >
                        {formatLabel}
                      </span>

                      <span className="w-[74px] shrink-0 text-right text-[12px] tabular-nums text-secondary">
                        {formatBytes(track.bytes)}
                      </span>

                      <span className="hidden w-[90px] shrink-0 text-right text-[12px] text-secondary sm:block">
                        {new Date(track.cachedAt).toLocaleDateString()}
                      </span>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          title="在文件夹中显示"
                          aria-label="在文件夹中显示"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleRevealTrack(track.id)
                          }}
                          className="flex items-center gap-1 rounded-full bg-fill px-2.5 py-1 text-[12px] text-secondary transition-colors hover:bg-hover hover:text-primary"
                        >
                          <FolderOpen size={12} strokeWidth={1.85} />
                          <span className="hidden md:inline">定位</span>
                        </button>
                        <button
                          type="button"
                          data-testid="offline-song-remove"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleRemoveTrack(track)
                          }}
                          className="flex items-center gap-1 rounded-full bg-fill px-2.5 py-1 text-[12px] text-secondary transition-colors hover:bg-hover hover:text-accent disabled:opacity-40"
                        >
                          <Trash2 size={12} strokeWidth={1.75} />
                          删除
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* 正在下载队列 */}
        {subTab === 'queue' && (
          <div className="mt-4">
            {downloads.tasks.length === 0 ? (
              <div className="py-12 text-center text-[13px] text-secondary">
                当前没有正在下载的任务
              </div>
            ) : (
              <div className="divide-y divide-subtle">
                {downloads.tasks.map((task) => {
                  const retryable = task.stage === 'failed' || task.stage === 'cancelled'
                  const { percent, statusText } = formatTaskProgress(task)

                  return (
                    <div
                      key={task.id}
                      data-testid="downloads-queue-row"
                      className="flex items-center gap-3.5 py-3"
                    >
                      <Cover
                        src={songCover(task.song)}
                        size={40}
                        radius="rounded-lg"
                        iconSize={15}
                        seed={task.song.title || task.id}
                      />

                      <div className="min-w-0 flex-1 space-y-2">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="truncate text-[13.5px] font-medium text-primary"
                              title={task.song.title}
                            >
                              {task.song.title}
                            </span>
                            <span className="shrink-0 rounded-full bg-fill px-2 py-0.5 text-[10px] font-semibold tracking-wide text-secondary">
                              {downloadQualityShortLabel(task.quality)}
                            </span>
                            <span className="hidden truncate text-[12px] text-secondary sm:inline">
                              {task.song.artist}
                            </span>
                          </div>
                          <span
                            className={`max-w-[280px] shrink-0 truncate text-right text-[11.5px] tabular-nums ${
                              task.stage === 'failed' ? 'text-accent' : 'text-secondary'
                            }`}
                            title={statusText}
                          >
                            {statusText}
                          </span>
                        </div>

                        <div
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(percent)}
                          className="h-1.5 w-full overflow-hidden rounded-full bg-fill"
                        >
                          <div
                            style={{ width: `${percent}%` }}
                            className={`h-full rounded-full transition-[width] duration-150 ease-out ${
                              retryable ? 'bg-secondary/40' : 'bg-accent'
                            }`}
                          />
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {retryable && (
                          <button
                            type="button"
                            title="重试"
                            aria-label={`重试 ${task.song.title}`}
                            onClick={() => retryDownloadTask(task.id)}
                            className="flex h-7 items-center gap-1 rounded-full bg-fill px-2.5 text-[12px] text-primary transition-colors hover:bg-hover hover:text-accent"
                          >
                            <RotateCcw size={12} strokeWidth={1.85} />
                            重试
                          </button>
                        )}
                        <button
                          type="button"
                          title={retryable ? '移除任务' : '取消下载'}
                          aria-label={retryable ? `移除 ${task.song.title}` : `取消 ${task.song.title}`}
                          onClick={() => cancelDownloadTask(task.id)}
                          className="flex h-7 w-7 items-center justify-center rounded-full bg-fill/80 text-secondary transition-colors hover:bg-hover hover:text-accent"
                        >
                          <X size={13.5} strokeWidth={2} />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
