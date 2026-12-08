/**
 * 专注模式 —— 对应 Flutter DesktopFocusScreen：
 * 全窗沉浸剧场舞台（外层 App.tsx 铺满统一模糊封面暗幕，TitleBar 提供收起胶囊）：
 * 左侧黑胶唱盘 + 曲目信息与玻璃态快捷操作，
 * 右侧大字号歌词（上下渐隐遮罩 + 活动行放大高亮 + 悬浮时间预览 + 点击跳转）。
 * 由播控栏专注按钮 / F / Escape 进入或退出（router.toggleFocus 记住来源路由）。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Heart, Info, ListPlus, Loader2, Music4, RefreshCw } from 'lucide-react'
import { AddToPlaylistModal } from '../components/AddToPlaylistModal'
import { SongInfoModal } from '../components/SongInfoModal'
import { VinylDisc } from '../components/VinylDisc'
import { usePlayer, usePlayerTime } from '../contexts/PlayerContext'
import { argbToCss } from '../state/color'
import { useAuth, useLibrary, useSettings } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { activeLyricIndex, parseLyrics, plainLyricLines } from '../state/lyrics'
import { useRoute } from '../state/route'
import { formatTime, songCover, toSong } from '../state/songUtils'

export function FocusView() {
  const player = usePlayer()
  // 专注页的滚动高亮同样只需要进度值（不订阅整个 context，避免多余重渲染）
  const time = usePlayerTime()
  const route = useRoute()
  const auth = useAuth()
  const library = useLibrary()
  const snapshot = useSettings().getSnapshot()

  const [playlistModalOpen, setPlaylistModalOpen] = useState(false)
  const [infoModalOpen, setInfoModalOpen] = useState(false)

  const toggleFocusRef = useRef(route.toggleFocus)
  toggleFocusRef.current = route.toggleFocus

  // Escape 退出专注模式（存在弹窗或右键菜单时不抢占）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return
      if (playlistModalOpen || infoModalOpen) return
      if (document.querySelector('[role="menu"], [role="dialog"]') != null) return
      event.preventDefault()
      toggleFocusRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [playlistModalOpen, infoModalOpen])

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
        className="flex h-full flex-col items-center justify-center gap-3 bg-transparent text-focus-fg"
      >
        <Music4 size={40} strokeWidth={1.25} className="text-focus-muted" />
        <p className="text-[14px] text-focus-muted">
          还没有在播放的歌曲 —— 先挑一首歌，再进入专注模式
        </p>
        <button
          type="button"
          onClick={route.toggleFocus}
          className="mt-1 rounded-full border border-focus-border bg-focus-surface px-4 py-2 text-[13px] text-focus-fg backdrop-blur-md transition-colors hover:bg-focus-surface-hover"
        >
          返回浏览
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
        className="relative h-full overflow-hidden bg-transparent text-focus-fg"
      >
        <div className="mx-auto flex h-full max-w-[1180px] items-center justify-center gap-14 px-12 xl:gap-20">
          {/* 左：黑胶唱盘 + 曲目信息 + 玻璃态操作胶囊 */}
          <div className="flex w-[400px] shrink-0 flex-col items-center">
            <div data-testid="focus-vinyl" className="flex items-center justify-center">
              <VinylDisc
                src={cover}
                playing={player.isPlaying}
                size={356}
                seed={song.title}
                coverTestId="focus-cover"
              />
            </div>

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
          <div className="relative min-w-0 max-w-[600px] flex-1">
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
              className="lyric-fade-mask h-[calc(100vh-160px)] overflow-y-auto py-[32vh] pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {lyricsBody}
            </div>
          </div>
        </div>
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
