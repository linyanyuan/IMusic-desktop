/**
 * 极简歌曲表格 —— 收藏/歌单详情/历史/分类/歌手/搜索共用。
 * 列：#序号（或播放动效 / 多选复选框）、喜欢、封面+标题、歌手、专辑、时长（+可选相对时间）、更多
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, Heart, Minus, MoreHorizontal, Pause, Play, Shuffle } from 'lucide-react'
import type { Song } from '../services/models'
import { usePlayer } from '../contexts/PlayerContext'
import {
  isAllVisibleSelected,
  resolveSelectedSongs,
  selectRangeIds,
  toggleSelectAllVisible,
  toggleSelectionId,
} from '../state/batchSelection'
import { enqueueDownloadBatch } from '../state/downloadManager'
import { useAuth, useLibrary } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { formatUserError } from '../state/errorMessage'
import { showNotice } from '../state/notice'
import { useRoute } from '../state/route'
import { durationSeconds, formatTime, formatTotalDuration, songCover } from '../state/songUtils'
import { AddToPlaylistModal } from './AddToPlaylistModal'
import { BatchActionBar } from './BatchActionBar'
import { Cover } from './Cover'
import { PlayingIndicator } from './PlayingIndicator'
import { SongContextMenu } from './SongContextMenu'
import { SongInfoModal } from './SongInfoModal'

export interface CollectionStickyHeaderProps {
  artwork: ReactNode
  title: string
  songCount: number
  totalSeconds: number
  onPlayAll: () => void
  onShuffle: () => void
  extraActions?: ReactNode
}

/** 歌单 / 收藏 / 歌手详情共用的吸顶紧凑顶栏内容 */
export function CollectionStickyHeader({
  artwork,
  title,
  songCount,
  totalSeconds,
  onPlayAll,
  onShuffle,
  extraActions,
}: CollectionStickyHeaderProps) {
  return (
    <>
      <div className="flex min-w-0 items-center gap-3">
        {artwork}
        <div className="min-w-0">
          <div className="truncate text-[14px] font-semibold leading-tight text-primary">
            {title}
          </div>
          <div className="mt-0.5 text-[11px] leading-tight text-secondary">
            {songCount} 首歌曲
            {totalSeconds > 0 ? ` · ${formatTotalDuration(totalSeconds)}` : ''}
          </div>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          disabled={songCount === 0}
          onClick={onPlayAll}
          className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
        >
          <Play size={12} strokeWidth={2.2} fill="currentColor" />
          播放全部
        </button>
        <button
          type="button"
          disabled={songCount === 0}
          onClick={onShuffle}
          className="flex items-center gap-1.5 rounded-full bg-fill px-3 py-1.5 text-[12px] font-medium text-accent transition-colors hover:bg-hover disabled:opacity-40"
        >
          <Shuffle size={12} strokeWidth={2} />
          随机
        </button>
        {extraActions}
      </div>
    </>
  )
}

export interface SongTableProps {
  songs: Song[]
  onPlay: (song: Song, index: number) => void
  showAlbum?: boolean
  /** 相对时间列（历史视图） */
  timeOf?: (song: Song) => string
  /** 右键/更多菜单里的删除（歌单内移除 / 清空历史） */
  onRemove?: (song: Song) => void
  removeLabel?: string
  emptyText?: string
  /** 将歌曲加入自建歌单 */
  onAddToPlaylist?: (song: Song) => void
  /** 是否开启桌面级多选（默认 true） */
  selectable?: boolean
  /** 多选模式下的批量移除回调 */
  onBatchRemove?: (songs: Song[]) => void
  /** 批量移除按钮文案 */
  batchRemoveLabel?: string
  /** 选区作用域 key：变化时自动退出多选并清空选区 */
  selectionScopeKey?: string
  /** 隐藏批量操作栏中的「批量喜欢」（例如「我喜欢的音乐」页避免与「取消喜欢」冲突） */
  hideBatchLike?: boolean
  /** 嵌入在色差卡片容器内时使用透明非吸顶表头，与卡片背景自然融合 */
  embedded?: boolean
  /** 排行榜模式：前三名序号使用主强调色加粗高亮 */
  highlightTopRank?: boolean
  /**
   * 可选紧凑吸顶顶栏（如歌单/歌手迷你封面 + 名称 + 快捷播放按钮）。
   * 仅在列表滚出顶部吸顶后平滑展开，并与列头共用同一块全宽贴边底板，避免两端悬空与接缝。
   */
  stickyHeader?: ReactNode
}

interface ContextMenuState {
  song: Song
  index: number
  x: number
  y: number
}

interface PlaylistModalState {
  songs: Song[]
  exitOnComplete: boolean
}

const CONTEXT_MENU_WIDTH = 220

// 最后一列 28px 是「更多」按钮的独立列：不这么做时按钮会挤在时长右侧，
// 把数值往左推、右边缘与表头的「时长」对不齐。
// 列：#序号（或播放动效 / 多选复选框）、喜欢、封面+标题、歌手、专辑、时长、更多
// 「喜欢」紧跟序号、贴在标题左侧（对齐 Flutter：搜索页/歌单详情行的 IconButton 都在标题左边）
const GRID_WITH_ALBUM = 'grid-cols-[40px_32px_minmax(0,2.4fr)_minmax(0,1.4fr)_minmax(0,1.6fr)_64px_28px]'
const GRID_NO_ALBUM = 'grid-cols-[40px_32px_minmax(0,3fr)_minmax(0,1.6fr)_64px_28px]'

function rankNumberClass(isCurrent: boolean, highlightTopRank: boolean, index: number): string {
  if (isCurrent) return 'font-semibold text-accent'
  if (highlightTopRank && index < 3) return 'font-bold text-accent'
  return 'text-secondary'
}

/**
 * 判定表头上方 1px 哨兵是否已滚出滚动容器顶边（触发吸顶态）。
 * 必须同时满足 `!isIntersecting` 且位于容器顶边上方，避免表头尚在视口下方时误触发。
 */
export function isStickySentinelStuck(
  entryTop: number,
  rootTop: number,
  isIntersecting: boolean,
): boolean {
  return !isIntersecting && entryTop <= rootTop + 1
}

function findScrollContainer(el: HTMLElement): HTMLElement | null {
  let cur = el.parentElement
  while (cur != null) {
    const overflowY = window.getComputedStyle(cur).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return cur
    }
    cur = cur.parentElement
  }
  return null
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable
}

export function SongTable({
  songs,
  onPlay,
  showAlbum = true,
  timeOf,
  onRemove,
  removeLabel = '从歌单移除',
  emptyText = '这里还没有歌曲',
  onAddToPlaylist,
  selectable = true,
  onBatchRemove,
  batchRemoveLabel,
  selectionScopeKey,
  hideBatchLike = false,
  embedded = false,
  highlightTopRank = false,
  stickyHeader,
}: SongTableProps) {
  const player = usePlayer()
  const library = useLibrary()
  const auth = useAuth()
  const route = useRoute()

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [infoSong, setInfoSong] = useState<Song | null>(null)
  const [playlistModal, setPlaylistModal] = useState<PlaylistModalState | null>(null)

  const [selectionMode, setSelectionMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [batchBusy, setBatchBusy] = useState(false)
  const [isStuck, setIsStuck] = useState(false)
  const anchorIdRef = useRef<string | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const compactBarRef = useRef<HTMLDivElement | null>(null)

  const currentId = player.currentSong?.['id']?.toString() ?? null
  const grid = showAlbum ? GRID_WITH_ALBUM : GRID_NO_ALBUM
  const canCache = typeof window !== 'undefined' && window.imusicAPI != null

  const exitSelection = useCallback(() => {
    setSelectionMode(false)
    setSelectedIds(new Set())
    anchorIdRef.current = null
  }, [])

  const applySelectedIds = useCallback(
    (next: Set<string>) => {
      if (next.size === 0) {
        exitSelection()
        return
      }
      setSelectedIds(next)
    },
    [exitSelection],
  )

  // 作用域切换或禁用多选时，重置选区与右键菜单，防止跨页残留
  useEffect(() => {
    exitSelection()
    setContextMenu(null)
  }, [selectionScopeKey, selectable, exitSelection])

  // 监测表头上方 1px 哨兵是否滚出滚动容器顶部，驱动透明 → 全宽贴边吸顶无缝切换
  useEffect(() => {
    if (embedded) {
      setIsStuck(false)
      return
    }
    const sentinel = sentinelRef.current
    if (sentinel == null || typeof IntersectionObserver === 'undefined') {
      setIsStuck(false)
      return
    }
    const root = findScrollContainer(sentinel)
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry == null) return
        const rootTop = entry.rootBounds?.top ?? 0
        setIsStuck(isStickySentinelStuck(entry.boundingClientRect.top, rootTop, entry.isIntersecting))
      },
      { root, threshold: 0 },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [embedded, selectionScopeKey, songs.length > 0])

  // 紧凑栏隐藏时置 inert，避免键盘 Tab 聚焦到不可见按钮；纳入 remount 条件防止新节点保留 inert=false
  useEffect(() => {
    const el = compactBarRef.current
    if (el != null) {
      el.inert = !isStuck
    }
  }, [embedded, isStuck, songs.length > 0, stickyHeader != null])

  const selectedSongs = useMemo(
    () => resolveSelectedSongs(selectedIds, songs),
    [selectedIds, songs],
  )
  const allSelected = useMemo(
    () => isAllVisibleSelected(selectedIds, songs),
    [selectedIds, songs],
  )
  const someSelected = selectedSongs.length > 0 && !allSelected

  // 多选态键盘支持：Escape 退出，Ctrl/Cmd + A 全选当前可见歌曲
  useEffect(() => {
    if (!selectionMode || !selectable) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (contextMenu != null || infoSong != null || playlistModal != null) return
      if (e.key === 'Escape') {
        e.preventDefault()
        exitSelection()
        return
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'a') {
        if (isEditableTarget(e.target) || isEditableTarget(document.activeElement)) return
        e.preventDefault()
        setSelectedIds(toggleSelectAllVisible(new Set(), songs))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectionMode, selectable, songs, exitSelection, contextMenu, infoSong, playlistModal])

  const enterMultiSelectWith = (song: Song) => {
    if (!selectable) return
    const id = song.id.trim()
    setSelectionMode(true)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (id !== '') next.add(id)
      return next
    })
    anchorIdRef.current = id !== '' ? id : null
  }

  const handleHeaderSelectClick = () => {
    if (!selectable) return
    if (!selectionMode) {
      const next = toggleSelectAllVisible(new Set(), songs)
      if (next.size === 0) return
      setSelectionMode(true)
      setSelectedIds(next)
      anchorIdRef.current = songs[0]?.id.trim() || null
      return
    }
    applySelectedIds(toggleSelectAllVisible(selectedIds, songs))
  }

  const handleRowClick = (e: React.MouseEvent<HTMLDivElement>, song: Song) => {
    if (!selectable) return
    const id = song.id.trim()
    if (!selectionMode) {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        setSelectionMode(true)
        setSelectedIds(toggleSelectionId(new Set(), song.id))
        anchorIdRef.current = id !== '' ? id : null
        return
      }
      if (e.shiftKey) {
        e.preventDefault()
        setSelectionMode(true)
        setSelectedIds((prev) => selectRangeIds(prev, songs, anchorIdRef.current, song.id, true))
        anchorIdRef.current = id !== '' ? id : null
        return
      }
      // 普通单击记录锚点，后续直接 Shift+Click 即可从此处区间连选
      anchorIdRef.current = id !== '' ? id : null
      return
    }

    if (e.shiftKey) {
      e.preventDefault()
      const next = selectRangeIds(selectedIds, songs, anchorIdRef.current, song.id, true)
      applySelectedIds(next)
      if (next.size > 0) {
        anchorIdRef.current = id !== '' ? id : null
      }
    } else {
      const next = toggleSelectionId(selectedIds, song.id)
      applySelectedIds(next)
      if (next.size > 0) {
        anchorIdRef.current = id !== '' ? id : null
      }
    }
  }

  const handleBatchPlayNext = () => {
    if (selectedSongs.length === 0) return
    player.enqueueNextBatch(selectedSongs.map((s) => s.extra))
    showNotice(`已将 ${selectedSongs.length} 首添加到下一首播放`)
    exitSelection()
  }

  const handleBatchAddToQueue = () => {
    if (selectedSongs.length === 0) return
    player.enqueueBatch(selectedSongs.map((s) => s.extra))
    showNotice(`已将 ${selectedSongs.length} 首添加到播放队列`)
    exitSelection()
  }

  const handleBatchAddToPlaylist = () => {
    if (selectedSongs.length === 0) return
    setPlaylistModal({ songs: selectedSongs, exitOnComplete: true })
  }

  const handleBatchLike = () => {
    if (selectedSongs.length === 0 || batchBusy) return
    if (!auth.isLoggedIn) {
      showNotice('请先登录')
      return
    }
    setBatchBusy(true)
    void library
      .addSongsToLiked(selectedSongs)
      .then((added) => {
        showNotice(added > 0 ? `已喜欢 ${added} 首歌曲` : '所选歌曲均已在「我喜欢的音乐」中')
        exitSelection()
      })
      .catch((e: unknown) => {
        showNotice(`批量喜欢失败：${formatUserError(e, '请稍后重试')}`)
      })
      .finally(() => {
        setBatchBusy(false)
      })
  }

  const handleBatchCache = () => {
    if (selectedSongs.length === 0 || !canCache) return
    const added = enqueueDownloadBatch(selectedSongs)
    showNotice(
      added > 0
        ? `已将 ${added} 首歌曲加入下载队列`
        : '所选歌曲已全部在本地或下载队列中',
    )
    exitSelection()
  }

  const handleBatchRemove = () => {
    if (selectedSongs.length === 0 || onBatchRemove == null) return
    onBatchRemove(selectedSongs)
    exitSelection()
  }

  if (songs.length === 0) {
    return (
      <div className="py-16 text-center text-[13px] text-secondary">{emptyText}</div>
    )
  }

  const headerColumns = (
    <>
      <div className="flex items-center justify-center">
        {selectable ? (
          <button
            type="button"
            data-testid="song-table-select-all"
            aria-label={
              selectionMode ? (allSelected ? '取消全选' : '全选') : '进入批量选择'
            }
            title={selectionMode ? (allSelected ? '取消全选' : '全选') : '批量选择'}
            onClick={handleHeaderSelectClick}
            className="group/select flex h-6 w-6 items-center justify-center rounded-md transition-colors hover:bg-hover"
          >
            {selectionMode ? (
              <span
                className={`flex h-4 w-4 items-center justify-center rounded border transition-colors ${
                  allSelected
                    ? 'border-accent bg-accent text-white'
                    : someSelected
                      ? 'border-accent bg-accent/15 text-accent'
                      : 'border-subtle bg-card/70 text-transparent'
                }`}
              >
                {allSelected ? (
                  <Check size={11} strokeWidth={2.5} />
                ) : someSelected ? (
                  <Minus size={11} strokeWidth={2.5} />
                ) : null}
              </span>
            ) : (
              <>
                <span className="group-hover/select:hidden">#</span>
                <span className="hidden h-4 w-4 items-center justify-center rounded border border-subtle bg-card/70 group-hover/select:flex" />
              </>
            )}
          </button>
        ) : (
          <div className="text-center">#</div>
        )}
      </div>
      {/* 「喜欢」列表头留空占位，保持与行内红心按钮列宽对齐，不在标题行画多余心形 */}
      <div aria-hidden="true" />
      <div>标题</div>
      <div>歌手</div>
      {showAlbum && <div>专辑</div>}
      <div className="text-right">{timeOf != null ? '播放时间' : '时长'}</div>
      {/* 「更多」按钮列（始终渲染，保持列宽固定） */}
      <div aria-hidden="true" />
    </>
  )

  return (
    <div className="pb-2">
      {/* 1px 哨兵：判定表头触顶吸顶，位于表头上方避免展开高度反向触发抖动 */}
      {!embedded && (
        <div
          ref={sentinelRef}
          aria-hidden="true"
          className="pointer-events-none h-px w-full"
        />
      )}

      {/* 表头：未吸顶透明融入画布；吸顶后 -mx-8 px-8 全宽贴边铺满并与可选紧凑顶栏融为一体 */}
      {embedded ? (
        <div
          data-testid="song-table-header"
          data-stuck="false"
          className={`grid ${grid} h-[40px] items-center gap-4 border-b border-subtle/60 bg-transparent px-3 text-[11px] font-semibold uppercase tracking-wider text-secondary`}
        >
          {headerColumns}
        </div>
      ) : (
        <div
          data-testid="song-table-header"
          data-stuck={isStuck ? 'true' : 'false'}
          className={`sticky top-0 z-10 ${stickyHeader != null ? 'h-[40px]' : ''}`}
        >
          <div
            data-testid="song-table-header-surface"
            className={`${
              stickyHeader != null ? 'absolute inset-x-0 top-0' : ''
            } transition-[background-color,box-shadow,border-color] duration-200 ${
              isStuck
                ? '-mx-8 border-b border-subtle/80 bg-bg-main/95 px-8 shadow-[0_6px_18px_rgba(0,0,0,0.06)] backdrop-blur-xl dark:shadow-[0_8px_24px_rgba(0,0,0,0.42)]'
                : 'border-b border-subtle/60 bg-transparent'
            }`}
          >
            {stickyHeader != null && (
              <div
                ref={compactBarRef}
                data-testid="song-table-compact-bar"
                data-visible={isStuck ? 'true' : 'false'}
                aria-hidden={!isStuck}
                className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
                  isStuck
                    ? 'grid-rows-[1fr] opacity-100'
                    : 'pointer-events-none grid-rows-[0fr] opacity-0'
                }`}
              >
                <div className="overflow-hidden">
                  <div className="flex h-[52px] items-center justify-between gap-4 border-b border-subtle/45 px-3">
                    {stickyHeader}
                  </div>
                </div>
              </div>
            )}
            <div
              className={`grid ${grid} h-[40px] items-center gap-4 px-3 text-[11px] font-semibold uppercase tracking-wider text-secondary`}
            >
              {headerColumns}
            </div>
          </div>
        </div>
      )}

      {songs.map((song, index) => {
        const isCurrent = currentId != null && song.id === currentId
        const liked = library.isLiked(song)
        const seconds = durationSeconds(song)
        const normalizedId = song.id.trim()
        const isSelected = selectionMode && normalizedId !== '' && selectedIds.has(normalizedId)

        return (
          <div
            key={`${song.id}-${index}`}
            data-testid="song-row"
            data-selected={isSelected ? 'true' : 'false'}
            onClick={(e) => handleRowClick(e, song)}
            onDoubleClick={() => {
              if (!selectionMode) onPlay(song, index)
            }}
            onContextMenu={(e) => {
              e.preventDefault()
              setContextMenu({ song, index, x: e.clientX, y: e.clientY })
            }}
            className={`group grid ${grid} items-center gap-4 rounded-xl px-3 py-2 transition-colors hover:bg-hover ${
              isSelected ? 'bg-accent/[0.08]' : isCurrent ? 'bg-accent/[0.06]' : ''
            } ${selectionMode ? 'cursor-pointer' : ''}`}
          >
            {/* 序号 / 播放态 / 多选复选框 */}
            <div className="flex h-8 items-center justify-center">
              {selectionMode && selectable ? (
                <span
                  aria-hidden="true"
                  className={`flex h-4 w-4 items-center justify-center rounded border transition-colors ${
                    isSelected
                      ? 'border-accent bg-accent text-white'
                      : 'border-subtle bg-card/70 group-hover:border-accent/60'
                  }`}
                >
                  {isSelected && <Check size={11} strokeWidth={2.5} />}
                </span>
              ) : isCurrent && player.isPlaying ? (
                <button
                  type="button"
                  aria-label="暂停"
                  onClick={(e) => {
                    e.stopPropagation()
                    player.togglePlay()
                  }}
                  className="group/cell flex h-full w-full items-center justify-center"
                >
                  <PlayingIndicator size={14} className="group-hover/cell:hidden" />
                  <Pause size={14} strokeWidth={2} className="hidden text-accent group-hover/cell:block" />
                </button>
              ) : (
                <>
                  <span
                    className={`text-[13px] tabular-nums ${rankNumberClass(isCurrent, highlightTopRank, index)} group-hover:hidden`}
                  >
                    {index + 1}
                  </span>
                  <button
                    type="button"
                    aria-label="播放"
                    onClick={(e) => {
                      e.stopPropagation()
                      onPlay(song, index)
                    }}
                    className="hidden text-primary group-hover:block"
                  >
                    <Play size={14} strokeWidth={2} fill="currentColor" />
                  </button>
                </>
              )}
            </div>

            {/* 喜欢 */}
            <div className="flex items-center justify-center">
              <button
                type="button"
                data-testid="song-like"
                aria-label={liked ? '取消喜欢' : '喜欢'}
                onClick={(e) => {
                  e.stopPropagation()
                  toggleLikeGuarded(auth, library, song)
                }}
                className={`transition-transform active:scale-90 ${
                  liked ? 'text-accent' : 'text-secondary'
                }`}
              >
                <Heart size={15} strokeWidth={1.75} fill={liked ? 'currentColor' : 'none'} />
              </button>
            </div>

            {/* 封面 + 标题 */}
            <div className="flex min-w-0 items-center gap-3">
              <Cover src={songCover(song)} size={36} radius="rounded-lg" iconSize={14} seed={song.title} />
              <span
                className={`truncate text-[13.5px] font-medium ${isCurrent ? 'text-accent' : 'text-primary'}`}
                title={song.title}
              >
                {song.title}
              </span>
            </div>

            {/* 歌手 */}
            <div className="truncate text-[13px] text-secondary" title={song.artist}>
              {song.artist}
            </div>

            {/* 专辑 */}
            {showAlbum && (
              <div className="truncate text-[13px] text-secondary">
                {song.extra['album']?.toString() ?? '—'}
              </div>
            )}

            {/* 时长 / 相对时间 */}
            <div className="text-right text-[12.5px] tabular-nums text-secondary">
              {timeOf != null ? timeOf(song) : formatTime(seconds)}
            </div>

            {/* 更多按钮（独立列，右边缘与表头对齐） */}
            <div className="flex items-center justify-end">
              <button
                type="button"
                aria-label="更多"
                data-testid="song-more-button"
                onClick={(e) => {
                  e.stopPropagation()
                  const rect = e.currentTarget.getBoundingClientRect()
                  setContextMenu({
                    song,
                    index,
                    x: rect.right - CONTEXT_MENU_WIDTH,
                    y: rect.bottom + 4,
                  })
                }}
                className="rounded-md p-0.5 text-secondary opacity-0 transition-opacity hover:bg-hover group-hover:opacity-100 focus-visible:opacity-100"
              >
                <MoreHorizontal size={15} strokeWidth={1.75} />
              </button>
            </div>
          </div>
        )
      })}

      {/* 统一右键 / 更多菜单 */}
      <SongContextMenu
        open={contextMenu != null}
        x={contextMenu?.x ?? 0}
        y={contextMenu?.y ?? 0}
        song={contextMenu?.song ?? null}
        liked={contextMenu != null ? library.isLiked(contextMenu.song) : false}
        onClose={() => setContextMenu(null)}
        onPlay={(song) => {
          const idx =
            contextMenu?.song.id === song.id
              ? contextMenu.index
              : songs.findIndex((s) => s.id === song.id)
          onPlay(song, idx >= 0 ? idx : 0)
        }}
        onPlayNext={(song) => {
          player.enqueueNext(song.extra)
          showNotice('已添加到下一首播放')
        }}
        onAddToQueue={(song) => {
          player.enqueue(song.extra)
          showNotice('已添加到播放队列')
        }}
        onToggleLike={(song) => {
          toggleLikeGuarded(auth, library, song)
        }}
        onAddToPlaylist={(song) => {
          if (onAddToPlaylist != null) {
            onAddToPlaylist(song)
          } else {
            setPlaylistModal({ songs: [song], exitOnComplete: false })
          }
        }}
        onShowInfo={(song) => setInfoSong(song)}
        onSearchArtist={(artist) => route.openSearch(artist)}
        onEnterMultiSelect={selectable ? enterMultiSelectWith : undefined}
        onRemove={onRemove}
        removeLabel={removeLabel}
      />

      {/* 歌曲信息弹窗 */}
      <SongInfoModal
        open={infoSong != null}
        song={infoSong}
        onClose={() => setInfoSong(null)}
        onPlay={(song) => {
          const idx = songs.findIndex((s) => s.id === song.id)
          onPlay(song, idx >= 0 ? idx : 0)
        }}
      />

      {/* 内置加入歌单弹窗（多选批量添加 & 未传外部 onAddToPlaylist 时的单曲添加） */}
      <AddToPlaylistModal
        songs={playlistModal?.songs}
        open={playlistModal != null}
        onClose={() => setPlaylistModal(null)}
        onCompleted={() => {
          if (playlistModal?.exitOnComplete) exitSelection()
        }}
      />

      {/* 底部批量操作栏 */}
      <BatchActionBar
        visible={selectable && selectionMode}
        selectedCount={selectedSongs.length}
        allSelected={allSelected}
        onToggleSelectAll={() =>
          applySelectedIds(toggleSelectAllVisible(selectedIds, songs))
        }
        onPlayNext={handleBatchPlayNext}
        onAddToQueue={handleBatchAddToQueue}
        onAddToPlaylist={handleBatchAddToPlaylist}
        onBatchLike={hideBatchLike ? undefined : handleBatchLike}
        onBatchCache={canCache ? handleBatchCache : undefined}
        onBatchRemove={onBatchRemove != null ? handleBatchRemove : undefined}
        removeLabel={batchRemoveLabel}
        busy={batchBusy}
        onExit={exitSelection}
      />
    </div>
  )
}
