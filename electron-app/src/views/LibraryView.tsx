/**
 * 我的音乐 —— 对应 Flutter DesktopLibraryScreen：
 * 四个标签页（我喜欢的音乐 / 我的歌单 / 播放历史 / 下载管理）。
 */

import { useCallback, useEffect, useState } from 'react'
import {
  Heart,
  ListMusic,
  Clock,
  HardDrive,
  Download,
  FolderOpen,
  Play,
  RefreshCw,
  RotateCcw,
  Shuffle,
  Trash2,
  X,
  ChevronRight,
} from 'lucide-react'
import { SongTable } from '../components/SongTable'
import { AddToPlaylistModal } from '../components/AddToPlaylistModal'
import { Cover } from '../components/Cover'
import { usePlayer } from '../contexts/PlayerContext'
import { useAuth, useLibrary } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { DeskRoute, useRoute } from '../state/route'
import { durationSeconds, formatTotalDuration, playlistCover, songCover } from '../state/songUtils'
import { formatBytes } from '../state/format'
import { showNotice } from '../state/notice'
import {
  cancelAllActiveDownloads,
  cancelDownloadTask,
  clearAllCompletedDownloads,
  clearFailedDownloads,
  downloadQualityShortLabel,
  downloadStageLabel,
  enqueueDownloadBatch,
  isRunningStage,
  refreshCompletedDownloads,
  removeCompletedDownload,
  retryAllFailedDownloads,
  retryDownloadTask,
  useDownloadManager,
} from '../state/downloadManager'
import type { RawSong } from '../services/musicProvider'
import type { Song } from '../services/models'

type TabId = 'liked' | 'playlists' | 'history' | 'offline'
type DownloadSubTab = 'completed' | 'queue'

const TABS: { id: TabId; label: string; icon: React.ReactNode }[] = [
  { id: 'liked', label: '我喜欢的音乐', icon: <Heart size={14} strokeWidth={1.75} /> },
  { id: 'playlists', label: '我的歌单', icon: <ListMusic size={14} strokeWidth={1.75} /> },
  { id: 'history', label: '播放历史', icon: <Clock size={14} strokeWidth={1.75} /> },
  { id: 'offline', label: '下载管理', icon: <Download size={14} strokeWidth={1.75} /> },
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

/** 下载管理中心面板：已完成本地文件 + 全局并发下载队列 */
function OfflinePanel() {
  const library = useLibrary()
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

  const refreshStats = useCallback(async () => {
    const api = window.imusicAPI
    if (api == null) return
    try {
      const nextStats = await api.cacheStats()
      setStats(nextStats)
    } catch (e) {
      showNotice(`读取下载目录信息失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [])

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshCompletedDownloads(), refreshStats()])
  }, [refreshStats])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  // 当已完成曲目列表变化（后台任务完成或单条删除）时，保持顶部统计卡片同步
  useEffect(() => {
    void refreshStats()
  }, [downloads.completed.length, downloads.totalCompletedBytes, refreshStats])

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
      showNotice(`打开下载目录失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const handleClearCompleted = async () => {
    if (busy || downloads.completed.length === 0) return
    setBusy(true)
    try {
      const result = await clearAllCompletedDownloads()
      if (result != null) {
        showNotice(`已清理 ${result.removed} 个文件，释放 ${formatBytes(result.freedBytes)}`)
      }
      await refreshStats()
    } catch (e) {
      showNotice(`清理失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }

  const handleRemoveTrack = async (track: CachedTrack) => {
    if (busy) return
    setBusy(true)
    try {
      await removeCompletedDownload(track.id)
      await refreshStats()
      showNotice(`已删除《${track.title}》的本地文件`)
    } catch (e) {
      showNotice(`删除失败：${e instanceof Error ? e.message : String(e)}`)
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
      showNotice(`打开文件位置失败：${e instanceof Error ? e.message : String(e)}`)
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
    <div data-testid="library-offline" className="space-y-5">
      {/* 顶部概览卡片 */}
      <div className="rounded-2xl border border-subtle bg-card/70 p-7">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-[22px] font-semibold tracking-tight text-primary">下载管理</h2>
            <p className="mt-1.5 text-[13px] text-secondary">
              已下载的歌曲保存在本地，播放时优先使用本地文件，断网也能畅听。
            </p>
          </div>
          <HardDrive size={34} strokeWidth={1.25} className="shrink-0 text-accent" />
        </div>

        <div className="mt-6 grid grid-cols-2 gap-4">
          <div className="rounded-xl bg-fill/70 px-4 py-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-secondary">
              本地文件
            </div>
            <div
              data-testid="offline-file-count"
              className="mt-1 text-[22px] font-semibold tabular-nums text-primary"
            >
              {displayedFileCount}
            </div>
          </div>
          <div className="rounded-xl bg-fill/70 px-4 py-3">
            <div className="text-[11px] font-semibold uppercase tracking-wider text-secondary">
              占用空间
            </div>
            <div
              data-testid="offline-total-bytes"
              className="mt-1 text-[22px] font-semibold tabular-nums text-primary"
            >
              {formatBytes(displayedTotalBytes)}
            </div>
          </div>
        </div>

        <div className="mt-4 truncate text-[12px] text-secondary" title={stats?.directory ?? ''}>
          下载目录：{stats?.directory ?? '读取中…'}
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            data-testid="offline-cache-liked"
            disabled={liked.length === 0}
            onClick={handleDownloadLiked}
            className="flex items-center gap-2 rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
          >
            <Download size={14} strokeWidth={1.75} />
            {liked.length === 0 ? '我喜欢的音乐为空' : '下载我喜欢的音乐'}
          </button>
          <button
            type="button"
            data-testid="downloads-open-dir"
            onClick={() => void handleOpenDirectory()}
            className="flex items-center gap-2 rounded-full bg-fill px-4 py-2 text-[13px] text-primary transition-colors hover:bg-hover"
          >
            <FolderOpen size={14} strokeWidth={1.75} className="text-secondary" />
            打开目录
          </button>
          <button
            type="button"
            disabled={busy || downloads.completed.length === 0}
            onClick={() => void handleClearCompleted()}
            className="flex items-center gap-2 rounded-full bg-fill px-4 py-2 text-[13px] text-secondary transition-colors hover:bg-hover hover:text-accent disabled:opacity-40"
          >
            <Trash2 size={14} strokeWidth={1.75} />
            清空本地文件
          </button>
          <button
            type="button"
            onClick={() => void refreshAll()}
            className="flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[13px] text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            刷新
          </button>
        </div>
      </div>

      {/* 双子视图切换分段胶囊 + 内容卡片 */}
      <div className="rounded-2xl border border-subtle bg-card/70 p-7">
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

          {/* 子视图右侧工具条 */}
          {subTab === 'completed' && downloads.completed.length > 0 && (
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-[12.5px] text-secondary tabular-nums">
                共 {downloads.completed.length} 首 · {formatBytes(downloads.totalCompletedBytes)}
              </span>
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

          {subTab === 'queue' && (retryableCount > 0 || downloads.activeCount > 0) && (
            <div className="flex flex-wrap items-center gap-2">
              {retryableCount > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => retryAllFailedDownloads()}
                    className="flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover"
                  >
                    <RotateCcw size={13} strokeWidth={1.85} />
                    全部重试
                  </button>
                  <button
                    type="button"
                    onClick={() => clearFailedDownloads()}
                    className="flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12.5px] text-secondary transition-colors hover:bg-hover hover:text-accent"
                  >
                    <Trash2 size={13} strokeWidth={1.85} />
                    清空失败
                  </button>
                </>
              )}
              {downloads.activeCount > 0 && (
                <button
                  type="button"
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
          <div className="mt-5">
            {downloads.completed.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-secondary">
                {downloads.loadingCompleted ? '正在读取本地文件…' : '还没有下载任何歌曲'}
              </div>
            ) : (
              <div data-testid="offline-song-list" className="divide-y divide-subtle">
                {downloads.completed.map((track, index) => {
                  const isCurrent = currentPlayingId != null && currentPlayingId === track.id
                  const formatLabel = track.format || track.source
                  return (
                    <div
                      key={track.id}
                      data-testid="offline-song-row"
                      onClick={() => playCompletedAt(index)}
                      className={`group flex cursor-pointer items-center gap-3 rounded-xl px-2.5 py-2.5 transition-colors hover:bg-hover ${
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
                          title={track.title}
                        >
                          {track.title}
                        </div>
                        <div className="truncate text-[12px] text-secondary" title={track.artist}>
                          {track.artist}
                        </div>
                      </div>

                      <span className="shrink-0 rounded-full bg-fill px-2 py-0.5 text-[10.5px] font-medium uppercase tracking-wide text-secondary">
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
          <div className="mt-5">
            {downloads.tasks.length === 0 ? (
              <div className="py-10 text-center text-[13px] text-secondary">
                当前没有正在下载的任务
              </div>
            ) : (
              <div className="divide-y divide-subtle">
                {downloads.tasks.map((task) => {
                  const running = isRunningStage(task.stage)
                  const retryable = task.stage === 'failed' || task.stage === 'cancelled'
                  const hasTotal = task.total != null && task.total > 0
                  const percent = hasTotal
                    ? Math.min(100, Math.max(0, Math.round((task.received / (task.total ?? 1)) * 100)))
                    : null

                  let statusText = task.error || downloadStageLabel(task.stage)
                  if (task.error == null && running) {
                    if (hasTotal && percent != null) {
                      statusText = `${downloadStageLabel(task.stage)} · ${formatBytes(task.received)} / ${formatBytes(task.total ?? 0)} (${percent}%)`
                    } else if (task.received > 0) {
                      statusText = `${downloadStageLabel(task.stage)} · ${formatBytes(task.received)}`
                    }
                  }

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

                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex items-center gap-2">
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

                        <div className="flex items-center gap-3">
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-fill">
                            {percent != null ? (
                              <div
                                style={{ width: `${percent}%` }}
                                className={`h-full rounded-full transition-[width] duration-150 ${
                                  retryable ? 'bg-secondary/40' : 'bg-accent'
                                }`}
                              />
                            ) : running ? (
                              <div className="h-full w-2/3 animate-pulse rounded-full bg-accent/65" />
                            ) : null}
                          </div>
                          <span
                            className={`max-w-[260px] shrink-0 truncate text-[11.5px] tabular-nums ${
                              task.stage === 'failed' ? 'text-accent' : 'text-secondary'
                            }`}
                            title={statusText}
                          >
                            {statusText}
                          </span>
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {retryable && (
                          <button
                            type="button"
                            title="重试"
                            aria-label={`重试 ${task.song.title}`}
                            onClick={() => retryDownloadTask(task.id)}
                            className="flex items-center gap-1 rounded-full bg-fill px-2.5 py-1 text-[12px] text-primary transition-colors hover:bg-hover hover:text-accent"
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
                          className="flex items-center gap-1 rounded-full bg-fill px-2.5 py-1 text-[12px] text-secondary transition-colors hover:bg-hover hover:text-accent"
                        >
                          <X size={12} strokeWidth={2} />
                          {retryable ? '移除' : '取消'}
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

export function LibraryView() {
  const player = usePlayer()
  const library = useLibrary()
  const auth = useAuth()
  const route = useRoute()
  const downloads = useDownloadManager()
  const [tab, setTab] = useState<TabId>('liked')
  const [addTarget, setAddTarget] = useState<Song | null>(null)

  const liked = library.likedSongs
  const history = library.history
  const playlists = library.userPlaylists
  const totalSeconds = liked.reduce((sum, s) => sum + durationSeconds(s), 0)

  const playQueue = (songs: Song[], index: number) => {
    if (songs.length === 0) return
    const queue = songs.map((s) => s.extra)
    player.playSong(queue[index >= 0 ? index : 0], queue)
  }

  return (
    <div className="space-y-6" data-testid="library-view">
      {/* 标题 */}
      <div className="flex items-end justify-between">
        <div>
          <div className="text-[11px] font-semibold tracking-wider text-secondary">
            曲库
          </div>
          <h1 className="mt-1 text-[32px] font-bold leading-tight tracking-tight text-primary">
            我的音乐
          </h1>
          <p className="mt-1 text-[13px] text-secondary">
            {liked.length} 首喜欢 · {playlists.length} 个歌单 · {history.length} 条播放记录
            {library.isLoading ? ' · 同步中…' : ''}
          </p>
        </div>
        {tab === 'liked' && (
          <div className="flex gap-3">
            <button
              type="button"
              disabled={liked.length === 0}
              onClick={() => playQueue(liked, 0)}
              className="flex items-center gap-2 rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
            >
              <Play size={14} strokeWidth={2} fill="currentColor" />
              播放全部
            </button>
            <button
              type="button"
              disabled={liked.length === 0}
              onClick={() => playQueue(liked, Math.floor(Math.random() * liked.length))}
              className="flex items-center gap-2 rounded-full bg-fill px-4 py-2 text-[13px] font-medium text-accent transition-colors hover:bg-hover disabled:opacity-40"
            >
              <Shuffle size={14} strokeWidth={2} />
              随机
            </button>
          </div>
        )}
      </div>

      {/* 标签页 */}
      <div className="flex gap-1 border-b border-subtle" role="tablist">
        {TABS.map((t) => {
          const active = tab === t.id
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`library-tab-${t.id}`}
              data-active={active ? 'true' : 'false'}
              onClick={() => setTab(t.id)}
              className={`relative flex items-center gap-2 px-4 py-2.5 text-[13.5px] transition-colors ${
                active ? 'font-medium text-accent' : 'text-secondary hover:text-primary'
              }`}
            >
              {t.icon}
              {t.label}
              {t.id === 'offline' && downloads.activeCount > 0 && (
                <span className="flex h-[17px] min-w-[17px] items-center justify-center rounded-full bg-accent px-1.5 text-[10px] font-semibold tabular-nums leading-none text-white">
                  {downloads.activeCount > 99 ? '99+' : downloads.activeCount}
                </span>
              )}
              {active && (
                <span className="absolute inset-x-2 -bottom-px h-[2px] rounded-full bg-accent" />
              )}
            </button>
          )
        })}
      </div>

      {tab === 'liked' && (
        <div data-testid="library-liked" className="space-y-4">
          <div className="text-[13px] text-secondary">
            {liked.length} 首歌曲
            {totalSeconds > 0 ? ` · ${formatTotalDuration(totalSeconds)}` : ''}
          </div>
          <SongTable
            songs={liked}
            selectionScopeKey="library-liked"
            onPlay={(song) => playQueue(liked, liked.findIndex((s) => s.id === song.id))}
            onAddToPlaylist={(song) => setAddTarget(song)}
            onRemove={(song) => toggleLikeGuarded(auth, library, song)}
            removeLabel="取消喜欢"
            onBatchRemove={(list) =>
              void library.removeSongsFromLiked(new Set(list.map((s) => s.id)))
            }
            batchRemoveLabel="取消喜欢"
            emptyText="还没有喜欢的歌曲 —— 在任意歌曲上点 ♥ 即可收藏"
          />
        </div>
      )}

      {tab === 'playlists' && (
        <div data-testid="library-playlists">
          {playlists.length === 0 ? (
            <div className="py-16 text-center text-[13px] text-secondary">
              还没有歌单 —— 在左侧「创建的歌单」点 + 新建
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-4 xl:grid-cols-3 2xl:grid-cols-4">
              {playlists.map((pl) => {
                const id = pl['id']?.toString() ?? ''
                const name = pl['name']?.toString() ?? pl['title']?.toString() ?? '未命名歌单'
                const cover = playlistCover(pl)
                const songs = Array.isArray(pl['songs']) ? (pl['songs'] as unknown[]).length : 0
                const collected = pl['isCollected'] === true
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => route.go(DeskRoute.PlaylistDetail, { playlistId: id })}
                    className="group flex items-center gap-4 rounded-2xl border border-subtle bg-card/70 p-4 text-left transition-all hover:-translate-y-0.5 hover:shadow-[0_10px_28px_rgba(0,0,0,0.08)]"
                  >
                    <Cover src={cover} size={56} radius="rounded-xl" iconSize={18} seed={id !== '' ? id : name} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[14px] font-semibold text-primary">{name}</div>
                      <div className="mt-1 text-[12px] text-secondary">
                        {collected ? '收藏的' : '创建的'} · {songs} 首
                      </div>
                    </div>
                    <ChevronRight size={18} strokeWidth={1.75} className="shrink-0 text-secondary group-hover:text-secondary" />
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'history' && (
        <div data-testid="library-history" className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-[13px] text-secondary">共 {history.length} 首</div>
            <button
              type="button"
              disabled={history.length === 0}
              onClick={() => void library.clearHistory()}
              className="flex items-center gap-2 rounded-full bg-fill px-4 py-1.5 text-[12.5px] text-secondary transition-colors hover:bg-hover hover:text-accent disabled:opacity-40"
            >
              <Trash2 size={13} strokeWidth={1.75} />
              清空历史
            </button>
          </div>
          <SongTable
            songs={history}
            selectionScopeKey="library-history"
            showAlbum={false}
            onPlay={(song) => playQueue(history, history.findIndex((s) => s.id === song.id))}
            onAddToPlaylist={(song) => setAddTarget(song)}
            emptyText="暂无播放记录"
          />
        </div>
      )}

      {tab === 'offline' && <OfflinePanel />}

      <AddToPlaylistModal song={addTarget} open={addTarget != null} onClose={() => setAddTarget(null)} />
    </div>
  )
}
