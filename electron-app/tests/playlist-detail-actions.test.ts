// 歌单详情「歌曲更多菜单」的两个入口 —— 行为锚点，不是源码子串断言。
//
// 背景（真实回归）：收藏来的歌单 / 远端歌单 / 我喜欢的音乐，详情页里歌曲更多菜单中
// 没有「添加到歌单」。原因是 PlaylistDetailView 把 onAddToPlaylist 和 onRemove 一起挂在了
// `editable` 上：远端歌单 editable=false、收藏来的歌单（isCollected=true）也 false，
// 于是连「把这首歌加进我自己的歌单」一并没了 —— 而这个动作根本不改来源歌单。
//
// 行为基准：Dart 端 lib/desktop/screens/desktop_playlist_detail_screen.dart 1021~1107 ——
// 更多菜单里「添加到歌单」常显，只有「从歌单移除」判 widget.canRemoveFromPlaylist。
//
// 锁定方式：用 typescript 自己的 transpileModule 把真实的 src/views/PlaylistDetailView.tsx
// 编成 CJS + 经典 JSX，在受控 vm 里配一套最小 hooks 运行时，执行**真实的组件函数**，
// 然后检查它实际传给 SongTable 的 props，并真的去点这些回调，看它们是不是通到
// AddToPlaylistModal / library.removeSongsFromPlaylist。源码是本地受信任文件，不接外部输入。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

import type { Song } from '../src/services/models'
import * as songUtils from '../src/state/songUtils'

// 测试先被 esbuild 打成 tests/dist/*.cjs，import.meta.url 不可用，按包根（npm test 的 cwd）定位
const PACKAGE_ROOT = process.cwd()
const VIEW_FILE = path.resolve(PACKAGE_ROOT, 'src/views/PlaylistDetailView.tsx')

// 用 typescript 自己的解析器/转换器（不静态 import，避免被打进 8MB 的测试 bundle）
const ts = createRequire(path.resolve(PACKAGE_ROOT, 'package.json'))(
  'typescript',
) as typeof import('typescript')

/** 真实组件源码 → CJS + 经典 JSX（createElement 由 vm 里的 React 桩提供） */
const VIEW_SOURCE = ts.transpileModule(readFileSync(VIEW_FILE, 'utf8'), {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.React,
  },
  fileName: VIEW_FILE,
}).outputText

// ─────────────────────────── 最小 React 运行时 ───────────────────────────

interface ElementLike {
  type: unknown
  props: Record<string, any>
}

function createElement(
  type: unknown,
  props: Record<string, any> | null,
  ...children: unknown[]
): ElementLike {
  const merged: Record<string, any> = { ...(props ?? {}) }
  if (children.length === 1) merged['children'] = children[0]
  else if (children.length > 1) merged['children'] = children
  return { type, props: merged }
}

function collectElements(node: unknown, out: ElementLike[] = []): ElementLike[] {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  const element = node as ElementLike
  if (element.type !== undefined) {
    out.push(element)
    collectElements(element.props['children'], out)
  }
  return out
}

function findElement(tree: unknown, type: unknown): ElementLike {
  const hit = collectElements(tree).find((element) => element.type === type)
  assert.ok(hit != null, `视图里必须渲染出预期的子组件（type=${describeType(type)}）`)
  return hit
}

function describeType(type: unknown): string {
  return typeof type === 'function' ? (type as { name?: string }).name ?? 'anonymous' : String(type)
}

function hasElementWithProp(tree: unknown, name: string, value: unknown): boolean {
  return collectElements(tree).some((element) => element.props[name] === value)
}

/**
 * hooks 的「槽位」语义：同一次渲染里按调用顺序编号，跨渲染保持值。
 * 只实现本视图真正用到的三个 hooks；deps 语义与 React 一致（浅比较，变化才重算/重跑）。
 */
interface HooksRuntime {
  begin(): void
  takeEffects(): Array<() => void>
  useState<T>(initial: T): [T, (next: T | ((prev: T) => T)) => void]
  useMemo<T>(fn: () => T, deps?: readonly unknown[]): T
  useEffect(fn: () => void, deps?: readonly unknown[]): void
}

function sameDeps(
  prev: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): boolean {
  if (prev == null || next == null) return false
  if (prev.length !== next.length) return false
  return prev.every((value, index) => Object.is(value, next[index]))
}

function createHooks(): HooksRuntime {
  const values: unknown[] = []
  const deps: Array<readonly unknown[] | undefined> = []
  let slot = 0
  let pending: Array<() => void> = []

  return {
    begin() {
      slot = 0
      pending = []
    },
    takeEffects() {
      const effects = pending
      pending = []
      return effects
    },
    useState<T>(initial: T) {
      const index = slot++
      if (!(index in values)) values[index] = initial
      const set = (next: T | ((prev: T) => T)): void => {
        values[index] =
          typeof next === 'function' ? (next as (prev: T) => T)(values[index] as T) : next
      }
      return [values[index] as T, set] as [T, (next: T | ((prev: T) => T)) => void]
    },
    useMemo<T>(fn: () => T, next?: readonly unknown[]) {
      const index = slot++
      if (!sameDeps(deps[index], next)) {
        values[index] = fn()
        deps[index] = next
      }
      return values[index] as T
    },
    useEffect(fn: () => void, next?: readonly unknown[]) {
      const index = slot++
      if (!sameDeps(deps[index], next)) {
        deps[index] = next
        pending.push(fn)
      }
    },
  }
}

// ─────────────────────────── 子模块桩 ───────────────────────────

const STUBS = {
  SongTable: function SongTableStub() {
    return null
  },
  AddToPlaylistModal: function AddToPlaylistModalStub() {
    return null
  },
  Cover: function CoverStub() {
    return null
  },
}

/** lucide-react：图标只作为元素类型参与遍历，不需要真渲染 */
const LUCIDE_STUB = new Proxy({} as Record<string, unknown>, {
  get: (_target, key) =>
    key === '__esModule'
      ? true
      : function IconStub() {
          return null
        },
})

// ─────────────────────────── 挂载装置 ───────────────────────────

interface Setup {
  playlistId: string
  /** 本地库里的歌单（原始 JSON，视图自己 toSongs） */
  userPlaylists?: Array<Record<string, unknown>>
  /** 我喜欢的音乐（library.likedSongs，已经是 Song） */
  likedSongs?: Song[]
  /** 远端歌单（music.getPlaylist 的返回），不给则该歌单取不到 */
  remote?: Record<string, unknown>
  /** window.confirm 返回值，默认 false */
  confirmDelete?: boolean
  /** 若提供，则 deletePlaylist 以该错误 reject */
  deleteError?: Error
}

interface Mounted {
  /** 跑一次真实组件函数 + 执行本轮 effect */
  render(): unknown
  /** 等远端歌单的 promise 链落地 */
  flush(): Promise<void>
  removeCalls: Array<{ playlistId: string; ids: string[] }>
  deleteCalls: string[]
  collectCalls: unknown[]
  notices: string[]
  navigations: string[]
}

function mount(setup: Setup): Mounted {
  const hooks = createHooks()
  const removeCalls: Mounted['removeCalls'] = []
  const deleteCalls: string[] = []
  const collectCalls: unknown[] = []
  const notices: string[] = []
  const navigations: string[] = []

  const player = {
    currentSong: null,
    isPlaying: false,
    playSong: () => {},
    togglePlay: () => {},
  }

  const library = {
    userPlaylists: setup.userPlaylists ?? [],
    likedSongs: setup.likedSongs ?? [],
    isLiked: () => false,
    removeSongsFromPlaylist: (playlistId: string, ids: Set<string>) => {
      removeCalls.push({ playlistId, ids: [...ids] })
      return Promise.resolve()
    },
    deletePlaylist: (playlistId: string) => {
      deleteCalls.push(playlistId)
      return setup.deleteError != null ? Promise.reject(setup.deleteError) : Promise.resolve()
    },
    collectPlaylist: (payload: unknown) => {
      collectCalls.push(payload)
      return Promise.resolve()
    },
  }

  const react = {
    useState: hooks.useState,
    useMemo: hooks.useMemo,
    useEffect: hooks.useEffect,
  }

  const requireStub = (specifier: string): unknown => {
    switch (specifier) {
      case 'react':
        return react
      case 'lucide-react':
        return LUCIDE_STUB
      case '../components/SongTable':
        return {
          SongTable: STUBS.SongTable,
          CollectionStickyHeader: function CollectionStickyHeaderStub() {
            return null
          },
        }
      case '../components/AddToPlaylistModal':
        return { AddToPlaylistModal: STUBS.AddToPlaylistModal }
      case '../components/Cover':
        return { Cover: STUBS.Cover }
      case '../contexts/PlayerContext':
        return { usePlayer: () => player }
      case '../state/hooks':
        return { useLibrary: () => library }
      case '../state/route':
        return {
          useRoute: () => ({
            playlistId: setup.playlistId,
            go: (target: string) => navigations.push(target),
          }),
          DeskRoute: { Playlists: 'playlists' },
        }
      case '../services/runtime':
        return {
          getServices: () => ({
            music: {
              getPlaylist: () =>
                setup.remote == null
                  ? Promise.reject(new Error('上游没有这个歌单'))
                  : Promise.resolve(setup.remote),
            },
          }),
        }
      case '../services/hotCharts':
        return {
          isToplistCollectionId: (id: string) =>
            id.startsWith('hot-chart:') || id.startsWith('qq-toplist:'),
        }
      // 真实模块：歌曲归一化 / 时长 / 封面兜底都走生产实现
      case '../state/songUtils':
        return songUtils
      case '../state/notice':
        return { showNotice: (message: string) => notices.push(message) }
      case '../state/errorMessage':
        return {
          formatUserError: (err: unknown, fallback = '操作失败') =>
            err instanceof Error && err.message ? err.message : fallback,
        }
      default:
        assert.fail(`PlaylistDetailView 新增了测试未桩接的 import「${specifier}」，请同步更新本测试`)
    }
  }

  const exportsObject: Record<string, unknown> = {}
  vm.runInNewContext(VIEW_SOURCE, {
    React: { createElement },
    module: { exports: exportsObject },
    exports: exportsObject,
    require: requireStub,
    window: { alert: () => {}, confirm: () => setup.confirmDelete === true },
  })

  const View = exportsObject['PlaylistDetailView']
  assert.equal(typeof View, 'function', '必须能从源码里取到 PlaylistDetailView 组件函数')

  return {
    render() {
      hooks.begin()
      const tree = (View as () => unknown)()
      for (const effect of hooks.takeEffects()) effect()
      return tree
    },
    async flush() {
      // 远端歌单：effect 里的 async IIFE 要跑完 getPlaylist → finish(next) 的 await 链
      for (let i = 0; i < 5; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    },
    removeCalls,
    deleteCalls,
    collectCalls,
    notices,
    navigations,
  }
}

// 远端 / 自建歌单里的歌曲是原始 JSON（视图自己 toSongs）；我喜欢的音乐已经是 Song
const RAW_SONGS: Array<Record<string, unknown>> = [
  { id: 's1', title: '第一首', artist: '歌手甲', duration: '3:20' },
  { id: 's2', title: '第二首', artist: '歌手乙', duration: '4:05' },
]
const LIKED_SONGS = songUtils.toSongs(RAW_SONGS)

function tableOf(tree: unknown): ElementLike {
  return findElement(tree, STUBS.SongTable)
}

function modalOf(tree: unknown): ElementLike {
  return findElement(tree, STUBS.AddToPlaylistModal)
}

// ─────────────────────────── 用例 ───────────────────────────

test('自建歌单：添加与移除都可用；添加只开弹窗，移除改的是当前歌单', () => {
  const mounted = mount({
    playlistId: 'p1',
    userPlaylists: [{ id: 'p1', name: '我的歌单', songs: RAW_SONGS }],
  })
  const table = tableOf(mounted.render())

  assert.equal(table.props['removeLabel'], '从歌单移除')
  assert.equal(typeof table.props['onAddToPlaylist'], 'function', '自建歌单必须能「添加到歌单」')
  assert.equal(typeof table.props['onRemove'], 'function', '自建歌单必须能「从歌单移除」')
  assert.equal(
    hasElementWithProp(mounted.render(), 'aria-label', '删除歌单'),
    true,
    '自建歌单必须提供「删除歌单」（确认上面两条否断言真的在区分状态）',
  )

  // 点「添加到歌单」→ 打开弹窗（真实链路：SongTable.onAddToPlaylist → setAddTarget）
  table.props['onAddToPlaylist'](table.props['songs'][0])
  const modal = modalOf(mounted.render())
  assert.equal(modal.props['open'], true, '点了「添加到歌单」必须打开弹窗')
  assert.equal(modal.props['song']['id'], 's1')

  // 关掉弹窗 → 回到未选中态
  modal.props['onClose']()
  assert.equal(modalOf(mounted.render()).props['open'], false)

  // 点「从歌单移除」→ library.removeSongsFromPlaylist(当前歌单, {这首歌})
  tableOf(mounted.render()).props['onRemove'](table.props['songs'][1])
  assert.deepEqual(mounted.removeCalls, [{ playlistId: 'p1', ids: ['s2'] }])
})

test('收藏来的歌单（isCollected=true）：添加可用，移除/删除歌单不可用，且不动来源歌单', () => {
  const mounted = mount({
    playlistId: 'c1',
    userPlaylists: [
      { id: 'c1', name: '别人分享的歌单', isCollected: true, songs: RAW_SONGS },
    ],
  })
  const tree = mounted.render()
  const table = tableOf(tree)

  assert.equal(
    typeof table.props['onAddToPlaylist'],
    'function',
    '收藏来的歌单也必须能「添加到歌单」（原 bug：被 editable 一起关掉了）',
  )
  assert.equal(table.props['onRemove'], undefined, '收藏来的歌单不得提供「从歌单移除」')
  assert.equal(
    hasElementWithProp(tree, 'aria-label', '删除歌单'),
    false,
    '收藏来的歌单不得提供「删除歌单」',
  )

  table.props['onAddToPlaylist'](table.props['songs'][0])
  const modal = modalOf(mounted.render())
  assert.equal(modal.props['open'], true)
  assert.equal(modal.props['song']['id'], 's1')

  assert.deepEqual(mounted.removeCalls, [], '添加到歌单不得改动来源歌单')
  assert.deepEqual(mounted.collectCalls, [], '添加到歌单不是「收藏歌单」，不得触发收藏')
})

test('远端歌单（editable=false）：添加可用、移除不可用', async () => {
  const mounted = mount({
    playlistId: 'bili:456',
    remote: {
      title: 'B站合集',
      coverUrl: 'https://img/cover.jpg',
      source: 'bilibili',
      sourceLabel: 'B站',
      songs: RAW_SONGS,
    },
  })
  mounted.render()
  await mounted.flush()

  const tree = mounted.render()
  const table = tableOf(tree)
  assert.equal(table.props['songs'].length, 2, '远端歌单必须载入到歌曲')
  assert.equal(typeof table.props['onAddToPlaylist'], 'function', '远端歌单也必须能「添加到歌单」')
  assert.equal(table.props['onRemove'], undefined, '远端歌单不得提供「从歌单移除」')
  assert.equal(
    hasElementWithProp(tree, 'aria-label', '删除歌单'),
    false,
    '远端歌单不得提供「删除歌单」',
  )

  table.props['onAddToPlaylist'](table.props['songs'][1])
  const modal = modalOf(mounted.render())
  assert.equal(modal.props['open'], true)
  assert.equal(modal.props['song']['id'], 's2')
  assert.deepEqual(mounted.removeCalls, [])
})

test('我喜欢的音乐（favorites）：添加可用、移除不可用、无收藏/删除歌单按钮', () => {
  const mounted = mount({ playlistId: 'favorites', likedSongs: LIKED_SONGS })
  const tree = mounted.render()
  const table = tableOf(tree)

  assert.equal(
    typeof table.props['onAddToPlaylist'],
    'function',
    '我喜欢的音乐也必须能「添加到歌单」',
  )
  assert.equal(table.props['onRemove'], undefined, '我喜欢的音乐不得提供「从歌单移除」')
  assert.equal(
    hasElementWithProp(tree, 'data-testid', 'playlist-collect'),
    false,
    '我喜欢的音乐不该有「收藏歌单」按钮',
  )
  assert.equal(hasElementWithProp(tree, 'aria-label', '删除歌单'), false)

  table.props['onAddToPlaylist'](table.props['songs'][1])
  const modal = modalOf(mounted.render())
  assert.equal(modal.props['open'], true)
  assert.equal(modal.props['song']['id'], 's2')
  assert.deepEqual(mounted.removeCalls, [])
})

test('删除歌单：失败时通过 showNotice 提示错误且不跳转；成功时跳转全部歌单', async () => {
  const failed = mount({
    playlistId: 'p-fail',
    userPlaylists: [{ id: 'p-fail', name: '待删歌单', songs: RAW_SONGS }],
    confirmDelete: true,
    deleteError: new Error('网络超时'),
  })
  const failTree = failed.render()
  const failBtn = collectElements(failTree).find(
    (element) => element.props['aria-label'] === '删除歌单',
  )
  assert.ok(failBtn != null)
  failBtn.props['onClick']()
  await failed.flush()
  assert.deepEqual(failed.deleteCalls, ['p-fail'])
  assert.deepEqual(failed.navigations, [])
  assert.equal(failed.notices.length, 1)
  assert.match(failed.notices[0], /删除歌单失败.*网络超时/)

  const succeeded = mount({
    playlistId: 'p-ok',
    userPlaylists: [{ id: 'p-ok', name: '成功删除歌单', songs: RAW_SONGS }],
    confirmDelete: true,
  })
  const okTree = succeeded.render()
  const okBtn = collectElements(okTree).find(
    (element) => element.props['aria-label'] === '删除歌单',
  )
  assert.ok(okBtn != null)
  okBtn.props['onClick']()
  await succeeded.flush()
  assert.deepEqual(succeeded.deleteCalls, ['p-ok'])
  assert.deepEqual(succeeded.navigations, ['playlists'])
  assert.deepEqual(succeeded.notices, [])
})

test('highlightTopRank 仅依赖 isToplistCollectionId，不再用标题正则误判普通网易云歌单', async () => {
  const normalNetease = mount({
    playlistId: 'netease-playlist:123456',
    remote: {
      title: '我的私藏排行榜',
      source: 'netease',
      sourceLabel: '网易云',
      songs: RAW_SONGS,
    },
  })
  normalNetease.render()
  await normalNetease.flush()
  assert.equal(tableOf(normalNetease.render()).props['highlightTopRank'], false)

  const officialChart = mount({
    playlistId: 'hot-chart:hot',
    remote: {
      title: '热歌榜',
      source: 'hot-chart',
      sourceLabel: '双源聚合榜',
      songs: RAW_SONGS,
    },
  })
  officialChart.render()
  await officialChart.flush()
  assert.equal(tableOf(officialChart.render()).props['highlightTopRank'], true)
})
