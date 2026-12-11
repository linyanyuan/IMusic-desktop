/**
 * 极简歌曲表格 —— 收藏/歌单详情/历史/分类/歌手/搜索共用。
 * 列：#序号（或播放动效 / 多选复选框）、喜欢、封面+标题、歌手、专辑、时长（+可选相对时间）、更多
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, Heart, Minus, MoreHorizontal, Pause, Play } from 'lucide-react'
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
import { showNotice } from '../state/notice'
import { useRoute } from '../state/route'
import { durationSeconds, formatTime, songCover } from '../state/songUtils'
import { AddToPlaylistModal } from './AddToPlaylistModal'
import { BatchActionBar } from './BatchActionBar'
import { Cover } from './Cover'
import { PlayingIndicator } from './PlayingIndicator'
import { SongContextMenu } from './SongContextMenu'
import { SongInfoModal } from './SongInfoModal'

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
  const anchorIdRef = useRef<string | null>(null)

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
        showNotice(`批量喜欢失败：${e instanceof Error ? e.message : String(e)}`)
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

  return (
    <div className="pb-2">
      {/* 表头 */}
      <div
        className={`grid ${grid} items-center gap-4 border-b px-3 py-2 text-[11px] font-semibold uppercase tracking-wider text-secondary ${
          embedded
            ? 'border-subtle/60 bg-transparent'
            : 'sticky top-0 z-10 border-subtle bg-card/85 backdrop-blur-xl'
        }`}
      >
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
      </div>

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
