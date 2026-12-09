/**
 * 播放队列抽屉 —— 当前曲目高亮 + 拖拽排序 + 单项移除 + 清空队列 + 下一首微标。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { GripVertical, ListMusic, Trash2, X } from 'lucide-react'
import { Cover } from './Cover'
import { PlayingIndicator } from './PlayingIndicator'
import { usePlayer } from '../contexts/PlayerContext'
import { getCasualChannel, useCasualListen } from '../state/casualListen'
import {
  nextBadgeLabel,
  nextSongIndex,
  playbackModeHint,
  queueEntryKeys,
} from '../state/playbackQueue'
import { durationSeconds, formatTime, songCover, toSong } from '../state/songUtils'

export function QueueDrawer({ onClose }: { onClose: () => void }) {
  const player = usePlayer()
  const casual = useCasualListen()
  const scrollRef = useRef<HTMLDivElement>(null)
  const currentRef = useRef<HTMLDivElement>(null)
  const [dragFrom, setDragFrom] = useState<number | null>(null)
  const [dragOver, setDragOver] = useState<number | null>(null)

  const songs = useMemo(() => player.queue.map(toSong), [player.queue])
  const entryKeys = useMemo(() => queueEntryKeys(songs), [songs])
  const totalDurationSec = useMemo(
    () => songs.reduce((sum, song) => sum + durationSeconds(song), 0),
    [songs],
  )

  const canClear =
    player.queue.length > 1 || (player.currentIndex < 0 && player.queue.length > 0)
  const upcomingNextIndex = nextSongIndex({
    index: player.currentIndex,
    length: player.queue.length,
    mode: player.playMode,
  })
  const badgeLabel = nextBadgeLabel(player.playMode)
  const modeHint = playbackModeHint(player.playMode)
  const isCasual = casual.active && player.queueTag === 'casual'
  const casualChannelLabel = getCasualChannel(casual.channelId).label
  const queueSubtitle =
    player.queue.length > 0
      ? isCasual
        ? `随便听听 · ${casualChannelLabel} · 共 ${player.queue.length} 首 · 自动续播`
        : `共 ${player.queue.length} 首 · 总时长 ${formatTime(totalDurationSec)} · ${modeHint}`
      : '队列为空'

  // 打开时（以及切歌后）把当前曲目滚到可视区
  useEffect(() => {
    const container = scrollRef.current
    const el = currentRef.current
    if (container == null || el == null) return
    const top = el.offsetTop - container.clientHeight / 2 + el.clientHeight / 2
    container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }, [player.currentIndex])

  return (
    <div className="relative flex h-full flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-subtle/70 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-[14px] font-semibold text-primary">播放队列</h3>
            {isCasual && (
              <span
                data-testid="queue-casual-badge"
                className="shrink-0 rounded-full bg-accent/10 px-2 py-0.5 text-[10.5px] font-medium leading-none text-accent"
              >
                漫游续播
              </span>
            )}
          </div>
          <p className="truncate text-[11.5px] text-secondary" title={queueSubtitle}>
            {queueSubtitle}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="queue-clear"
            aria-label="清空队列"
            title="清空队列"
            disabled={!canClear}
            onClick={() => player.clearQueue()}
            className="flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] text-secondary transition-colors hover:bg-hover hover:text-accent disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-secondary"
          >
            <Trash2 size={13} strokeWidth={1.75} />
            <span>清空</span>
          </button>
          <button
            type="button"
            aria-label="关闭抽屉"
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-secondary hover:bg-hover"
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-2.5 py-2.5">
        {songs.length === 0 ? (
          <p className="px-2 text-[13px] text-secondary">播放队列为空</p>
        ) : (
          <ul className="space-y-0.5">
            {songs.map((item, i) => {
              const itemSeconds = durationSeconds(item)
              const isCurrent = i === player.currentIndex
              const isNext = i === upcomingNextIndex && badgeLabel != null
              const isDragging = dragFrom === i
              const isDropTarget = dragFrom != null && dragOver === i && dragFrom !== i
              const dropIndicatorClass = isDropTarget
                ? dragFrom < i
                  ? 'border-b-accent border-t-transparent bg-accent/8'
                  : 'border-t-accent border-b-transparent bg-accent/8'
                : 'border-transparent'

              return (
                <li key={entryKeys[i]}>
                  <div
                    role="button"
                    tabIndex={0}
                    ref={isCurrent ? currentRef : null}
                    data-queue-index={i}
                    data-active={isCurrent ? 'true' : 'false'}
                    draggable
                    onClick={() => player.playAt(i)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        player.playAt(i)
                      }
                    }}
                    onDragStart={(e) => {
                      setDragFrom(i)
                      setDragOver(i)
                      e.dataTransfer.effectAllowed = 'move'
                      e.dataTransfer.setData('text/plain', String(i))
                    }}
                    onDragOver={(e) => {
                      e.preventDefault()
                      e.dataTransfer.dropEffect = 'move'
                      if (dragOver !== i) setDragOver(i)
                    }}
                    onDrop={(e) => {
                      e.preventDefault()
                      const raw = e.dataTransfer.getData('text/plain')
                      const from = dragFrom ?? (raw !== '' ? Number.parseInt(raw, 10) : -1)
                      if (Number.isInteger(from) && from >= 0 && from !== i) {
                        player.moveInQueue(from, i)
                      }
                      setDragFrom(null)
                      setDragOver(null)
                    }}
                    onDragEnd={() => {
                      setDragFrom(null)
                      setDragOver(null)
                    }}
                    className={`group flex w-full cursor-pointer select-none items-center gap-2 rounded-lg border-y-2 px-1.5 py-1.5 text-left transition-colors hover:bg-hover ${
                      isCurrent ? 'bg-accent/8 text-accent' : 'text-primary'
                    } ${dropIndicatorClass} ${isDragging ? 'opacity-50' : ''}`}
                  >
                    <span
                      aria-hidden="true"
                      title="拖拽排序"
                      className="flex shrink-0 cursor-grab items-center text-secondary/50 opacity-50 transition-opacity group-hover:opacity-100 active:cursor-grabbing"
                    >
                      <GripVertical size={13} strokeWidth={1.75} />
                    </span>
                    <span className="flex w-4 shrink-0 items-center justify-center text-[12px] tabular-nums text-secondary">
                      {isCurrent && player.isPlaying ? <PlayingIndicator size={12} /> : i + 1}
                    </span>
                    <Cover
                      src={songCover(item)}
                      size={32}
                      radius="rounded-md"
                      iconSize={12}
                      seed={item.title}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span
                          className={`truncate text-[13px] ${isCurrent ? 'font-medium' : ''}`}
                        >
                          {item.title}
                        </span>
                        {isNext && (
                          <span
                            data-testid="queue-next-badge"
                            className="shrink-0 rounded-full bg-accent/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent"
                          >
                            {badgeLabel}
                          </span>
                        )}
                      </span>
                      <span className="block truncate text-[11.5px] text-secondary">
                        {item.artist}
                      </span>
                    </span>
                    {itemSeconds > 0 && (
                      <span className="shrink-0 text-[11.5px] tabular-nums text-secondary">
                        {formatTime(itemSeconds)}
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label="从队列移除"
                      data-testid="queue-remove-item"
                      title="从队列移除"
                      onClick={(e) => {
                        e.stopPropagation()
                        player.removeAt(i)
                      }}
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-secondary opacity-0 transition-opacity hover:bg-hover hover:text-accent focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                    >
                      <X size={13} strokeWidth={1.75} />
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </div>

      {songs.length === 0 && (
        <div className="pointer-events-none absolute bottom-6 left-0 right-0 flex flex-col items-center gap-2 text-secondary">
          <ListMusic size={26} strokeWidth={1.5} />
          <span className="text-[12.5px]">从首页或搜索里点一首歌吧</span>
        </div>
      )}
    </div>
  )
}
