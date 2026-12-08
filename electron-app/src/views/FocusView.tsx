/**
 * 专注模式 —— 对应 Flutter DesktopFocusScreen：
 * 全幅深色沉浸舞台：左侧支持封面 / 黑胶唱盘双视觉模式 + 曲目信息与快捷操作，
 * 右侧大字号歌词（上下渐隐遮罩 + 活动行放大高亮 + 悬浮时间预览 + 点击跳转）。
 * 由播控栏的专注按钮进入/退出（router.toggleFocus 记住来源路由）。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Disc3,
  Heart,
  Image as ImageIcon,
  Info,
  ListPlus,
  Loader2,
  Minimize2,
  Music4,
  RefreshCw,
} from 'lucide-react'
import { AddToPlaylistModal } from '../components/AddToPlaylistModal'
import { Cover } from '../components/Cover'
import { SongInfoModal } from '../components/SongInfoModal'
import { VinylDisc } from '../components/VinylDisc'
import { usePlayer, usePlayerTime } from '../contexts/PlayerContext'
import { argbToCss } from '../state/color'
import { useAuth, useLibrary, useSettings } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { activeLyricIndex, parseLyrics, plainLyricLines } from '../state/lyrics'
import { useRoute } from '../state/route'
import { formatTime, songCover, toSong } from '../state/songUtils'

const VISUAL_MODE_STORAGE_KEY = 'imusic:focusVisualMode'
type FocusVisualMode = 'cover' | 'vinyl'

function readFocusVisualMode(): FocusVisualMode {
  try {
    const saved = localStorage.getItem(VISUAL_MODE_STORAGE_KEY)
    return saved === 'vinyl' ? 'vinyl' : 'cover'
  } catch {
    return 'cover'
  }
}

function writeFocusVisualMode(mode: FocusVisualMode): void {
  try {
    localStorage.setItem(VISUAL_MODE_STORAGE_KEY, mode)
  } catch {
    /* localStorage 不可用时静默忽略 */
  }
}

export function FocusView() {
  const player = usePlayer()
  // 专注页的滚动高亮同样只需要进度值（不订阅整个 context，避免多余重渲染）
  const time = usePlayerTime()
  const route = useRoute()
  const auth = useAuth()
  const library = useLibrary()
  const snapshot = useSettings().getSnapshot()

  const [visualMode, setVisualMode] = useState<FocusVisualMode>(() => readFocusVisualMode())
  const [playlistModalOpen, setPlaylistModalOpen] = useState(false)
  const [infoModalOpen, setInfoModalOpen] = useState(false)

  const selectVisualMode = (mode: FocusVisualMode) => {
    setVisualMode(mode)
    writeFocusVisualMode(mode)
  }

  const song = player.currentSong != null ? toSong(player.currentSong) : null
  const lines = useMemo(() => parseLyrics(player.lyrics), [player.lyrics])
  const plain = useMemo(() => plainLyricLines(player.lyrics), [player.lyrics])
  const active = lines.length > 0 ? activeLyricIndex(lines, time.currentTime) : -1

  const scrollRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)

  // 活动行滚到容器 1/3 处（比抽屉更靠上，留出下方视野）
  useEffect(() => {
    const container = scrollRef.current
    const el = activeRef.current
    if (container == null || el == null) return
    const top = el.offsetTop - container.clientHeight / 3 + el.clientHeight / 2
    container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }, [active])

  const accent = argbToCss(snapshot.lyricsColorValue)
  const lyricSize = Math.max(24, snapshot.lyricsFontSize + 8)

  if (song == null) {
    return (
      <div
        data-testid="focus-view"
        className="flex h-full flex-col items-center justify-center gap-3 bg-focus-bg text-focus-muted"
      >
        <Music4 size={40} strokeWidth={1.25} />
        <p className="text-[14px]">还没有在播放的歌曲 —— 先挑一首歌，再进入专注模式</p>
        <button
          type="button"
          data-testid="focus-exit"
          onClick={route.toggleFocus}
          className="mt-1 rounded-full border border-focus-border bg-focus-surface px-4 py-2 text-[13px] text-focus-fg transition-colors hover:bg-focus-surface-hover"
        >
          退出专注
        </button>
      </div>
    )
  }

  const cover = songCover(song)
  const liked = library.isLiked(song)
  const artistName = song.artist.trim()
  const albumName = song.extra['album']?.toString().trim() ?? ''
  const hasLyrics = player.lyrics.trim() !== ''

  let lyricsBody: ReactNode
  if (player.lyricsStatus === 'loading' && !hasLyrics) {
    lyricsBody = (
      <div
        data-testid="focus-lyrics-loading"
        className="flex items-center gap-3 text-focus-muted"
      >
        <Loader2 size={20} strokeWidth={1.75} className="animate-spin text-focus-muted/80" />
        <p className="text-[15px]">正在匹配歌词…</p>
      </div>
    )
  } else if (player.lyricsStatus === 'timeout' && !hasLyrics) {
    lyricsBody = (
      <div
        data-testid="focus-lyrics-timeout"
        className="flex flex-col items-start gap-3"
      >
        <p className="text-[15px] text-focus-muted">歌词加载超时</p>
        <button
          type="button"
          data-testid="focus-lyrics-retry-btn"
          onClick={player.retryLyrics}
          className="inline-flex items-center gap-1.5 rounded-full border border-focus-border bg-focus-surface px-4 py-2 text-[13px] text-focus-fg transition-colors hover:bg-focus-surface-hover"
        >
          <RefreshCw size={14} strokeWidth={1.75} />
          重试
        </button>
      </div>
    )
  } else if (!hasLyrics) {
    lyricsBody = (
      <div
        data-testid="focus-lyrics-empty"
        className="flex flex-col items-start gap-3"
      >
        <p className="text-[15px] text-focus-muted">{player.lyricsNote || '暂无歌词'}</p>
        <button
          type="button"
          data-testid="focus-lyrics-retry-btn"
          onClick={player.retryLyrics}
          className="inline-flex items-center gap-1.5 rounded-full border border-focus-border bg-focus-surface px-4 py-2 text-[13px] text-focus-fg transition-colors hover:bg-focus-surface-hover"
        >
          <RefreshCw size={14} strokeWidth={1.75} />
          重新匹配
        </button>
      </div>
    )
  } else if (lines.length > 0) {
    lyricsBody = (
      <div className="flex flex-col gap-2">
        {lines.map((line, i) => {
          const isActive = i === active
          return (
            <button
              key={`${line.time}-${i}`}
              ref={isActive ? activeRef : null}
              type="button"
              data-lyric-line={i}
              data-lyric-time={line.time}
              data-active={isActive ? 'true' : 'false'}
              onClick={() => player.seek(line.time)}
              style={{
                fontSize: isActive ? lyricSize : Math.round(lyricSize * 0.78),
                color: isActive ? accent : undefined,
              }}
              className={`group flex w-full shrink-0 items-baseline justify-between gap-4 whitespace-pre-line rounded-xl px-3.5 py-2.5 text-left leading-[1.48] transition-all duration-300 ${
                isActive
                  ? 'font-bold text-focus-fg'
                  : 'text-focus-muted/75 hover:bg-focus-surface hover:text-focus-fg'
              }`}
            >
              <span className="min-w-0 flex-1">{line.text === '' ? '♪' : line.text}</span>
              <span
                aria-hidden="true"
                className="shrink-0 text-[12px] font-normal tabular-nums text-focus-muted opacity-0 transition-opacity duration-200 group-hover:opacity-100"
              >
                {formatTime(line.time)}
              </span>
            </button>
          )
        })}
      </div>
    )
  } else {
    lyricsBody = (
      <div className="whitespace-pre-line text-[17px] leading-9 text-focus-fg/85">
        {plain.join('\n')}
      </div>
    )
  }

  return (
    <>
      <div
        data-testid="focus-view"
        className="relative h-full overflow-hidden bg-focus-bg text-focus-fg"
      >
        {/* 背景：封面磨砂放大 + 径向暗角与底部过渡渐变（亮/暗主题均保持影院级对比度） */}
        {cover != null && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 scale-125 bg-cover bg-center opacity-[0.36] blur-[72px] saturate-150"
            style={{ backgroundImage: `url(${cover})` }}
          />
        )}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_18%,rgba(0,0,0,0.52)_100%)]"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-focus-bg/35 via-focus-bg/45 to-focus-bg/95"
        />

        <div className="relative flex h-full items-center gap-16 px-16">
          {/* 左：视觉模式切换 + 封面/黑胶 + 曲目信息 + 沉浸操作 */}
          <div className="flex w-[38%] max-w-[420px] shrink-0 flex-col items-center">
            {/* 视觉模式切换胶囊：封面 / 黑胶 */}
            <div
              data-testid="focus-visual-toggle"
              role="group"
              aria-label="专注视觉模式"
              className="mb-5 inline-flex items-center rounded-full border border-focus-border bg-focus-surface p-0.5 backdrop-blur-md"
            >
              <button
                type="button"
                aria-pressed={visualMode === 'cover'}
                onClick={() => selectVisualMode('cover')}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] transition-colors ${
                  visualMode === 'cover'
                    ? 'bg-focus-surface-hover font-medium text-focus-fg'
                    : 'text-focus-muted hover:text-focus-fg'
                }`}
              >
                <ImageIcon size={13} strokeWidth={1.8} />
                封面
              </button>
              <button
                type="button"
                aria-pressed={visualMode === 'vinyl'}
                onClick={() => selectVisualMode('vinyl')}
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] transition-colors ${
                  visualMode === 'vinyl'
                    ? 'bg-focus-surface-hover font-medium text-focus-fg'
                    : 'text-focus-muted hover:text-focus-fg'
                }`}
              >
                <Disc3 size={13} strokeWidth={1.8} />
                黑胶
              </button>
            </div>

            {visualMode === 'cover' ? (
              <Cover
                testid="focus-cover"
                src={cover}
                size={340}
                radius="rounded-3xl"
                seed={song.title}
                iconSize={72}
                className="shadow-[0_28px_70px_rgba(0,0,0,0.45)] ring-1 ring-focus-border"
              />
            ) : (
              <div data-testid="focus-vinyl" className="flex items-center justify-center py-[5px]">
                <VinylDisc
                  src={cover}
                  playing={player.isPlaying}
                  size={330}
                  seed={song.title}
                  coverTestId="focus-cover"
                />
              </div>
            )}

            <div className="mt-7 w-full max-w-full text-center">
              <div
                className="truncate text-[26px] font-bold tracking-tight text-focus-fg"
                title={song.title}
              >
                {song.title}
              </div>
              {artistName !== '' ? (
                <button
                  type="button"
                  onClick={() => route.openSearch(artistName)}
                  title={`搜索歌手：${artistName}`}
                  className="mt-2 inline-block max-w-full truncate text-[15px] text-focus-muted transition-colors hover:text-focus-fg hover:underline"
                >
                  {artistName}
                </button>
              ) : (
                <div className="mt-2 truncate text-[15px] text-focus-muted">{song.artist}</div>
              )}
              {albumName !== '' && (
                <div className="mt-1 truncate text-[12.5px] text-focus-muted/80" title={albumName}>
                  {albumName}
                </div>
              )}
            </div>

            {/* 沉浸操作栏：喜欢 / 加入歌单 / 歌曲信息 */}
            <div className="mt-5 flex items-center justify-center gap-2.5">
              <button
                type="button"
                aria-label={liked ? '取消喜欢' : '喜欢'}
                title={liked ? '取消喜欢' : '喜欢'}
                onClick={() => toggleLikeGuarded(auth, library, song)}
                className={`inline-flex items-center gap-1.5 rounded-full border border-focus-border bg-focus-surface px-3.5 py-2 text-[12.5px] backdrop-blur-md transition-colors hover:bg-focus-surface-hover ${
                  liked ? 'text-accent' : 'text-focus-fg'
                }`}
              >
                <Heart size={15} strokeWidth={1.85} fill={liked ? 'currentColor' : 'none'} />
                <span>{liked ? '已喜欢' : '喜欢'}</span>
              </button>
              <button
                type="button"
                aria-label="加入歌单"
                title="加入歌单"
                onClick={() => setPlaylistModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-full border border-focus-border bg-focus-surface px-3.5 py-2 text-[12.5px] text-focus-fg backdrop-blur-md transition-colors hover:bg-focus-surface-hover"
              >
                <ListPlus size={15} strokeWidth={1.85} />
                <span>收藏到歌单</span>
              </button>
              <button
                type="button"
                aria-label="歌曲信息"
                title="歌曲信息"
                onClick={() => setInfoModalOpen(true)}
                className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-focus-border bg-focus-surface text-focus-fg backdrop-blur-md transition-colors hover:bg-focus-surface-hover"
              >
                <Info size={15} strokeWidth={1.85} />
              </button>
            </div>
          </div>

          {/* 右：大字号歌词 */}
          <div className="relative min-w-0 flex-1">
            {player.lyricsStatus === 'loaded' && player.lyricsEstimated && (
              <div className="pointer-events-none absolute left-3 top-2 z-10">
                <span
                  data-testid="focus-lyrics-estimated-badge"
                  title={player.lyricsNote || '歌词时间轴为估算值，可能与音频略有偏差'}
                  className="inline-flex items-center rounded-full border border-focus-border bg-focus-surface px-2.5 py-1 text-[11px] text-focus-muted backdrop-blur"
                >
                  估算时间轴
                </span>
              </div>
            )}
            <div
              ref={scrollRef}
              data-testid="focus-lyrics"
              className="lyric-fade-mask h-[calc(100vh-220px)] overflow-y-auto py-[35vh] pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {lyricsBody}
            </div>
          </div>
        </div>

        {/* 退出 */}
        <button
          type="button"
          data-testid="focus-exit"
          onClick={route.toggleFocus}
          className="absolute right-8 top-6 flex items-center gap-2 rounded-full border border-focus-border bg-focus-surface px-3.5 py-2 text-[12.5px] text-focus-muted backdrop-blur-md transition-colors hover:bg-focus-surface-hover hover:text-focus-fg"
        >
          <Minimize2 size={14} strokeWidth={1.75} />
          退出专注
        </button>
      </div>

      {/* 弹窗挂在最外层 Fragment，避开任何 overflow/backdrop 容器对 position: fixed 的影响 */}
      <AddToPlaylistModal
        song={song}
        open={playlistModalOpen}
        onClose={() => setPlaylistModalOpen(false)}
      />
      <SongInfoModal
        open={infoModalOpen}
        song={song}
        onClose={() => setInfoModalOpen(false)}
      />
    </>
  )
}
