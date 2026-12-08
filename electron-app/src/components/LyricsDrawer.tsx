/**
 * 歌词抽屉 —— 行级高亮（卡拉 OK）+ 自动居中滚动 + 点击行跳转进度。
 * 无时间戳的纯文本歌词退化为普通排版；字号/颜色读设置页（改动即时生效）。
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Loader2, Maximize2, MonitorSmartphone, RefreshCw, X } from 'lucide-react'
import { usePlayer, usePlayerTime } from '../contexts/PlayerContext'
import { useSettings } from '../state/hooks'
import { activeLyricIndex, parseLyrics, plainLyricLines } from '../state/lyrics'
import { argbToCss } from '../state/color'
import { DeskRoute, useRoute } from '../state/route'
import { toSong } from '../state/songUtils'

export function LyricsDrawer({ onClose }: { onClose: () => void }) {
  const player = usePlayer()
  // 歌词高亮跟着播放进度走 —— 只有这些地方需要每 250ms 重渲染
  const time = usePlayerTime()
  const settings = useSettings()
  const route = useRoute()
  const snapshot = settings.getSnapshot()

  const [desktopLyricsOpen, setDesktopLyricsOpen] = useState(false)
  useEffect(() => {
    const api = window.imusicAPI
    if (api?.onLyricsToggled == null) return
    void api.lyricsIsOpen?.().then(setDesktopLyricsOpen).catch(() => {})
    return api.onLyricsToggled(setDesktopLyricsOpen)
  }, [])

  const isFocus = route.route === DeskRoute.Focus
  const lines = useMemo(() => parseLyrics(player.lyrics), [player.lyrics])
  const plain = useMemo(() => plainLyricLines(player.lyrics), [player.lyrics])
  const active = lines.length > 0 ? activeLyricIndex(lines, time.currentTime) : -1

  const scrollRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)

  // 高亮行居中：手算 scrollTop，避免 scrollIntoView 连带滚动外层布局
  useEffect(() => {
    const container = scrollRef.current
    const el = activeRef.current
    if (container == null || el == null) return
    const top = el.offsetTop - container.clientHeight / 2 + el.clientHeight / 2
    container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  }, [active])

  const song = player.currentSong != null ? toSong(player.currentSong) : null
  const accent = argbToCss(snapshot.lyricsColorValue)
  const fontSize = snapshot.lyricsFontSize

  const hasLyrics = player.lyrics.trim() !== ''

  // 用 if/else 先选分支，避免 JSX 里的嵌套三元（项目约定禁用）
  let body: ReactNode
  if (song == null) {
    body = <p className="text-[13px] text-secondary">暂无歌词</p>
  } else if (player.lyricsStatus === 'loading' && !hasLyrics) {
    body = (
      <div
        data-testid="lyrics-loading"
        className="flex flex-col items-center justify-center gap-2.5 py-20 text-secondary"
      >
        <Loader2 size={20} strokeWidth={1.75} className="animate-spin text-secondary/80" />
        <p className="text-[13px]">正在匹配歌词…</p>
      </div>
    )
  } else if (player.lyricsStatus === 'timeout' && !hasLyrics) {
    body = (
      <div
        data-testid="lyrics-timeout"
        className="flex flex-col items-center justify-center gap-3 py-20 text-center"
      >
        <p className="text-[13px] text-secondary">歌词加载超时</p>
        <button
          type="button"
          data-testid="lyrics-retry-btn"
          onClick={player.retryLyrics}
          className="inline-flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12px] text-primary transition-colors hover:bg-hover"
        >
          <RefreshCw size={13} strokeWidth={1.75} />
          重试
        </button>
      </div>
    )
  } else if (!hasLyrics) {
    body = (
      <div
        data-testid="lyrics-empty"
        className="flex flex-col items-center justify-center gap-3 py-20 text-center"
      >
        <p className="text-[13px] text-secondary">{player.lyricsNote || '暂无歌词'}</p>
        <button
          type="button"
          data-testid="lyrics-retry-btn"
          onClick={player.retryLyrics}
          className="inline-flex items-center gap-1.5 rounded-full bg-fill px-3.5 py-1.5 text-[12px] text-primary transition-colors hover:bg-hover"
        >
          <RefreshCw size={13} strokeWidth={1.75} />
          重新匹配
        </button>
      </div>
    )
  } else if (lines.length > 0) {
    body = (
      <div className="flex flex-col gap-1 pb-24 pt-24">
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
              style={{ fontSize, color: isActive ? accent : undefined }}
              className={`shrink-0 whitespace-pre-line rounded-lg px-2 py-1.5 text-left leading-[1.5] transition-all duration-200 ${
                isActive
                  ? 'font-semibold'
                  : 'text-secondary hover:bg-hover hover:text-primary'
              }`}
            >
              {line.text === '' ? '♪' : line.text}
            </button>
          )
        })}
      </div>
    )
  } else {
    body = (
      <div className="whitespace-pre-line text-[13.5px] leading-7 text-primary">
        {plain.join('\n')}
      </div>
    )
  }

  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-subtle/70 px-5 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="text-[14px] font-semibold text-primary">歌词</h3>
            {player.lyricsStatus === 'loaded' && player.lyricsEstimated && (
              <span
                data-testid="lyrics-estimated-badge"
                title={player.lyricsNote || '歌词时间轴为估算值，可能与音频略有偏差'}
                className="shrink-0 rounded-full bg-fill px-2 py-0.5 text-[10.5px] font-normal text-secondary"
              >
                估算时间轴
              </span>
            )}
          </div>
          {song != null && (
            <p className="truncate text-[11.5px] text-secondary">
              {song.title} · {song.artist}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-testid="drawer-desktop-lyrics-btn"
            aria-label="桌面歌词"
            aria-pressed={desktopLyricsOpen}
            title="独立桌面歌词窗口"
            onClick={() => {
              void window.imusicAPI
                ?.lyricsToggle()
                .then((open) => setDesktopLyricsOpen(open))
                .catch(() => {})
            }}
            className={`flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
              desktopLyricsOpen
                ? 'bg-accent/10 text-accent'
                : 'text-secondary hover:bg-hover hover:text-primary'
            }`}
          >
            <MonitorSmartphone size={14} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            data-testid="drawer-enter-focus-btn"
            aria-label="进入专注模式"
            title={isFocus ? '已在专注模式' : '进入专注模式'}
            disabled={isFocus}
            onClick={() => {
              onClose()
              route.go(DeskRoute.Focus)
            }}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-secondary transition-colors hover:bg-hover hover:text-primary disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-secondary"
          >
            <Maximize2 size={14} strokeWidth={1.75} />
          </button>
          <button
            type="button"
            aria-label="关闭抽屉"
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div
        ref={scrollRef}
        className="lyric-fade-mask-sm relative h-[calc(100%-53px)] overflow-y-auto px-5 py-6"
      >
        {body}
      </div>

      {lines.length > 0 && (
        <div className="pointer-events-none absolute bottom-3 left-0 right-0 text-center text-[11px] text-secondary">
          点击歌词行可跳转进度
        </div>
      )}
    </>
  )
}
