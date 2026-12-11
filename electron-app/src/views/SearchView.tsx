/**
 * 搜索视图 —— 空关键词显示最近搜索 + 36 分类（4 维度胶囊筛选）；
 * 有关键词显示结果 Tabs（全源聚合下为「全部 / 单曲 / 歌手 / 歌单」，指定单源下为「单曲 / 歌单」）。
 *
 * 「全部」页采用 Apple Music 桌面画廊式非对称焦点布局（与首页设计语言统一，不给歌曲/歌单套大盒子）：
 * - 精准命中歌手时：首屏采用 `300px 左艺人焦点 + 右 4 首紧凑画廊单曲行` 非对称双栏，消除长空白带；
 * - 搜具体歌名（无置顶歌手）时：首屏全宽 `2×4` 双列紧凑单曲网格（与首页「推荐歌曲」同款基因）；
 * - 下方衔接单行紧凑相关歌手带与 6 列方封面歌单网格；完整多选表格留给「单曲」Tab。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Search, X, Play, Heart, Loader2, KeyRound, ChevronRight, Flame } from 'lucide-react'
import { Cover } from '../components/Cover'
import { PlayingIndicator } from '../components/PlayingIndicator'
import { SongTable } from '../components/SongTable'
import { SongContextMenu } from '../components/SongContextMenu'
import { AddToPlaylistModal } from '../components/AddToPlaylistModal'
import { SongInfoModal } from '../components/SongInfoModal'
import { usePlayer } from '../contexts/PlayerContext'
import { useAuth, useLibrary } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { showNotice } from '../state/notice'
import { getServices } from '../services/runtime'
import type { SearchHotkey } from '../services/hotCharts'
import {
  MusicSearchScope,
  type MusicSearchScope as Scope,
  type Song,
} from '../services/models'
import { planScopeChange, SearchScopeSelector } from '../components/SearchScopeSelector'
import { DeskRoute, useRoute } from '../state/route'
import { usePlayPlaylist } from '../state/playPlaylist'
import { toSongs, songCover, formatTime, durationSeconds } from '../state/songUtils'
import {
  BROWSE_CATEGORIES,
  BROWSE_CATEGORY_GROUPS,
  type BrowseCategoryGroup,
} from '../state/genres'
import {
  CHKSZ_KEY_MISSING,
  effectiveSearchScope,
  partitionSearchArtists,
  runSearch,
  resetSearch,
  setSearchTab,
  useSearchState,
  type SearchRunner,
  type SearchTabId,
} from '../state/searchState'
import {
  clearRecentSearches,
  loadRecentSearches,
  pushRecentSearch,
  removeRecentSearch,
} from '../state/recentSearches'

type BrowseGroupFilter = 'all' | BrowseCategoryGroup

const BROWSE_GROUP_TABS: readonly { key: BrowseGroupFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  ...BROWSE_CATEGORY_GROUPS,
]

/** 「全部」页各模块精选条数上限 */
const SPOTLIGHT_SONGS_COUNT = 4
const GALLERY_SONGS_COUNT = 8
const ALL_FEATURED_ARTISTS = 4
const ALL_FEATURED_PLAYLISTS = 6

/** 开放式结果分区（与首页 SectionTitle 视觉一致：发丝顶部分隔线 + 标题/数量 + 右侧操作） */
function SearchSection({
  title,
  count,
  divided = false,
  action,
  children,
}: {
  title: string
  count?: number
  divided?: boolean
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className={divided ? 'border-t border-subtle/50 pt-5' : ''}>
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <div className="flex items-baseline gap-2">
          <h2 className="text-[16.5px] font-bold tracking-tight text-primary">{title}</h2>
          {count != null && count > 0 && (
            <span className="text-[12px] tabular-nums text-secondary">{count}</span>
          )}
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

/** 首页同源画廊式紧凑单曲行：44px 圆角封面 + 播放态/悬浮播放 + 歌名/歌手 + 等宽时长 + 红心 + 右键菜单 */
function SearchCompactSongRow({
  song,
  isCurrent,
  isPlaying,
  liked,
  onPlay,
  onToggleLike,
  onContextMenu,
}: {
  song: Song
  isCurrent: boolean
  isPlaying: boolean
  liked: boolean
  onPlay: () => void
  onToggleLike: () => void
  onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => void
}) {
  const seconds = durationSeconds(song)
  return (
    <div
      data-testid="song-row"
      data-song-card={song.id}
      onDoubleClick={onPlay}
      onContextMenu={onContextMenu}
      className={`group flex items-center gap-3 rounded-xl px-2 py-1.5 transition-colors hover:bg-hover ${
        isCurrent ? 'bg-accent/[0.06]' : ''
      }`}
    >
      <div className="relative shrink-0">
        <Cover src={songCover(song)} size={44} radius="rounded-lg" iconSize={16} seed={song.title} />
        {isCurrent && isPlaying && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-lg bg-black/40 transition-opacity group-hover:opacity-0">
            <PlayingIndicator size={13} className="[&>span]:bg-white" />
          </div>
        )}
        <button
          type="button"
          aria-label={`播放 ${song.title}`}
          onClick={onPlay}
          className={`absolute inset-0 flex items-center justify-center rounded-lg bg-black/40 text-white transition-opacity ${
            isCurrent && !isPlaying
              ? 'opacity-100'
              : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
          }`}
        >
          <Play size={15} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
        </button>
      </div>
      <div className="min-w-0 flex-1">
        <div
          title={song.title}
          className={`truncate text-[13.5px] font-medium ${
            isCurrent ? 'text-accent' : 'text-primary'
          }`}
        >
          {song.title}
        </div>
        <div title={song.artist} className="truncate text-[12px] text-secondary">
          {song.artist}
        </div>
      </div>
      {seconds > 0 && (
        <span className="shrink-0 text-[12px] tabular-nums text-secondary">
          {formatTime(seconds)}
        </span>
      )}
      <button
        type="button"
        aria-label={liked ? '取消喜欢' : '喜欢'}
        onClick={(e) => {
          e.stopPropagation()
          onToggleLike()
        }}
        className={`shrink-0 p-1 transition-all active:scale-90 ${
          liked ? 'text-accent' : 'text-secondary/60 hover:text-accent'
        }`}
      >
        <Heart size={15} strokeWidth={1.75} fill={liked ? 'currentColor' : 'none'} />
      </button>
    </div>
  )
}

/** 紧凑横向歌手项（48px 带轻影圆头像 + 名称 + 右箭头，直接铺在画布上，单行紧凑不占高） */
function CompactArtistRow({
  artist,
  onOpen,
}: {
  artist: Song
  onOpen: () => void
}) {
  const name = artist.title || artist.artist
  return (
    <button
      type="button"
      data-testid="search-artist-card"
      onClick={onOpen}
      className="group flex items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-hover"
    >
      <Cover
        src={songCover(artist)}
        size={48}
        radius="rounded-full"
        iconSize={18}
        className="shadow-[0_4px_12px_rgba(0,0,0,0.08)]"
        seed={name}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-medium text-primary">{name}</div>
        <div className="mt-0.5 text-[11.5px] text-secondary">歌手</div>
      </div>
      <ChevronRight
        size={14}
        strokeWidth={1.85}
        className="shrink-0 text-secondary/45 transition-colors group-hover:text-primary"
      />
    </button>
  )
}

/** 首屏左侧 300px 精巧艺人焦点区（Apple Music 桌面范式：轻盈微雾底 + 极淡环境光晕，与右侧 4 首歌曲等高对齐） */
function ArtistSpotlightPanel({
  artist,
  onOpen,
}: {
  artist: Song
  onOpen: () => void
}) {
  const name = artist.title || artist.artist
  return (
    <button
      type="button"
      data-testid="search-top-match"
      onClick={onOpen}
      className="group relative flex h-full w-full flex-col justify-between overflow-hidden rounded-2xl bg-fill/55 p-5 text-left transition-colors hover:bg-fill/80"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-br from-accent/[0.045] via-transparent to-transparent"
      />
      <div className="relative z-10" data-testid="search-artist-card">
        <Cover
          src={songCover(artist)}
          size={76}
          radius="rounded-full"
          iconSize={28}
          className="shadow-[0_8px_24px_rgba(0,0,0,0.12)]"
          seed={name}
        />
        <div className="mt-4 line-clamp-2 text-[19px] font-bold leading-snug tracking-tight text-primary">
          {name}
        </div>
        <span className="mt-1.5 inline-flex items-center rounded-full bg-card/75 px-2.5 py-0.5 text-[11px] font-medium text-secondary">
          歌手
        </span>
      </div>
      <div className="relative z-10 mt-5 flex items-center justify-between border-t border-subtle/40 pt-3 text-[12.5px] font-medium text-secondary transition-colors group-hover:text-accent">
        <span>进入歌手主页</span>
        <ChevronRight size={14} strokeWidth={2} />
      </div>
    </button>
  )
}

/** 搜索结果歌单卡 —— 封面微放大 + 悬停右下角整单播放（与 CategoryPlaylistCard 结构一致，无嵌套 button） */
function SearchPlaylistCard({ playlist }: { playlist: Song }) {
  const route = useRoute()
  const { resolving, playAll } = usePlayPlaylist(playlist)
  const open = () => route.go(DeskRoute.PlaylistDetail, { playlistId: playlist.id })
  const count =
    playlist.songCount > 0
      ? playlist.songCount
      : Number(playlist.extra['songCount'] ?? playlist.extra['song_count'] ?? 0)

  return (
    <div className="group relative text-left">
      <div className="relative overflow-hidden rounded-xl shadow-[0_4px_16px_rgba(0,0,0,0.05)] transition-shadow duration-300 group-hover:shadow-[0_8px_24px_rgba(0,0,0,0.12)]">
        <Cover
          src={songCover(playlist)}
          size={0}
          radius="rounded-xl"
          className="!h-auto aspect-square w-full transition-transform duration-500 group-hover:scale-105"
          seed={playlist.title}
        />
        <button
          type="button"
          aria-label={`播放歌单 ${playlist.title}`}
          disabled={resolving}
          onClick={() => void playAll()}
          className="pointer-events-none absolute bottom-2 right-2 z-10 flex h-9 w-9 translate-y-1 items-center justify-center rounded-full bg-card/85 text-accent opacity-0 shadow-md backdrop-blur-md transition-all duration-300 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 disabled:opacity-100"
        >
          {resolving ? (
            <Loader2 size={15} strokeWidth={2} className="animate-spin" />
          ) : (
            <Play size={15} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
          )}
        </button>
      </div>
      <div className="mt-2 line-clamp-2 text-[13.5px] font-medium leading-snug text-primary">
        {playlist.title}
      </div>
      <div className="truncate text-[12px] text-secondary">
        {playlist.artist}
        {count > 0 ? ` · ${count} 首` : ''}
      </div>
      <button
        type="button"
        data-testid="search-playlist-card"
        aria-label={`查看歌单 ${playlist.title}`}
        onClick={open}
        className="absolute inset-0 rounded-xl"
      />
    </div>
  )
}

export function SearchView() {
  const route = useRoute()
  const player = usePlayer()
  const auth = useAuth()
  const library = useLibrary()

  // 搜索结果状态走模块级 store：路由切换（前进/后退、进出专注模式）会卸载重建
  // SearchView，状态放组件内会丢 —— 对齐 Dart 的模块级 Riverpod provider。
  // 输入框文字不跨卸载持久化，单独用组件内 state。
  const search = useSearchState()
  const [input, setInput] = useState(route.searchSeed !== '' ? route.searchSeed : search.query)
  const [recent, setRecent] = useState<string[]>(() => loadRecentSearches())
  const [hotkeys, setHotkeys] = useState<SearchHotkey[]>([])
  const [browseGroup, setBrowseGroup] = useState<BrowseGroupFilter>('all')
  const inputRef = useRef<HTMLInputElement>(null)
  const [songMenu, setSongMenu] = useState<{
    song: Song
    index: number
    x: number
    y: number
  } | null>(null)
  const [addTarget, setAddTarget] = useState<Song | null>(null)
  const [infoTarget, setInfoTarget] = useState<{ song: Song; index: number } | null>(null)

  const isAllScope = search.scope === MusicSearchScope.All
  const activeTab: SearchTabId =
    !isAllScope && (search.tab === 'all' || search.tab === 'artist') ? 'song' : search.tab

  // 实际请求按 effectiveSearchScope(targetTab, selectedScope) 下发，
  // 但传给 runSearch 的 scope 始终保持用户的 selectedScope（如 All），
  // 从而让 SearchScopeSelector 稳定显示「全源聚合」不漂移，并复用 hybrid.ts 120s 单源缓存。
  const executeSearch = useCallback(
    (
      q: string,
      selectedScope: Scope,
      targetTab: SearchTabId,
      page: number,
      append: boolean,
    ) => {
      const actualScope = effectiveSearchScope(targetTab, selectedScope)
      const runner: SearchRunner = async (query, p) =>
        toSongs(await getServices().music.searchSongs(query, p, actualScope))
      return runSearch(runner, q, selectedScope, page, append)
    },
    [],
  )

  // 拉取实时热门搜索词（离线下静默保持空列表，不影响搜索体验）
  useEffect(() => {
    let alive = true
    void getServices()
      .music.getSearchHotkeys(16)
      .then((list) => {
        if (alive) setHotkeys(list)
      })
      .catch(() => {
        // 离线或上游异常时静默降级，不打断搜索空状态
      })
    return () => {
      alive = false
    }
  }, [])

  // 监听 Ctrl+K / 快捷聚焦事件：聚焦并全选已有输入，便于一键重搜
  useEffect(() => {
    const onFocusSearch = () => {
      const el = inputRef.current
      if (el == null) return
      el.focus()
      el.select()
    }
    window.addEventListener('imusic:focus-search', onFocusSearch)
    return () => window.removeEventListener('imusic:focus-search', onFocusSearch)
  }, [])

  // 路由带来的预填关键词
  useEffect(() => {
    const seed = route.searchSeed.trim()
    if (seed === '') return
    setInput(route.searchSeed)
    // 已有同一关键词的结果 → 直接恢复（后退/专注模式回来不重复请求）
    if (seed === search.query.trim()) return
    setRecent(pushRecentSearch(route.searchSeed))
    void executeSearch(route.searchSeed, search.scope, activeTab, 1, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.searchSeed])

  const submit = (q: string) => {
    setInput(q)
    setRecent(pushRecentSearch(q))
    // 把实际提交的关键词回填到当前历史条目的 seed（不产生新历史条目）：
    // 否则后退/进出专注模式重挂载时，路由里的旧 seed 与 store 的 query 发散，
    // 会拿旧关键词重搜一次，把本该保留的结果冲掉。
    route.replaceSearchSeed(q.trim())
    void executeSearch(q, search.scope, activeTab, 1, false)
  }

  // 已在搜索页时，侧边栏提交相同关键词经此事件同步触发
  const submitRef = useRef<(q: string) => void>(submit)
  submitRef.current = submit
  useEffect(() => {
    const onSubmitSearch = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail
      if (typeof detail !== 'string') return
      submitRef.current(detail)
    }
    window.addEventListener('imusic:submit-search', onSubmitSearch)
    return () => window.removeEventListener('imusic:submit-search', onSubmitSearch)
  }, [])

  // 音源范围切换：语义与旧 chip 行一致（输入框有未提交文本就用它，否则用已提交关键词），
  // 但用未提交文本发起搜索时必须同步路由 seed（不写最近搜索）—— 否则后退/进出专注模式
  // 重挂载时会拿旧 seed 重搜，把新结果冲掉（seed↔store 不变量见 route.replaceSearchSeed）。
  const handleScopeSelect = (next: Scope) => {
    const plan = planScopeChange(search.scope, next, input, search.query)
    if (plan == null) return // 重选当前范围：不重复请求
    if (plan.usesUnsubmittedInput) route.replaceSearchSeed(plan.query)
    const nextTab: SearchTabId =
      next !== MusicSearchScope.All && (search.tab === 'all' || search.tab === 'artist')
        ? 'song'
        : search.tab
    void executeSearch(plan.query, next, nextTab, 1, false)
  }

  const handleTabChange = (nextTab: SearchTabId) => {
    if (nextTab === activeTab) return
    const prevEffective = effectiveSearchScope(activeTab, search.scope)
    const nextEffective = effectiveSearchScope(nextTab, search.scope)
    setSearchTab(nextTab)
    // 全源聚合模式下，仅当目标 Tab 的有效 scope 与当前不同时才重发请求；
    // 「全部」与「歌手」共用 MusicSearchScope.All 同一份聚合结果，直接本地秒切。
    if (
      search.scope === MusicSearchScope.All &&
      search.query.trim() !== '' &&
      prevEffective !== nextEffective
    ) {
      void executeSearch(search.query, search.scope, nextTab, 1, false)
    }
  }

  const artists = useMemo(
    () => search.results.filter((s) => s.resultType === 'artist'),
    [search.results],
  )
  const { topArtist, otherArtists } = useMemo(
    () => partitionSearchArtists(search.query, artists),
    [search.query, artists],
  )
  const playlists = useMemo(
    () => search.results.filter((s) => s.resultType === 'playlist'),
    [search.results],
  )
  const songs = useMemo(
    () => search.results.filter((s) => s.resultType !== 'artist' && s.resultType !== 'playlist'),
    [search.results],
  )

  const visibleCategories = useMemo(
    () =>
      browseGroup === 'all'
        ? BROWSE_CATEGORIES
        : BROWSE_CATEGORIES.filter((c) => c.group === browseGroup),
    [browseGroup],
  )

  const currentId = player.currentSong?.['id']?.toString() ?? null

  const playFrom = (song: Song, index: number) => {
    const raw = songs.map((s) => s.extra)
    player.playSong(raw[index] ?? song.extra, raw)
  }

  const openSongMenu = (song: Song, index: number, e: React.MouseEvent) => {
    e.preventDefault()
    setSongMenu({ song, index, x: e.clientX, y: e.clientY })
  }

  const showArtistTab = isAllScope && (artists.length > 0 || activeTab === 'artist')

  const tabs: ReadonlyArray<readonly [SearchTabId, string]> = isAllScope
    ? [
        ['all', '全部'],
        [
          'song',
          activeTab === 'song' && !search.loading && songs.length > 0
            ? `单曲 ${songs.length}`
            : '单曲',
        ],
        ...(showArtistTab
          ? ([['artist', '歌手']] as ReadonlyArray<readonly [SearchTabId, string]>)
          : []),
        [
          'playlist',
          activeTab === 'playlist' && !search.loading && playlists.length > 0
            ? `歌单 ${playlists.length}`
            : '歌单',
        ],
      ]
    : [
        ['song', `单曲 ${songs.length}`],
        ['playlist', `歌单 ${playlists.length}`],
      ]

  const canLoadMore =
    !search.loading &&
    activeTab !== 'all' &&
    activeTab !== 'artist' &&
    ((activeTab === 'song' && songs.length > 0) ||
      (activeTab === 'playlist' && playlists.length > 0))

  // 结果区的分支用 if/else 先算好，避免 JSX 里的多层嵌套三元
  let resultsBody: ReactNode
  if (search.error === CHKSZ_KEY_MISSING) {
    resultsBody = (
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-accent/20 bg-accent/[0.05] px-4 py-3 text-[13px] text-primary">
        <KeyRound size={16} strokeWidth={1.75} className="text-accent" />
        ChKSz 音源未配置 API Key —— 在设置里填好后立即生效，无需重启。
        <button
          type="button"
          onClick={() => route.go(DeskRoute.Settings)}
          className="ml-auto rounded-lg bg-accent px-3 py-1.5 text-[12.5px] font-medium text-white transition-opacity hover:opacity-90"
        >
          去设置填写密钥
        </button>
      </div>
    )
  } else if (search.error != null) {
    resultsBody = (
      <div className="rounded-xl border border-subtle px-4 py-3 text-[13px] text-secondary">
        搜索失败：{search.error}
      </div>
    )
  } else if (search.loading) {
    resultsBody = (
      <div className="flex items-center justify-center gap-2 py-16 text-[13px] text-secondary">
        <Loader2 size={16} className="animate-spin" /> 搜索中…
      </div>
    )
  } else if (activeTab === 'all') {
    if (artists.length === 0 && songs.length === 0 && playlists.length === 0) {
      resultsBody = (
        <div className="py-16 text-center text-[13px] text-secondary">
          没有找到匹配的内容
        </div>
      )
    } else {
      const spotlightSongs = songs.slice(0, SPOTLIGHT_SONGS_COUNT)
      const gallerySongs = songs.slice(0, GALLERY_SONGS_COUNT)
      const featuredOtherArtists = otherArtists.slice(0, ALL_FEATURED_ARTISTS)
      const featuredPlaylists = playlists.slice(0, ALL_FEATURED_PLAYLISTS)
      const hasSpotlightPair = topArtist != null && songs.length > 0
      const hasTopSection = topArtist != null || songs.length > 0

      resultsBody = (
        <div className="space-y-6">
          {/* 1. 首屏核心区：命中歌手时采用 Apple Music 左 300px 艺人焦点 + 右 4 首紧凑画廊单曲；
                 搜纯歌名（无置顶歌手）时全宽铺开 2×4 双列紧凑歌曲网格（对齐首页推荐歌曲） */}
          {hasSpotlightPair ? (
            <div className="grid grid-cols-1 gap-7 lg:grid-cols-[300px_minmax(0,1fr)]">
              <div className="flex flex-col">
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <h2 className="text-[16.5px] font-bold tracking-tight text-primary">艺人</h2>
                </div>
                <div className="flex-1">
                  <ArtistSpotlightPanel
                    artist={topArtist}
                    onOpen={() => route.openArtist(topArtist.id)}
                  />
                </div>
              </div>

              <section className="min-w-0">
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <div className="flex items-baseline gap-2">
                    <h2 className="text-[16.5px] font-bold tracking-tight text-primary">
                      热门单曲
                    </h2>
                    <span className="text-[12px] tabular-nums text-secondary">{songs.length}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-3.5">
                    <button
                      type="button"
                      onClick={() => playFrom(songs[0], 0)}
                      className="flex items-center gap-1 text-[12.5px] font-medium text-accent transition-opacity hover:opacity-80"
                    >
                      <Play size={12} strokeWidth={2.2} fill="currentColor" />
                      播放全部
                    </button>
                    {songs.length > SPOTLIGHT_SONGS_COUNT && (
                      <button
                        type="button"
                        data-testid="search-view-all-songs"
                        onClick={() => handleTabChange('song')}
                        className="flex items-center gap-0.5 text-[12.5px] font-medium text-secondary transition-colors hover:text-primary"
                      >
                        查看全部
                        <ChevronRight size={13} strokeWidth={2} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="space-y-0.5">
                  {spotlightSongs.map((song, i) => (
                    <SearchCompactSongRow
                      key={`${song.id}-${i}`}
                      song={song}
                      isCurrent={currentId === song.id}
                      isPlaying={player.isPlaying}
                      liked={library.isLiked(song)}
                      onPlay={() => playFrom(song, i)}
                      onToggleLike={() => toggleLikeGuarded(auth, library, song)}
                      onContextMenu={(e) => openSongMenu(song, i, e)}
                    />
                  ))}
                </div>
              </section>
            </div>
          ) : topArtist != null ? (
            <SearchSection title="艺人">
              <div className="max-w-[320px]">
                <ArtistSpotlightPanel
                  artist={topArtist}
                  onOpen={() => route.openArtist(topArtist.id)}
                />
              </div>
            </SearchSection>
          ) : songs.length > 0 ? (
            <SearchSection
              title="歌曲"
              count={songs.length}
              action={
                <div className="flex shrink-0 items-center gap-3.5">
                  <button
                    type="button"
                    onClick={() => playFrom(songs[0], 0)}
                    className="flex items-center gap-1 text-[12.5px] font-medium text-accent transition-opacity hover:opacity-80"
                  >
                    <Play size={12} strokeWidth={2.2} fill="currentColor" />
                    播放全部
                  </button>
                  {songs.length > GALLERY_SONGS_COUNT && (
                    <button
                      type="button"
                      data-testid="search-view-all-songs"
                      onClick={() => handleTabChange('song')}
                      className="flex items-center gap-0.5 text-[12.5px] font-medium text-secondary transition-colors hover:text-primary"
                    >
                      查看全部
                      <ChevronRight size={13} strokeWidth={2} />
                    </button>
                  )}
                </div>
              }
            >
              <div className="grid grid-cols-1 gap-x-8 gap-y-0.5 lg:grid-cols-2">
                {gallerySongs.map((song, i) => (
                  <SearchCompactSongRow
                    key={`${song.id}-${i}`}
                    song={song}
                    isCurrent={currentId === song.id}
                    isPlaying={player.isPlaying}
                    liked={library.isLiked(song)}
                    onPlay={() => playFrom(song, i)}
                    onToggleLike={() => toggleLikeGuarded(auth, library, song)}
                    onContextMenu={(e) => openSongMenu(song, i, e)}
                  />
                ))}
              </div>
            </SearchSection>
          ) : null}

          {/* 2. 相关歌手：单行横向紧凑项（最多 4 个），更多进「歌手」Tab */}
          {otherArtists.length > 0 && (
            <SearchSection
              title={topArtist != null ? '相关歌手' : '歌手'}
              count={otherArtists.length}
              divided={hasTopSection}
              action={
                otherArtists.length > ALL_FEATURED_ARTISTS ? (
                  <button
                    type="button"
                    data-testid="search-view-all-artists"
                    onClick={() => handleTabChange('artist')}
                    className="flex items-center gap-0.5 text-[12.5px] font-medium text-secondary transition-colors hover:text-primary"
                  >
                    查看全部
                    <ChevronRight size={13} strokeWidth={2} />
                  </button>
                ) : undefined
              }
            >
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                {featuredOtherArtists.map((artist, i) => (
                  <CompactArtistRow
                    key={`${artist.id}-${i}`}
                    artist={artist}
                    onOpen={() => route.openArtist(artist.id)}
                  />
                ))}
              </div>
            </SearchSection>
          )}

          {/* 3. 歌单：与首页一致的单行 5-6 列方封面网格 */}
          {playlists.length > 0 && (
            <SearchSection
              title="歌单"
              count={playlists.length}
              divided={hasTopSection || otherArtists.length > 0}
              action={
                playlists.length > ALL_FEATURED_PLAYLISTS ? (
                  <button
                    type="button"
                    data-testid="search-view-all-playlists"
                    onClick={() => handleTabChange('playlist')}
                    className="flex items-center gap-0.5 text-[12.5px] font-medium text-secondary transition-colors hover:text-primary"
                  >
                    查看全部
                    <ChevronRight size={13} strokeWidth={2} />
                  </button>
                ) : undefined
              }
            >
              <div className="grid grid-cols-3 gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                {featuredPlaylists.map((pl, i) => (
                  <SearchPlaylistCard key={`${pl.id}-${i}`} playlist={pl} />
                ))}
              </div>
            </SearchSection>
          )}
        </div>
      )
    }
  } else if (activeTab === 'song') {
    resultsBody = (
      <SongTable
        songs={songs}
        showAlbum={false}
        onPlay={playFrom}
        selectionScopeKey={`search-song:${search.query}:${search.scope}`}
        emptyText="没有找到匹配的歌曲"
      />
    )
  } else if (activeTab === 'artist') {
    resultsBody =
      artists.length === 0 ? (
        <div className="py-16 text-center text-[13px] text-secondary">
          没有找到匹配的歌手
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
          {artists.map((artist, i) => (
            <CompactArtistRow
              key={`${artist.id}-${i}`}
              artist={artist}
              onOpen={() => route.openArtist(artist.id)}
            />
          ))}
        </div>
      )
  } else if (playlists.length === 0) {
    resultsBody = (
      <div className="py-16 text-center text-[13px] text-secondary">
        没有找到匹配的歌单
      </div>
    )
  } else {
    resultsBody = (
      <div className="grid grid-cols-3 gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
        {playlists.map((pl, i) => (
          <SearchPlaylistCard key={`${pl.id}-${i}`} playlist={pl} />
        ))}
      </div>
    )
  }

  const hasQuery = search.query.trim() !== ''

  return (
    <div className={hasQuery ? 'space-y-5' : 'space-y-7'}>
      <h1 className="text-3xl font-bold tracking-tight text-primary">搜索</h1>

      {/* 搜索框：音源范围选择器内嵌右侧。flex 布局让图标/输入框/清空按钮/选择器
          天然不重叠，窄屏下输入框收缩、触发器 shrink-0 保持当前范围始终可见。
          外框自己处理「点空白处聚焦输入框」：图标 pointer-events-none，点它或外框 padding
          时 target === currentTarget 且就是外框 → 聚焦输入框（旧布局是整条 input，点哪儿
          都能直接打字）；点到清空按钮 / 音源触发器 / 菜单 / 遮罩时 target 是子元素，
          这里一律不插手，否则会抢焦点或吃掉子控件自己的 click。 */}
      <div
        className="flex items-center gap-2 rounded-xl border border-subtle bg-card py-3 pl-4 pr-3 transition-colors focus-within:border-accent/40"
        onMouseDown={(e) => {
          if (e.button !== 0 || e.target !== e.currentTarget) return
          e.preventDefault()
          inputRef.current?.focus()
        }}
      >
        <Search size={16} strokeWidth={1.75} className="pointer-events-none shrink-0 text-secondary" />
        <input
          ref={inputRef}
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit(input)
          }}
          placeholder="搜索歌曲、歌手、歌单…（回车确认）"
          className="min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-secondary"
        />
        {input !== '' && (
          <button
            type="button"
            aria-label="清空"
            onClick={() => {
              // resetSearch 会让在途请求的响应失效，否则清空后旧结果仍会回填
              resetSearch()
              // seed 同样回填为空，与 store 对齐（后退重挂载不会拿旧关键词重搜）
              route.replaceSearchSeed('')
              setInput('')
            }}
            className="shrink-0 text-secondary transition-colors hover:text-primary"
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        )}
        <SearchScopeSelector scope={search.scope} onSelect={handleScopeSelect} />
      </div>

      {/* 空状态：最近搜索 + 36 分类（判定源与结果区一致，都用已提交的关键词 —— 对齐 Dart 的 searchQueryProvider） */}
      {search.query.trim() === '' && (
        <div className="space-y-8">
          {recent.length > 0 && (
            <div>
              <div className="mb-3 flex items-center gap-3">
                <h2 className="text-[15px] font-semibold text-primary">最近搜索</h2>
                <button
                  type="button"
                  data-testid="recent-search-clear"
                  onClick={() => setRecent(clearRecentSearches())}
                  className="ml-auto text-[12px] text-secondary transition-colors hover:text-primary"
                >
                  清空
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                {recent.map((q) => (
                  <span
                    key={q}
                    className="group flex items-center rounded-full bg-fill transition-colors hover:bg-hover"
                  >
                    <button
                      type="button"
                      onClick={() => submit(q)}
                      className="py-1.5 pl-3.5 pr-1 text-[12.5px] text-primary"
                    >
                      {q}
                    </button>
                    <button
                      type="button"
                      data-testid="recent-search-remove"
                      aria-label={`删除最近搜索 ${q}`}
                      onClick={() => setRecent(removeRecentSearch(q))}
                      className="pr-2.5 pl-0.5 text-secondary opacity-0 transition-opacity group-hover:opacity-100 hover:text-primary"
                    >
                      <X size={12} strokeWidth={2.2} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}

          {hotkeys.length > 0 && (
            <div data-testid="search-hotkeys-section">
              <div className="mb-3 flex items-center gap-2">
                <Flame size={15} strokeWidth={2} className="text-accent" />
                <h2 className="text-[15px] font-semibold text-primary">热门搜索</h2>
              </div>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                {hotkeys.map((item, index) => (
                  <button
                    key={item.query}
                    type="button"
                    data-testid="search-hotkey-item"
                    onClick={() => submit(item.query)}
                    className="group flex items-center gap-2.5 rounded-xl border border-subtle/60 bg-card/65 px-3 py-2 text-left transition-colors hover:bg-hover"
                  >
                    <span
                      className={`w-4 shrink-0 text-center text-[12.5px] tabular-nums ${
                        index < 3 ? 'font-bold text-accent' : 'font-medium text-secondary'
                      }`}
                    >
                      {index + 1}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-primary transition-colors group-hover:text-accent">
                        {item.title}
                      </div>
                      {item.description !== '' && item.description !== '正在热搜' && (
                        <div className="mt-0.5 truncate text-[11px] text-secondary">
                          {item.description}
                        </div>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-[15px] font-semibold text-primary">浏览分类</h2>
              <div className="flex flex-wrap items-center gap-1.5">
                {BROWSE_GROUP_TABS.map(({ key, label }) => {
                  const pressed = browseGroup === key
                  return (
                    <button
                      key={key}
                      type="button"
                      data-testid={`browse-group-${key}`}
                      aria-pressed={pressed}
                      onClick={() => setBrowseGroup(key)}
                      className={`rounded-full px-3 py-1 text-[12.5px] transition-colors ${
                        pressed
                          ? 'bg-accent font-medium text-white'
                          : 'bg-fill text-secondary hover:bg-hover hover:text-primary'
                      }`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
            {/* 分类卡走「分类详情」（真实分类歌单/单曲），不当关键词去搜 */}
            <div className="grid grid-cols-3 gap-3.5 lg:grid-cols-4 xl:grid-cols-5">
              {visibleCategories.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  data-testid={`category-card-${c.key}`}
                  onClick={() => route.go(DeskRoute.Category, { categoryKey: c.key })}
                  className="h-[88px] overflow-hidden rounded-2xl p-4 text-left text-[15px] font-semibold text-white shadow-[0_8px_24px_rgba(0,0,0,0.06)] transition-transform hover:scale-[1.02]"
                  style={{ background: `linear-gradient(135deg, ${c.from}, ${c.to})` }}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 结果 */}
      {search.query.trim() !== '' && (
        <div>
          <div role="tablist" className="mb-5 flex items-center gap-1.5">
            {tabs.map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={activeTab === key}
                data-testid={`search-tab-${key}`}
                onClick={() => handleTabChange(key)}
                className={`rounded-full px-3.5 py-1.5 text-[13px] transition-colors ${
                  activeTab === key
                    ? 'bg-accent/12 font-semibold text-accent'
                    : 'text-secondary hover:bg-hover hover:text-primary'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {resultsBody}

          {canLoadMore && (
            <div className="mt-6 flex flex-col items-center gap-3">
              {search.loadMoreError === CHKSZ_KEY_MISSING && (
                <div
                  data-testid="search-load-more-error"
                  className="flex w-full flex-wrap items-center gap-3 rounded-xl border border-accent/20 bg-accent/[0.05] px-4 py-2.5 text-[12.5px] text-primary"
                >
                  <KeyRound size={15} strokeWidth={1.75} className="shrink-0 text-accent" />
                  <span>ChKSz 音源密钥未配置或无效 —— 请在设置中检查。</span>
                  <button
                    type="button"
                    onClick={() => route.go(DeskRoute.Settings)}
                    className="ml-auto rounded-lg bg-accent px-3 py-1 text-[12px] font-medium text-white transition-opacity hover:opacity-90"
                  >
                    去设置填写密钥
                  </button>
                </div>
              )}
              {search.loadMoreError != null && search.loadMoreError !== CHKSZ_KEY_MISSING && (
                <div
                  data-testid="search-load-more-error"
                  className="w-full rounded-xl border border-subtle px-4 py-2.5 text-center text-[12.5px] text-secondary"
                >
                  加载更多失败：{search.loadMoreError}
                </div>
              )}
              <button
                type="button"
                disabled={search.loadingMore}
                onClick={() =>
                  void executeSearch(search.query, search.scope, activeTab, search.page + 1, true)
                }
                className="rounded-full bg-fill px-5 py-2 text-[13px] text-primary transition-colors hover:bg-hover disabled:opacity-50"
              >
                {search.loadingMore
                  ? '加载中…'
                  : search.loadMoreError != null
                    ? '重试加载更多'
                    : '加载更多'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* 「全部」页画廊单曲行的共用右键菜单与弹窗 */}
      <SongContextMenu
        open={songMenu != null}
        x={songMenu?.x ?? 0}
        y={songMenu?.y ?? 0}
        song={songMenu?.song ?? null}
        liked={songMenu != null ? library.isLiked(songMenu.song) : false}
        onClose={() => setSongMenu(null)}
        onPlay={(song) => {
          if (songMenu != null && songMenu.song.id === song.id) {
            playFrom(song, songMenu.index)
            return
          }
          const idx = songs.findIndex((s) => s.id === song.id)
          playFrom(song, idx >= 0 ? idx : 0)
        }}
        onPlayNext={(song) => {
          player.enqueueNext(song.extra)
          showNotice('已添加到下一首播放')
        }}
        onAddToQueue={(song) => {
          player.enqueue(song.extra)
          showNotice('已添加到播放队列')
        }}
        onToggleLike={(song) => toggleLikeGuarded(auth, library, song)}
        onAddToPlaylist={(song) => setAddTarget(song)}
        onShowInfo={(song) => {
          if (songMenu != null) {
            setInfoTarget({ song, index: songMenu.index })
          } else {
            const idx = songs.findIndex((s) => s.id === song.id)
            setInfoTarget({ song, index: idx >= 0 ? idx : 0 })
          }
        }}
        onSearchArtist={(artist) => submit(artist)}
      />

      <AddToPlaylistModal
        song={addTarget}
        open={addTarget != null}
        onClose={() => setAddTarget(null)}
      />

      <SongInfoModal
        open={infoTarget != null}
        song={infoTarget?.song ?? null}
        onClose={() => setInfoTarget(null)}
        onPlay={(song) => {
          playFrom(song, infoTarget?.index ?? 0)
        }}
      />
    </div>
  )
}
