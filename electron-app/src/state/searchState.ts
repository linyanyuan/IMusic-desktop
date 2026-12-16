/**
 * 搜索状态 store —— 模块级、跨组件卸载存活。
 *
 * 为什么需要：`SearchView` 把「关键词 / 结果 / Tab / 音源范围 / 页码 / 错误」放在组件内
 * `useState`，但路由切换会让它卸载重建（去歌单详情后按后退、进出专注模式 —— 见
 * `src/state/route.tsx`：专注模式是把路由换成 FocusView），于是用户丢掉搜索结果、
 * 回到空搜索页。
 *
 * 对齐的 Dart 文件：`lib/desktop/screens/desktop_search_screen.dart` 第 24-38 行的
 * 模块级 Riverpod provider（searchQueryProvider / searchResultsProvider /
 * searchLoadingProvider / searchLoadingMoreProvider / searchPageProvider /
 * searchHasMoreProvider / searchTabProvider / searchSourceProvider /
 * searchErrorProvider），`initState` 从这些 provider 恢复界面。
 *
 * 这里用与 notice.ts / shortcutStatus.ts 同一套「模块级 store + useSyncExternalStore」
 * 最小发布订阅实现等价语义。**只保留当前这一次搜索的一份状态**（不像列表那样按 key
 * 缓存），所以条目数有界：结果列表随下一次搜索整体替换，不会累积历史搜索。
 *
 * 刻意不依赖 window / DOM，纯逻辑 + useSyncExternalStore，便于 `node --test` 直接测。
 */

import { useSyncExternalStore } from 'react'
import { ChkszApiKeyMissingError } from '../services/chksz'
import { MusicSearchScope, type MusicSearchScope as Scope, type Song } from '../services/models'
import { formatUserError } from './errorMessage'

export type SearchTabId = 'all' | 'song' | 'artist' | 'playlist'

export interface SearchState {
  query: string
  scope: Scope
  tab: SearchTabId
  results: Song[]
  page: number
  error: string | null
  loadMoreError: string | null
  loading: boolean
  loadingMore: boolean
}

/** 发请求的函数（由视图注入，避免 store 直接依赖 services 单例） */
export type SearchRunner = (query: string, page: number, scope: Scope) => Promise<Song[]>

const INITIAL_STATE: SearchState = {
  query: '',
  scope: MusicSearchScope.All,
  // 默认落在「全部」最佳结果页（全源聚合下展示 歌手 → 精选歌曲 → 精选歌单）
  tab: 'all',
  results: [],
  page: 1,
  error: null,
  loadMoreError: null,
  loading: false,
  loadingMore: false,
}

let state: SearchState = INITIAL_STATE

/**
 * 在途请求序号 —— 模块级，跨卸载存活。
 *
 * 与旧 `SearchView` 的 `requestIdRef`、Dart 的 `_searchRequestId` 同一用途：
 * 只有最后发起的那次请求可以把结果写回，过期响应一律丢弃。
 */
let requestId = 0

const listeners = new Set<() => void>()

/** 发布新状态：每次都用新对象引用（`{...state, ...}`），否则 useSyncExternalStore 不重渲染 */
function publish(next: SearchState): void {
  state = next
  for (const listener of listeners) listener()
}

/** 当前状态快照；引用稳定（未变化时多次调用返回同一对象） */
export function getSearchState(): SearchState {
  return state
}

export function subscribeSearch(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useSearchState(): SearchState {
  return useSyncExternalStore(subscribeSearch, getSearchState, getSearchState)
}

/** 切换结果 Tab；值相同则不发布（避免无谓重渲染） */
export function setSearchTab(tab: SearchTabId): void {
  if (state.tab === tab) return
  publish({ ...state, tab })
}

/**
 * 按当前结果 Tab 与用户选择的音源范围，计算实际下发给搜索接口的 scope：
 * - 当 `selectedScope === MusicSearchScope.All`（默认全源聚合）时：
 *   - `'all'` / `'artist'` → `MusicSearchScope.All`（包含歌手、精选歌曲与精选歌单）
 *   - `'song'` → `MusicSearchScope.MetadataSongs`（聚合三源单曲）
 *   - `'playlist'` → `MusicSearchScope.BilibiliPlaylists`（歌单 + 网易云歌单兜底）
 * - 当用户主动指定了具体音源（非 `All`）时，保持用户指定的 `selectedScope`。
 */
export function effectiveSearchScope(tab: SearchTabId, selectedScope: Scope): Scope {
  if (selectedScope !== MusicSearchScope.All) return selectedScope
  switch (tab) {
    case 'song':
      return MusicSearchScope.MetadataSongs
    case 'playlist':
      return MusicSearchScope.BilibiliPlaylists
    case 'all':
    case 'artist':
      return MusicSearchScope.All
  }
}

/** 归一化比对文本：忽略大小写、空白与常见标点括号 */
function normalizeMatchKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/[\s\-_·・.,，。!！?？'"“”‘’/\\|]+/g, '')
    .trim()
}

export interface PartitionedSearchArtists {
  /** 仅当关键词精准/高度命中某位歌手时置顶为「最佳匹配」，搜具体歌名时为 null */
  topArtist: Song | null
  /** 其余相关歌手（展示在歌曲卡片下方） */
  otherArtists: Song[]
}

/**
 * 智能分层搜索结果中的歌手：
 * - 精准命中（如搜「AOA」命中 AOA、搜「周杰伦」命中周杰伦）：置顶为唯一「最佳匹配」横卡；
 * - 高度前缀命中（关键词 >= 2 字符、首位歌手名以关键词开头且占比 >= 0.45）：置顶为「最佳匹配」；
 * - 搜具体歌名等非精准命中场景：不置顶，全部归入 `otherArtists` 放到歌曲卡片下方，避免挡住首屏歌曲。
 */
export function partitionSearchArtists(
  query: string,
  artists: readonly Song[],
): PartitionedSearchArtists {
  if (artists.length === 0) return { topArtist: null, otherArtists: [] }
  const normQuery = normalizeMatchKey(query)
  if (normQuery === '') return { topArtist: null, otherArtists: [...artists] }

  const nameOf = (item: Song) => normalizeMatchKey(item.title || item.artist)

  // 1) 优先查找完全精准匹配的歌手
  const exactIdx = artists.findIndex((a) => nameOf(a) === normQuery)
  if (exactIdx >= 0) {
    return {
      topArtist: artists[exactIdx] as Song,
      otherArtists: artists.filter((_, i) => i !== exactIdx),
    }
  }

  // 2) 其次检查首位歌手是否为强前缀匹配（例如搜「周杰」→「周杰伦」、「Taylor」→「Taylor Swift」）
  const first = artists[0] as Song
  const firstNorm = nameOf(first)
  if (
    normQuery.length >= 2 &&
    firstNorm.startsWith(normQuery) &&
    normQuery.length / firstNorm.length >= 0.45
  ) {
    return {
      topArtist: first,
      otherArtists: artists.slice(1),
    }
  }

  return { topArtist: null, otherArtists: [...artists] }
}

/**
 * 清空搜索（输入框清空按钮）。
 *
 * 保留 tab 与 scope（用户选的 Tab/音源范围不因清空而重置，与 Dart provider 一致），
 * 清掉关键词/结果/错误/加载态，并让在途响应失效 —— 否则清空后旧结果仍会回填。
 */
export function resetSearch(): void {
  requestId += 1
  publish({
    ...state,
    query: '',
    results: [],
    page: 1,
    error: null,
    loadMoreError: null,
    loading: false,
    loadingMore: false,
  })
}

/** ChKSz 未配置 key 的哨兵值：SearchView 据此渲染「去设置填写密钥」提示，两边必须共用本常量 */
export const CHKSZ_KEY_MISSING = 'CHKSZ_KEY_MISSING'

const KEY_CONFIG_ERROR_RE =
  /未配置.*(?:密钥|api\s*key)|ChKSz\s*未启用|密钥无效|未授权|invalid\s*api\s*key|api\s*key/i

/** 仅在明确属于 ChKSz 密钥/未启用/未授权配置问题时映射为哨兵值，其余错误统一转为中文提示 */
export function mapSearchError(error: unknown): string {
  if (error instanceof ChkszApiKeyMissingError) return CHKSZ_KEY_MISSING
  const message = error instanceof Error ? error.message : String(error)
  if (KEY_CONFIG_ERROR_RE.test(message)) return CHKSZ_KEY_MISSING
  return formatUserError(error, '搜索失败，请稍后重试')
}

/**
 * 执行一次搜索。
 *
 * - `append=true` 为「加载更多」：结果拼接、页码推进、仅写 `loadMoreError`（不覆盖首屏结果）；
 * - `append=false` 为新搜索：先清空结果并置 loading，同时清空 `error` 与 `loadMoreError`；
 * - 空关键词不发请求，只把状态清干净（scope 仍更新）；
 * - 过期响应（期间又发起了新搜索，或用户清了空）直接丢弃，不写状态。
 *
 * 本 store 只保存一份状态：提交搜索的一方负责把实际关键词回填进路由 seed
 * （见 `route.replaceSearchSeed`），否则后退/进出专注模式重挂载时，路由里的旧 seed
 * 会与本 store 的 query 发散，把本该保留的结果冲掉。
 */
export async function runSearch(
  runner: SearchRunner,
  query: string,
  scope: Scope,
  page: number,
  append: boolean,
): Promise<void> {
  const trimmed = query.trim()
  const id = ++requestId

  // 空关键词不发请求：一次发布完成 scope 更新 + 复位（不产生 loading/loadingMore 中间态）
  if (trimmed === '') {
    publish({
      ...state,
      scope,
      query: '',
      results: [],
      page: 1,
      error: null,
      loadMoreError: null,
      loading: false,
      loadingMore: false,
    })
    return
  }

  // 先发布意图：scope 永远更新；append 走 loadingMore（清 loadMoreError、保留 results 与 error），新搜索清空结果并走 loading
  if (append) {
    publish({ ...state, scope, loadingMore: true, loadMoreError: null })
  } else {
    publish({
      ...state,
      scope,
      query: trimmed,
      loading: true,
      results: [],
      page: 1,
      error: null,
      loadMoreError: null,
    })
  }

  try {
    const songs = await runner(trimmed, page, scope)
    if (id !== requestId) return // 过期响应丢弃
    publish({
      ...state,
      results: append ? [...state.results, ...songs] : songs,
      page,
      error: null,
      loadMoreError: null,
      loading: false,
      loadingMore: false,
    })
  } catch (e) {
    if (id !== requestId) return
    const mapped = mapSearchError(e)
    if (append) {
      publish({
        ...state,
        error: null,
        loadMoreError: mapped,
        loading: false,
        loadingMore: false,
      })
    } else {
      publish({
        ...state,
        error: mapped,
        loadMoreError: null,
        results: [],
        loading: false,
        loadingMore: false,
      })
    }
  }
}
