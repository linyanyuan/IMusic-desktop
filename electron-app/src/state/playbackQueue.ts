/**
 * 播放队列的下标推进与展示元数据 —— 纯函数，无平台依赖，可被 node --test 直接覆盖。
 *
 * 把「引擎切歌决策」与「队列抽屉下一首提示」统一到同一份纯函数，
 * 避免两套下标逻辑在循环回绕 / 单曲 / 随机 / 队列变更下产生分叉：
 *   - 引擎：`computeNextIndex` / `resolvePrevious` / `computePreviousIndex` / `nextIndexAfterRemove`
 *   - 界面：`isDeterministicNext` / `nextSongIndex` / `nextBadgeLabel` / `playbackModeHint`
 *   - 身份与稳定键：`queueKey` / `sameQueueEntry` / `queueEntryKey` / `queueEntryKeys`
 */

import type { PlayMode } from '../services/models'

export type { PlayMode }

/** 随机源签名（默认 Math.random，测试里注入确定序列） */
export type RandomSource = () => number

export interface NextIndexInput {
  /** 当前下标；-1 表示还没有当前曲 */
  index: number
  /** 队列长度 */
  length: number
  mode: PlayMode
  /**
   * 是否是「播完之后」的自动推进。
   *
   * - `true`（默认）：单曲模式重复本曲。
   * - `false`：单曲模式与 list 一致（手动跳过仍然前进）。
   */
  auto?: boolean
  /** 随机源，仅 shuffle 使用 */
  random?: RandomSource
}

export interface PreviousIndexInput {
  index: number
  length: number
  mode: PlayMode
  /**
   * 随机播放的历史栈（按播放顺序，末尾是最近一首）。
   *
   * 只在 shuffle 下使用：栈顶若存在合法项，就回到真正播过的上一首，
   * 而不是重新随机一个。
   */
  shuffleHistory?: readonly number[]
  random?: RandomSource
}

/** 把任意下标收敛到 [0, length-1]；length 为 0 时返回 -1 */
export function clampIndex(index: number, length: number): number {
  if (length <= 0) return -1
  if (!Number.isFinite(index)) return 0
  const i = Math.trunc(index)
  if (i < 0) return 0
  if (i >= length) return length - 1
  return i
}

/**
 * 随机取一个不等于当前曲的下标（O(1) 候选表抽样，无死循环风险）。
 */
function randomOtherThan(length: number, exclude: number, random: RandomSource): number {
  if (length <= 1) return 0
  const safeRandom = () => {
    const value = random()
    return Number.isFinite(value) ? value : 0
  }
  const pick = Math.min(length - 2, Math.max(0, Math.floor(safeRandom() * (length - 1))))
  return pick >= exclude ? pick + 1 : pick
}

/**
 * 计算「下一首」下标。
 * 返回 -1 表示没有下一首（空队列）。
 */
export function computeNextIndex(input: NextIndexInput): number {
  const { index, length, mode, auto = true } = input
  if (length <= 0) return -1
  if (length === 1) return 0
  if (index < 0) return 0

  const current = clampIndex(index, length)

  if (mode === 'single' && auto) {
    return current
  }

  if (mode === 'shuffle') {
    return randomOtherThan(length, current, input.random ?? Math.random)
  }

  return (current + 1) % length
}

/**
 * 计算「上一首」下标以及这一步之后的历史栈。
 *
 * 在 shuffle 下会从栈顶向下扫描，跳过越界或等于当前曲的失效项，
 * 取第一个合法候选并连同被跳过的失效项一并裁掉。
 */
export function resolvePrevious(input: PreviousIndexInput): {
  target: number
  /** 这一步之后的历史栈（已去掉被消费项与失效项） */
  history: number[]
} {
  const { index, length, mode, shuffleHistory } = input
  const stack = [...(shuffleHistory ?? [])]
  if (length <= 0) return { target: -1, history: [] }
  if (length === 1) return { target: 0, history: pruneShuffleHistory(stack, length) }
  if (index < 0) return { target: 0, history: pruneShuffleHistory(stack, length) }

  const current = clampIndex(index, length)

  if (mode === 'shuffle') {
    for (let i = stack.length - 1; i >= 0; i--) {
      const candidate = stack[i]
      if (candidate >= 0 && candidate < length && candidate !== current) {
        return { target: candidate, history: pruneShuffleHistory(stack.slice(0, i), length) }
      }
    }
    return {
      target: randomOtherThan(length, current, input.random ?? Math.random),
      history: pruneShuffleHistory(stack, length),
    }
  }

  return { target: (current - 1 + length) % length, history: stack }
}

/** 只取 `resolvePrevious` 的目标下标部分 */
export function computePreviousIndex(input: PreviousIndexInput): number {
  return resolvePrevious(input).target
}

/**
 * 从队列移除当前曲之后，新队列里该播哪一首：
 * - 移除中间项 → 同一位置（原来的下一首）
 * - 移除末项 → list / single 回绕到第 0 首
 * - shuffle → 新队列里随机一首
 * - 队列删空 → -1
 */
export function nextIndexAfterRemove(input: {
  /** 被移除项在旧队列里的下标 */
  removedIndex: number
  /** 新队列长度（= 旧长度 - 1） */
  length: number
  mode: PlayMode
  random?: RandomSource
}): number {
  const { removedIndex, length, mode } = input
  if (length <= 0) return -1
  if (mode === 'shuffle') {
    const random = input.random ?? Math.random
    const value = random()
    const safe = Number.isFinite(value) ? Math.min(0.999999, Math.max(0, value)) : 0
    return Math.floor(safe * length)
  }
  return removedIndex >= length ? 0 : removedIndex
}

/**
 * 队列插入后把历史下标映射到新坐标系：插入点及其之后的所有下标都 +count。
 */
export function shiftHistoryForInsert(
  history: readonly number[],
  insertAt: number,
  count = 1,
): number[] {
  if (count <= 0) return [...history]
  return history.map((h) => (h >= insertAt ? h + count : h))
}

/** 随机历史栈容量上限 */
export const SHUFFLE_HISTORY_LIMIT = 32

/** 随机历史栈入栈（超出上限时丢弃最早记录） */
export function pushShuffleHistory(
  history: readonly number[],
  index: number,
  limit: number = SHUFFLE_HISTORY_LIMIT,
): number[] {
  if (index < 0) return [...history]
  const next = [...history, index]
  if (next.length <= limit) return next
  return next.slice(next.length - limit)
}

/** 清理随机历史栈里的越界项 */
export function pruneShuffleHistory(
  history: readonly number[],
  length: number,
): number[] {
  const kept = history.filter((i) => i >= 0 && i < length)
  return kept.length === history.length ? [...history] : kept
}

/**
 * 队列重排（moveInQueue）后，把旧下标映射到新下标。
 */
export function remapIndexAfterMove(index: number, from: number, to: number): number {
  if (from === to) return index
  if (index === from) return to
  if (from < index && to >= index) return index - 1
  if (from > index && to <= index) return index + 1
  return index
}

/**
 * 把「在可见列表里上下走 offset 格」换算成完整队列下标（跳过被隐藏的当前曲）。
 */
export function stepQueueIndex(input: {
  start: number
  offset: number
  length: number
  hidden: number
}): { target: number; steps: number } {
  const { start, offset, length, hidden } = input
  if (offset === 0) return { target: start, steps: 0 }
  const max = length - 1
  const step = offset > 0 ? 1 : -1
  let target = start
  let steps = 0
  let remaining = Math.abs(offset)
  while (remaining > 0) {
    let next = target + step
    if (next === hidden) next += step
    if (next < 0 || next > max) break
    target = next
    steps += step
    remaining--
  }
  return { target, steps }
}

/** 「下一首」是否可预测（仅 shuffle 不可预测） */
export function isDeterministicNext(mode: PlayMode): boolean {
  return mode !== 'shuffle'
}

/**
 * 队列抽屉要显示的「下一首」下标（与手动 next() 同源）。
 * - shuffle → -1
 * - list / single → 手动 next() 真正会播到的那一首（auto: false）
 */
export function nextSongIndex(input: {
  index: number
  length: number
  mode: PlayMode
}): number {
  if (!isDeterministicNext(input.mode)) return -1
  const next = computeNextIndex({ ...input, auto: false })
  return next === input.index ? -1 : next
}

/**
 * 队列条目的身份键（id + 小写 source 归一；空 id 返回空串）。
 * 同一首歌从不同音源解析出的播放链接不同，不能只按 id 判同。
 */
export function queueKey(song: { id: string; source?: string }): string {
  const id = typeof song.id === 'string' ? song.id.trim() : String(song.id ?? '').trim()
  if (id === '') return ''
  const source = typeof song.source === 'string' ? song.source.trim().toLowerCase() : ''
  return `${id}@${source}`
}

/** 两个队列条目是不是同一份（同非空 id + 同音源） */
export function sameQueueEntry(
  a: { id: string; source?: string },
  b: { id: string; source?: string },
): boolean {
  const ka = queueKey(a)
  return ka !== '' && ka === queueKey(b)
}

/**
 * 给重复条目生成跨重排稳定的列表 key（key#occurrence）。
 */
export function queueEntryKey(
  song: { id: string; source?: string },
  previous: readonly { id: string; source?: string }[],
): string {
  const key = queueKey(song)
  let occurrence = 0
  for (const item of previous) {
    if (queueKey(item) === key) occurrence++
  }
  return `${key}#${occurrence}`
}

/**
 * 单趟 O(n) 为整段列表生成跨重复曲/重排稳定的 React key。
 */
export function queueEntryKeys(
  songs: readonly { id: string; source?: string }[],
): string[] {
  const seen = new Map<string, number>()
  return songs.map((song) => {
    const key = queueKey(song)
    const occurrence = seen.get(key) ?? 0
    seen.set(key, occurrence + 1)
    return `${key}#${occurrence}`
  })
}

/**
 * 「下一首」微标文案（区分自动推进与手动切歌语义）：
 * - list → 「下一首」
 * - single → 「点 ▶▶ 播放」
 * - shuffle → null
 */
export function nextBadgeLabel(mode: PlayMode): string | null {
  if (mode === 'shuffle') return null
  if (mode === 'single') return '点 ▶▶ 播放'
  return '下一首'
}

/** 队列抽屉副标题里的播放模式提示 */
export function playbackModeHint(mode: PlayMode): string {
  if (mode === 'shuffle') return '随机播放中'
  if (mode === 'single') return '单曲循环：播完重复本曲'
  return '循环播放：播完从头继续'
}
