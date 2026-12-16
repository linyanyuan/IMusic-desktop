/**
 * 桌面原生感歌曲右键 / 更多菜单 —— Portal 到 document.body，自动根据视口边界 clamp，
 * 支持播放控制、收藏、加入歌单、离线缓存探测与增删、歌曲信息、搜索歌手、复制信息、进入多选及移除。
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  CheckSquare,
  Copy,
  Download,
  FolderOpen,
  Heart,
  Info,
  ListEnd,
  ListPlus,
  ListStart,
  Loader2,
  Play,
  Search,
  Trash2,
} from 'lucide-react'
import type { Song } from '../services/models'
import {
  enqueueDownloadSong,
  findActiveDownloadMatch,
  findDownloadedMatch,
  refreshCompletedDownloads,
  removeCompletedDownload,
  useDownloadManager,
} from '../state/downloadManager'
import { formatUserError } from '../state/errorMessage'
import { showNotice } from '../state/notice'

export interface SongContextMenuProps {
  open: boolean
  x: number
  y: number
  song: Song | null
  liked: boolean
  onClose: () => void
  onPlay?: (song: Song) => void
  onPlayNext?: (song: Song) => void
  onAddToQueue?: (song: Song) => void
  onToggleLike?: (song: Song) => void
  onAddToPlaylist?: (song: Song) => void
  onShowInfo?: (song: Song) => void
  onSearchArtist?: (artist: string) => void
  onEnterMultiSelect?: (song: Song) => void
  onRemove?: (song: Song) => void
  removeLabel?: string
}

const MENU_DEFAULT_WIDTH = 220
const MENU_ESTIMATED_HEIGHT = 360
const VIEWPORT_PADDING = 10

function clampMenuPosition(
  x: number,
  y: number,
  width: number,
  height: number,
): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y }
  const maxLeft = Math.max(VIEWPORT_PADDING, window.innerWidth - width - VIEWPORT_PADDING)
  const maxTop = Math.max(VIEWPORT_PADDING, window.innerHeight - height - VIEWPORT_PADDING)
  return {
    left: Math.min(Math.max(VIEWPORT_PADDING, x), maxLeft),
    top: Math.min(Math.max(VIEWPORT_PADDING, y), maxTop),
  }
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText != null) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 回落到 execCommand
    }
  }
  if (typeof document === 'undefined') return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  textarea.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.body.removeChild(textarea)
  }
}

interface CacheProbeState {
  songId: string
  cached: boolean
  matchedId: string | null
  format: string | null
  busy: boolean
}

export function SongContextMenu({
  open,
  x,
  y,
  song,
  liked,
  onClose,
  onPlay,
  onPlayNext,
  onAddToQueue,
  onToggleLike,
  onAddToPlaylist,
  onShowInfo,
  onSearchArtist,
  onEnterMultiSelect,
  onRemove,
  removeLabel = '从歌单移除',
}: SongContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const canCache = typeof window !== 'undefined' && window.imusicAPI != null
  useDownloadManager()
  const [cacheProbe, setCacheProbe] = useState<CacheProbeState | null>(null)
  const [pos, setPos] = useState(() =>
    clampMenuPosition(x, y, MENU_DEFAULT_WIDTH, MENU_ESTIMATED_HEIGHT),
  )

  // Escape 关闭（用 ref 取最新 onClose，避免父组件内联回调导致反复重绑）
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  // 打开时按 song.id 与跨音源「歌名+歌手」探测离线缓存，带 cancelled + songId 双重守卫防竞态
  useEffect(() => {
    if (!open || song == null || !canCache) {
      setCacheProbe(null)
      return
    }
    const songId = song.id
    const localMatch = findDownloadedMatch(song)
    if (localMatch != null) {
      setCacheProbe({
        songId,
        cached: true,
        matchedId: localMatch.id,
        format: localMatch.format ?? null,
        busy: false,
      })
      return
    }

    let cancelled = false
    setCacheProbe({ songId, cached: false, matchedId: null, format: null, busy: true })

    void (async () => {
      let hit: { url: string; bytes: number } | null = null
      let matchedId: string | null = null
      let format: string | null = null
      try {
        hit = (await window.imusicAPI?.cacheLookup(songId)) ?? null
        if (hit != null) {
          matchedId = songId
        } else {
          await refreshCompletedDownloads()
          const byMeta = findDownloadedMatch(song)
          if (byMeta != null) {
            matchedId = byMeta.id
            format = byMeta.format ?? null
          }
        }
      } catch {
        hit = null
      }
      if (cancelled) return
      setCacheProbe((prev) =>
        prev?.songId === songId
          ? { songId, cached: hit != null || matchedId != null, matchedId, format, busy: false }
          : prev,
      )
    })()

    return () => {
      cancelled = true
    }
  }, [open, song, canCache])

  // 渲染后按菜单实际尺寸精确 clamp，避免靠近窗口右侧或底边被裁切
  useLayoutEffect(() => {
    if (!open || song == null) return
    const rect = menuRef.current?.getBoundingClientRect()
    const width = rect != null && rect.width > 0 ? rect.width : MENU_DEFAULT_WIDTH
    const height = rect != null && rect.height > 0 ? rect.height : MENU_ESTIMATED_HEIGHT
    const next = clampMenuPosition(x, y, width, height)
    setPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next))
  }, [open, x, y, song?.id, cacheProbe?.busy, cacheProbe?.cached])

  if (!open || song == null || typeof document === 'undefined') return null

  const activeSong = song
  const artistName = activeSong.artist.trim()
  const activeDownloadTask = findActiveDownloadMatch(activeSong)
  const localDownloaded = findDownloadedMatch(activeSong)
  const resolvedCachedId =
    localDownloaded?.id ??
    (cacheProbe?.songId === activeSong.id ? cacheProbe.matchedId : null) ??
    activeSong.id
  const resolvedCachedFormat =
    localDownloaded?.format ??
    (cacheProbe?.songId === activeSong.id ? cacheProbe.format : null)
  const isCached =
    localDownloaded != null || (cacheProbe?.songId === activeSong.id && cacheProbe.cached)

  const runAndClose = (fn: () => void) => {
    onClose()
    fn()
  }

  const handleCopy = () => {
    onClose()
    const text = artistName !== '' ? `${activeSong.title} - ${artistName}` : activeSong.title
    void copyToClipboard(text).then((ok) => {
      showNotice(ok ? '已复制歌名与歌手' : '复制失败')
    })
  }

  const handleCacheAdd = () => {
    onClose()
    const status = enqueueDownloadSong(activeSong)
    if (status === 'already_downloaded') {
      showNotice(`《${activeSong.title}》已下载到本地`)
      return
    }
    if (status === 'already_downloading') {
      showNotice(`《${activeSong.title}》已在下载队列中`)
      return
    }
    if (status === 'queued') {
      showNotice(`已加入下载队列：${activeSong.title}`)
    }
  }

  const handleCacheReveal = () => {
    onClose()
    void (async () => {
      try {
        const ok = await window.imusicAPI?.cacheRevealItem?.(resolvedCachedId)
        if (ok === false) {
          showNotice('未找到对应的本地文件')
        }
      } catch (e: unknown) {
        showNotice(`打开文件位置失败：${formatUserError(e, '请稍后重试')}`)
      }
    })()
  }

  const handleCacheRemove = () => {
    onClose()
    void (async () => {
      try {
        await removeCompletedDownload(resolvedCachedId)
        showNotice(`已删除《${activeSong.title}》的本地文件`)
      } catch (e: unknown) {
        showNotice(`删除本地文件失败：${formatUserError(e, '请稍后重试')}`)
      }
    })()
  }

  const itemClass =
    'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-primary transition-colors hover:bg-hover'
  const dangerItemClass =
    'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-accent transition-colors hover:bg-accent/10'

  // 分组收集菜单项，只在相邻非空组之间插入细分隔线
  const playbackGroup: ReactNode[] = []
  if (onPlay != null) {
    playbackGroup.push(
      <button
        key="play"
        type="button"
        data-testid="song-menu-play"
        onClick={() => runAndClose(() => onPlay(activeSong))}
        className={itemClass}
      >
        <Play size={14} strokeWidth={1.9} className="shrink-0 text-secondary" />
        <span className="truncate">立即播放</span>
      </button>,
    )
  }
  if (onPlayNext != null) {
    playbackGroup.push(
      <button
        key="play-next"
        type="button"
        data-testid="song-menu-play-next"
        onClick={() => runAndClose(() => onPlayNext(activeSong))}
        className={itemClass}
      >
        <ListStart size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
        <span className="truncate">下一首播放</span>
      </button>,
    )
  }
  if (onAddToQueue != null) {
    playbackGroup.push(
      <button
        key="enqueue"
        type="button"
        data-testid="song-menu-enqueue"
        onClick={() => runAndClose(() => onAddToQueue(activeSong))}
        className={itemClass}
      >
        <ListEnd size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
        <span className="truncate">加入播放队列</span>
      </button>,
    )
  }

  const libraryGroup: ReactNode[] = []
  if (onToggleLike != null) {
    libraryGroup.push(
      <button
        key="like"
        type="button"
        data-testid="song-menu-like"
        onClick={() => runAndClose(() => onToggleLike(activeSong))}
        className={itemClass}
      >
        <Heart
          size={14}
          strokeWidth={1.85}
          fill={liked ? 'currentColor' : 'none'}
          className={`shrink-0 ${liked ? 'text-accent' : 'text-secondary'}`}
        />
        <span className="truncate">{liked ? '取消喜欢' : '添加到我喜欢的音乐'}</span>
      </button>,
    )
  }
  if (onAddToPlaylist != null) {
    libraryGroup.push(
      <button
        key="add-playlist"
        type="button"
        data-testid="song-menu-add-playlist"
        onClick={() => runAndClose(() => onAddToPlaylist(activeSong))}
        className={itemClass}
      >
        <ListPlus size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
        <span className="truncate">添加到歌单…</span>
      </button>,
    )
  }
  if (canCache && cacheProbe?.songId === activeSong.id) {
    if (activeDownloadTask != null) {
      libraryGroup.push(
        <div
          key="cache-downloading"
          data-testid="song-cache-downloading"
          className="flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left text-[13px] text-secondary opacity-80"
        >
          <Loader2 size={14} className="shrink-0 animate-spin text-accent" />
          <span className="truncate">下载队列中…</span>
        </div>,
      )
    } else if (cacheProbe.busy && !isCached) {
      libraryGroup.push(
        <div
          key="cache-loading"
          className="flex w-full items-center gap-2.5 px-2.5 py-1.5 text-left text-[13px] text-secondary opacity-70"
        >
          <Loader2 size={14} className="shrink-0 animate-spin" />
          <span className="truncate">读取缓存状态…</span>
        </div>,
      )
    } else if (isCached) {
      libraryGroup.push(
        <button
          key="cache-reveal"
          type="button"
          data-testid="song-cache-reveal"
          onClick={handleCacheReveal}
          className={itemClass}
        >
          <FolderOpen size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
          <span className="truncate">
            {resolvedCachedFormat != null && resolvedCachedFormat !== ''
              ? `已下载 (${resolvedCachedFormat}) · 打开位置`
              : '已下载 · 打开位置'}
          </span>
        </button>,
        <button
          key="cache-remove"
          type="button"
          data-testid="song-cache-remove"
          onClick={handleCacheRemove}
          className={dangerItemClass}
        >
          <Trash2 size={14} strokeWidth={1.85} className="shrink-0" />
          <span className="truncate">删除本地文件</span>
        </button>,
      )
    } else {
      libraryGroup.push(
        <button
          key="cache-add"
          type="button"
          data-testid="song-cache-add"
          onClick={handleCacheAdd}
          className={itemClass}
        >
          <Download size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
          <span className="truncate">下载到本地</span>
        </button>,
      )
    }
  }

  const utilityGroup: ReactNode[] = []
  if (onShowInfo != null) {
    utilityGroup.push(
      <button
        key="info"
        type="button"
        data-testid="song-menu-info"
        onClick={() => runAndClose(() => onShowInfo(activeSong))}
        className={itemClass}
      >
        <Info size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
        <span className="truncate">歌曲信息</span>
      </button>,
    )
  }
  if (onSearchArtist != null && artistName !== '') {
    utilityGroup.push(
      <button
        key="search-artist"
        type="button"
        data-testid="song-menu-search-artist"
        onClick={() => runAndClose(() => onSearchArtist(artistName))}
        className={itemClass}
      >
        <Search size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
        <span className="truncate">搜索歌手：{artistName}</span>
      </button>,
    )
  }
  utilityGroup.push(
    <button
      key="copy"
      type="button"
      data-testid="song-menu-copy"
      onClick={handleCopy}
      className={itemClass}
    >
      <Copy size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
      <span className="truncate">复制歌名与歌手</span>
    </button>,
  )
  if (onEnterMultiSelect != null) {
    utilityGroup.push(
      <button
        key="multiselect"
        type="button"
        data-testid="song-menu-multiselect"
        onClick={() => runAndClose(() => onEnterMultiSelect(activeSong))}
        className={itemClass}
      >
        <CheckSquare size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
        <span className="truncate">批量选择</span>
      </button>,
    )
  }

  const dangerGroup: ReactNode[] = []
  const isDuplicateUnlike =
    liked && onToggleLike != null && onRemove != null && removeLabel.trim() === '取消喜欢'
  if (onRemove != null && !isDuplicateUnlike) {
    dangerGroup.push(
      <button
        key="remove"
        type="button"
        data-testid="song-menu-remove"
        onClick={() => runAndClose(() => onRemove(activeSong))}
        className={dangerItemClass}
      >
        <Trash2 size={14} strokeWidth={1.85} className="shrink-0" />
        <span className="truncate">{removeLabel}</span>
      </button>,
    )
  }

  const groups = [playbackGroup, libraryGroup, utilityGroup, dangerGroup].filter(
    (group) => group.length > 0,
  )

  return createPortal(
    <>
      <div
        className="fixed inset-0 z-[90]"
        aria-hidden="true"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault()
          onClose()
        }}
      />
      <div
        ref={menuRef}
        role="menu"
        data-testid="song-menu"
        onContextMenu={(e) => e.preventDefault()}
        style={{ left: pos.left, top: pos.top }}
        className="fixed z-[95] max-h-[calc(100vh-20px)] w-[220px] overflow-y-auto rounded-xl border border-subtle bg-card/95 p-1.5 shadow-[0_16px_40px_rgba(0,0,0,0.16)] backdrop-blur-2xl"
      >
        {groups.map((group, groupIndex) => (
          <div key={groupIndex}>
            {groupIndex > 0 && <div className="my-1 border-t border-subtle" />}
            <div className="space-y-0.5">{group}</div>
          </div>
        ))}
      </div>
    </>,
    document.body,
  )
}
