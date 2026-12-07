/**
 * 队列结构变更的纯 reducer —— 移动 / 插入 / 批量下一首 / 移除 / 清空保留当前曲。
 *
 * 所有操作都在一次返回里同时产出 `{ queue, index, history }`，
 * 保证当前曲索引与随机播放历史栈始终处于同一坐标系，不会分叉。
 */

import {
  nextIndexAfterRemove,
  pruneShuffleHistory,
  pushShuffleHistory,
  remapIndexAfterMove,
  shiftHistoryForInsert,
  type PlayMode,
  type RandomSource,
} from './playbackQueue'

/** 队列变更 reducer 的共同入参：队列快照 + 当前状态 */
export interface QueueSnapshot<T> {
  queue: readonly T[]
  /** 当前曲下标；-1 表示没有当前曲 */
  index: number
  /** 随机播放历史栈（下标，末尾是最近一首） */
  history: readonly number[]
}

/** 队列变更 reducer 的共同出参：新队列快照 */
export interface QueuePatch<T> {
  queue: T[]
  index: number
  history: number[]
}

/**
 * 拖动排序：把第 from 首移到第 to 位。
 * 非法入参（越界 / 相同位置 / 非整数）返回 null。
 */
export function moveQueueEntry<T>(
  input: QueueSnapshot<T> & { from: number; to: number },
): QueuePatch<T> | null {
  const { queue, index, history, from, to } = input
  if (from === to) return null
  if (!Number.isInteger(from) || from < 0 || from >= queue.length) return null
  if (!Number.isInteger(to) || to < 0 || to >= queue.length) return null

  const nextQueue = [...queue]
  const [moved] = nextQueue.splice(from, 1)
  nextQueue.splice(to, 0, moved)

  return {
    queue: nextQueue,
    index: index < 0 ? index : remapIndexAfterMove(index, from, to),
    history: pruneShuffleHistory(
      history.map((h) => remapIndexAfterMove(h, from, to)),
      nextQueue.length,
    ),
  }
}

/**
 * 插入一首新歌并切为当前曲（同步平移历史栈并在 shuffle 模式下压入旧当前曲）。
 */
export function insertQueueEntry<T>(
  input: QueueSnapshot<T> & {
    song: T
    mode: PlayMode
    /** 插入位置；省略 = 当前曲之后（没有当前曲则队尾） */
    insertAt?: number
  },
): QueuePatch<T> {
  const { queue, index, history, song, mode } = input
  const rawInsertAt = input.insertAt ?? (index < 0 ? queue.length : index + 1)
  const insertAt = Math.min(Math.max(rawInsertAt, 0), queue.length)

  const nextQueue = [...queue.slice(0, insertAt), song, ...queue.slice(insertAt)]
  const shifted = shiftHistoryForInsert(history, insertAt)

  const historyAfterInsert =
    mode === 'shuffle' && index >= 0
      ? pushShuffleHistory(shifted, index >= insertAt ? index + 1 : index)
      : pruneShuffleHistory(shifted, nextQueue.length)

  return { queue: nextQueue, index: insertAt, history: historyAfterInsert }
}

/**
 * 批量插到当前曲之后但不切歌（「批量下一首播放」）。
 * - 当前有播放曲：插到 `index + 1`，当前曲 `index` 不变；
 * - 当前无播放曲：插到队首（下标 0）；
 * - `songs` 为空时返回浅拷贝，不改任何下标。
 */
export function insertQueueNextEntries<T>(
  input: QueueSnapshot<T> & { songs: readonly T[] },
): QueuePatch<T> {
  const { queue, index, history, songs } = input
  if (songs.length === 0) {
    return { queue: [...queue], index, history: [...history] }
  }
  const insertAt =
    index >= 0 && index < queue.length ? Math.min(queue.length, index + 1) : 0
  const nextQueue = [...queue.slice(0, insertAt), ...songs, ...queue.slice(insertAt)]
  const nextHistory = pruneShuffleHistory(
    shiftHistoryForInsert(history, insertAt, songs.length),
    nextQueue.length,
  )
  return { queue: nextQueue, index, history: nextHistory }
}

/**
 * 单曲插到当前曲之后但不切歌（「下一首播放」）。
 */
export function insertQueueNextEntry<T>(
  input: QueueSnapshot<T> & { song: T },
): QueuePatch<T> {
  return insertQueueNextEntries({
    queue: input.queue,
    index: input.index,
    history: input.history,
    songs: [input.song],
  })
}

/** 移除结果 —— 附带是否需要重新开播的信号 */
export interface RemoveResult<T> extends QueuePatch<T> {
  /** 被移除的是否为当前曲（为 true 时调用方需切播新 index 或停播） */
  restartPlayback: boolean
}

function shiftIndexAfterRemove(h: number, target: number): number {
  if (h === target) return -1
  return h > target ? h - 1 : h
}

/**
 * 从队列移除一项。
 * - 删空 → `index = -1, restartPlayback = true`
 * - 删当前曲 → 按 `nextIndexAfterRemove` 选下一首，`restartPlayback = true`
 * - 删非当前曲 → 平滑修正 `index` 与 `history`，`restartPlayback = false`
 */
export function removeQueueEntry<T>(
  input: QueueSnapshot<T> & { target: number; mode: PlayMode; random?: RandomSource },
): RemoveResult<T> | null {
  const { queue, index, history, target, mode } = input
  if (!Number.isInteger(target) || target < 0 || target >= queue.length) return null

  const nextQueue = queue.filter((_, i) => i !== target)
  const nextHistory = pruneShuffleHistory(
    history.map((h) => shiftIndexAfterRemove(h, target)),
    nextQueue.length,
  )

  if (nextQueue.length === 0) {
    return { queue: nextQueue, index: -1, history: [], restartPlayback: true }
  }

  if (target === index) {
    return {
      queue: nextQueue,
      index: nextIndexAfterRemove({
        removedIndex: target,
        length: nextQueue.length,
        mode,
        random: input.random,
      }),
      history: nextHistory,
      restartPlayback: true,
    }
  }

  return {
    queue: nextQueue,
    index: target < index ? index - 1 : index,
    history: nextHistory,
    restartPlayback: false,
  }
}

/**
 * 清空队列但保留当前曲（无当前曲时返回空队列）。
 */
export function clearQueueKeepingCurrent<T>(input: QueueSnapshot<T>): QueuePatch<T> {
  const { queue, index } = input
  const current = index >= 0 && index < queue.length ? queue[index] : null
  if (current == null) return { queue: [], index: -1, history: [] }
  return { queue: [current], index: 0, history: [] }
}
