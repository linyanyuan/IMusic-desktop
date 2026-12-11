/**
 * 精选（发现中心）跨卸载轻状态 —— 记住当前二级 Tab、排行榜选榜、歌单广场分类与歌手三维筛选。
 *
 * 与 state/categoryTab.ts 保持一致：路由切换（进入歌手详情/歌单详情后返回）或进出 FocusView
 * 会卸载重建 DiscoverView，因此将有限的筛选状态放在模块层，保证返回时原样恢复。
 */

import { useSyncExternalStore } from 'react'
import type { BrowseCategoryGroup } from './genres'
import type {
  HotArtistArea,
  HotArtistInitial,
  HotArtistSex,
  HotChartKey,
} from '../services/hotCharts'

export type DiscoverTab = 'featured' | 'playlists' | 'charts' | 'artists'
export type DiscoverPlaylistGroup = 'all' | BrowseCategoryGroup

export interface DiscoverStateSnapshot {
  tab: DiscoverTab
  chartKey: HotChartKey
  playlistGroup: DiscoverPlaylistGroup
  /** 'all' 表示全部热门歌单，其它值对应 genres.ts 中 BrowseCategory.key */
  playlistCategoryKey: string
  artistArea: HotArtistArea
  artistSex: HotArtistSex
  artistInitial: HotArtistInitial
}

const DEFAULT_DISCOVER_STATE: DiscoverStateSnapshot = {
  tab: 'featured',
  chartKey: 'hot',
  playlistGroup: 'all',
  playlistCategoryKey: 'all',
  artistArea: 'all',
  artistSex: 'all',
  artistInitial: 'hot',
}

let state: DiscoverStateSnapshot = { ...DEFAULT_DISCOVER_STATE }
const listeners = new Set<() => void>()

export function getDiscoverState(): DiscoverStateSnapshot {
  return state
}

export function setDiscoverState(patch: Partial<DiscoverStateSnapshot>): DiscoverStateSnapshot {
  const next: DiscoverStateSnapshot = { ...state, ...patch }
  if (
    next.tab === state.tab &&
    next.chartKey === state.chartKey &&
    next.playlistGroup === state.playlistGroup &&
    next.playlistCategoryKey === state.playlistCategoryKey &&
    next.artistArea === state.artistArea &&
    next.artistSex === state.artistSex &&
    next.artistInitial === state.artistInitial
  ) {
    return state
  }
  state = next
  for (const listener of listeners) listener()
  return state
}

export function resetDiscoverState(): void {
  setDiscoverState(DEFAULT_DISCOVER_STATE)
}

export function subscribeDiscoverState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useDiscoverState(): DiscoverStateSnapshot {
  return useSyncExternalStore(subscribeDiscoverState, getDiscoverState, getDiscoverState)
}
