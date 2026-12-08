/**
 * 底部毛玻璃悬浮批处理胶囊 —— Portal 到 document.body，多选模式激活且有选中曲目时，
 * 在播控栏上方且严格居中于右侧主内容区 [240px .. 100vw]（绝不遮压左侧导航栏）。
 *
 * 定位不变量：使用 `fixed bottom-[90px] left-[240px] right-0 flex justify-center` 零 transform 居中，
 * 避免任何 transform 破坏 fixed 上下文或导致文字模糊。
 */

import { createPortal } from 'react-dom'
import {
  CheckSquare,
  Download,
  Heart,
  ListEnd,
  ListPlus,
  ListStart,
  Square,
  Trash2,
  X,
} from 'lucide-react'

export interface BatchActionBarProps {
  visible: boolean
  selectedCount: number
  allSelected: boolean
  onToggleSelectAll: () => void
  onPlayNext?: () => void
  onAddToQueue?: () => void
  onAddToPlaylist?: () => void
  onBatchLike?: () => void
  onBatchCache?: () => void
  onBatchRemove?: () => void
  removeLabel?: string
  busy?: boolean
  onExit: () => void
}

export function BatchActionBar({
  visible,
  selectedCount,
  allSelected,
  onToggleSelectAll,
  onPlayNext,
  onAddToQueue,
  onAddToPlaylist,
  onBatchLike,
  onBatchCache,
  onBatchRemove,
  removeLabel = '移除',
  busy = false,
  onExit,
}: BatchActionBarProps) {
  if (!visible || selectedCount <= 0 || typeof document === 'undefined') return null

  const canCache = typeof window !== 'undefined' && window.imusicAPI != null
  const btnClass =
    'flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[12px] font-medium text-primary transition-colors hover:bg-hover disabled:opacity-40'

  return createPortal(
    <div className="pointer-events-none fixed bottom-[90px] left-[240px] right-0 z-40 flex justify-center px-6">
      <div
        data-testid="batch-action-bar"
        className="pointer-events-auto flex max-w-full flex-nowrap items-center gap-0.5 overflow-x-auto rounded-full border border-subtle bg-card/95 px-2.5 py-1.5 shadow-[0_14px_38px_rgba(0,0,0,0.18)] backdrop-blur-2xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {/* 已选计数胶囊 */}
        <div className="flex shrink-0 items-center gap-1 rounded-full bg-accent/10 px-2.5 py-1 text-[12px] font-semibold text-accent whitespace-nowrap">
          <span>已选</span>
          <span className="tabular-nums">{selectedCount}</span>
          <span>首</span>
        </div>

        {/* 全选 / 取消全选 */}
        <button
          type="button"
          data-testid="batch-select-all"
          title={allSelected ? '取消全选' : '全选'}
          disabled={busy}
          onClick={onToggleSelectAll}
          className={btnClass}
        >
          {allSelected ? (
            <CheckSquare size={14} strokeWidth={1.85} className="shrink-0 text-accent" />
          ) : (
            <Square size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
          )}
          <span>{allSelected ? '取消全选' : '全选'}</span>
        </button>

        <div className="mx-1 h-4 w-px shrink-0 bg-subtle" aria-hidden="true" />

        {onPlayNext != null && (
          <button
            type="button"
            data-testid="batch-play-next"
            title="下一首播放"
            disabled={busy}
            onClick={onPlayNext}
            className={btnClass}
          >
            <ListStart size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
            <span>下一首</span>
          </button>
        )}

        {onAddToQueue != null && (
          <button
            type="button"
            data-testid="batch-enqueue"
            title="加入播放队列"
            disabled={busy}
            onClick={onAddToQueue}
            className={btnClass}
          >
            <ListEnd size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
            <span>队列</span>
          </button>
        )}

        {onAddToPlaylist != null && (
          <button
            type="button"
            data-testid="batch-add-playlist"
            title="加入歌单"
            disabled={busy}
            onClick={onAddToPlaylist}
            className={btnClass}
          >
            <ListPlus size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
            <span>歌单</span>
          </button>
        )}

        {onBatchLike != null && (
          <button
            type="button"
            data-testid="batch-like"
            title="批量喜欢"
            disabled={busy}
            onClick={onBatchLike}
            className={btnClass}
          >
            <Heart size={14} strokeWidth={1.85} className="shrink-0 text-accent" />
            <span>喜欢</span>
          </button>
        )}

        {onBatchCache != null && canCache && (
          <button
            type="button"
            data-testid="batch-cache"
            title="批量下载到本地"
            disabled={busy}
            onClick={onBatchCache}
            className={btnClass}
          >
            <Download size={14} strokeWidth={1.85} className="shrink-0 text-secondary" />
            <span>下载</span>
          </button>
        )}

        {onBatchRemove != null && (
          <button
            type="button"
            data-testid="batch-remove"
            title={removeLabel}
            disabled={busy}
            onClick={onBatchRemove}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-[12px] font-medium text-accent transition-colors hover:bg-accent/10 disabled:opacity-40"
          >
            <Trash2 size={14} strokeWidth={1.85} className="shrink-0" />
            <span>{removeLabel}</span>
          </button>
        )}

        <div className="mx-1 h-4 w-px shrink-0 bg-subtle" aria-hidden="true" />

        <button
          type="button"
          data-testid="batch-exit"
          title="退出多选"
          onClick={onExit}
          className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-fill px-3 py-1.5 text-[12px] font-medium text-primary transition-colors hover:bg-hover"
        >
          <X size={13} strokeWidth={2} className="shrink-0" />
          <span>完成</span>
        </button>
      </div>
    </div>,
    document.body,
  )
}
