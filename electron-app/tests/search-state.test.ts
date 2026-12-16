// 搜索状态 store（src/state/searchState.ts）—— 跨卸载存活的锚点。
//
// 回归点：搜索状态原来放在 SearchView 组件内 useState，而路由切换会卸载重建
// SearchView（去歌单详情后按后退、进出专注模式），用户因此丢掉搜索结果、回到空搜索页。
// 对齐 Dart 端 lib/desktop/screens/desktop_search_screen.dart 的模块级 Riverpod provider。
//
// 这里直接测模块级 store（不依赖 electron / DOM）。要点：
//   - 过期响应必须丢弃（两次搜索的响应乱序回来时，只有最后一次能写状态）；
//   - resetSearch 保留 tab/scope，并让在途响应失效；
//   - 每次发布都是新对象引用（useSyncExternalStore 触发重渲染的前提）。

import assert from 'node:assert/strict'
import test, { beforeEach } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CHKSZ_KEY_MISSING,
  effectiveSearchScope,
  getSearchState,
  mapSearchError,
  partitionSearchArtists,
  resetSearch,
  runSearch,
  setSearchTab,
  subscribeSearch,
  useSearchState,
  type SearchRunner,
  type SearchState,
  type SearchTabId,
} from '../src/state/searchState'
import { ChkszApiKeyMissingError } from '../src/services/chksz'
import { MusicSearchScope, type Song } from '../src/services/models'
import type { MusicSearchScope as Scope } from '../src/services/models'

function song(id: string, resultType = 'song'): Song {
  return {
    id,
    title: `title-${id}`,
    artist: 'artist',
    source: 'Bilibili',
    duration: '03:00',
    resultType,
    songCount: 0,
    isFavorite: false,
    isCached: false,
    extra: {},
  }
}

function ids(): string[] {
  return getSearchState().results.map((s) => s.id)
}

/** 在任何 beforeEach 修改状态前捕获模块初始 tab，验证默认落在 'all' */
const INITIAL_TAB_SNAPSHOT = getSearchState().tab

/** 用空关键词跑一次，把 scope 也复位（resetSearch 按语义保留 scope） */
function resetStore(): void {
  void runSearch(async () => [], '', MusicSearchScope.All, 1, false)
  setSearchTab('all')
  resetSearch()
}

beforeEach(resetStore)

test('默认初始 Tab 为 all，且支持在 all / song / playlist 之间切换', () => {
  assert.equal(INITIAL_TAB_SNAPSHOT, 'all')
  assert.equal(getSearchState().tab, 'all')

  let notifications = 0
  const unsubscribe = subscribeSearch(() => {
    notifications += 1
  })

  setSearchTab('all')
  assert.equal(notifications, 0, '切到当前已选的 all Tab 不得重复发布')

  setSearchTab('song')
  assert.equal(getSearchState().tab, 'song')
  assert.equal(notifications, 1)

  setSearchTab('playlist')
  assert.equal(getSearchState().tab, 'playlist')
  assert.equal(notifications, 2)

  setSearchTab('all')
  assert.equal(getSearchState().tab, 'all')
  assert.equal(notifications, 3)

  unsubscribe()
})

test('effectiveSearchScope：全源聚合下按 Tab 自动映射 scope，指定具体音源时保持不变', () => {
  assert.equal(effectiveSearchScope('all', MusicSearchScope.All), MusicSearchScope.All)
  assert.equal(effectiveSearchScope('artist', MusicSearchScope.All), MusicSearchScope.All)
  assert.equal(effectiveSearchScope('song', MusicSearchScope.All), MusicSearchScope.MetadataSongs)
  assert.equal(
    effectiveSearchScope('playlist', MusicSearchScope.All),
    MusicSearchScope.BilibiliPlaylists,
  )

  const specificScopes: Scope[] = [
    MusicSearchScope.MetadataSongs,
    MusicSearchScope.BilibiliPlaylists,
    MusicSearchScope.ChkszSongs,
    MusicSearchScope.ChkszQqSongs,
    MusicSearchScope.ChkszKugouSongs,
  ]
  const tabs: SearchTabId[] = ['all', 'song', 'artist', 'playlist']
  for (const selected of specificScopes) {
    for (const tab of tabs) {
      assert.equal(
        effectiveSearchScope(tab, selected),
        selected,
        `指定音源 ${selected} 在 ${tab} Tab 下应保持原值`,
      )
    }
  }
})

test('partitionSearchArtists：精准/强前缀命中歌手置顶，搜歌名不误置顶', () => {
  const mkArtist = (id: string, title: string): Song => ({
    ...song(id, 'artist'),
    title,
    artist: title,
  })

  const aoa = mkArtist('a1', 'AOA')
  const a2a = mkArtist('a2', 'A2A')
  const jay = mkArtist('a3', '周杰伦')
  const taylor = mkArtist('a4', 'Taylor Swift')

  // 1) 忽略大小写与空白精准命中（即使不在首位也能挑出置顶）
  const exact = partitionSearchArtists(' aoa ', [a2a, aoa])
  assert.equal(exact.topArtist?.id, 'a1')
  assert.deepEqual(
    exact.otherArtists.map((a) => a.id),
    ['a2'],
  )

  // 2) 强前缀命中（周杰 -> 周杰伦，Taylor -> Taylor Swift）
  const prefixCn = partitionSearchArtists('周杰', [jay, a2a])
  assert.equal(prefixCn.topArtist?.id, 'a3')
  assert.deepEqual(
    prefixCn.otherArtists.map((a) => a.id),
    ['a2'],
  )

  const prefixEn = partitionSearchArtists('Taylor', [taylor])
  assert.equal(prefixEn.topArtist?.id, 'a4')
  assert.deepEqual(prefixEn.otherArtists, [])

  // 3) 搜具体歌名（与歌手名无关，或「歌手 歌名」复合词）不得置顶歌手
  const songQuery = partitionSearchArtists('夜曲', [jay, a2a])
  assert.equal(songQuery.topArtist, null)
  assert.deepEqual(
    songQuery.otherArtists.map((a) => a.id),
    ['a3', 'a2'],
  )

  const comboQuery = partitionSearchArtists('周杰伦 晴天', [jay])
  assert.equal(comboQuery.topArtist, null)
  assert.deepEqual(
    comboQuery.otherArtists.map((a) => a.id),
    ['a3'],
  )

  // 4) 空歌手列表与空查询边界
  assert.deepEqual(partitionSearchArtists('AOA', []), { topArtist: null, otherArtists: [] })
  assert.deepEqual(partitionSearchArtists('   ', [aoa]), { topArtist: null, otherArtists: [aoa] })
})

test('成功搜索：关键词 trim、结果/页码/加载态正确，订阅者被通知', async () => {
  const calls: Array<{ query: string; page: number; scope: Scope }> = []
  const runner: SearchRunner = async (query, page, scope) => {
    calls.push({ query, page, scope })
    return [song('1'), song('2')]
  }

  let notifications = 0
  const unsubscribe = subscribeSearch(() => {
    notifications += 1
  })

  await runSearch(runner, '  周杰伦  ', MusicSearchScope.ChkszSongs, 1, false)
  unsubscribe()

  const state = getSearchState()
  assert.equal(state.query, '周杰伦', '关键词应已 trim')
  assert.equal(state.scope, MusicSearchScope.ChkszSongs)
  assert.equal(state.page, 1)
  assert.deepEqual(ids(), ['1', '2'])
  assert.equal(state.loading, false)
  assert.equal(state.loadingMore, false)
  assert.equal(state.error, null)
  assert.equal(state.loadMoreError, null)

  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { query: '周杰伦', page: 1, scope: MusicSearchScope.ChkszSongs })
  assert.ok(notifications > 0, '订阅者应被通知')
})

test('跨「卸载」保留：搜索完再读 getSearchState() 仍是完整结果，引用稳定', async () => {
  const runner: SearchRunner = async () => [song('1'), song('2'), song('3')]
  await runSearch(runner, '关键字', MusicSearchScope.All, 1, false)

  // 等价于 SearchView 卸载后重新挂载：状态在模块级，重新读取仍完整。
  const afterRemount = getSearchState()
  assert.equal(afterRemount.query, '关键字')
  assert.deepEqual(afterRemount.results.map((s) => s.id), ['1', '2', '3'])

  // 快照引用稳定（useSyncExternalStore 的硬性要求）
  assert.equal(getSearchState(), getSearchState())
  assert.equal(getSearchState(), afterRemount)
})

test('过期响应丢弃：先发的搜索后 resolve，不得覆盖新搜索的结果', async () => {
  let resolveA!: (songs: Song[]) => void
  let resolveB!: (songs: Song[]) => void
  const runnerA: SearchRunner = () =>
    new Promise<Song[]>((resolve) => {
      resolveA = resolve
    })
  const runnerB: SearchRunner = () =>
    new Promise<Song[]>((resolve) => {
      resolveB = resolve
    })

  const pendingA = runSearch(runnerA, 'A', MusicSearchScope.All, 1, false) // 挂起
  const pendingB = runSearch(runnerB, 'B', MusicSearchScope.All, 1, false)

  resolveB([song('b')])
  await pendingB
  assert.deepEqual(ids(), ['b'], 'B 的结果应写回')

  resolveA([song('a')]) // A 迟到
  await pendingA
  assert.deepEqual(ids(), ['b'], '过期的 A 不得覆盖 B 的结果')
  assert.equal(getSearchState().query, 'B')
  assert.equal(getSearchState().loading, false)
})

test('追加分页：append=true 拼接结果并推进页码', async () => {
  await runSearch(async () => [song('1'), song('2')], 'x', MusicSearchScope.All, 1, false)
  await runSearch(async () => [song('3')], 'x', MusicSearchScope.All, 2, true)

  const state = getSearchState()
  assert.deepEqual(ids(), ['1', '2', '3'])
  assert.equal(state.page, 2)
  assert.equal(state.loadingMore, false)
  assert.equal(state.loading, false)
  assert.equal(state.error, null)
  assert.equal(state.loadMoreError, null)
})

test('追加失败：保留已有结果与 error=null，只设置 loadMoreError 且页码不推进', async () => {
  await runSearch(async () => [song('1'), song('2')], 'x', MusicSearchScope.All, 1, false)
  await runSearch(
    async () => {
      throw new Error('网络错误')
    },
    'x',
    MusicSearchScope.All,
    2,
    true,
  )

  const state = getSearchState()
  assert.deepEqual(ids(), ['1', '2'], '加载更多失败不应清空已有结果')
  assert.equal(state.error, null, '加载更多失败不得写入首屏 error')
  assert.equal(state.loadMoreError, '网络错误')
  assert.equal(state.loadingMore, false)
  assert.equal(state.page, 1, '失败时页码不推进')
})

test('loadMoreError 归零：加载更多重试成功 / 新搜索 / 空关键词 / resetSearch 后清空', async () => {
  const failLoadMore = async () => {
    await runSearch(async () => [song('1'), song('2')], 'x', MusicSearchScope.All, 1, false)
    await runSearch(
      async () => {
        throw new Error('临时失败')
      },
      'x',
      MusicSearchScope.All,
      2,
      true,
    )
    assert.equal(getSearchState().loadMoreError, '临时失败')
  }

  // 1) 加载更多重试：启动时先清 loadMoreError，成功后保持为 null 且页码推进
  await failLoadMore()
  let resolveRetry!: (songs: Song[]) => void
  const retryPromise = runSearch(
    () =>
      new Promise<Song[]>((resolve) => {
        resolveRetry = resolve
      }),
    'x',
    MusicSearchScope.All,
    2,
    true,
  )
  assert.equal(getSearchState().loadingMore, true)
  assert.equal(getSearchState().loadMoreError, null, '发起重试时应先清空 loadMoreError')
  resolveRetry([song('3')])
  await retryPromise
  assert.equal(getSearchState().loadMoreError, null)
  assert.equal(getSearchState().error, null)
  assert.equal(getSearchState().page, 2)
  assert.deepEqual(ids(), ['1', '2', '3'])

  // 2) 新搜索（成功与失败）均归零 loadMoreError
  await failLoadMore()
  await runSearch(async () => [song('9')], 'y', MusicSearchScope.All, 1, false)
  assert.equal(getSearchState().loadMoreError, null)
  assert.equal(getSearchState().error, null)

  await failLoadMore()
  await runSearch(
    async () => {
      throw new Error('首屏失败')
    },
    'y',
    MusicSearchScope.All,
    1,
    false,
  )
  assert.equal(getSearchState().error, '首屏失败')
  assert.equal(getSearchState().loadMoreError, null, '新搜索失败时 loadMoreError 也应归零')

  // 3) 空关键词归零 loadMoreError
  await failLoadMore()
  await runSearch(async () => [], '   ', MusicSearchScope.All, 1, false)
  assert.equal(getSearchState().loadMoreError, null)

  // 4) resetSearch 归零 loadMoreError
  await failLoadMore()
  resetSearch()
  assert.equal(getSearchState().loadMoreError, null)
  assert.equal(getSearchState().error, null)
})

test('空关键词：不发请求、状态清空，但 scope 仍被更新', async () => {
  let calls = 0
  await runSearch(
    async () => {
      calls += 1
      return [song('1')]
    },
    '先搜一次',
    MusicSearchScope.All,
    1,
    false,
  )
  assert.equal(calls, 1)

  await runSearch(
    async () => {
      calls += 1
      return [song('9')]
    },
    '   ',
    MusicSearchScope.ChkszSongs,
    1,
    false,
  )
  assert.equal(calls, 1, '空关键词不得发请求')

  const state = getSearchState()
  assert.equal(state.query, '')
  assert.deepEqual(state.results, [])
  assert.equal(state.page, 1)
  assert.equal(state.error, null)
  assert.equal(state.loading, false)
  assert.equal(state.loadingMore, false)
  assert.equal(state.scope, MusicSearchScope.ChkszSongs, 'scope 仍应更新')
})

test('空关键词：只发布一次，不出现 loading/loadingMore 中间态', async () => {
  const snapshots: SearchState[] = []
  const unsubscribe = subscribeSearch(() => snapshots.push(getSearchState()))

  let calls = 0
  await runSearch(
    async () => {
      calls += 1
      return [song('9')]
    },
    '   ',
    MusicSearchScope.ChkszSongs,
    1,
    false,
  )
  unsubscribe()

  assert.equal(calls, 0, '空关键词不得发请求')
  assert.equal(snapshots.length, 1, '空关键词应只发布一次（不要先发 loading 再发复位）')
  assert.ok(
    snapshots.every((s) => !s.loading && !s.loadingMore),
    '不得出现 loading / loadingMore 中间态',
  )

  const last = getSearchState()
  assert.equal(last.query, '')
  assert.deepEqual(last.results, [])
  assert.equal(last.page, 1)
  assert.equal(last.error, null)
  assert.equal(last.scope, MusicSearchScope.ChkszSongs, 'scope 仍应更新')
})

test('空关键词 + append=true：也走完整复位（清空结果、页码回 1）', async () => {
  await runSearch(async () => [song('1'), song('2')], 'x', MusicSearchScope.All, 1, false)
  assert.equal(getSearchState().results.length, 2)

  let calls = 0
  await runSearch(
    async () => {
      calls += 1
      return [song('9')]
    },
    '  ',
    MusicSearchScope.All,
    2,
    true,
  )
  assert.equal(calls, 0, '空关键词不得发请求')

  const state = getSearchState()
  assert.deepEqual(state.results, [], 'append 形式的空关键词也要清空结果，而不是保留')
  assert.equal(state.page, 1)
  assert.equal(state.error, null)
  assert.equal(state.loading, false)
  assert.equal(state.loadingMore, false)
  assert.equal(state.query, '')
})

test('错误映射：仅 ChKSz 密钥/未启用/未授权映射为 CHKSZ_KEY_MISSING，网络/限流/超时等原样保留', async () => {
  const keyErrors: unknown[] = [
    new ChkszApiKeyMissingError(),
    new Error('ChKSz 未配置 API Key'),
    new Error('ChKSz 未启用'),
    new Error('ChKSz API 密钥无效或未授权，请在设置中检查'),
    new Error('Invalid API Key provided'),
  ]
  for (const err of keyErrors) {
    assert.equal(mapSearchError(err), CHKSZ_KEY_MISSING)
    await runSearch(
      async () => {
        throw err
      },
      'x',
      MusicSearchScope.All,
      1,
      false,
    )
    assert.equal(getSearchState().error, CHKSZ_KEY_MISSING)
    assert.equal(getSearchState().loadMoreError, null)
    assert.equal(getSearchState().loading, false)
    assert.deepEqual(getSearchState().results, [])
  }

  const nonKeyErrors = [
    'ChKSz 请求失败 (HTTP 502)',
    'ChKSz 请求过于频繁，请稍后重试（HTTP 429）',
    'ChKSz 请求超时 (12000ms)',
    'ChKSz 请求失败 (HTTP 连接错误)',
    '搜索接口 500',
  ]
  for (const msg of nonKeyErrors) {
    assert.equal(mapSearchError(new Error(msg)), msg)
    await runSearch(
      async () => {
        throw new Error(msg)
      },
      'x',
      MusicSearchScope.All,
      1,
      false,
    )
    assert.equal(getSearchState().error, msg, `非密钥错误不应被误判: ${msg}`)
    assert.equal(getSearchState().loadMoreError, null)
  }

  await runSearch(
    async () => {
      throw '搜索服务开小差了'
    },
    'x',
    MusicSearchScope.All,
    1,
    false,
  )
  assert.equal(getSearchState().error, '搜索服务开小差了', '非 Error 中文字符串也要保留')

  await runSearch(
    async () => {
      throw 'plain string failure'
    },
    'x',
    MusicSearchScope.All,
    1,
    false,
  )
  assert.equal(getSearchState().error, '搜索失败，请稍后重试', '纯英文异常不得直接暴露给用户')

  // 加载更多遇到 ChkszApiKeyMissingError 时写入 loadMoreError，保持首屏结果与 error=null
  await runSearch(async () => [song('1')], 'x', MusicSearchScope.All, 1, false)
  await runSearch(
    async () => {
      throw new ChkszApiKeyMissingError()
    },
    'x',
    MusicSearchScope.All,
    2,
    true,
  )
  assert.deepEqual(ids(), ['1'])
  assert.equal(getSearchState().error, null)
  assert.equal(getSearchState().loadMoreError, CHKSZ_KEY_MISSING)
})

test('setSearchTab：同值不发布；resetSearch 保留 tab/scope 并让在途响应失效', async () => {
  let notifications = 0
  const unsubscribe = subscribeSearch(() => {
    notifications += 1
  })

  setSearchTab('playlist')
  assert.equal(getSearchState().tab, 'playlist')
  const afterFirst = notifications

  setSearchTab('playlist') // 同值：不发布
  assert.equal(notifications, afterFirst, '同值不得重复发布')

  await runSearch(async () => [song('1')], 'x', MusicSearchScope.BilibiliPlaylists, 1, false)
  assert.equal(getSearchState().results.length, 1)

  resetSearch()
  const state = getSearchState()
  assert.equal(state.query, '')
  assert.deepEqual(state.results, [])
  assert.equal(state.page, 1)
  assert.equal(state.error, null)
  assert.equal(state.loading, false)
  assert.equal(state.loadingMore, false)
  assert.equal(state.tab, 'playlist', 'reset 保留选中的 Tab')
  assert.equal(state.scope, MusicSearchScope.BilibiliPlaylists, 'reset 保留音源范围')

  unsubscribe()

  // reset 之后，reset 之前发起的在途响应回来也不得写状态
  let resolveStale!: (songs: Song[]) => void
  const pending = runSearch(
    () =>
      new Promise<Song[]>((resolve) => {
        resolveStale = resolve
      }),
    'stale',
    MusicSearchScope.All,
    1,
    false,
  )
  resetSearch()
  resolveStale([song('stale')])
  await pending

  assert.deepEqual(getSearchState().results, [], 'reset 后的过期响应不得回填')
  assert.equal(getSearchState().query, '')
})

test('useSearchState：真实渲染读到 store，未变化时快照引用稳定', async () => {
  const captured: Array<ReturnType<typeof useSearchState>> = []
  function Probe() {
    captured.push(useSearchState())
    return createElement('span', null, String(captured[captured.length - 1].results.length))
  }
  const read = () => {
    captured.length = 0
    renderToStaticMarkup(createElement(Probe))
    return captured[0]
  }

  await runSearch(async () => [song('1'), song('2')], 'hook', MusicSearchScope.All, 1, false)

  const first = read()
  assert.equal(first.query, 'hook')
  assert.equal(first.results.length, 2)

  const second = read()
  assert.equal(second, first, '状态未变化时快照引用应稳定')
})
