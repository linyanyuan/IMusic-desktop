/**
 * 专注模式 —— 对应 Flutter DesktopFocusScreen：
 * 全幅沉浸页：左侧大封面，右侧大字号歌词（活动行放大 + accent 高亮，自动滚到约 1/3 处）。
 * 由播控栏的专注按钮进入/退出（router.toggleFocus 记住来源路由）。
 */

import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { Loader2, Minimize2, Music4, RefreshCw } from 'lucide-react'
import { Cover } from '../components/Cover'
import { usePlayer, usePlayerTime } from '../contexts/PlayerContext'
import { useSettings } from '../state/hooks'
import { activeLyricIndex, parseLyrics, plainLyricLines } from '../state/lyrics'
import { songCover, toSong } from '../state/songUtils'
import { argbToCss } from '../state/color'
import { useRoute } from '../state/route'

export function FocusView() {
  const player = usePlayer()
  // 专注页的滚动高亮同样只需要进度值（不订阅整个 context，避免多余重渲染）
  const time = usePlayerTime()
  const route = useRoute()
  const snapshot = useSettings().getSnapshot()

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
        className="flex h-full flex-col items-center justify-center gap-3 text-secondary"
      >
        <Music4 size={40} strokeWidth={1.25} />
        <p className="text-[14px]">还没有在播放的歌曲 —— 先挑一首歌，再进入专注模式</p>
        <button
          type="button"
          onClick={route.toggleFocus}
          className="mt-1 rounded-full bg-fill px-4 py-2 text-[13px] text-secondary transition-colors hover:bg-hover"
        >
          退出专注
        </button>
      </div>
    )
  }

  const cover = songCover(song)
  const hasLyrics = player.lyrics.trim() !== ''

  let lyricsBody: ReactNode
  if (player.lyricsStatus === 'loading' && !hasLyrics) {
    lyricsBody = (
      <div
        data-testid="focus-lyrics-loading"
        className="flex items-center gap-3 text-secondary"
      >
        <Loader2 size={20} strokeWidth={1.75} className="animate-spin text-secondary/80" />
        <p className="text-[15px]">正在匹配歌词…</p>
      </div>
    )
  } else if (player.lyricsStatus === 'timeout' && !hasLyrics) {
    lyricsBody = (
      <div
        data-testid="focus-lyrics-timeout"
        className="flex flex-col items-start gap-3"
      >
        <p className="text-[15px] text-secondary">歌词加载超时</p>
        <button
          type="button"
          data-testid="focus-lyrics-retry-btn"
          onClick={player.retryLyrics}
          className="inline-flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[13px] text-primary transition-colors hover:bg-hover"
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
        <p className="text-[15px] text-secondary">{player.lyricsNote || '暂无歌词'}</p>
        <button
          type="button"
          data-testid="focus-lyrics-retry-btn"
          onClick={player.retryLyrics}
          className="inline-flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[13px] text-primary transition-colors hover:bg-hover"
        >
          <RefreshCw size={14} strokeWidth={1.75} />
          重新匹配
        </button>
      </div>
    )
  } else if (lines.length > 0) {
    lyricsBody = (
      <div className="flex flex-col gap-1.5">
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
              className={`shrink-0 whitespace-pre-line rounded-xl px-3 py-2 text-left leading-[1.45] transition-all duration-300 ${
                isActive
                  ? 'font-bold'
                  : 'text-secondary/70 hover:bg-hover hover:text-primary'
              }`}
            >
              {line.text === '' ? '♪' : line.text}
            </button>
          )
        })}
      </div>
    )
  } else {
    lyricsBody = (
      <div className="whitespace-pre-line text-[17px] leading-9 text-primary/85">
        {plain.join('\n')}
      </div>
    )
  }

  return (
    <div data-testid="focus-view" className="relative h-full overflow-hidden">
      {/* 背景：封面磨砂放大 */}
      {cover != null && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 scale-125 bg-cover bg-center opacity-[0.18] blur-3xl"
          style={{ backgroundImage: `url(${cover})` }}
        />
      )}

      <div className="relative flex h-full items-center gap-16 px-16">
        {/* 左：封面 + 曲目信息 */}
        <div className="flex w-[38%] max-w-[420px] shrink-0 flex-col items-center">
          <Cover
            testid="focus-cover"
            src={cover}
            size={340}
            radius="rounded-3xl"
            iconSize={72}
            className="shadow-[0_28px_70px_rgba(0,0,0,0.28)]"
          />
          <div className="mt-8 max-w-full text-center">
            <div className="truncate text-[26px] font-bold tracking-tight text-primary" title={song.title}>
              {song.title}
            </div>
            <div className="mt-2 truncate text-[15px] text-secondary" title={song.artist}>
              {song.artist}
            </div>
            <div className="mt-1 truncate text-[12.5px] text-secondary">
              {song.extra['album']?.toString() ?? ''}
            </div>
          </div>
        </div>

        {/* 右：大字号歌词 */}
        <div className="relative min-w-0 flex-1">
          {player.lyricsStatus === 'loaded' && player.lyricsEstimated && (
            <div className="pointer-events-none absolute left-3 top-2 z-10">
              <span
                data-testid="focus-lyrics-estimated-badge"
                title={player.lyricsNote || '歌词时间轴为估算值，可能与音频略有偏差'}
                className="inline-flex items-center rounded-full bg-card/70 px-2.5 py-1 text-[11px] text-secondary backdrop-blur"
              >
                估算时间轴
              </span>
            </div>
          )}
          <div
            ref={scrollRef}
            data-testid="focus-lyrics"
            className="h-[calc(100vh-220px)] overflow-y-auto py-[35vh] pr-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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
        className="absolute right-8 top-6 flex items-center gap-2 rounded-full bg-card/70 px-3.5 py-2 text-[12.5px] text-secondary shadow-[0_4px_14px_rgba(0,0,0,0.06)] backdrop-blur transition-colors hover:text-primary"
      >
        <Minimize2 size={14} strokeWidth={1.75} />
        退出专注
      </button>
    </div>
  )
}
