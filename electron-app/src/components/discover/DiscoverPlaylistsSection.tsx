/**
 * 精选 — 歌单广场子页（分组筛选 × 分类胶囊 + 响应竞态防护 + 卡片网格 + 分页）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, ListMusic, Loader2, Play, RefreshCw } from 'lucide-react'
import { Cover } from '../Cover'
import type { Song } from '../../services/models'
import { getServices } from '../../services/runtime'
import {
  setDiscoverState,
  useDiscoverState,
  type DiscoverPlaylistGroup,
} from '../../state/discoverState'
import { formatPlayCount } from '../../state/format'
import {
  BROWSE_CATEGORIES,
  BROWSE_CATEGORY_GROUPS,
  genreByKey,
} from '../../state/genres'
import { formatUserError } from '../../state/errorMessage'
import { showNotice } from '../../state/notice'
import { usePlayPlaylist } from '../../state/playPlaylist'
import { DeskRoute, useRoute } from '../../state/route'
import { songCover, toSongs } from '../../state/songUtils'

const PAGE_SIZE = 24

function dedupeAppendPlaylists(prev: readonly Song[], incoming: readonly Song[]): Song[] {
  const seen = new Set(prev.map((item) => item.id))
  const next = [...prev]
  for (const item of incoming) {
    const id = item.id.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    next.push(item)
  }
  return next
}

export function DiscoverPlaylistCard({ playlist }: { playlist: Song }) {
  const route = useRoute()
  const { resolving, playAll } = usePlayPlaylist(playlist)
  const cover = songCover(playlist)
  const count = Number(playlist.extra['songCount'] ?? playlist.extra['song_count'] ?? playlist.songCount ?? 0)
  const copywriter =
    typeof playlist.extra['copywriter'] === 'string' ? playlist.extra['copywriter'].trim() : ''
  const playCountText = formatPlayCount(
    Number(playlist.extra['playCount'] ?? playlist.extra['play_count'] ?? 0),
  )

  const open = () => route.go(DeskRoute.PlaylistDetail, { playlistId: playlist.id })

  return (
    <div data-playlist-card={playlist.id} className="group relative text-left">
      <div className="relative overflow-hidden rounded-xl shadow-[0_4px_14px_rgba(0,0,0,0.06)] transition-shadow duration-300 group-hover:shadow-[0_8px_22px_rgba(0,0,0,0.12)]">
        <Cover
          src={cover}
          size={0}
          radius="rounded-xl"
          seed={playlist.title}
          className="!h-auto aspect-square w-full transition-transform duration-500 group-hover:scale-105"
          iconSize={26}
        />
        {playCountText !== '' && (
          <span
            data-testid="playlist-play-count"
            className="pointer-events-none absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-black/50 px-1.5 py-0.5 text-[10.5px] font-medium tabular-nums text-white backdrop-blur-md"
          >
            <Play size={9} strokeWidth={2.2} fill="currentColor" />
            {playCountText}
          </span>
        )}
        <button
          type="button"
          aria-label={`播放歌单 ${playlist.title}`}
          disabled={resolving}
          onClick={() => void playAll()}
          className="pointer-events-none absolute bottom-2 right-2 z-10 flex h-8 w-8 translate-y-1 items-center justify-center rounded-full bg-card/85 text-accent opacity-0 shadow-md backdrop-blur-md transition-all duration-300 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 disabled:opacity-100"
        >
          {resolving ? (
            <Loader2 size={14} strokeWidth={2} className="animate-spin" />
          ) : (
            <Play size={14} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
          )}
        </button>
      </div>
      <div className="mt-2 line-clamp-2 text-[13px] font-medium leading-snug text-primary">
        {playlist.title}
      </div>
      <div
        title={copywriter !== '' ? copywriter : undefined}
        className="mt-0.5 truncate text-[11.5px] text-secondary"
      >
        {copywriter !== '' ? (
          copywriter
        ) : (
          <>
            {playlist.artist}
            {count > 0 ? ` · ${count} 首` : ''}
          </>
        )}
      </div>
      <button
        type="button"
        data-testid="discover-playlist-card"
        aria-label={`查看歌单 ${playlist.title}`}
        onClick={open}
        className="absolute inset-0 rounded-xl"
      />
    </div>
  )
}

export function DiscoverPlaylistsSection() {
  const { playlistGroup, playlistCategoryKey } = useDiscoverState()

  const [playlists, setPlaylists] = useState<Song[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hasMore, setHasMore] = useState(false)

  const offsetRef = useRef(0)
  const reqSerialRef = useRef(0)
  const categoryBarRef = useRef<HTMLDivElement | null>(null)
  const [categoriesExpanded, setCategoriesExpanded] = useState(false)
  const [catScroll, setCatScroll] = useState({ canLeft: false, canRight: false, overflows: false })

  const visibleCategories = useMemo(
    () =>
      playlistGroup === 'all'
        ? BROWSE_CATEGORIES
        : BROWSE_CATEGORIES.filter((cat) => cat.group === playlistGroup),
    [playlistGroup],
  )

  const syncCategoryScroll = useCallback(() => {
    const el = categoryBarRef.current
    if (el == null) return
    const overflows = el.scrollWidth > el.clientWidth + 2
    const canLeft = overflows && el.scrollLeft > 2
    const canRight = overflows && el.scrollLeft + el.clientWidth < el.scrollWidth - 2
    setCatScroll((prev) =>
      prev.canLeft === canLeft && prev.canRight === canRight && prev.overflows === overflows
        ? prev
        : { canLeft, canRight, overflows },
    )
  }, [])

  useEffect(() => {
    if (categoriesExpanded) return
    syncCategoryScroll()
    const el = categoryBarRef.current
    if (el == null) return
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(syncCategoryScroll) : null
    observer?.observe(el)
    window.addEventListener('resize', syncCategoryScroll)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', syncCategoryScroll)
    }
  }, [categoriesExpanded, visibleCategories, syncCategoryScroll])

  const scrollCategoriesBy = (delta: number) => {
    const el = categoryBarRef.current
    if (el == null) return
    el.scrollBy({ left: delta, behavior: 'smooth' })
  }

  useEffect(() => {
    if (categoriesExpanded) return
    const el = categoryBarRef.current
    if (el == null) return
    const handleWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth + 2) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
        e.preventDefault()
        el.scrollLeft += e.deltaY
        syncCategoryScroll()
      }
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', handleWheel)
    }
  }, [categoriesExpanded, syncCategoryScroll])

  const loadPlaylists = useCallback(
    async (categoryKey: string, offset: number, append: boolean) => {
      const serial = ++reqSerialRef.current
      if (append) {
        setLoadingMore(true)
      } else {
        setLoading(true)
        setPlaylists([])
        setHasMore(false)
      }
      setError(null)

      try {
        const music = getServices().music
        const genre = categoryKey === 'all' ? undefined : genreByKey(categoryKey)
        const rows =
          genre == null
            ? await music.getHotPlaylists({ limit: PAGE_SIZE, offset })
            : await music.getCategoryPlaylists(genre.neteaseCat, {
                limit: PAGE_SIZE,
                offset,
              })
        if (serial !== reqSerialRef.current) return
        const mapped = toSongs(rows)
        setPlaylists((prev) =>
          append ? dedupeAppendPlaylists(prev, mapped) : dedupeAppendPlaylists([], mapped),
        )
        offsetRef.current = offset + mapped.length
        setHasMore(mapped.length >= PAGE_SIZE)
      } catch (e) {
        if (serial !== reqSerialRef.current) return
        setError(formatUserError(e, '请稍后重试'))
        if (append) {
          showNotice('加载更多歌单失败，请点击重试')
        } else {
          setPlaylists([])
          setHasMore(false)
        }
      } finally {
        if (serial === reqSerialRef.current) {
          setLoading(false)
          setLoadingMore(false)
        }
      }
    },
    [],
  )

  useEffect(() => {
    offsetRef.current = 0
    void loadPlaylists(playlistCategoryKey, 0, false)
    return () => {
      reqSerialRef.current += 1
    }
  }, [playlistCategoryKey, loadPlaylists])

  const handleSelectGroup = (group: DiscoverPlaylistGroup) => {
    if (group === playlistGroup) return
    setCategoriesExpanded(false)
    if (group !== 'all' && playlistCategoryKey !== 'all') {
      const belongs = BROWSE_CATEGORIES.some(
        (cat) => cat.key === playlistCategoryKey && cat.group === group,
      )
      if (!belongs) {
        setDiscoverState({ playlistGroup: group, playlistCategoryKey: 'all' })
        return
      }
    }
    setDiscoverState({ playlistGroup: group })
  }

  return (
    <div className="space-y-5" data-testid="discover-playlists-section">
      {/* 筛选栏：分组 + 分类胶囊 */}
      <div className="space-y-2.5 rounded-2xl border border-subtle/70 bg-card/60 px-4 py-3.5">
        {/* 维度分组栏 */}
        <div className="flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {(
            [
              { key: 'all' as const, label: '全部' },
              ...BROWSE_CATEGORY_GROUPS,
            ] as const
          ).map((group) => {
            const active = playlistGroup === group.key
            return (
              <button
                key={group.key}
                type="button"
                data-testid={`playlist-group-${group.key}`}
                data-active={active ? 'true' : 'false'}
                onClick={() => handleSelectGroup(group.key)}
                className={`shrink-0 rounded-full px-3 py-1 text-[12.5px] transition-colors ${
                  active
                    ? 'bg-accent/10 font-medium text-accent'
                    : 'text-secondary hover:bg-hover hover:text-primary'
                }`}
              >
                {group.label}
              </button>
            )
          })}
        </div>

        {/* 分类胶囊栏：收起态支持左右翻页箭头 + 滚轮横滑，溢出时可一键展开折行全览 */}
        <div className="flex items-start gap-2 border-t border-subtle/50 pt-2.5">
          <div className="relative min-w-0 flex-1">
            {!categoriesExpanded && catScroll.canLeft && (
              <div className="pointer-events-none absolute inset-y-0 left-0 z-10 flex items-center bg-gradient-to-r from-card via-card/90 to-transparent pr-4">
                <button
                  type="button"
                  data-testid="playlist-cat-scroll-left"
                  aria-label="向左滑动分类"
                  onClick={() => scrollCategoriesBy(-280)}
                  className="pointer-events-auto flex h-6 w-6 items-center justify-center rounded-full border border-subtle/80 bg-card text-secondary shadow-sm transition-colors hover:bg-hover hover:text-primary"
                >
                  <ChevronLeft size={14} strokeWidth={2.2} />
                </button>
              </div>
            )}

            <div
              ref={categoryBarRef}
              data-testid="playlist-category-bar"
              onScroll={syncCategoryScroll}
              className={
                categoriesExpanded
                  ? 'flex flex-wrap items-center gap-1.5'
                  : 'flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
              }
            >
              <button
                type="button"
                data-testid="playlist-category-all"
                data-active={playlistCategoryKey === 'all' ? 'true' : 'false'}
                onClick={() => setDiscoverState({ playlistCategoryKey: 'all' })}
                className={`shrink-0 rounded-full px-3 py-1 text-[12.5px] transition-colors ${
                  playlistCategoryKey === 'all'
                    ? 'bg-accent/10 font-medium text-accent'
                    : 'text-secondary hover:bg-hover hover:text-primary'
                }`}
              >
                全部热门
              </button>
              {visibleCategories.map((cat) => {
                const active = playlistCategoryKey === cat.key
                return (
                  <button
                    key={cat.key}
                    type="button"
                    data-testid={`playlist-category-${cat.key}`}
                    data-active={active ? 'true' : 'false'}
                    onClick={() => setDiscoverState({ playlistCategoryKey: cat.key })}
                    className={`shrink-0 rounded-full px-3 py-1 text-[12.5px] transition-colors ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-secondary hover:bg-hover hover:text-primary'
                    }`}
                  >
                    {cat.label}
                  </button>
                )
              })}
            </div>

            {!categoriesExpanded && catScroll.canRight && (
              <div className="pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center bg-gradient-to-l from-card via-card/90 to-transparent pl-4">
                <button
                  type="button"
                  data-testid="playlist-cat-scroll-right"
                  aria-label="向右滑动分类"
                  onClick={() => scrollCategoriesBy(280)}
                  className="pointer-events-auto flex h-6 w-6 items-center justify-center rounded-full border border-subtle/80 bg-card text-secondary shadow-sm transition-colors hover:bg-hover hover:text-primary"
                >
                  <ChevronRight size={14} strokeWidth={2.2} />
                </button>
              </div>
            )}
          </div>

          {(catScroll.overflows || categoriesExpanded) && (
            <button
              type="button"
              data-testid="playlist-cat-expand-toggle"
              aria-expanded={categoriesExpanded}
              onClick={() => setCategoriesExpanded((prev) => !prev)}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-fill px-2.5 py-1 text-[12px] font-medium text-secondary transition-colors hover:bg-hover hover:text-primary"
            >
              <span>{categoriesExpanded ? '收起' : '展开全部'}</span>
              <ChevronDown
                size={13}
                strokeWidth={2.1}
                className={`transition-transform duration-150 ${categoriesExpanded ? 'rotate-180' : ''}`}
              />
            </button>
          )}
        </div>
      </div>

      {/* 歌单网格 */}
      {error != null && playlists.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-16 text-center">
          <p className="text-[13px] text-secondary">歌单加载失败：{error}</p>
          <button
            type="button"
            onClick={() => void loadPlaylists(playlistCategoryKey, 0, false)}
            className="inline-flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[12.5px] text-primary transition-colors hover:bg-hover"
          >
            <RefreshCw size={13} strokeWidth={2} />
            重试
          </button>
        </div>
      ) : loading && playlists.length === 0 ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
          {Array.from({ length: 12 }).map((_, idx) => (
            <div key={idx} className="space-y-2">
              <div className="aspect-square w-full animate-pulse rounded-xl bg-fill" />
              <div className="h-3.5 w-4/5 animate-pulse rounded bg-fill" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-fill" />
            </div>
          ))}
        </div>
      ) : playlists.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-20 text-[13px] text-secondary">
          <ListMusic size={16} strokeWidth={1.75} />
          该分类暂无歌单
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {playlists.map((pl) => (
              <DiscoverPlaylistCard key={pl.id} playlist={pl} />
            ))}
          </div>

          {hasMore && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void loadPlaylists(playlistCategoryKey, offsetRef.current, true)}
                className="inline-flex items-center gap-1.5 rounded-full bg-fill px-5 py-2 text-[13px] text-primary transition-colors hover:bg-hover disabled:opacity-50"
              >
                {loadingMore && <Loader2 size={14} className="animate-spin" />}
                {loadingMore ? '加载中…' : '加载更多'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
