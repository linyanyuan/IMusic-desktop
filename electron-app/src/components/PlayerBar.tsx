/**
 * 底部磨砂播控栏（h-76，三栏对称）—— 当前曲目 / 播控台+进度 / 辅助控制
 * 右侧可滑出歌词与播放队列抽屉；专注模式下无缝切换为深色沉浸态。
 */

import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  Heart,
  Shuffle,
  SkipBack,
  Play,
  Pause,
  SkipForward,
  Repeat,
  Repeat1,
  Volume2,
  Volume1,
  VolumeX,
  ListMusic,
  Mic2,
  Maximize2,
  Minimize2,
  MonitorSmartphone,
  Loader2,
  MoreHorizontal,
  RefreshCw,
} from 'lucide-react'
import { AddToPlaylistModal } from './AddToPlaylistModal'
import { Cover } from './Cover'
import { LyricsDrawer } from './LyricsDrawer'
import { QueueDrawer } from './QueueDrawer'
import { SongContextMenu } from './SongContextMenu'
import { SongInfoModal } from './SongInfoModal'
import { usePlayer, usePlayerTime } from '../contexts/PlayerContext'
import { useAuth, useLibrary } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { showNotice } from '../state/notice'
import { DeskRoute, useRoute } from '../state/route'
import { PlayMode, type Song } from '../services/models'
import { songCover, formatTime, toSong } from '../state/songUtils'

/** 通用滑块（进度/音量共用）—— 默认 3px，悬浮 6px；支持可选悬浮时间气泡与沉浸轨道 */
function Slider({
  value,
  max,
  onSeek,
  ariaLabel,
  width = '100%',
  formatHoverLabel,
  immersive = false,
}: {
  value: number
  max: number
  onSeek: (v: number) => void
  ariaLabel: string
  width?: string | number
  formatHoverLabel?: (value: number) => string
  immersive?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [hover, setHover] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [hoverRatio, setHoverRatio] = useState<number | null>(null)
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0
  const active = hover || dragging

  const ratioFromClientX = useCallback((clientX: number): number | null => {
    const el = ref.current
    if (el == null) return null
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0) return null
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
  }, [])

  const seek = useCallback(
    (clientX: number) => {
      if (max <= 0) return
      const ratio = ratioFromClientX(clientX)
      if (ratio == null) return
      setHoverRatio(ratio)
      onSeek(ratio * max)
    },
    [max, onSeek, ratioFromClientX],
  )

  // 鼠标在滑块外拖动/松开时也要持续响应并正确结束拖拽，否则 dragging 卡在 true
  useEffect(() => {
    if (!dragging) return
    const onMove = (e: MouseEvent) => seek(e.clientX)
    const onUp = () => setDragging(false)
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragging, seek])

  const showBubble = formatHoverLabel != null && active && max > 0 && hoverRatio != null
  const hoverPct = hoverRatio != null ? hoverRatio * 100 : pct
  const hoverValue = hoverRatio != null ? hoverRatio * max : value

  return (
    <div
      ref={ref}
      role="slider"
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      style={{ width }}
      className="group relative flex cursor-pointer items-center py-2"
      onMouseEnter={(e) => {
        setHover(true)
        const ratio = ratioFromClientX(e.clientX)
        if (ratio != null) setHoverRatio(ratio)
      }}
      onMouseLeave={() => {
        setHover(false)
        if (!dragging) setHoverRatio(null)
      }}
      onMouseDown={(e) => {
        setDragging(true)
        seek(e.clientX)
      }}
      onMouseUp={() => setDragging(false)}
      onMouseMove={(e) => {
        const ratio = ratioFromClientX(e.clientX)
        if (ratio != null) setHoverRatio(ratio)
        if (dragging) seek(e.clientX)
      }}
    >
      {/* 悬浮时间预览气泡 */}
      {showBubble && (
        <div
          aria-hidden="true"
          style={{ left: `${hoverPct}%` }}
          className={`pointer-events-none absolute -top-7 -translate-x-1/2 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[11px] font-medium tabular-nums shadow-[0_4px_12px_rgba(0,0,0,0.22)] ${
            immersive
              ? 'border-focus-border bg-focus-bg/95 text-focus-fg'
              : 'border-subtle bg-card/95 text-primary'
          }`}
        >
          {formatHoverLabel(hoverValue)}
        </div>
      )}

      {/* 轨道高度恒定 3px，hover 用 scaleY 视觉放大 —— transform 不参与布局，
          否则上方播控按钮会被顶上去 3px（用户反馈的跳动） */}
      <div
        className={`h-[3px] w-full origin-center overflow-hidden rounded-full transition-transform duration-150 ${
          immersive ? 'bg-focus-surface' : 'bg-hover'
        } ${active ? 'scale-y-[2]' : ''}`}
      >
        <div
          className="h-full rounded-full bg-accent"
          style={{ width: `${pct}%` }}
        />
      </div>
      {/* 滑块保持白色：它压在红色进度条上，两种主题下都应是白点 */}
      <div
        className={`absolute h-3 w-3 -translate-x-1/2 rounded-full bg-white shadow-[0_1px_4px_rgba(0,0,0,0.3)] transition-opacity ${active ? 'opacity-100' : 'opacity-0'}`}
        style={{ left: `${pct}%` }}
      />
    </div>
  )
}

function PlayModeIcon({ mode }: { mode: PlayMode }) {
  if (mode === PlayMode.Single) return <Repeat1 size={17} strokeWidth={1.75} />
  if (mode === PlayMode.Shuffle) return <Shuffle size={17} strokeWidth={1.75} />
  return <Repeat size={17} strokeWidth={1.75} />
}

function playModeTitle(mode: PlayMode): string {
  if (mode === PlayMode.Single) return '单曲循环'
  if (mode === PlayMode.Shuffle) return '随机播放'
  return '列表循环'
}

interface MoreMenuState {
  song: Song
  x: number
  y: number
}

export function PlayerBar({
  drawer,
  onDrawerChange,
}: {
  drawer: 'lyrics' | 'queue' | null
  onDrawerChange: (drawer: 'lyrics' | 'queue' | null) => void
}) {
  const player = usePlayer()
  // 进度单独订阅：播控栏是每 250ms 都要跟着动的，列表则不用
  const time = usePlayerTime()
  const library = useLibrary()
  const auth = useAuth()
  const route = useRoute()

  // 独立桌面歌词窗口的开启状态（按钮高亮；热键开关时也要同步）
  const [desktopLyricsOpen, setDesktopLyricsOpen] = useState(false)
  const [moreMenu, setMoreMenu] = useState<MoreMenuState | null>(null)
  const [playlistSong, setPlaylistSong] = useState<Song | null>(null)
  const [infoSong, setInfoSong] = useState<Song | null>(null)

  useEffect(() => {
    const api = window.imusicAPI
    if (api?.onLyricsToggled == null) return
    void api.lyricsIsOpen?.().then(setDesktopLyricsOpen).catch(() => {})
    return api.onLyricsToggled(setDesktopLyricsOpen)
  }, [])

  const isFocus = route.route === DeskRoute.Focus
  const song = player.currentSong
  const songModel = song != null ? toSong(song) : null
  const artistName = songModel?.artist.trim() ?? ''
  // 用身份比较（library.isLiked）：同一首歌的 id 在收藏后可能带 :pN 分P后缀，
  // 严格 id 相等会误判为「未收藏」
  const liked = songModel != null && library.isLiked(songModel)

  const VolumeIcon =
    player.isMuted || player.volume === 0 ? VolumeX : player.volume < 0.5 ? Volume1 : Volume2

  // 沉浸态语义文字与按钮配色
  const primaryTextClass = isFocus ? 'text-focus-fg' : 'text-primary'
  const secondaryTextClass = isFocus ? 'text-focus-muted' : 'text-secondary'
  const idleIconClass = isFocus
    ? 'text-focus-muted hover:text-focus-fg'
    : 'text-secondary hover:text-primary'
  const iconBtnBase =
    'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors'
  const iconBtnIdleClass = isFocus
    ? 'text-focus-muted hover:bg-focus-surface hover:text-focus-fg'
    : 'text-secondary hover:bg-hover hover:text-primary'
  const iconBtnActiveClass = isFocus
    ? 'text-accent hover:bg-focus-surface'
    : 'text-accent hover:bg-hover'
  const transportBtnClass = isFocus
    ? 'text-focus-fg hover:bg-focus-surface hover:text-accent'
    : 'text-primary hover:bg-hover hover:text-accent'

  const openMoreMenu = (e: ReactMouseEvent<HTMLButtonElement>) => {
    if (songModel == null) return
    const rect = e.currentTarget.getBoundingClientRect()
    // 菜单放在按钮上方附近；SongContextMenu 内部会在测量实际尺寸后再次 clamp 到视口内
    setMoreMenu({
      song: songModel,
      x: rect.left,
      y: Math.max(10, rect.top - 320),
    })
  }

  return (
    <>
      {/* 抽屉（不受专注态深底影响，保持卡片质感） */}
      {drawer != null && (
        <>
          {/* 透明点击层：点抽屉外的任意位置关闭抽屉（z-30 < 抽屉 z-40 < footer z-50）；起点 top-[38px] 与抽屉一致，避免压住标题栏 */}
          <div aria-hidden="true" className="fixed inset-x-0 bottom-0 top-[38px] z-30" onClick={() => onDrawerChange(null)} />
          <div className="fixed bottom-[76px] right-0 top-[38px] z-40 w-[340px] overflow-hidden rounded-tl-2xl border-l border-subtle bg-card/85 shadow-[-8px_0_28px_rgba(0,0,0,0.06)] backdrop-blur-2xl">
            <div className="relative h-full">
              {drawer === 'lyrics' ? (
                <LyricsDrawer onClose={() => onDrawerChange(null)} />
              ) : (
                <QueueDrawer onClose={() => onDrawerChange(null)} />
              )}
            </div>
          </div>
        </>
      )}

      <footer
        data-immersive={isFocus ? 'true' : 'false'}
        className={`relative z-50 grid h-[76px] shrink-0 grid-cols-[minmax(0,1fr)_minmax(380px,540px)_minmax(0,1fr)] items-center gap-3 border-t px-6 transition-colors duration-300 ${
          isFocus
            ? 'border-focus-border/50 bg-focus-bar/45 text-focus-fg backdrop-blur-md'
            : 'border-subtle bg-playerbar-bg backdrop-blur-2xl'
        }`}
      >
        {/* 左：当前曲目（点封面进专注模式，再点退出 —— 对应 Flutter 播控栏封面手势） */}
        <div className="flex min-w-0 items-center gap-3">
          <button
            type="button"
            data-testid="cover-focus-toggle"
            aria-label={isFocus ? '退出专注模式' : '进入专注模式'}
            title={isFocus ? '退出专注模式' : '进入专注模式'}
            onClick={route.toggleFocus}
            disabled={songModel == null}
            className="shrink-0 rounded-lg transition-transform enabled:hover:scale-[1.04] enabled:active:scale-95 disabled:opacity-60"
          >
            <Cover
              src={songModel != null ? songCover(songModel) : null}
              size={50}
              radius="rounded-lg"
              seed={songModel?.title}
              iconSize={18}
            />
          </button>
          <div className="min-w-0 max-w-[230px]">
            {/* 定宽上限：长标题在这里截断，红心与更多按钮位置不随曲名长度漂移 */}
            <div className={`truncate text-[13.5px] font-medium ${primaryTextClass}`}>
              {songModel?.title ?? '未在播放'}
            </div>
            {songModel != null && artistName !== '' ? (
              <button
                type="button"
                onClick={() => route.openSearch(artistName)}
                title={`搜索歌手：${artistName}`}
                className={`block max-w-full truncate text-left text-[12px] transition-colors hover:underline ${idleIconClass}`}
              >
                {artistName}
              </button>
            ) : (
              <div className={`truncate text-[12px] ${secondaryTextClass}`}>
                {songModel?.artist ?? '选择一首歌开始'}
              </div>
            )}
          </div>
          {songModel != null && (
            <div className="ml-1 flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                aria-label={liked ? '取消喜欢' : '喜欢'}
                title={liked ? '取消喜欢' : '喜欢'}
                onClick={() => toggleLikeGuarded(auth, library, songModel)}
                className={`flex h-7 w-7 items-center justify-center rounded-md transition-transform active:scale-90 ${
                  liked ? 'text-accent' : idleIconClass
                }`}
              >
                <Heart size={16} strokeWidth={1.75} fill={liked ? 'currentColor' : 'none'} />
              </button>
              <button
                type="button"
                data-testid="player-more-btn"
                aria-label="更多操作"
                title="更多操作"
                onClick={openMoreMenu}
                className={`flex h-7 w-7 items-center justify-center rounded-md transition-colors ${
                  isFocus
                    ? 'text-focus-muted hover:bg-focus-surface hover:text-focus-fg'
                    : 'text-secondary hover:bg-hover hover:text-primary'
                }`}
              >
                <MoreHorizontal size={16} strokeWidth={1.85} />
              </button>
            </div>
          )}
        </div>

        {/* 中：5 键严格对称播控 + 同轴居中进度条 */}
        <div className="flex min-w-0 flex-col items-center gap-0.5">
          {player.error != null && (
            <button
              type="button"
              data-testid="player-error-retry"
              onClick={() => {
                if (song != null) {
                  player.playSong(song, player.queue.length > 0 ? player.queue : [song])
                }
              }}
              title={player.error}
              className={`mb-0.5 inline-flex max-w-[420px] items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] leading-tight text-accent transition-colors ${
                isFocus
                  ? 'bg-focus-surface hover:bg-focus-surface-hover'
                  : 'bg-accent/10 hover:bg-accent/15'
              }`}
            >
              <RefreshCw size={11} strokeWidth={2} className="shrink-0" />
              <span className="truncate">{player.error}</span>
              <span className="shrink-0 opacity-80">· 点击重试</span>
            </button>
          )}
          <div className="flex items-center justify-center gap-3">
            <button
              type="button"
              aria-label="播放模式"
              title={playModeTitle(player.playMode)}
              onClick={() => player.cyclePlayMode()}
              className={`${iconBtnBase} ${
                player.playMode === PlayMode.List ? iconBtnIdleClass : iconBtnActiveClass
              }`}
            >
              <PlayModeIcon mode={player.playMode} />
            </button>
            <button
              type="button"
              aria-label="上一首"
              title="上一首"
              onClick={() => player.prev()}
              className={`${iconBtnBase} ${transportBtnClass}`}
            >
              <SkipBack size={18} strokeWidth={1.75} fill="currentColor" />
            </button>
            <button
              type="button"
              aria-label={player.isPlaying ? '暂停' : '播放'}
              aria-busy={player.isLoading}
              title={player.isLoading ? '正在加载…' : undefined}
              onClick={() => player.togglePlay()}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent text-white shadow-[0_4px_14px_rgba(250,35,59,0.35)] transition-transform hover:bg-accent-hover active:scale-95"
            >
              {player.isLoading ? (
                <Loader2 size={17} strokeWidth={2.2} className="animate-spin" />
              ) : player.isPlaying ? (
                <Pause size={17} strokeWidth={2} fill="currentColor" />
              ) : (
                <Play size={17} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
              )}
            </button>
            <button
              type="button"
              aria-label="下一首"
              title="下一首"
              onClick={() => player.next()}
              className={`${iconBtnBase} ${transportBtnClass}`}
            >
              <SkipForward size={18} strokeWidth={1.75} fill="currentColor" />
            </button>
            <button
              type="button"
              data-testid="desktop-lyrics-toggle"
              aria-label="桌面歌词"
              aria-pressed={desktopLyricsOpen}
              title="桌面歌词（Ctrl+Alt+D）"
              onClick={() => {
                void window.imusicAPI?.lyricsToggle().then((open) => setDesktopLyricsOpen(open))
              }}
              className={`${iconBtnBase} ${desktopLyricsOpen ? iconBtnActiveClass : iconBtnIdleClass}`}
            >
              <MonitorSmartphone size={17} strokeWidth={1.75} />
            </button>
          </div>
          <div className="flex w-full items-center gap-2.5">
            <span className={`w-10 shrink-0 text-right text-[11.5px] tabular-nums ${secondaryTextClass}`}>
              {formatTime(time.currentTime)}
            </span>
            <Slider
              value={time.currentTime}
              max={time.duration}
              onSeek={(v) => player.seek(v)}
              ariaLabel="播放进度"
              formatHoverLabel={formatTime}
              immersive={isFocus}
            />
            <span className={`w-10 shrink-0 text-left text-[11.5px] tabular-nums ${secondaryTextClass}`}>
              {formatTime(time.duration)}
            </span>
          </div>
        </div>

        {/* 右：歌词抽屉 / 播放队列 / 专注模式 | 音量控制 */}
        <div className="flex min-w-0 items-center justify-end gap-1">
          <button
            type="button"
            aria-label="歌词"
            aria-pressed={drawer === 'lyrics'}
            title="歌词面板"
            onClick={() => onDrawerChange(drawer === 'lyrics' ? null : 'lyrics')}
            className={`${iconBtnBase} ${drawer === 'lyrics' ? iconBtnActiveClass : iconBtnIdleClass}`}
          >
            <Mic2 size={17} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            aria-label="播放队列"
            aria-pressed={drawer === 'queue'}
            title="播放队列"
            onClick={() => onDrawerChange(drawer === 'queue' ? null : 'queue')}
            className={`${iconBtnBase} ${drawer === 'queue' ? iconBtnActiveClass : iconBtnIdleClass}`}
          >
            <ListMusic size={17} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            data-testid="focus-toggle"
            aria-label={isFocus ? '退出专注模式' : '专注模式'}
            aria-pressed={isFocus}
            title={isFocus ? '退出专注模式（F）' : '沉浸播放（F）'}
            onClick={route.toggleFocus}
            className={`${iconBtnBase} ${isFocus ? iconBtnActiveClass : iconBtnIdleClass}`}
          >
            {isFocus ? (
              <Minimize2 size={17} strokeWidth={1.75} />
            ) : (
              <Maximize2 size={17} strokeWidth={1.75} />
            )}
          </button>
          <div
            aria-hidden="true"
            className={`mx-1 h-4 w-px shrink-0 ${isFocus ? 'bg-focus-border' : 'bg-subtle'}`}
          />
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-label="静音"
              title={player.isMuted || player.volume === 0 ? '取消静音' : '静音'}
              onClick={player.toggleMute}
              className={`${iconBtnBase} ${iconBtnIdleClass}`}
            >
              <VolumeIcon size={17} strokeWidth={1.75} />
            </button>
            <div className="w-[96px] shrink-0">
              <Slider
                value={player.isMuted ? 0 : player.volume}
                max={1}
                ariaLabel="音量"
                onSeek={(v) => player.setVolume(v)}
                immersive={isFocus}
              />
            </div>
          </div>
        </div>
      </footer>

      {/* 当前曲目更多菜单与弹窗挂在 footer 之外，避开 footer 的 backdrop-blur 影响 fixed 定位 */}
      <SongContextMenu
        open={moreMenu != null}
        x={moreMenu?.x ?? 0}
        y={moreMenu?.y ?? 0}
        song={moreMenu?.song ?? null}
        liked={moreMenu != null ? library.isLiked(moreMenu.song) : false}
        onClose={() => setMoreMenu(null)}
        onPlayNext={(target) => {
          player.enqueueNext(target.extra)
          showNotice('已添加到下一首播放')
        }}
        onAddToQueue={(target) => {
          player.enqueue(target.extra)
          showNotice('已添加到播放队列')
        }}
        onToggleLike={(target) => {
          toggleLikeGuarded(auth, library, target)
        }}
        onAddToPlaylist={(target) => setPlaylistSong(target)}
        onShowInfo={(target) => setInfoSong(target)}
        onSearchArtist={(artist) => route.openSearch(artist)}
      />

      <AddToPlaylistModal
        song={playlistSong}
        open={playlistSong != null}
        onClose={() => setPlaylistSong(null)}
      />

      <SongInfoModal
        open={infoSong != null}
        song={infoSong}
        onClose={() => setInfoSong(null)}
      />
    </>
  )
}
