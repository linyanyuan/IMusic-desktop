/**
 * 首页 —— 继续播放 / 精选推荐 / 热门歌单 / 推荐歌曲 / 最近播放。
 *
 * 与 Flutter `desktop_home_screen.dart` 对齐的三块主体：
 *   继续播放（_ContinuePlayingCard）+ 热门歌单（_HotPlaylistsGrid）+ 推荐歌曲（_RecommendedSongsTable）。
 * 另外补上真实「最近播放」（此前这块错误地展示推荐结果，等于没有历史）。
 *
 * 热门歌单是远端合集：点进去由 PlaylistDetailView 按 id 取（可看可播）；
 * 取数与「换一批」轮换由 useHotPlaylists 负责（分类 × 翻页窗口，跨批去重）。
 * 「继续播放」卡里的歌词行单独订阅播放进度（usePlayerTime），避免整页每 250ms 重渲染。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Play,
  Pause,
  Heart,
  Loader2,
  ListMusic,
  ChevronRight,
  RefreshCw,
  Sparkles,
} from 'lucide-react'
import { Cover } from '../components/Cover'
import { Modal } from '../components/Modal'
import { TasteGenreChips } from '../components/TasteGenreChips'
import { PlayingIndicator } from '../components/PlayingIndicator'
import { SongContextMenu } from '../components/SongContextMenu'
import { AddToPlaylistModal } from '../components/AddToPlaylistModal'
import { SongInfoModal } from '../components/SongInfoModal'
import { usePlayer, usePlayerTime } from '../contexts/PlayerContext'
import { useAuth, useLibrary, useTastePreferences } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { showNotice } from '../state/notice'
import { DeskRoute, useRoute } from '../state/route'
import { genreLabel } from '../state/genres'
import { usePlayPlaylist } from '../state/playPlaylist'
import { shouldOfferTasteOnboarding } from '../services/tastePreferences'
import { getServices } from '../services/runtime'
import { toSongs, formatTime, durationSeconds, songCover } from '../state/songUtils'
import { formatGreeting, formatPlayCount, formatTodayLabel } from '../state/format'
import { activeLyricIndex, parseLyrics, plainLyricLines } from '../state/lyrics'
import { dailyFeatured } from '../state/featured'
import { selectHotPlaylists } from '../state/hotRotation'
import { useHotPlaylists } from '../state/useHotPlaylists'
import { FeaturedCarousel } from '../components/FeaturedCarousel'
import { CasualListenCard } from '../components/CasualListenCard'
import { UserAvatar } from '../components/UserAvatar'
import { casualListen, useCasualListen } from '../state/casualListen'
import type { Song } from '../services/models'

/** 今日精选展示数量：日期种子分类下按热度取前 8 个歌单做轮播（对齐移动端 FEATURED_COUNT） */
const FEATURED_COUNT = 8

function SectionTitle({
  children,
  action,
  aside,
  divided = false,
}: {
  children: React.ReactNode
  action?: React.ReactNode
  /** 标题右侧的补充说明（如「根据 流行 · 摇滚 推荐」），不是交互区 */
  aside?: React.ReactNode
  /** 次级分区顶部极细发丝分隔线 */
  divided?: boolean
}) {
  return (
    <div
      className={`mb-3 flex items-baseline justify-between gap-3 ${
        divided ? 'border-t border-subtle/50 pt-4' : ''
      }`}
    >
      <div className="flex min-w-0 items-baseline gap-2.5">
        <h2 className="shrink-0 text-[17px] font-bold tracking-tight text-primary">{children}</h2>
        {aside}
      </div>
      {action}
    </div>
  )
}

/** 当前歌词行 —— 单独订阅进度，重渲染只发生在这一个节点 */
function LyricPeek({ lyrics }: { lyrics: string }) {
  const time = usePlayerTime()
  const lines = useMemo(() => parseLyrics(lyrics), [lyrics])
  const text = useMemo(() => {
    if (lines.length === 0) return plainLyricLines(lyrics)[0] ?? ''
    const active = activeLyricIndex(lines, time.currentTime)
    return active >= 0 ? lines[active].text : (lines[0]?.text ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, lyrics, time.currentTime])

  if (text === '') return null
  return (
    <div data-home-lyric className="mt-0.5 truncate text-[12px] leading-snug text-secondary">
      {text}
    </div>
  )
}

/** 继续播放卡底部极细进度条 —— 单独订阅进度，避免 HomeView 主体被 4Hz 重渲染 */
function ContinueProgressBar() {
  const time = usePlayerTime()
  const ratio =
    time.duration > 0 ? Math.min(1, Math.max(0, time.currentTime / time.duration)) : 0
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-fill/60"
    >
      <div
        className="h-full bg-accent transition-[width] duration-200 ease-linear"
        style={{ width: `${(ratio * 100).toFixed(2)}%` }}
      />
    </div>
  )
}

/** 轻盈正在播放条（对应 Dart _ContinuePlayingCard，高度收敛至 ~80px，带单行歌词与 2px 细进度条） */
function ContinuePlayingCard({ song }: { song: Song }) {
  const player = usePlayer()
  const route = useRoute()

  return (
    <div className="relative flex h-full items-center gap-4 overflow-hidden rounded-2xl border border-subtle/75 bg-card/75 px-4 py-3 backdrop-blur-xl">
      <Cover src={songCover(song)} size={56} radius="rounded-xl" iconSize={20} seed={song.title} />
      <div className="min-w-0 flex-1">
        <div className="text-[10.5px] font-semibold uppercase tracking-wider text-accent">
          {player.isPlaying ? '正在播放' : '继续播放'}
        </div>
        <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5">
          <span className="truncate text-[15px] font-semibold text-primary">{song.title}</span>
          {song.artist !== '' && (
            <span className="min-w-0 shrink truncate text-[12.5px] text-secondary">
              · {song.artist}
            </span>
          )}
        </div>
        <LyricPeek lyrics={player.lyrics} />
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          aria-label={player.isPlaying ? '暂停' : '继续播放'}
          onClick={() => player.togglePlay()}
          className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-white shadow-[0_4px_14px_color-mix(in_srgb,var(--color-accent)_30%,transparent)] transition-transform hover:scale-105 active:scale-95"
        >
          {player.isPlaying ? (
            <Pause size={15} strokeWidth={2} fill="currentColor" />
          ) : (
            <Play size={15} strokeWidth={2} fill="currentColor" className="ml-[1.5px]" />
          )}
        </button>
        <button
          type="button"
          aria-label="打开歌词"
          onClick={() => route.go(DeskRoute.Focus)}
          className="flex items-center gap-1 rounded-full bg-fill/90 px-3.5 py-1.5 text-[12px] font-medium text-primary transition-colors hover:bg-hover"
        >
          沉浸歌词
          <ChevronRight size={13} strokeWidth={2} />
        </button>
      </div>
      <ContinueProgressBar />
    </div>
  )
}

/** 统一紧凑单曲行（推荐歌曲 & 我喜欢的音乐共用）：44px 封面 + 歌名/歌手 + 等宽时长 + 收藏红心 + 右键菜单 */
function CompactSongRow({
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
      data-song-card={song.id}
      onDoubleClick={onPlay}
      onContextMenu={onContextMenu}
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

function SongCard({
  song,
  onPlay,
  onContextMenu,
}: {
  song: Song
  onPlay: () => void
  onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => void
}) {
  const player = usePlayer()
  const isCurrent = player.currentSong?.['id']?.toString() === song.id
  return (
    <button
      type="button"
      data-song-card={song.id}
      onClick={onPlay}
      onContextMenu={onContextMenu}
      className="group text-left"
    >
      {/* 封面 wrapper 负责圆角与阴影，缩放只作用在封面自己身上（对齐 PlaylistCard） */}
      <div className="relative overflow-hidden rounded-xl shadow-[0_4px_14px_rgba(0,0,0,0.06)] transition-shadow duration-300 group-hover:shadow-[0_8px_22px_rgba(0,0,0,0.12)]">
        <Cover
          src={songCover(song)}
          size={0}
          radius="rounded-xl"
          className="!h-auto aspect-square w-full transition-transform duration-500 group-hover:scale-105"
          iconSize={26}
        />
        <div className="absolute bottom-2 right-2 flex h-8 w-8 translate-y-1 items-center justify-center rounded-full bg-card/85 text-accent opacity-0 shadow-md backdrop-blur-md transition-all duration-300 group-hover:translate-y-0 group-hover:opacity-100">
          <Play size={14} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
        </div>
        {isCurrent && (
          <div className="absolute left-2 top-2 rounded-md bg-accent px-1.5 py-0.5 text-[10px] font-semibold text-white">
            播放中
          </div>
        )}
      </div>
      <div
        className={`mt-2 line-clamp-1 text-[13px] font-medium leading-snug ${
          isCurrent ? 'text-accent' : 'text-primary'
        }`}
      >
        {song.title}
      </div>
      <div className="mt-0.5 truncate text-[11.5px] text-secondary">{song.artist}</div>
    </button>
  )
}

/**
 * 远端合集卡（热门歌单）：封面 + 单行标题 + 曲目数，点进歌单详情。
 *
 * 与 SongCard 同规格（单行 6 卡，~148px 精致封面）：
 * 封面缓缓放大 + 右下角播放键滑入整单播放；
 * 整卡点击由末尾的透明覆盖按钮承担，播放键是独立 button 并抬到 z-10（不能嵌套 button）。
 */
function PlaylistCard({ playlist }: { playlist: Song }) {
  const route = useRoute()
  const cover = songCover(playlist)
  const count = Number(playlist.extra['songCount'] ?? playlist.extra['song_count'] ?? 0)
  const playCountText = formatPlayCount(
    Number(playlist.extra['playCount'] ?? playlist.extra['play_count'] ?? 0),
  )
  const { resolving, playAll } = usePlayPlaylist(playlist)

  const open = () => route.go(DeskRoute.PlaylistDetail, { playlistId: playlist.id })

  return (
    <div data-playlist-card={playlist.id} className="group relative text-left">
      <div className="relative overflow-hidden rounded-xl shadow-[0_4px_14px_rgba(0,0,0,0.06)] transition-shadow duration-300 group-hover:shadow-[0_8px_22px_rgba(0,0,0,0.12)]">
        <Cover
          src={cover}
          size={0}
          radius="rounded-xl"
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
      <div className="mt-2 line-clamp-1 text-[13px] font-medium leading-snug text-primary">
        {playlist.title}
      </div>
      <div className="mt-0.5 truncate text-[11.5px] text-secondary">
        {playlist.artist}
        {count > 0 ? ` · ${count} 首` : ''}
      </div>
      {/* 整卡点击进详情：透明按钮铺满卡片（含标题区），放在最后 → 盖在封面与文字之上 */}
      <button
        type="button"
        aria-label={`查看歌单 ${playlist.title}`}
        onClick={open}
        className="absolute inset-0 rounded-xl"
      />
    </div>
  )
}

/** 首次口味引导卡（内嵌在「推荐歌曲」上方）：分类 chips 多选 1–5 个，或跳过 */
function TasteOnboardingCard({
  onStart,
  onSkip,
}: {
  onStart: (genres: string[]) => void
  onSkip: () => void
}) {
  const [selected, setSelected] = useState<string[]>([])
  return (
    <div
      data-testid="taste-onboarding"
      className="mb-4 rounded-2xl border border-accent/20 bg-gradient-to-br from-accent/[0.06] via-transparent to-sidebar/60 p-5"
    >
      <div className="flex items-start gap-3">
        <Sparkles size={18} strokeWidth={1.75} className="mt-0.5 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-semibold text-primary">
            选择你喜欢的音乐类型，为你定制推荐
          </div>
          <div className="mt-1 text-[12px] text-secondary">
            最多选 5 个；之后可在「调整口味」里随时修改。
          </div>
          <div className="mt-3">
            <TasteGenreChips selected={selected} onChange={setSelected} />
          </div>
          <div className="mt-4 flex items-center gap-2">
            <button
              type="button"
              data-testid="taste-start"
              disabled={selected.length === 0}
              onClick={() => onStart(selected)}
              className="rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
            >
              开始推荐
            </button>
            <button
              type="button"
              data-testid="taste-skip"
              onClick={onSkip}
              className="rounded-full px-4 py-2 text-[13px] text-secondary transition-colors hover:bg-hover"
            >
              跳过
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** 「调整口味」弹窗 —— 与引导卡同一组 chips，额外提供清除偏好 */
function TastePreferencesModal({
  initial,
  onClose,
  onSave,
  onClear,
}: {
  initial: string[]
  onClose: () => void
  onSave: (genres: string[]) => void
  onClear: () => void
}) {
  // 条件渲染（open 时才挂载）—— 初始值直接取 useState 初值，不需要同步 effect
  const [selected, setSelected] = useState<string[]>(initial)
  return (
    <Modal open title="调整音乐口味" onClose={onClose} width={520}>
      <p className="text-[12.5px] text-secondary">
        选中的分类会作为首页「推荐歌曲」的依据（最多 5 个）。
      </p>
      <div className="mt-4">
        <TasteGenreChips selected={selected} onChange={setSelected} />
      </div>
      <div className="mt-6 flex items-center justify-between">
        <button
          type="button"
          data-testid="taste-clear"
          onClick={onClear}
          className="rounded-full px-4 py-2 text-[13px] text-secondary transition-colors hover:bg-hover hover:text-accent"
        >
          清除偏好
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full px-4 py-2 text-[13px] text-secondary transition-colors hover:bg-hover"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="taste-save"
            disabled={selected.length === 0}
            onClick={() => onSave(selected)}
            className="rounded-full bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
          >
            保存
          </button>
        </div>
      </div>
    </Modal>
  )
}

export function HomeView() {
  const player = usePlayer()
  const library = useLibrary()
  const auth = useAuth()
  const route = useRoute()
  const casual = useCasualListen()

  const [recommended, setRecommended] = useState<Song[]>([])
  const [loading, setLoading] = useState(true)
  const [recBatch, setRecBatch] = useState(1)
  const [recRefreshing, setRecRefreshing] = useState(false)
  // 音乐口味偏好（localStorage，实时读取）：驱动今日精选、热门歌单与推荐歌曲三块联动
  const taste = useTastePreferences()
  const prefs = taste.get()
  const selectedGenres = prefs.genres
  const tasteKey = selectedGenres.join(',')
  const showOnboarding = shouldOfferTasteOnboarding(prefs)
  const tasteSubtitle =
    selectedGenres.length > 0
      ? `根据 ${selectedGenres.map(genreLabel).join(' · ')} 推荐`
      : '热门推荐'
  const [tasteModalOpen, setTasteModalOpen] = useState(false)

  // 热门歌单：按口味池与账号隔离缓存、分类 × 翻页窗口真轮换
  const hotSessionKey = auth.user?.id != null ? String(auth.user.id) : 'guest'
  const hot = useHotPlaylists(getServices().music, selectedGenres, hotSessionKey)
  // 今日精选：以日期为种子的分类精选歌单（已选口味时从口味池轮换）
  const [featured, setFeatured] = useState<Song[]>([])
  const [featuredTheme, setFeaturedTheme] = useState('')
  // 推荐歌曲请求序号：过期响应（旧口味/旧 page 后到、连点换一批）直接丢弃
  const recReqRef = useRef(0)
  // 首页单曲右键菜单与弹窗状态（推荐歌曲 / 最近播放 / 我喜欢的音乐共用）
  const [songMenu, setSongMenu] = useState<{
    song: Song
    queue: Song[]
    index: number
    x: number
    y: number
  } | null>(null)
  const [addTarget, setAddTarget] = useState<Song | null>(null)
  const [infoTarget, setInfoTarget] = useState<{
    song: Song
    queue: Song[]
    index: number
  } | null>(null)

  /**
   * 推荐歌曲加载：有口味偏好时调 getPersonalizedSongs（provider 内部失败会回退
   * 默认 feed），否则走原有 getRecommendedSongs。换一批 = page+1。
   */
  const loadRecommended = useCallback(
    async (page: number, mode: 'initial' | 'refresh' = 'initial') => {
      const requestId = ++recReqRef.current
      if (mode === 'initial') setLoading(true)
      else setRecRefreshing(true)
      try {
        const keys = taste.get().genres
        const songs =
          keys.length > 0
            ? await getServices().music.getPersonalizedSongs(keys, page)
            : await getServices().music.getRecommendedSongs(page)
        if (requestId !== recReqRef.current) return
        setRecommended(toSongs(songs))
        setRecBatch(page)
      } catch (e) {
        console.warn('[Home] 推荐加载失败', e)
        if (requestId !== recReqRef.current) return
        setRecommended([])
      } finally {
        // 只有最新请求能复位 loading，且两个开关一起复位 —— 避免旧请求被判过期后状态卡死
        if (requestId === recReqRef.current) {
          setLoading(false)
          setRecRefreshing(false)
        }
      }
    },
    [taste],
  )

  // 卸载后让在途推荐请求失效
  useEffect(() => () => {
    recReqRef.current += 1
  }, [])

  // 首次进入与口味变化都重载第 1 页（保存口味后 store 通知 → 本组件重渲染 → effect 触发）
  useEffect(() => {
    void loadRecommended(1, 'initial')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasteKey])

  useEffect(() => {
    let alive = true
    // 今日精选：日期种子 + 用户口味偏好 → 真实网易云分类 → 该分类按热度前 FEATURED_COUNT 个歌单。
    // 主题名与歌单来源分类是同一个值，口味变更时自动重载匹配当前口味的今日精选。
    void (async () => {
      try {
        const daily = dailyFeatured(Date.now(), taste.get().genres)
        const lists = await getServices().music.getCategoryPlaylists(daily.category, {
          limit: FEATURED_COUNT,
        })
        if (!alive) return
        setFeatured(toSongs(selectHotPlaylists(lists, { limit: FEATURED_COUNT })))
        setFeaturedTheme(daily.theme)
      } catch (e) {
        console.warn('[Home] 今日精选加载失败', e)
        if (alive) setFeatured([])
      }
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasteKey])

  // 换一批：拉推荐 feed 的下一页并整体替换（对照 BiliMusic 的换一批，不追加）
  const refreshRecommended = () => {
    void loadRecommended(recBatch + 1, 'refresh')
  }

  /** 保存口味：写库后由 store 通知重载；口味未变时（重存同一组）手动补一次刷新 */
  const applyTaste = (genres: string[]) => {
    const nextKey = genres.join(',')
    taste.set({ genres })
    setTasteModalOpen(false)
    if (nextKey === tasteKey) void loadRecommended(1, 'refresh')
  }

  const quickFavorites = useMemo(() => library.likedSongs.slice(0, 6), [library.likedSongs])
  const recentPlayed = useMemo(() => library.history.slice(0, 6), [library.history])
  const recommendedTop = useMemo(() => recommended.slice(0, 8), [recommended])
  const hotTop = useMemo(() => hot.playlists.slice(0, 6), [hot.playlists])
  const current = player.currentSong != null ? toSongs([player.currentSong])[0] : null
  const currentId = player.currentSong?.['id']?.toString() ?? null
  const isCasualActive = casual.active && player.queueTag === 'casual' && current != null
  // 推荐加载中不把旧口味缓存喂给「随便听听」即时种子，确保按最新口味拉歌
  const seedRecommended = useMemo(
    () => (loading ? [] : recommended.map((s) => s.extra)),
    [loading, recommended],
  )

  // 为「随便听听」待机态层叠封面提供真实专辑封面（优先推荐曲，不足时用红心补位）
  useEffect(() => {
    const covers: string[] = []
    for (const song of [...recommended, ...library.likedSongs]) {
      const url = songCover(song)
      if (url != null && url.trim() !== '' && !covers.includes(url)) {
        covers.push(url)
        if (covers.length >= 3) break
      }
    }
    casualListen.setPreviewCovers(covers)
  }, [recommended, library.likedSongs])

  const playList = (songs: Song[], index: number) => {
    const raw = songs.map((s) => s.extra)
    player.playSong(raw[index], raw)
  }

  const openSongMenu = (
    song: Song,
    queue: Song[],
    index: number,
    e: React.MouseEvent,
  ) => {
    e.preventDefault()
    setSongMenu({ song, queue, index, x: e.clientX, y: e.clientY })
  }

  const user = auth.user
  const todayLabel = formatTodayLabel()
  const greeting = formatGreeting()

  return (
    <div className="mx-auto max-w-[1360px] space-y-5">
      {/* 单行紧凑 Header */}
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-baseline gap-3">
          <h1 data-testid="home-greeting" className="text-[26px] font-bold tracking-tight text-primary">
            {greeting}
          </h1>
          <span data-testid="home-date" className="text-[13px] text-secondary">
            {todayLabel}
          </span>
        </div>
        <button
          type="button"
          data-testid="home-profile-entry"
          onClick={() => route.go(DeskRoute.Profile)}
          className="flex items-center gap-3 rounded-xl px-2.5 py-1.5 text-right transition-colors hover:bg-hover"
        >
          <div>
            <div className="text-[13.5px] font-medium text-primary">
              {user?.nickname ?? user?.username ?? '未登录'}
            </div>
            <div className="text-[11.5px] text-secondary">
              {auth.isLoggedIn ? '已同步音乐库' : '登录后可同步收藏'}
            </div>
          </div>
          <UserAvatar user={user} size={36} />
        </button>
      </div>

      {/* 首次口味引导 —— 从未设置且未跳过时出现。
          紧跟在标题下方、继续播放之前：引导是「新用户第一件事」，不该埋在
          推荐歌曲区里（滚动到那里才能看到 = 基本会被忽略）。整页只保留这一处。 */}
      {showOnboarding && (
        <TasteOnboardingCard
          onStart={(genres) => applyTaste(genres)}
          onSkip={() => taste.skip()}
        />
      )}

      {/* 首屏「随便听听」三态自适应：未播单卡横铺 / 播普通歌 Bento 双栏并排 / 漫游中与继续播放合二为一 */}
      {isCasualActive ? (
        <CasualListenCard
          variant="active"
          selectedGenres={selectedGenres}
          seedRecommended={seedRecommended}
          currentSong={current}
          onOpenTasteModal={() => setTasteModalOpen(true)}
        />
      ) : current != null ? (
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-[1.15fr_1fr]">
          <ContinuePlayingCard song={current} />
          <CasualListenCard
            variant="compact"
            selectedGenres={selectedGenres}
            seedRecommended={seedRecommended}
            onOpenTasteModal={() => setTasteModalOpen(true)}
          />
        </div>
      ) : (
        <CasualListenCard
          variant="full"
          selectedGenres={selectedGenres}
          seedRecommended={seedRecommended}
          onOpenTasteModal={() => setTasteModalOpen(true)}
        />
      )}

      {/* 今日精选 —— 6 列方封面轮播（与热门歌单、最近播放同规格） */}
      {featured.length > 0 && (
        <div data-home-section="featured">
          <SectionTitle
            action={
              <span className="text-[12px] text-secondary">主题 · {featuredTheme}</span>
            }
          >
            今日精选
          </SectionTitle>
          <FeaturedCarousel playlists={featured} />
        </div>
      )}

      {/* A. 推荐歌曲（全宽双列 2×4 = 8 首，换一批整体替换） */}
      <div data-home-section="recommended">
        <SectionTitle
          divided={featured.length > 0}
          aside={
            <div className="flex min-w-0 items-baseline gap-2.5">
              <span
                data-testid="taste-basis"
                title={tasteSubtitle}
                className="min-w-0 truncate text-[12px] font-normal text-secondary"
              >
                {tasteSubtitle}
              </span>
              <button
                type="button"
                data-testid="taste-adjust"
                onClick={() => setTasteModalOpen(true)}
                className="shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[12px] font-medium text-secondary transition-colors hover:bg-hover hover:text-accent"
              >
                调整口味
              </button>
            </div>
          }
          action={
            <button
              type="button"
              aria-label="换一批推荐"
              onClick={() => refreshRecommended()}
              disabled={recRefreshing || loading}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12.5px] font-medium text-accent transition-opacity hover:opacity-80 disabled:opacity-50"
            >
              <RefreshCw size={13} strokeWidth={2} className={recRefreshing ? 'animate-spin' : ''} />
              {recRefreshing ? '加载中…' : '换一批'}
            </button>
          }
        >
          推荐歌曲
        </SectionTitle>
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-secondary">
            <Loader2 size={16} className="animate-spin" /> 加载中…
          </div>
        ) : recommended.length === 0 ? (
          <div className="py-12 text-center text-[13px] text-secondary">
            暂无推荐内容，试试搜索一首歌
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-8 gap-y-0.5 lg:grid-cols-2">
            {recommendedTop.map((song, i) => (
              <CompactSongRow
                key={song.id}
                song={song}
                isCurrent={currentId === song.id}
                isPlaying={player.isPlaying}
                liked={library.isLiked(song)}
                onPlay={() => playList(recommendedTop, i)}
                onToggleLike={() => toggleLikeGuarded(auth, library, song)}
                onContextMenu={(e) => openSongMenu(song, recommendedTop, i, e)}
              />
            ))}
          </div>
        )}
      </div>

      {/* B. 热门歌单（远端合集，单行 6 张精致封面卡） */}
      <div data-home-section="hot-playlists">
        <SectionTitle
          divided
          aside={
            hot.sourceLabel !== '' ? (
              <span
                data-testid="hot-source"
                title={hot.sourceLabel}
                className="min-w-0 truncate text-[12px] font-normal text-secondary"
              >
                {hot.sourceLabel}
              </span>
            ) : undefined
          }
          action={
            <button
              type="button"
              aria-label="换一批热门歌单"
              onClick={() => void hot.next()}
              disabled={hot.refreshing || hot.loading}
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[12.5px] font-medium text-accent transition-opacity hover:opacity-80 disabled:opacity-50"
            >
              <RefreshCw size={13} strokeWidth={2} className={hot.refreshing ? 'animate-spin' : ''} />
              {hot.refreshing ? '加载中…' : '换一批'}
            </button>
          }
        >
          热门歌单
        </SectionTitle>
        {hot.loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-secondary">
            <Loader2 size={16} className="animate-spin" /> 正在加载热门歌单
          </div>
        ) : hotTop.length === 0 ? (
          <div className="flex items-center justify-center gap-2 py-12 text-[13px] text-secondary">
            <ListMusic size={16} strokeWidth={1.75} />
            暂无热门歌单
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {hotTop.map((pl: Song) => (
              <PlaylistCard key={pl.id} playlist={pl} />
            ))}
          </div>
        )}
      </div>

      {/* B. 最近播放（单行最多 6 张，与热门歌单完全同规格） */}
      {recentPlayed.length > 0 && (
        <div data-home-section="recent">
          <SectionTitle
            divided
            action={
              <button
                type="button"
                onClick={() => route.go(DeskRoute.History)}
                className="text-[12.5px] font-medium text-accent transition-opacity hover:opacity-80"
              >
                查看全部
              </button>
            }
          >
            最近播放
          </SectionTitle>
          <div className="grid grid-cols-3 gap-4 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {recentPlayed.map((song, i) => (
              <SongCard
                key={`${song.id}-${i}`}
                song={song}
                onPlay={() => playList(recentPlayed, i)}
                onContextMenu={(e) => openSongMenu(song, recentPlayed, i, e)}
              />
            ))}
          </div>
        </div>
      )}

      {/* A. 我喜欢的音乐（全宽双列 2×3 = 6 首，与推荐歌曲 100% 同源） */}
      <div data-home-section="favorites">
        <SectionTitle
          divided
          action={
            <div className="flex shrink-0 items-center gap-3.5">
              {library.likedSongs.length > 0 && (
                <button
                  type="button"
                  onClick={() => playList(library.likedSongs, 0)}
                  className="flex items-center gap-1 text-[12.5px] font-medium text-accent transition-opacity hover:opacity-80"
                >
                  <Play size={12} strokeWidth={2.2} fill="currentColor" />
                  播放全部
                </button>
              )}
              <button
                type="button"
                onClick={() => route.go(DeskRoute.Favorites)}
                className="text-[12.5px] font-medium text-secondary transition-colors hover:text-primary"
              >
                查看全部
              </button>
            </div>
          }
        >
          我喜欢的音乐
        </SectionTitle>
        {quickFavorites.length === 0 ? (
          <div className="py-6 text-center text-[13px] text-secondary">
            还没有喜欢的歌曲 —— 点歌曲右侧的 ♥ 收藏
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-8 gap-y-0.5 lg:grid-cols-2">
            {quickFavorites.map((song, i) => (
              <CompactSongRow
                key={song.id}
                song={song}
                isCurrent={currentId === song.id}
                isPlaying={player.isPlaying}
                liked={library.isLiked(song)}
                onPlay={() => playList(quickFavorites, i)}
                onToggleLike={() => toggleLikeGuarded(auth, library, song)}
                onContextMenu={(e) => openSongMenu(song, quickFavorites, i, e)}
              />
            ))}
          </div>
        )}
      </div>

      {/* 共用单曲右键菜单与弹窗 */}
      <SongContextMenu
        open={songMenu != null}
        x={songMenu?.x ?? 0}
        y={songMenu?.y ?? 0}
        song={songMenu?.song ?? null}
        liked={songMenu != null ? library.isLiked(songMenu.song) : false}
        onClose={() => setSongMenu(null)}
        onPlay={(song) => {
          if (songMenu != null && songMenu.song.id === song.id) {
            playList(songMenu.queue, songMenu.index)
            return
          }
          const idx = recommendedTop.findIndex((s) => s.id === song.id)
          playList(recommendedTop, idx >= 0 ? idx : 0)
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
            setInfoTarget({ song, queue: songMenu.queue, index: songMenu.index })
          } else {
            setInfoTarget({ song, queue: [song], index: 0 })
          }
        }}
        onSearchArtist={(artist) => route.openSearch(artist)}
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
          if (infoTarget != null && infoTarget.song.id === song.id) {
            playList(infoTarget.queue, infoTarget.index)
            return
          }
          playList([song], 0)
        }}
      />

      {/* 调整口味弹窗（条件渲染，避开 initial 同步问题） */}
      {tasteModalOpen && (
        <TastePreferencesModal
          initial={selectedGenres}
          onClose={() => setTasteModalOpen(false)}
          onSave={(genres) => applyTaste(genres)}
          onClear={() => {
            taste.clear()
            setTasteModalOpen(false)
          }}
        />
      )}
    </div>
  )
}
