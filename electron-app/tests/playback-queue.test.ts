/**
 * 播放队列纯逻辑与队列变更 reducer 单元测试。
 * 覆盖 playbackQueue.ts 与 queueTransitions.ts 全部核心纯函数与边界条件。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SHUFFLE_HISTORY_LIMIT,
  clampIndex,
  computeNextIndex,
  computePreviousIndex,
  isDeterministicNext,
  nextBadgeLabel,
  nextIndexAfterRemove,
  nextSongIndex,
  playbackModeHint,
  pruneShuffleHistory,
  pushShuffleHistory,
  queueEntryKey,
  queueEntryKeys,
  queueKey,
  remapIndexAfterMove,
  resolvePrevious,
  sameQueueEntry,
  shiftHistoryForInsert,
  stepQueueIndex,
} from '../src/state/playbackQueue'
import {
  clearQueueKeepingCurrent,
  insertQueueEntry,
  insertQueueNextEntries,
  insertQueueNextEntry,
  moveQueueEntry,
  removeQueueEntry,
} from '../src/state/queueTransitions'

// ==================== playbackQueue.ts ====================

test('clampIndex 收敛越界、负值、非有限数与空队列', () => {
  assert.equal(clampIndex(0, 0), -1)
  assert.equal(clampIndex(2, -1), -1)
  assert.equal(clampIndex(-5, 4), 0)
  assert.equal(clampIndex(9, 4), 3)
  assert.equal(clampIndex(1.9, 4), 1)
  assert.equal(clampIndex(Number.NaN, 4), 0)
  assert.equal(clampIndex(Number.POSITIVE_INFINITY, 4), 0)
})

test('computeNextIndex 覆盖 list / single(auto vs manual) / shuffle 与边界', () => {
  assert.equal(computeNextIndex({ index: 0, length: 0, mode: 'list' }), -1)
  assert.equal(computeNextIndex({ index: 0, length: 1, mode: 'list' }), 0)
  assert.equal(computeNextIndex({ index: -1, length: 3, mode: 'list' }), 0)

  // list：顺序推进并末尾回绕
  assert.equal(computeNextIndex({ index: 0, length: 3, mode: 'list' }), 1)
  assert.equal(computeNextIndex({ index: 2, length: 3, mode: 'list' }), 0)

  // single：自动播完重复本曲，手动跳过前进并回绕
  assert.equal(computeNextIndex({ index: 1, length: 3, mode: 'single', auto: true }), 1)
  assert.equal(computeNextIndex({ index: 1, length: 3, mode: 'single', auto: false }), 2)
  assert.equal(computeNextIndex({ index: 2, length: 3, mode: 'single', auto: false }), 0)

  // shuffle：永不等于当前曲，退化随机源也不会死循环
  for (const r of [0, 0.5, 0.99999, Number.NaN]) {
    const next = computeNextIndex({ index: 1, length: 3, mode: 'shuffle', random: () => r })
    assert.notEqual(next, 1)
    assert.ok(next >= 0 && next < 3)
  }
  assert.equal(computeNextIndex({ index: 1, length: 3, mode: 'shuffle', random: () => 0 }), 0)
  assert.equal(computeNextIndex({ index: 1, length: 3, mode: 'shuffle', random: () => 0.99 }), 2)
})

test('resolvePrevious / computePreviousIndex 覆盖回绕、历史回溯与失效项清理', () => {
  assert.deepEqual(resolvePrevious({ index: 0, length: 0, mode: 'list' }), {
    target: -1,
    history: [],
  })
  assert.deepEqual(resolvePrevious({ index: -1, length: 3, mode: 'list' }), {
    target: 0,
    history: [],
  })
  assert.equal(computePreviousIndex({ index: 0, length: 4, mode: 'list' }), 3)
  assert.equal(computePreviousIndex({ index: 2, length: 4, mode: 'single' }), 1)

  // shuffle：从栈顶向下扫描，跳过越界和等于当前曲的项，并连带丢弃
  const res = resolvePrevious({
    index: 1,
    length: 4,
    mode: 'shuffle',
    shuffleHistory: [0, 2, 99, 1],
  })
  assert.deepEqual(res, { target: 2, history: [0] })

  // 历史里没有合法候选 → 退回随机另一首并清理越界项
  const fallback = resolvePrevious({
    index: 1,
    length: 3,
    mode: 'shuffle',
    shuffleHistory: [1, 88],
    random: () => 0.9,
  })
  assert.equal(fallback.target, 2)
  assert.deepEqual(fallback.history, [1])
})

test('nextIndexAfterRemove 保持与 next() 同向（末尾回绕而非回退）', () => {
  assert.equal(nextIndexAfterRemove({ removedIndex: 0, length: 0, mode: 'list' }), -1)
  assert.equal(nextIndexAfterRemove({ removedIndex: 1, length: 3, mode: 'list' }), 1)
  assert.equal(nextIndexAfterRemove({ removedIndex: 3, length: 3, mode: 'list' }), 0)
  assert.equal(nextIndexAfterRemove({ removedIndex: 2, length: 2, mode: 'single' }), 0)
  assert.equal(
    nextIndexAfterRemove({ removedIndex: 1, length: 4, mode: 'shuffle', random: () => 0.5 }),
    2,
  )
})

test('历史栈辅助函数：push / prune / shift / remap', () => {
  assert.deepEqual(pushShuffleHistory([1, 2], -1), [1, 2])
  const full = Array.from({ length: SHUFFLE_HISTORY_LIMIT }, (_, i) => i)
  const pushed = pushShuffleHistory(full, 99)
  assert.equal(pushed.length, SHUFFLE_HISTORY_LIMIT)
  assert.equal(pushed[0], 1)
  assert.equal(pushed[pushed.length - 1], 99)

  assert.deepEqual(pruneShuffleHistory([-1, 0, 2, 3, 5], 3), [0, 2])
  assert.deepEqual(shiftHistoryForInsert([0, 1, 2, 4], 2, 3), [0, 1, 5, 7])
  assert.deepEqual(shiftHistoryForInsert([0, 1], 0, 0), [0, 1])

  // remapIndexAfterMove：向下移 1 -> 3
  assert.equal(remapIndexAfterMove(0, 1, 3), 0)
  assert.equal(remapIndexAfterMove(1, 1, 3), 3)
  assert.equal(remapIndexAfterMove(2, 1, 3), 1)
  assert.equal(remapIndexAfterMove(3, 1, 3), 2)
  // 向上移 3 -> 1
  assert.equal(remapIndexAfterMove(0, 3, 1), 0)
  assert.equal(remapIndexAfterMove(1, 3, 1), 2)
  assert.equal(remapIndexAfterMove(2, 3, 1), 3)
  assert.equal(remapIndexAfterMove(3, 3, 1), 1)
})

test('stepQueueIndex 跳过被隐藏的当前曲且不越界', () => {
  assert.deepEqual(stepQueueIndex({ start: 2, offset: -1, length: 4, hidden: 1 }), {
    target: 0,
    steps: -1,
  })
  assert.deepEqual(stepQueueIndex({ start: 0, offset: 1, length: 4, hidden: 1 }), {
    target: 2,
    steps: 1,
  })
  // 顶格被隐藏时无法再上移
  assert.deepEqual(stepQueueIndex({ start: 1, offset: -1, length: 3, hidden: 0 }), {
    target: 1,
    steps: 0,
  })
})

test('界面语义辅助：isDeterministicNext / nextSongIndex / nextBadgeLabel / playbackModeHint', () => {
  assert.equal(isDeterministicNext('list'), true)
  assert.equal(isDeterministicNext('single'), true)
  assert.equal(isDeterministicNext('shuffle'), false)

  assert.equal(nextSongIndex({ index: 2, length: 3, mode: 'list' }), 0)
  assert.equal(nextSongIndex({ index: 0, length: 3, mode: 'single' }), 1)
  assert.equal(nextSongIndex({ index: 0, length: 1, mode: 'list' }), -1)
  assert.equal(nextSongIndex({ index: 0, length: 3, mode: 'shuffle' }), -1)

  assert.equal(nextBadgeLabel('list'), '下一首')
  assert.equal(nextBadgeLabel('single'), '点 ▶▶ 播放')
  assert.equal(nextBadgeLabel('shuffle'), null)

  assert.equal(playbackModeHint('list'), '循环播放：播完从头继续')
  assert.equal(playbackModeHint('single'), '单曲循环：播完重复本曲')
  assert.equal(playbackModeHint('shuffle'), '随机播放中')
})

test('身份键与稳定列表键：queueKey / sameQueueEntry / queueEntryKey / queueEntryKeys', () => {
  assert.equal(queueKey({ id: ' 101 ', source: 'Bilibili' }), '101@bilibili')
  assert.equal(queueKey({ id: '   ', source: 'ChKSz' }), '')

  assert.equal(
    sameQueueEntry({ id: '101', source: 'ChKSz' }, { id: ' 101 ', source: 'chksz' }),
    true,
  )
  assert.equal(
    sameQueueEntry({ id: '101', source: 'ChKSz' }, { id: '101', source: 'Bilibili' }),
    false,
  )
  assert.equal(sameQueueEntry({ id: '', source: 'ChKSz' }, { id: '', source: 'ChKSz' }), false)

  const list = [
    { id: 'a', source: 'ChKSz' },
    { id: 'b', source: 'Bilibili' },
    { id: 'a', source: 'chksz' },
    { id: 'a', source: 'Netease' },
  ]
  assert.deepEqual(queueEntryKeys(list), [
    'a@chksz#0',
    'b@bilibili#0',
    'a@chksz#1',
    'a@netease#0',
  ])
  assert.equal(queueEntryKey(list[2], list.slice(0, 2)), 'a@chksz#1')
})

// ==================== queueTransitions.ts ====================

test('moveQueueEntry 同步重排队列、当前曲下标与随机历史栈', () => {
  const base = { queue: ['A', 'B', 'C', 'D'], index: 1, history: [0, 3, 2] }

  // 非法参数返回 null
  assert.equal(moveQueueEntry({ ...base, from: 1, to: 1 }), null)
  assert.equal(moveQueueEntry({ ...base, from: -1, to: 2 }), null)
  assert.equal(moveQueueEntry({ ...base, from: 1, to: 4 }), null)
  assert.equal(moveQueueEntry({ ...base, from: 1.5, to: 2 }), null)

  // 拖动当前曲 B(1) 到末尾(3)
  const movedCurrent = moveQueueEntry({ ...base, from: 1, to: 3 })
  assert.deepEqual(movedCurrent, {
    queue: ['A', 'C', 'D', 'B'],
    index: 3,
    history: [0, 2, 1],
  })

  // 拖动 D(3) 跨过当前曲到队首(0)
  const movedAcross = moveQueueEntry({ ...base, from: 3, to: 0 })
  assert.deepEqual(movedAcross, {
    queue: ['D', 'A', 'B', 'C'],
    index: 2,
    history: [1, 0, 3],
  })
})

test('insertQueueEntry 在指定位置插歌并平移历史（仅 shuffle 压旧当前曲）', () => {
  const shufflePatch = insertQueueEntry({
    queue: ['A', 'B', 'C'],
    index: 1,
    history: [0, 2],
    song: 'X',
    mode: 'shuffle',
  })
  assert.deepEqual(shufflePatch, {
    queue: ['A', 'B', 'X', 'C'],
    index: 2,
    history: [0, 3, 1],
  })

  const listPatch = insertQueueEntry({
    queue: ['A', 'B', 'C'],
    index: 1,
    history: [0, 2],
    song: 'X',
    mode: 'list',
  })
  assert.deepEqual(listPatch, {
    queue: ['A', 'B', 'X', 'C'],
    index: 2,
    history: [0, 3],
  })
})

test('insertQueueNextEntry / insertQueueNextEntries 插入当前曲之后且不切歌', () => {
  // 有当前曲
  const batch = insertQueueNextEntries({
    queue: ['A', 'B', 'C'],
    index: 0,
    history: [0, 1, 2],
    songs: ['X', 'Y'],
  })
  assert.deepEqual(batch, {
    queue: ['A', 'X', 'Y', 'B', 'C'],
    index: 0,
    history: [0, 3, 4],
  })

  // 无当前曲（空队列或 index=-1）插队首
  const onEmpty = insertQueueNextEntry({
    queue: [],
    index: -1,
    history: [],
    song: 'X',
  })
  assert.deepEqual(onEmpty, { queue: ['X'], index: -1, history: [] })

  // 空批量原样浅拷贝
  const noop = insertQueueNextEntries({
    queue: ['A'],
    index: 0,
    history: [0],
    songs: [],
  })
  assert.deepEqual(noop, { queue: ['A'], index: 0, history: [0] })
})

test('removeQueueEntry 覆盖移除当前曲（中间/末尾/删空）与非当前曲', () => {
  assert.equal(
    removeQueueEntry({ queue: ['A'], index: 0, history: [], target: 5, mode: 'list' }),
    null,
  )

  // 删空
  assert.deepEqual(
    removeQueueEntry({ queue: ['A'], index: 0, history: [0], target: 0, mode: 'list' }),
    { queue: [], index: -1, history: [], restartPlayback: true },
  )

  // 移除中间当前曲 → 切到同位置（原下一首）
  assert.deepEqual(
    removeQueueEntry({
      queue: ['A', 'B', 'C'],
      index: 1,
      history: [0, 1, 2],
      target: 1,
      mode: 'list',
    }),
    { queue: ['A', 'C'], index: 1, history: [0, 1], restartPlayback: true },
  )

  // 移除末尾当前曲 → list 回绕到 0
  assert.deepEqual(
    removeQueueEntry({
      queue: ['A', 'B', 'C'],
      index: 2,
      history: [0, 1],
      target: 2,
      mode: 'list',
    }),
    { queue: ['A', 'B'], index: 0, history: [0, 1], restartPlayback: true },
  )

  // 移除当前曲之前的一项 → index - 1，不中断播放
  assert.deepEqual(
    removeQueueEntry({
      queue: ['A', 'B', 'C'],
      index: 2,
      history: [0, 1, 2],
      target: 0,
      mode: 'shuffle',
    }),
    { queue: ['B', 'C'], index: 1, history: [0, 1], restartPlayback: false },
  )

  // 移除当前曲之后的一项 → index 不变，不中断播放
  assert.deepEqual(
    removeQueueEntry({
      queue: ['A', 'B', 'C'],
      index: 0,
      history: [1, 2],
      target: 2,
      mode: 'list',
    }),
    { queue: ['A', 'B'], index: 0, history: [1], restartPlayback: false },
  )
})

test('clearQueueKeepingCurrent 保留当前曲继续播放，无当前曲则清空', () => {
  assert.deepEqual(
    clearQueueKeepingCurrent({ queue: ['A', 'B', 'C'], index: 1, history: [0, 2] }),
    { queue: ['B'], index: 0, history: [] },
  )
  assert.deepEqual(
    clearQueueKeepingCurrent({ queue: ['A', 'B'], index: -1, history: [0] }),
    { queue: [], index: -1, history: [] },
  )
})
