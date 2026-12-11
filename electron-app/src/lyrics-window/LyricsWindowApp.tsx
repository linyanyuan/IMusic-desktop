/**
 * 独立桌面歌词窗口的渲染端 —— Apple 悬浮胶囊美学 + 透明/毛玻璃双态：
 *
 * - **双态表面**：默认纯透明悬浮（悬停时浮现暗色磨砂胶囊边界 + 顶部高光 + 底部微进度条），
 *   也可一键切换为常驻柔和毛玻璃底衬，在白色网页/文档上依然通透清晰
 * - **双语与层级排版**：自动拆分原文 + 译文（不再被 truncate 挤成单行）；无译文时柔和展示下一句预览；
 *   多层光学阴影 + 主题色微光，亮暗桌面均清晰无脏边
 * - **悬浮工具胶囊**（顶部居中，150ms 淡入）：当前曲目状态 / 喜欢 / 播控 / 字号 A-/A+ / 底衬开关 / 锁定 / 关闭
 * - **锁定位置**：锁定后禁止拖动（`.lyrics-locked` → `no-drag`），悬停仅显现克制工具胶囊
 * - **设置联动**：字号与高亮颜色与设置页双向实时同步
 */

import { useEffect, useMemo, useState } from 'react'
import {
  Play,
  Pause,
  SkipBack,
  SkipForward,
  X,
  Heart,
  Lock,
  LockOpen,
  Layers,
  AArrowDown,
  AArrowUp,
} from 'lucide-react'
import { activeLyricIndex, parseLyrics, plainLyricLines } from '../state/lyrics'
import { argbToCss } from '../state/color'
import {
  buildActiveLyricShadow,
  buildSecondaryLyricShadow,
  computeSecondaryFontSize,
  resolveDesktopLyricsDisplay,
} from './lyricsDisplay'

const LYRICS_BACKDROP_KEY = 'imusic:lyrics:glassBackdrop'
const FONT_SIZE_MIN = 16
const FONT_SIZE_MAX = 32

const DEFAULT_STATE: DesktopLyricsState = {
  song: null,
  lyrics: '',
  currentTime: 0,
  duration: 0,
  isPlaying: false,
  fontSize: 22,
  colorValue: 0xff1ed760,
  isFavorite: false,
  canFavorite: false,
}

function readGlassBackdrop(): boolean {
  try {
    return window.localStorage.getItem(LYRICS_BACKDROP_KEY) === '1'
  } catch {
    return false
  }
}

function writeGlassBackdrop(enabled: boolean): void {
  try {
    window.localStorage.setItem(LYRICS_BACKDROP_KEY, enabled ? '1' : '0')
  } catch {
    // ignore storage errors
  }
}

export function LyricsWindowApp() {
  const [state, setState] = useState<DesktopLyricsState>(DEFAULT_STATE)
  // 锁定与底衬是窗口本地 UI 状态，不接受主窗口同步覆盖
  const [locked, setLocked] = useState(false)
  const [glassBackdrop, setGlassBackdrop] = useState(readGlassBackdrop)

  useEffect(() => {
    const api = window.imusicAPI
    if (api?.onLyricsState == null) return
    return api.onLyricsState(setState)
  }, [])

  const lines = useMemo(() => parseLyrics(state.lyrics), [state.lyrics])
  const plain = useMemo(() => plainLyricLines(state.lyrics), [state.lyrics])
  const active = lines.length > 0 ? activeLyricIndex(lines, state.currentTime) : -1

  const display = useMemo(
    () => resolveDesktopLyricsDisplay(state, lines, plain, active),
    [state, lines, plain, active],
  )

  const lyricColor = argbToCss(state.colorValue)
  const fontSize = state.fontSize
  const secondaryFontSize = computeSecondaryFontSize(fontSize, display.secondaryKind)
  const activeShadow = buildActiveLyricShadow(lyricColor, display.hasLyrics, glassBackdrop)
  const secondaryShadow = buildSecondaryLyricShadow(glassBackdrop)

  const send = (command: DesktopLyricsCommand): void => {
    window.imusicAPI?.lyricsSendCommand(command)
  }
  const close = (): void => {
    void window.imusicAPI?.lyricsToggle().catch(() => {})
  }
  const toggleGlassBackdrop = (): void => {
    setGlassBackdrop((prev) => {
      const next = !prev
      writeGlassBackdrop(next)
      return next
    })
  }

  const surfaceClass = glassBackdrop
    ? 'border-white/[0.13] bg-[#0e1015]/64 shadow-[0_10px_30px_rgba(0,0,0,0.34)] backdrop-blur-2xl'
    : locked
      ? 'border-transparent bg-transparent'
      : 'border-transparent bg-transparent group-hover:border-white/[0.14] group-hover:bg-[#0e1015]/68 group-hover:shadow-[0_12px_34px_rgba(0,0,0,0.38)] group-hover:backdrop-blur-2xl'

  const showAmbientFrame = glassBackdrop || !locked
  const showProgressLine = state.duration > 0 && display.hasLyrics

  return (
    <div
      className={`lyrics-window-root group relative h-screen w-screen p-2 ${locked ? 'lyrics-locked' : ''}`}
    >
      {/* 主胶囊容器：默认纯透明悬浮，悬停或开启毛玻璃底衬时浮现精致暗色磨砂层 */}
      <div
        className={`relative flex h-full w-full flex-col items-center justify-center overflow-hidden rounded-[20px] border px-7 pb-4 pt-11 transition-all duration-200 ${surfaceClass}`}
      >
        {/* 顶部极细镜面高光线（仅底衬态或解锁悬停时显现） */}
        {showAmbientFrame && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute inset-x-12 top-0 h-px bg-gradient-to-r from-transparent via-white/25 to-transparent transition-opacity duration-200 ${
              glassBackdrop ? 'opacity-80' : 'opacity-0 group-hover:opacity-100'
            }`}
          />
        )}

        {/* 歌词主体：当前行 + 译文/下一句预览 */}
        <div className="flex w-full min-w-0 flex-col items-center justify-center">
          <div
            data-lyric-current
            key={`${active}-${display.primaryText}`}
            className="lyrics-line-swap max-w-full truncate text-center font-bold leading-[1.28] tracking-[0.02em]"
            style={{
              color: display.hasLyrics ? lyricColor : 'rgba(255,255,255,0.92)',
              fontSize,
              textShadow: activeShadow,
            }}
          >
            {display.primaryText}
          </div>

          {display.secondaryText != null && (
            <div
              data-lyric-next
              key={`${display.secondaryKind}-${display.secondaryText}`}
              className={`lyrics-sub-swap mt-1.5 max-w-full truncate text-center leading-[1.3] tracking-[0.015em] ${
                display.secondaryKind === 'translation'
                  ? 'font-medium text-white/92'
                  : display.secondaryKind === 'song'
                    ? 'font-medium text-white/70'
                    : 'font-medium text-[#edf2f9]/80'
              }`}
              style={{
                fontSize: secondaryFontSize,
                textShadow: secondaryShadow,
              }}
            >
              {display.secondaryText}
            </div>
          )}
        </div>

        {/* 底部 2px 微光播放进度细线（底衬态或解锁悬停时可见） */}
        {showProgressLine && showAmbientFrame && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute inset-x-6 bottom-1.5 h-[2px] overflow-hidden rounded-full bg-white/[0.1] transition-opacity duration-200 ${
              glassBackdrop ? 'opacity-75 group-hover:opacity-100' : 'opacity-0 group-hover:opacity-100'
            }`}
          >
            <div
              className="h-full rounded-full transition-[width] duration-200 ease-out"
              style={{
                width: `${(display.progressRatio * 100).toFixed(2)}%`,
                backgroundColor: lyricColor,
                boxShadow: `0 0 8px color-mix(in srgb, ${lyricColor} 65%, transparent)`,
              }}
            />
          </div>
        )}
      </div>

      {/* 顶部悬浮毛玻璃控制胶囊（150ms 淡入） */}
      <div className="pointer-events-none absolute inset-x-4 top-3.5 flex justify-center opacity-0 transition-all duration-150 group-hover:opacity-100">
        <div className="lyrics-no-drag pointer-events-auto flex max-w-full items-center gap-0.5 rounded-full border border-white/[0.13] bg-[#14161d]/84 px-2 py-0.5 shadow-[0_6px_22px_rgba(0,0,0,0.42)] backdrop-blur-xl">
          {display.songLabel != null && (
            <>
              <div className="flex max-w-[170px] items-center gap-1.5 pl-1.5 pr-1">
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 shrink-0 rounded-full transition-colors"
                  style={{
                    backgroundColor: state.isPlaying ? lyricColor : 'rgba(255,255,255,0.38)',
                    boxShadow: state.isPlaying
                      ? `0 0 6px color-mix(in srgb, ${lyricColor} 80%, transparent)`
                      : 'none',
                  }}
                />
                <span className="truncate text-[11.5px] font-medium text-white/80">
                  {display.songLabel}
                </span>
              </div>
              <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/12" />
            </>
          )}

          <button
            type="button"
            aria-label={state.isFavorite ? '取消喜欢' : '喜欢'}
            title={state.isFavorite ? '取消喜欢' : '喜欢'}
            disabled={!state.canFavorite}
            onClick={() => send('toggleFavorite')}
            className="flex h-7 w-7 items-center justify-center rounded-full transition-all enabled:hover:bg-white/14 enabled:active:scale-90 disabled:opacity-35"
          >
            <Heart
              size={14}
              strokeWidth={2}
              fill={state.isFavorite ? 'currentColor' : 'none'}
              className={state.isFavorite ? 'text-[#FF4D6D]' : 'text-white/90'}
            />
          </button>

          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/12" />

          <button
            type="button"
            aria-label="上一首"
            title="上一首"
            onClick={() => send('prev')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white/90 transition-all hover:bg-white/14 hover:text-white active:scale-90"
          >
            <SkipBack size={14} strokeWidth={2} fill="currentColor" />
          </button>
          <button
            type="button"
            aria-label={state.isPlaying ? '暂停' : '播放'}
            title={state.isPlaying ? '暂停' : '播放'}
            onClick={() => send('togglePlay')}
            className="flex h-7 w-7 items-center justify-center rounded-full bg-white/[0.12] text-white transition-all hover:bg-white/22 active:scale-90"
          >
            {state.isPlaying ? (
              <Pause size={14} strokeWidth={2} fill="currentColor" />
            ) : (
              <Play size={14} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
            )}
          </button>
          <button
            type="button"
            aria-label="下一首"
            title="下一首"
            onClick={() => send('next')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white/90 transition-all hover:bg-white/14 hover:text-white active:scale-90"
          >
            <SkipForward size={14} strokeWidth={2} fill="currentColor" />
          </button>

          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/12" />

          <button
            type="button"
            aria-label="缩小字号"
            title="缩小字号"
            disabled={fontSize <= FONT_SIZE_MIN}
            onClick={() => send('fontSizeDec')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white/85 transition-all enabled:hover:bg-white/14 enabled:hover:text-white enabled:active:scale-90 disabled:opacity-35"
          >
            <AArrowDown size={14} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            aria-label="放大字号"
            title="放大字号"
            disabled={fontSize >= FONT_SIZE_MAX}
            onClick={() => send('fontSizeInc')}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white/85 transition-all enabled:hover:bg-white/14 enabled:hover:text-white enabled:active:scale-90 disabled:opacity-35"
          >
            <AArrowUp size={14} strokeWidth={1.9} />
          </button>
          <button
            type="button"
            data-testid="lyrics-backdrop-toggle"
            aria-label={glassBackdrop ? '切换透明悬浮' : '开启毛玻璃底衬'}
            title={glassBackdrop ? '切换透明悬浮' : '开启毛玻璃底衬'}
            aria-pressed={glassBackdrop}
            onClick={toggleGlassBackdrop}
            className={`flex h-7 w-7 items-center justify-center rounded-full transition-all hover:bg-white/14 active:scale-90 ${
              glassBackdrop ? 'bg-white/15 text-white' : 'text-white/80 hover:text-white'
            }`}
          >
            <Layers size={14} strokeWidth={1.9} />
          </button>

          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-white/12" />

          <button
            type="button"
            data-testid="lyrics-lock"
            aria-label={locked ? '解锁拖动' : '锁定位置'}
            title={locked ? '解锁拖动' : '锁定位置'}
            aria-pressed={locked}
            onClick={() => setLocked((v) => !v)}
            className={`flex h-7 w-7 items-center justify-center rounded-full transition-all hover:bg-white/14 active:scale-90 ${
              locked ? 'bg-white/15 text-amber-300' : 'text-white/85 hover:text-white'
            }`}
          >
            {locked ? <Lock size={14} strokeWidth={2} /> : <LockOpen size={14} strokeWidth={2} />}
          </button>
          <button
            type="button"
            aria-label="关闭"
            title="关闭桌面歌词"
            onClick={close}
            className="flex h-7 w-7 items-center justify-center rounded-full text-white/75 transition-all hover:bg-white/14 hover:text-white active:scale-90"
          >
            <X size={14} strokeWidth={2} />
          </button>
        </div>
      </div>
    </div>
  )
}
