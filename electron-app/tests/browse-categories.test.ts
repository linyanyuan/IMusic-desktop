// 搜索页 36 项浏览分类与 17 项核心口味白名单（src/state/genres.ts）的回归测试。

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BROWSE_CATEGORIES,
  BROWSE_CATEGORY_GROUPS,
  GENRES,
  MAX_TASTE_GENRES,
  genreByKey,
  genreLabel,
  neteaseCatsForGenreKeys,
  normalizeGenreKeys,
} from '../src/state/genres'

test('GENRES 保持 17 项核心口味白名单，BROWSE_CATEGORIES 在 4 个合法分组下覆盖全部 36 个不重复分类', () => {
  assert.equal(GENRES.length, 17)

  const validGroups = new Set(BROWSE_CATEGORY_GROUPS.map((g) => g.key))
  assert.deepEqual([...validGroups], ['style', 'scene', 'mood', 'theme'])
  for (const group of BROWSE_CATEGORY_GROUPS) {
    assert.ok(group.label.trim() !== '', `分组 ${group.key} 缺少展示名`)
  }

  assert.equal(BROWSE_CATEGORIES.length, 36)
  const seenKeys = new Set<string>()
  const countsByGroup = new Map<string, number>()

  for (const cat of BROWSE_CATEGORIES) {
    assert.ok(cat.key.trim() !== '', '分类 key 不能为空')
    assert.ok(!seenKeys.has(cat.key), `分类 key 重复: ${cat.key}`)
    seenKeys.add(cat.key)

    assert.ok(validGroups.has(cat.group), `非法分组: ${cat.group}`)
    assert.ok(cat.label.trim() !== '', `分类 ${cat.key} 缺少展示名`)
    assert.ok(cat.neteaseCat.trim() !== '', `分类 ${cat.key} 缺少网易云分类名`)

    countsByGroup.set(cat.group, (countsByGroup.get(cat.group) ?? 0) + 1)
  }

  // 所有 17 项核心 GENRES 必须全部出现在 BROWSE_CATEGORIES 中
  for (const genre of GENRES) {
    assert.ok(seenKeys.has(genre.key), `核心分类 ${genre.key} 缺失于 BROWSE_CATEGORIES`)
  }

  assert.equal(countsByGroup.get('style'), 15)
  assert.equal(countsByGroup.get('scene'), 6)
  assert.equal(countsByGroup.get('mood'), 6)
  assert.equal(countsByGroup.get('theme'), 9)
})

test('genreByKey / genreLabel / neteaseCatsForGenreKeys 完整覆盖全部 36 项浏览分类', () => {
  for (const cat of BROWSE_CATEGORIES) {
    const found = genreByKey(cat.key)
    assert.ok(found != null, `genreByKey 应能解析分类 ${cat.key}`)
    assert.equal(found.label, cat.label)
    assert.equal(found.neteaseCat, cat.neteaseCat)
    assert.equal(genreLabel(cat.key), cat.label)
  }

  const allCats = neteaseCatsForGenreKeys(BROWSE_CATEGORIES.map((c) => c.key))
  assert.equal(allCats.length, 36)
  assert.deepEqual(
    neteaseCatsForGenreKeys(['driving', 'ost', 'nostalgia', 'unknown-cat', 'driving', 'focus']),
    ['驾车', '影视原声', '怀旧', '轻音乐'],
  )
})

test('normalizeGenreKeys 严格拒绝全部扩展浏览分类，仅接受 17 项核心口味白名单', () => {
  const coreKeys = new Set(GENRES.map((g) => g.key))
  const extraKeys = BROWSE_CATEGORIES.map((c) => c.key).filter((key) => !coreKeys.has(key))
  assert.equal(extraKeys.length, 19)

  // 全部 19 项扩展分类单独与批量传入均应被过滤为空
  assert.deepEqual(normalizeGenreKeys(extraKeys), [])
  for (const key of extraKeys) {
    assert.deepEqual(normalizeGenreKeys([key]), [], `扩展浏览分类 ${key} 不得进入口味白名单`)
  }

  // 混合输入只保留合法核心项，去重保序且遵守上限
  assert.deepEqual(
    normalizeGenreKeys(['pop', 'driving', 'ost', 'nostalgia', 'rock', 'ktv', 'pop']),
    ['pop', 'rock'],
  )
  assert.equal(normalizeGenreKeys(GENRES.map((g) => g.key)).length, MAX_TASTE_GENRES)
})
