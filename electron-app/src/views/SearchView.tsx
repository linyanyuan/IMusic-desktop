/**
 * 搜索视图 —— 空关键词显示最近搜索 + 36 分类（4 维度胶囊筛选）；
 * 有关键词显示结果 Tabs（全源聚合下为「全部 / 单曲 / 歌单」，指定单源下为「单曲 / 歌单」）。
 * 「音源范围」选择器内嵌在搜索框右侧（SearchScopeSelector 紧凑下拉），对应 MusicSearchScope。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Search, X, Play, Loader2, KeyRound, ChevronRight } from 'lucide-react'
import { Cover } from '../components/Cover'
import { SongTable } from '../components/SongTable'
import { usePlayer } from '../contexts/PlayerContext'
import { getServices } from '../services/runtime'
import {
  MusicSearchScope,
  type MusicSearchScope as Scope,
  type Song,
} from '../services/models'
import { planScopeChange, SearchScopeSelector } from '../components/SearchScopeSelector'
import { DeskRoute, useRoute } from '../state/route'
import { usePlayPlaylist } from '../state/playPlaylist'
import { toSongs, songCover } from '../state/songUtils'
import {
  BROWSE_CATEGORIES,
  BROWSE_CATEGORY_GROUPS,
  type BrowseCategoryGroup,
} from '../state/genres'
import {
  CHKSZ_KEY_MISSING,
  effectiveSearchScope,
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

  // 搜索结果状态走模块级 store：路由切换（前进/后退、进出专注模式）会卸载重建
  // SearchView，状态放组件内会丢 —— 对齐 Dart 的模块级 Riverpod provider。
  // 输入框文字不跨卸载持久化，单独用组件内 state。
  const search = useSearchState()
  const [input, setInput] = useState(route.searchSeed !== '' ? route.searchSeed : search.query)
  const [recent, setRecent] = useState<string[]>(() => loadRecentSearches())
  const [browseGroup, setBrowseGroup] = useState<BrowseGroupFilter>('all')
  const inputRef = useRef<HTMLInputElement>(null)

  const isAllScope = search.scope === MusicSearchScope.All
  const activeTab: SearchTabId = !isAllScope && search.tab === 'all' ? 'song' : search.tab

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
      next !== MusicSearchScope.All && search.tab === 'all' ? 'song' : search.tab
    void executeSearch(plan.query, next, nextTab, 1, false)
  }

  const handleTabChange = (nextTab: SearchTabId) => {
    if (nextTab === activeTab) return
    setSearchTab(nextTab)
    // 全源聚合模式下，不同 Tab 对应不同的有效聚合 scope，需按 effectiveSearchScope 切源；
    // 指定具体单源时同一份结果内本地过滤即可，不重复发请求。
    if (search.scope === MusicSearchScope.All && search.query.trim() !== '') {
      void executeSearch(search.query, search.scope, nextTab, 1, false)
    }
  }

  const artists = useMemo(
    () => search.results.filter((s) => s.resultType === 'artist'),
    [search.results],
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

  const playFrom = (song: Song, index: number) => {
    const raw = songs.map((s) => s.extra)
    player.playSong(raw[index] ?? song.extra, raw)
  }

  const tabs: ReadonlyArray<readonly [SearchTabId, string]> = isAllScope
    ? [
        ['all', '全部'],
        ['song', activeTab === 'song' && !search.loading && songs.length > 0 ? `单曲 ${songs.length}` : '单曲'],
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
      const featuredSongs = songs.slice(0, 8)
      const featuredPlaylists = playlists.slice(0, 4)
      resultsBody = (
        <div className="space-y-8">
          {artists.length > 0 && (
            <section>
              <div className="mb-3 flex items-baseline gap-2">
                <h2 className="text-[16px] font-semibold text-primary">歌手</h2>
                <span className="text-[12px] tabular-nums text-secondary">{artists.length}</span>
              </div>
              <div className="grid grid-cols-3 gap-4 sm:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                {artists.map((artist, i) => {
                  const name = artist.title || artist.artist
                  return (
                    <button
                      key={`${artist.id}-${i}`}
                      type="button"
                      data-testid="search-artist-card"
                      onClick={() => route.openArtist(artist.id)}
                      className="group flex flex-col items-center rounded-2xl p-3 text-center transition-colors hover:bg-hover"
                    >
                      <Cover
                        src={songCover(artist)}
                        size={0}
                        radius="rounded-full"
                        className="!h-auto aspect-square w-full max-w-[120px] shadow-[0_4px_16px_rgba(0,0,0,0.06)]"
                        seed={name}
                      />
                      <div className="mt-2.5 w-full truncate text-[13.5px] font-medium text-primary">
                        {name}
                      </div>
                      <div className="text-[12px] text-secondary">歌手</div>
                    </button>
                  )
                })}
              </div>
            </section>
          )}

          {songs.length > 0 && (
            <section>
              <div className="mb-3 flex items-center justify-between gap-3">
                <div className="flex items-baseline gap-2">
                  <h2 className="text-[16px] font-semibold text-primary">歌曲</h2>
                  <span className="text-[12px] tabular-nums text-secondary">{songs.length}</span>
                </div>
                <button
                  type="button"
                  onClick={() => playFrom(songs[0], 0)}
                  className="flex items-center gap-1.5 rounded-full bg-accent/10 px-3.5 py-1.5 text-[12.5px] font-medium text-accent transition-colors hover:bg-accent/15"
                >
                  <Play size={13} strokeWidth={2} fill="currentColor" />
                  播放全部
                </button>
              </div>
              <SongTable songs={featuredSongs} showAlbum={false} onPlay={playFrom} />
              {songs.length > 8 && (
                <div className="mt-3 flex justify-center">
                  <button
                    type="button"
                    data-testid="search-view-all-songs"
                    onClick={() => handleTabChange('song')}
                    className="flex items-center gap-1 rounded-full bg-fill px-4 py-1.5 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover"
                  >
                    查看全部歌曲
                    <ChevronRight size={14} strokeWidth={2} />
                  </button>
                </div>
              )}
            </section>
          )}

          {playlists.length > 0 && (
            <section>
              <div className="mb-3 flex items-baseline gap-2">
                <h2 className="text-[16px] font-semibold text-primary">歌单</h2>
                <span className="text-[12px] tabular-nums text-secondary">{playlists.length}</span>
              </div>
              <div className="grid grid-cols-3 gap-5 lg:grid-cols-4">
                {featuredPlaylists.map((pl, i) => (
                  <SearchPlaylistCard key={`${pl.id}-${i}`} playlist={pl} />
                ))}
              </div>
              {playlists.length > 4 && (
                <div className="mt-4 flex justify-center">
                  <button
                    type="button"
                    data-testid="search-view-all-playlists"
                    onClick={() => handleTabChange('playlist')}
                    className="flex items-center gap-1 rounded-full bg-fill px-4 py-1.5 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover"
                  >
                    查看全部歌单
                    <ChevronRight size={14} strokeWidth={2} />
                  </button>
                </div>
              )}
            </section>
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
        emptyText="没有找到匹配的歌曲"
      />
    )
  } else if (playlists.length === 0) {
    resultsBody = (
      <div className="py-16 text-center text-[13px] text-secondary">
        没有找到匹配的歌单
      </div>
    )
  } else {
    resultsBody = (
      <div className="grid grid-cols-3 gap-5 lg:grid-cols-4">
        {playlists.map((pl, i) => (
          <SearchPlaylistCard key={`${pl.id}-${i}`} playlist={pl} />
        ))}
      </div>
    )
  }

  return (
    <div className="space-y-7">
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
          <div role="tablist" className="mb-4 flex items-center gap-6 border-b border-subtle">
            {tabs.map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={activeTab === key}
                data-testid={`search-tab-${key}`}
                onClick={() => handleTabChange(key)}
                className={`-mb-px border-b-2 pb-2 text-[13.5px] transition-colors ${
                  activeTab === key
                    ? 'border-accent font-medium text-accent'
                    : 'border-transparent text-secondary hover:text-primary'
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
    </div>
  )
}
