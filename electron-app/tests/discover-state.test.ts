// 精选（发现中心）跨卸载状态与快捷主题分类回归测试。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getDiscoverState,
  resetDiscoverState,
  setDiscoverState,
  subscribeDiscoverState,
} from '../src/state/discoverState'
import { BROWSE_CATEGORIES, genreByKey } from '../src/state/genres'

const FEATURED_QUICK_CATEGORY_KEYS = [
  'chinese',
  'western',
  'cantonese',
  'pop',
  'classic',
  'workout',
  'driving',
  'night',
] as const

test('discoverState 默认快照符合预期', () => {
  resetDiscoverState()
  assert.deepEqual(getDiscoverState(), {
    tab: 'featured',
    chartKey: 'hot',
    playlistGroup: 'all',
    playlistCategoryKey: 'all',
    artistArea: 'all',
    artistSex: 'all',
    artistInitial: 'hot',
  })
})

test('setDiscoverState 局部更新仅覆盖目标字段并通知订阅者', () => {
  resetDiscoverState()
  let calls = 0
  const unsub = subscribeDiscoverState(() => {
    calls += 1
  })
  try {
    const next = setDiscoverState({ tab: 'artists', artistArea: 'hk_tw', artistInitial: 'J' })
    assert.equal(calls, 1)
    assert.deepEqual(next, {
      tab: 'artists',
      chartKey: 'hot',
      playlistGroup: 'all',
      playlistCategoryKey: 'all',
      artistArea: 'hk_tw',
      artistSex: 'all',
      artistInitial: 'J',
    })
    assert.strictEqual(getDiscoverState(), next)

    const next2 = setDiscoverState({ chartKey: 'soar', playlistCategoryKey: 'pop' })
    assert.equal(calls, 2)
    assert.equal(next2.tab, 'artists')
    assert.equal(next2.artistArea, 'hk_tw')
    assert.equal(next2.chartKey, 'soar')
    assert.equal(next2.playlistCategoryKey, 'pop')
  } finally {
    unsub()
    resetDiscoverState()
  }
})

test('setDiscoverState 值未变化时不触发监听且保持同一引用', () => {
  resetDiscoverState()
  let calls = 0
  const unsub = subscribeDiscoverState(() => {
    calls += 1
  })
  try {
    const before = getDiscoverState()
    const after = setDiscoverState({ tab: 'featured', chartKey: 'hot' })
    assert.equal(calls, 0)
    assert.strictEqual(after, before)

    const emptyPatch = setDiscoverState({})
    assert.equal(calls, 0)
    assert.strictEqual(emptyPatch, before)
  } finally {
    unsub()
    resetDiscoverState()
  }
})

test('resetDiscoverState 将所有筛选字段恢复默认并通知订阅者', () => {
  resetDiscoverState()
  setDiscoverState({
    tab: 'playlists',
    chartKey: 'original',
    playlistGroup: 'scene',
    playlistCategoryKey: 'night',
    artistArea: 'japan',
    artistSex: 'female',
    artistInitial: 'A',
  })

  let calls = 0
  const unsub = subscribeDiscoverState(() => {
    calls += 1
  })
  try {
    resetDiscoverState()
    assert.equal(calls, 1)
    assert.deepEqual(getDiscoverState(), {
      tab: 'featured',
      chartKey: 'hot',
      playlistGroup: 'all',
      playlistCategoryKey: 'all',
      artistArea: 'all',
      artistSex: 'all',
      artistInitial: 'hot',
    })
    // 再次 reset 无变化，不重复触发
    resetDiscoverState()
    assert.equal(calls, 1)
  } finally {
    unsub()
  }
})

test('8 个精选快捷主题分类全部存在于 BROWSE_CATEGORIES 且可由 genreByKey 解析', () => {
  const browseKeySet = new Set(BROWSE_CATEGORIES.map((cat) => cat.key))
  for (const key of FEATURED_QUICK_CATEGORY_KEYS) {
    assert.ok(browseKeySet.has(key), `BROWSE_CATEGORIES 缺少分类 key: ${key}`)
    const resolved = genreByKey(key)
    assert.ok(resolved != null, `genreByKey(${key}) 返回 undefined`)
    assert.ok(resolved.label.trim().length > 0, `分类 ${key} 缺少 label`)
    assert.ok(resolved.neteaseCat.trim().length > 0, `分类 ${key} 缺少 neteaseCat`)
  }
})
