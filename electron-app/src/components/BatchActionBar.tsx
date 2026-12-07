/**
 * 底部毛玻璃悬浮批处理胶囊 —— 多选模式激活且有选中曲目时显示在播控栏上方居中。
 *
 * 定位不变量：使用 `fixed inset-x-0 bottom-[92px] flex justify-center` 零 transform 居中，
 * 避免任何 transform 破坏 fixed 上下文或导致文字模糊。
 */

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
  removeLabel = '批量移除',
  busy = false,
  onExit,
}: BatchActionBarProps) {
  if (!visible || selectedCount <= 0) return null

  const canCache = typeof window !== 'undefined' && window.imusicAPI != null
  const btnClass =
    'flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover disabled:opacity-40'

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[92px] z-40 flex justify-center px-4">
      <div
        data-testid="batch-action-bar"
        className="pointer-events-auto flex max-w-full flex-wrap items-center gap-1 rounded-2xl border border-subtle bg-card/90 px-3 py-2 shadow-[0_18px_48px_rgba(0,0,0,0.16)] backdrop-blur-2xl"
      >
        {/* 已选计数 */}
        <div className="flex items-center gap-1 px-1.5 text-[12.5px] font-medium text-secondary">
          <span>已选</span>
          <span className="tabular-nums font-semibold text-accent">{selectedCount}</span>
          <span>首</span>
        </div>

        {/* 全选 / 取消全选 */}
        <button
          type="button"
          data-testid="batch-select-all"
          disabled={busy}
          onClick={onToggleSelectAll}
          className={btnClass}
        >
          {allSelected ? (
            <CheckSquare size={14} strokeWidth={1.85} className="text-accent" />
          ) : (
            <Square size={14} strokeWidth={1.85} className="text-secondary" />
          )}
          <span>{allSelected ? '取消全选' : '全选'}</span>
        </button>

        <div className="mx-1 h-4 w-px bg-subtle" aria-hidden="true" />

        {onPlayNext != null && (
          <button
            type="button"
            data-testid="batch-play-next"
            disabled={busy}
            onClick={onPlayNext}
            className={btnClass}
          >
            <ListStart size={14} strokeWidth={1.85} className="text-secondary" />
            <span>下一首播放</span>
          </button>
        )}

        {onAddToQueue != null && (
          <button
            type="button"
            data-testid="batch-enqueue"
            disabled={busy}
            onClick={onAddToQueue}
            className={btnClass}
          >
            <ListEnd size={14} strokeWidth={1.85} className="text-secondary" />
            <span>加入队列</span>
          </button>
        )}

        {onAddToPlaylist != null && (
          <button
            type="button"
            data-testid="batch-add-playlist"
            disabled={busy}
            onClick={onAddToPlaylist}
            className={btnClass}
          >
            <ListPlus size={14} strokeWidth={1.85} className="text-secondary" />
            <span>加入歌单</span>
          </button>
        )}

        {onBatchLike != null && (
          <button
            type="button"
            data-testid="batch-like"
            disabled={busy}
            onClick={onBatchLike}
            className={btnClass}
          >
            <Heart size={14} strokeWidth={1.85} className="text-accent" />
            <span>批量喜欢</span>
          </button>
        )}

        {onBatchCache != null && canCache && (
          <button
            type="button"
            data-testid="batch-cache"
            disabled={busy}
            onClick={onBatchCache}
            className={btnClass}
          >
            <Download size={14} strokeWidth={1.85} className="text-secondary" />
            <span>批量缓存</span>
          </button>
        )}

        {onBatchRemove != null && (
          <button
            type="button"
            data-testid="batch-remove"
            disabled={busy}
            onClick={onBatchRemove}
            className="flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[12.5px] font-medium text-accent transition-colors hover:bg-accent/10 disabled:opacity-40"
          >
            <Trash2 size={14} strokeWidth={1.85} />
            <span>{removeLabel}</span>
          </button>
        )}

        <div className="mx-1 h-4 w-px bg-subtle" aria-hidden="true" />

        <button
          type="button"
          data-testid="batch-exit"
          onClick={onExit}
          className="flex items-center gap-1 rounded-xl bg-fill px-3 py-1.5 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover"
        >
          <X size={13} strokeWidth={2} />
          <span>完成</span>
        </button>
      </div>
    </div>
  )
}
