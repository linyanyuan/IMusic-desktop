/**
 * 精选（发现中心）主视图 —— 统一承载「精选总览 / 歌单广场 / 排行榜 / 歌手」四个二级视图。
 *
 * 状态跨卸载保存在 state/discoverState.ts，进出歌手详情、歌单详情或专注模式后自动恢复。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Heart, ListMusic, Loader2, Play, RefreshCw } from 'lucide-react'
import { Cover } from '../components/Cover'
import { PlayingIndicator } from '../components/PlayingIndicator'
import { DiscoverArtistsSection } from '../components/discover/DiscoverArtistsSection'
import { DiscoverChartsSection } from '../components/discover/DiscoverChartsSection'
import {
  DiscoverPlaylistCard,
  DiscoverPlaylistsSection,
} from '../components/discover/DiscoverPlaylistsSection'
import { usePlayer } from '../contexts/PlayerContext'
import {
  HOT_CHARTS,
  NEW_SONG_AREAS,
  buildHotChartPlaylistId,
  type HotArtist,
  type HotChartKey,
  type HotChartMeta,
  type NewSongArea,
} from '../services/hotCharts'
import type { Song } from '../services/models'
import { getServices } from '../services/runtime'
import {
  setDiscoverState,
  useDiscoverState,
  type DiscoverTab,
} from '../state/discoverState'
import { useAuth, useFollowedArtists, useLibrary } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { formatUserError } from '../state/errorMessage'
import { showNotice } from '../state/notice'
import { DeskRoute, useRoute } from '../state/route'
import {
  dedupeSongsById,
  durationSeconds,
  formatTime,
  songCover,
  toSongs,
} from '../state/songUtils'

const DISCOVER_TABS: ReadonlyArray<{ key: DiscoverTab; label: string }> = [
  { key: 'featured', label: '精选' },
  { key: 'playlists', label: '歌单广场' },
  { key: 'charts', label: '排行榜' },
  { key: 'artists', label: '歌手' },
]

/** 精选总览底部「精选歌单」每批展示数量（桌面 6 列 × 2 行） */
const FEATURED_PLAYLIST_LIMIT = 12
/** 新歌首发默认首屏折叠条数（2 列 × 5 行） */
const NEW_SONG_PREVIEW_LIMIT = 10
/** 新歌首发每个语种分类单次拉取上限（双源聚合最高支持 100 首） */
const NEW_SONG_FETCH_LIMIT = 50

const CHART_GLOW_CLASS: Record<HotChartKey, string> = {
  hot: 'from-rose-500/[0.12]',
  soar: 'from-orange-500/[0.12]',
  new: 'from-sky-500/[0.12]',
  original: 'from-purple-500/[0.12]',
}

interface ChartPreviewState {
  songs: Song[]
  loading: boolean
}

function initialChartPreviews(): Record<HotChartKey, ChartPreviewState> {
  return {
    hot: { songs: [], loading: true },
    soar: { songs: [], loading: true },
    new: { songs: [], loading: true },
    original: { songs: [], loading: true },
  }
}

function SectionHeader({
  title,
  actionLabel,
  onAction,
  extraAction,
}: {
  title: string
  actionLabel: string
  onAction: () => void
  extraAction?: React.ReactNode
}) {
  return (
    <div className="mb-3.5 flex items-baseline justify-between gap-3">
      <h2 className="text-[18px] font-bold tracking-tight text-primary">{title}</h2>
      <div className="flex shrink-0 items-center gap-4">
        {extraAction}
        <button
          type="button"
          onClick={onAction}
          className="inline-flex items-center gap-0.5 text-[13px] font-medium text-secondary transition-colors hover:text-primary"
        >
          <span>{actionLabel}</span>
          <ChevronRight size={14} strokeWidth={2} />
        </button>
      </div>
    </div>
  )
}

function FeaturedChartCard({
  meta,
  songs,
  loading,
}: {
  meta: HotChartMeta
  songs: Song[]
  loading: boolean
}) {
  const player = usePlayer()
  const route = useRoute()
  const top3 = songs.slice(0, 3)
  const topCover = songs[0] != null ? songCover(songs[0]) : null
  const glowClass = CHART_GLOW_CLASS[meta.key]
  const playlistId = buildHotChartPlaylistId(meta.key)

  const playChartAt = (index: number) => {
    if (songs.length === 0) return
    const queue = songs.map((s) => s.extra)
    const safeIdx = index >= 0 && index < queue.length ? index : 0
    player.playSong(queue[safeIdx], queue)
  }

  return (
    <div
      data-testid={`discover-chart-card-${meta.key}`}
      className="relative flex flex-col overflow-hidden rounded-2xl border border-subtle/75 bg-card/75 backdrop-blur-xl"
    >
      {/* 顶部柔和环境光 */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 top-0 h-24 bg-gradient-to-b ${glowClass} via-transparent to-transparent`}
      />

      {/* 卡片头部：左侧直达完整百强榜详情页，右侧独立圆形播放键 */}
      <div className="relative z-[1] flex items-center gap-3 px-4 pb-2.5 pt-4">
        <button
          type="button"
          onClick={() => route.go(DeskRoute.PlaylistDetail, { playlistId })}
          className="group flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-none"
        >
          <Cover
            src={topCover}
            size={44}
            radius="rounded-lg"
            seed={meta.title}
            iconSize={16}
            className="shadow-sm"
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-bold text-primary transition-colors group-hover:text-accent">
              {meta.title}
            </div>
            <div className="mt-0.5 truncate text-[11.5px] text-secondary">{meta.subtitle}</div>
          </div>
        </button>

        <button
          type="button"
          aria-label={`播放${meta.title}`}
          disabled={loading || songs.length === 0}
          onClick={(e) => {
            e.stopPropagation()
            playChartAt(0)
          }}
          className="relative z-10 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-fill text-accent transition-all hover:scale-105 hover:bg-accent hover:text-white disabled:opacity-50 disabled:hover:scale-100 disabled:hover:bg-fill disabled:hover:text-accent"
        >
          {loading ? (
            <Loader2 size={14} strokeWidth={2} className="animate-spin" />
          ) : (
            <Play size={13.5} strokeWidth={2.2} fill="currentColor" className="ml-[1px]" />
          )}
        </button>
      </div>

      {/* Top 3 曲目预览 */}
      <div className="relative z-[1] flex flex-1 flex-col gap-0.5 px-2 pb-3 pt-1">
        {loading ? (
          Array.from({ length: 3 }).map((_, idx) => (
            <div key={idx} className="flex items-center gap-2.5 rounded-lg px-2 py-1.5">
              <span className="w-4 text-center text-[12px] font-semibold tabular-nums text-secondary/50">
                {idx + 1}
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="h-3.5 w-3/4 animate-pulse rounded bg-fill" />
                <div className="h-2.5 w-1/2 animate-pulse rounded bg-fill" />
              </div>
            </div>
          ))
        ) : top3.length === 0 ? (
          <div className="flex flex-1 items-center justify-center py-6 text-[12px] text-secondary">
            暂无榜单数据
          </div>
        ) : (
          top3.map((song, idx) => (
            <button
              key={song.id}
              type="button"
              onClick={() => playChartAt(idx)}
              className="group flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-hover"
            >
              <span
                className={`w-4 shrink-0 text-center text-[12.5px] tabular-nums ${
                  idx === 0 ? 'font-bold text-accent' : 'font-semibold text-secondary'
                }`}
              >
                {idx + 1}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium text-primary transition-colors group-hover:text-accent">
                  {song.title}
                </div>
                <div className="truncate text-[11.5px] text-secondary">{song.artist}</div>
              </div>
            </button>
          ))
        )}
      </div>
    </div>
  )
}

function DiscoverNewSongRow({
  song,
  isCurrent,
  isPlaying,
  liked,
  onPlay,
  onToggleLike,
}: {
  song: Song
  isCurrent: boolean
  isPlaying: boolean
  liked: boolean
  onPlay: () => void
  onToggleLike: () => void
}) {
  const seconds = durationSeconds(song)
  return (
    <div
      data-testid="discover-new-song-row"
      data-song-card={song.id}
      onDoubleClick={onPlay}
      className="group flex items-center gap-3 rounded-xl px-2 py-1.5 transition-colors hover:bg-hover"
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
          className={`truncate text-[13.5px] font-medium ${
            isCurrent ? 'text-accent' : 'text-primary'
          }`}
        >
          {song.title}
        </div>
        <div className="truncate text-[12px] text-secondary">{song.artist}</div>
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

function DiscoverFeaturedOverview() {
  const followedArtists = useFollowedArtists()
  const auth = useAuth()
  const library = useLibrary()
  const player = usePlayer()
  const route = useRoute()

  const [charts, setCharts] = useState<Record<HotChartKey, ChartPreviewState>>(initialChartPreviews)
  const [artists, setArtists] = useState<HotArtist[]>([])
  const [artistsLoading, setArtistsLoading] = useState(true)
  const [newSongArea, setNewSongArea] = useState<NewSongArea>('all')
  const [newSongs, setNewSongs] = useState<Song[]>([])
  const [newSongsExpanded, setNewSongsExpanded] = useState(false)
  const [newSongsLoading, setNewSongsLoading] = useState(true)
  const [newSongsError, setNewSongsError] = useState<string | null>(null)
  const newSongReqRef = useRef(0)

  const [curatedPlaylists, setCuratedPlaylists] = useState<Song[]>([])
  const [curatedLoading, setCuratedLoading] = useState(true)
  const [curatedRefreshing, setCuratedRefreshing] = useState(false)
  const curatedBeforeRef = useRef(0)
  const curatedReqRef = useRef(0)

  const loadNewSongs = useCallback(async (area: NewSongArea) => {
    const serial = ++newSongReqRef.current
    setNewSongsLoading(true)
    setNewSongsError(null)
    setNewSongsExpanded(false)

    try {
      const res = await getServices().music.getNewSongs(area, { limit: NEW_SONG_FETCH_LIMIT })
      if (serial !== newSongReqRef.current) return
      const mapped = dedupeSongsById(
        toSongs(res.songs).filter((s) => s.resultType === 'song'),
      ).slice(0, NEW_SONG_FETCH_LIMIT)
      setNewSongs(mapped)
    } catch (e) {
      if (serial !== newSongReqRef.current) return
      setNewSongsError(formatUserError(e, '请稍后重试'))
      setNewSongs([])
    } finally {
      if (serial === newSongReqRef.current) {
        setNewSongsLoading(false)
      }
    }
  }, [])

  const loadCuratedPlaylists = useCallback(async (before: number, refresh = false) => {
    const serial = ++curatedReqRef.current
    if (refresh) setCuratedRefreshing(true)
    else setCuratedLoading(true)

    const music = getServices().music
    try {
      let page = await music.getHighQualityPlaylists({
        cat: '全部',
        limit: FEATURED_PLAYLIST_LIMIT,
        before,
      })
      if (serial !== curatedReqRef.current) return

      let mapped = dedupeSongsById(toSongs(page.playlists))
      if (mapped.length === 0 && before > 0) {
        // 翻到底部时自动回绕第 1 批
        curatedBeforeRef.current = 0
        page = await music.getHighQualityPlaylists({
          cat: '全部',
          limit: FEATURED_PLAYLIST_LIMIT,
          before: 0,
        })
        if (serial !== curatedReqRef.current) return
        mapped = dedupeSongsById(toSongs(page.playlists))
      }

      if (mapped.length > 0) {
        setCuratedPlaylists(mapped.slice(0, FEATURED_PLAYLIST_LIMIT))
        curatedBeforeRef.current = page.more && page.lasttime > 0 ? page.lasttime : 0
      } else if (!refresh) {
        const fallbackRows = await music.getHotPlaylists({
          limit: FEATURED_PLAYLIST_LIMIT,
          offset: 0,
        })
        if (serial !== curatedReqRef.current) return
        setCuratedPlaylists(dedupeSongsById(toSongs(fallbackRows)).slice(0, FEATURED_PLAYLIST_LIMIT))
        curatedBeforeRef.current = 0
      } else {
        showNotice('精选歌单刷新失败，请稍后重试')
      }
    } catch {
      if (serial !== curatedReqRef.current) return
      if (refresh) {
        showNotice('精选歌单刷新失败，请稍后重试')
      } else {
        try {
          const fallbackRows = await music.getHotPlaylists({
            limit: FEATURED_PLAYLIST_LIMIT,
            offset: 0,
          })
          if (serial !== curatedReqRef.current) return
          setCuratedPlaylists(
            dedupeSongsById(toSongs(fallbackRows)).slice(0, FEATURED_PLAYLIST_LIMIT),
          )
          curatedBeforeRef.current = 0
        } catch {
          if (serial !== curatedReqRef.current) return
          setCuratedPlaylists([])
          curatedBeforeRef.current = 0
        }
      }
    } finally {
      if (serial === curatedReqRef.current) {
        setCuratedLoading(false)
        setCuratedRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    void loadNewSongs(newSongArea)
    return () => {
      newSongReqRef.current += 1
    }
  }, [newSongArea, loadNewSongs])

  useEffect(() => {
    let alive = true
    const music = getServices().music

    // 4 榜并发拉取，各榜独立落地渲染
    for (const meta of HOT_CHARTS) {
      void music
        .getHotChartSongs(meta.key, { limit: 50 })
        .then((res) => {
          if (!alive) return
          const songs = dedupeSongsById(
            toSongs(res.songs).filter((song) => song.resultType === 'song'),
          )
          setCharts((prev) => ({
            ...prev,
            [meta.key]: { songs, loading: false },
          }))
        })
        .catch(() => {
          if (!alive) return
          setCharts((prev) => ({
            ...prev,
            [meta.key]: { songs: [], loading: false },
          }))
        })
    }

    // 热门歌手前 10 位
    void music
      .getHotArtists({ area: 'all', sex: 'all', initial: 'hot', page: 1, limit: 10 })
      .then((res) => {
        if (!alive) return
        setArtists(res.items.slice(0, 10))
        setArtistsLoading(false)
      })
      .catch(() => {
        if (!alive) return
        setArtists([])
        setArtistsLoading(false)
      })

    // 精选歌单（官方精品歌单 6 列 × 2 行，before 游标轮换）
    curatedBeforeRef.current = 0
    void loadCuratedPlaylists(0, false)

    return () => {
      alive = false
      curatedReqRef.current += 1
    }
  }, [loadCuratedPlaylists])

  const currentSongId = player.currentSong?.['id']?.toString() ?? ''
  const visibleNewSongs = newSongsExpanded ? newSongs : newSongs.slice(0, NEW_SONG_PREVIEW_LIMIT)
  const hasMoreNewSongs = newSongs.length > NEW_SONG_PREVIEW_LIMIT
  const playNewSongAt = (index: number) => {
    if (newSongs.length === 0) return
    const queue = newSongs.map((s) => s.extra)
    const safeIndex = index >= 0 && index < queue.length ? index : 0
    player.playSong(queue[safeIndex], queue)
  }

  return (
    <div className="space-y-8">
      {/* 1. 热门榜单 */}
      <section data-discover-section="charts">
        <SectionHeader
          title="热门榜单"
          actionLabel="查看全部"
          onAction={() => setDiscoverState({ tab: 'charts' })}
        />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {HOT_CHARTS.map((meta) => (
            <FeaturedChartCard
              key={meta.key}
              meta={meta}
              songs={charts[meta.key].songs}
              loading={charts[meta.key].loading}
            />
          ))}
        </div>
      </section>

      {/* 2. 热门歌手 */}
      <section data-discover-section="artists">
        <SectionHeader
          title="热门歌手"
          actionLabel="查看全部"
          onAction={() => setDiscoverState({ tab: 'artists' })}
        />
        {artistsLoading ? (
          <div className="grid grid-cols-4 gap-4 sm:grid-cols-5 lg:grid-cols-8 xl:grid-cols-10">
            {Array.from({ length: 10 }).map((_, idx) => (
              <div key={idx} className="flex flex-col items-center">
                <div className="aspect-square w-full animate-pulse rounded-full bg-fill" />
                <div className="mt-2 h-3.5 w-12 animate-pulse rounded bg-fill" />
              </div>
            ))}
          </div>
        ) : artists.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-secondary">暂无热门歌手</div>
        ) : (
          <div className="grid grid-cols-4 gap-4 sm:grid-cols-5 lg:grid-cols-8 xl:grid-cols-10">
            {artists.map((artist) => {
              const followed = followedArtists.isFollowed({
                id: artist.id,
                name: artist.name,
              })
              return (
                <button
                  key={artist.id}
                  type="button"
                  data-artist-card={artist.id}
                  onClick={() => route.openArtist(artist.id)}
                  className="group flex flex-col items-center text-center focus-visible:outline-none"
                >
                  <div className="relative w-full">
                    <div className="overflow-hidden rounded-full shadow-[0_4px_14px_rgba(0,0,0,0.08)] transition-shadow duration-300 group-hover:shadow-[0_8px_20px_rgba(0,0,0,0.14)]">
                      <Cover
                        src={artist.avatarUrl || null}
                        size={0}
                        radius="rounded-full"
                        seed={artist.name}
                        className="!h-auto aspect-square w-full transition-transform duration-500 group-hover:scale-105"
                      />
                    </div>
                    {followed && (
                      <span
                        title="已关注"
                        aria-label="已关注"
                        className="absolute bottom-0.5 right-0.5 flex h-4.5 w-4.5 items-center justify-center rounded-full bg-accent text-white shadow-sm ring-2 ring-card"
                      >
                        <Check size={10} strokeWidth={3} />
                      </span>
                    )}
                  </div>
                  <span className="mt-2 w-full truncate text-[13px] font-medium text-primary transition-colors group-hover:text-accent">
                    {artist.name}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </section>

      {/* 3. 新歌首发（双源 2×5 紧凑单曲画廊 + 5 语种地区胶囊） */}
      <section data-discover-section="new-songs">
        <div className="mb-3.5 flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-4">
            <h2 className="shrink-0 text-[18px] font-bold tracking-tight text-primary">新歌首发</h2>
            <div className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
              {NEW_SONG_AREAS.map((area) => {
                const active = newSongArea === area.key
                return (
                  <button
                    key={area.key}
                    type="button"
                    data-testid={`discover-new-song-area-${area.key}`}
                    data-active={active ? 'true' : 'false'}
                    onClick={() => setNewSongArea(area.key)}
                    className={`shrink-0 rounded-full px-2.5 py-1 text-[12.5px] transition-colors ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-secondary hover:bg-hover hover:text-primary'
                    }`}
                  >
                    {area.label}
                  </button>
                )
              })}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-4">
            <button
              type="button"
              data-testid="discover-new-songs-play-all"
              disabled={newSongsLoading || newSongs.length === 0}
              onClick={() => playNewSongAt(0)}
              className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-accent transition-opacity hover:opacity-80 disabled:opacity-50"
            >
              <Play size={12.5} strokeWidth={2.2} fill="currentColor" className="ml-[1px]" />
              <span>播放全部</span>
            </button>
            {!newSongsLoading && hasMoreNewSongs && (
              <button
                type="button"
                data-testid="discover-new-songs-toggle"
                aria-expanded={newSongsExpanded}
                onClick={() => setNewSongsExpanded((v) => !v)}
                className="inline-flex shrink-0 items-center gap-0.5 text-[13px] font-medium text-secondary transition-colors hover:text-primary"
              >
                <span>{newSongsExpanded ? '收起' : `展开全部 (${newSongs.length})`}</span>
                <ChevronDown
                  size={14}
                  strokeWidth={2}
                  className={`transition-transform duration-150 ${newSongsExpanded ? 'rotate-180' : ''}`}
                />
              </button>
            )}
          </div>
        </div>

        {newSongsLoading ? (
          <div className="grid grid-cols-1 gap-x-8 gap-y-0.5 lg:grid-cols-2">
            {Array.from({ length: 10 }).map((_, idx) => (
              <div key={idx} className="flex items-center gap-3 rounded-xl px-2 py-1.5">
                <div className="h-[44px] w-[44px] shrink-0 animate-pulse rounded-lg bg-fill" />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="h-3.5 w-3/5 animate-pulse rounded bg-fill" />
                  <div className="h-3 w-2/5 animate-pulse rounded bg-fill" />
                </div>
                <div className="h-3 w-9 shrink-0 animate-pulse rounded bg-fill" />
              </div>
            ))}
          </div>
        ) : newSongsError != null ? (
          <div className="flex flex-col items-center gap-2.5 py-8 text-center">
            <p className="text-[13px] text-secondary">新歌加载失败：{newSongsError}</p>
            <button
              type="button"
              onClick={() => void loadNewSongs(newSongArea)}
              className="inline-flex items-center gap-1.5 rounded-full bg-fill px-4 py-1.5 text-[12.5px] text-primary transition-colors hover:bg-hover"
            >
              <RefreshCw size={13} strokeWidth={2} />
              重试
            </button>
          </div>
        ) : newSongs.length === 0 ? (
          <div className="py-8 text-center text-[13px] text-secondary">暂无新歌数据</div>
        ) : (
          <div className="grid grid-cols-1 gap-x-8 gap-y-0.5 lg:grid-cols-2">
            {visibleNewSongs.map((song, idx) => (
              <DiscoverNewSongRow
                key={song.id}
                song={song}
                isCurrent={currentSongId === song.id}
                isPlaying={player.isPlaying}
                liked={library.isLiked(song)}
                onPlay={() => playNewSongAt(idx)}
                onToggleLike={() => toggleLikeGuarded(auth, library, song)}
              />
            ))}
          </div>
        )}
      </section>

      {/* 4. 精选歌单（官方精品歌单 6 列封面画廊 + before 游标换一批 + 查看全部直达歌单广场） */}
      <section data-discover-section="curated-playlists">
        <SectionHeader
          title="精选歌单"
          actionLabel="查看全部"
          onAction={() =>
            setDiscoverState({
              tab: 'playlists',
              playlistGroup: 'all',
              playlistCategoryKey: 'all',
            })
          }
          extraAction={
            <button
              type="button"
              data-testid="discover-curated-refresh"
              disabled={curatedLoading || curatedRefreshing}
              onClick={() => void loadCuratedPlaylists(curatedBeforeRef.current, true)}
              className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-accent transition-opacity hover:opacity-80 disabled:opacity-50"
            >
              <RefreshCw
                size={13}
                strokeWidth={2}
                className={curatedRefreshing ? 'animate-spin' : ''}
              />
              {curatedRefreshing ? '加载中…' : '换一批'}
            </button>
          }
        />
        {curatedLoading ? (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: FEATURED_PLAYLIST_LIMIT }).map((_, idx) => (
              <div key={idx} className="space-y-2">
                <div className="aspect-square w-full animate-pulse rounded-xl bg-fill" />
                <div className="h-3.5 w-4/5 animate-pulse rounded bg-fill" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-fill" />
              </div>
            ))}
          </div>
        ) : curatedPlaylists.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-10 text-[13px] text-secondary">
            <ListMusic size={16} strokeWidth={1.75} />
            暂无精选歌单
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {curatedPlaylists.map((pl) => (
              <DiscoverPlaylistCard key={pl.id} playlist={pl} />
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

export function DiscoverView() {
  const { tab } = useDiscoverState()

  return (
    <div data-testid="discover-view" className="mx-auto max-w-[1360px] space-y-6">
      {/* 顶部 Apple 风格二级 Tab 栏 */}
      <nav
        aria-label="精选分类"
        className="flex items-center gap-6 overflow-x-auto border-b border-subtle/60 pb-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {DISCOVER_TABS.map((item) => {
          const active = tab === item.key
          return (
            <button
              key={item.key}
              type="button"
              data-testid={`discover-tab-${item.key}`}
              data-active={active ? 'true' : 'false'}
              onClick={() => setDiscoverState({ tab: item.key })}
              className={`relative shrink-0 pb-1.5 transition-colors ${
                active
                  ? 'text-[17px] font-bold text-primary'
                  : 'text-[16px] font-medium text-secondary hover:text-primary'
              }`}
            >
              <span>{item.label}</span>
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-0 left-1/2 h-[2.5px] w-5 -translate-x-1/2 rounded-full bg-accent"
                />
              )}
            </button>
          )
        })}
      </nav>

      {tab === 'featured' && <DiscoverFeaturedOverview />}
      {tab === 'playlists' && <DiscoverPlaylistsSection />}
      {tab === 'charts' && <DiscoverChartsSection />}
      {tab === 'artists' && <DiscoverArtistsSection />}
    </div>
  )
}
