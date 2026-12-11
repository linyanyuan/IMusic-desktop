/**
 * 桌面歌词展示纯逻辑核（零 React/DOM 依赖，可直接跑 node --test）：
 * - 拆分双语歌词（原文 + 译文），避免单行 truncate 把译文挤成一团
 * - 构造多层次光学文字阴影，保证亮色文档与暗色壁纸上都通透锐利
 * - 统一处理无歌词/纯文本/时间戳歌词与进度条比例
 */

import type { LyricLine } from '../state/lyrics'

export interface SplitLyricText {
  primary: string
  translation: string | null
}

export type SecondaryLyricKind = 'translation' | 'next' | 'song' | null

export interface DesktopLyricsDisplay {
  hasLyrics: boolean
  primaryText: string
  secondaryText: string | null
  secondaryKind: SecondaryLyricKind
  songLabel: string | null
  progressRatio: number
}

/** 拆分合并在单条 LyricLine 中的原文与译文（parseLyrics 用 `\n` 拼接） */
export function splitLyricText(raw: string): SplitLyricText {
  const parts = raw
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part !== '')
  if (parts.length === 0) return { primary: '', translation: null }
  if (parts.length === 1) return { primary: parts[0], translation: null }
  return {
    primary: parts[0],
    translation: parts.slice(1).join(' '),
  }
}

/** 从曲目对象提取简洁的「歌名 · 歌手」副标 */
export function formatDesktopSongLabel(song: Record<string, unknown> | null): string | null {
  if (song == null) return null
  const rawTitle = song['title'] ?? song['name']
  const rawArtist = song['artist'] ?? song['author']
  const title = typeof rawTitle === 'string' ? rawTitle.trim() : ''
  const artist = typeof rawArtist === 'string' ? rawArtist.trim() : ''
  if (title === '' && artist === '') return null
  if (artist === '') return title
  if (title === '') return artist
  return `${title} · ${artist}`
}

/**
 * 光学层次文字阴影：
 * - 透明悬浮态：1px 锐利暗描边 + 中距清晰投影 + 柔和主题微光（亮/暗桌面都清晰无脏边）
 * - 毛玻璃底衬态：更克制的录音室级投影 + 柔和微光，不显厚重
 */
export function buildActiveLyricShadow(
  accentCss: string,
  hasLyrics: boolean,
  glassBackdrop: boolean,
): string {
  const glow = hasLyrics
    ? `, 0 0 22px color-mix(in srgb, ${accentCss} 34%, transparent)`
    : ''
  if (glassBackdrop) {
    return `0 1px 2px rgba(0, 0, 0, 0.56), 0 3px 12px rgba(0, 0, 0, 0.3)${glow}`
  }
  return (
    `0 0 1px rgba(0, 0, 0, 0.9), ` +
    `0 1px 2.5px rgba(0, 0, 0, 0.84), ` +
    `0 3px 12px rgba(0, 0, 0, 0.48)${glow}`
  )
}

export function buildSecondaryLyricShadow(glassBackdrop: boolean): string {
  if (glassBackdrop) {
    return '0 1px 2px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.24)'
  }
  return '0 0 1px rgba(0, 0, 0, 0.84), 0 1px 2px rgba(0, 0, 0, 0.76), 0 2px 10px rgba(0, 0, 0, 0.42)'
}

export function computeSecondaryFontSize(fontSize: number, kind: SecondaryLyricKind): number {
  if (kind === 'translation') {
    return Math.max(13, Math.min(22, Math.round(fontSize * 0.68)))
  }
  if (kind === 'song') {
    return 13
  }
  return Math.max(14, Math.min(24, Math.round(fontSize * 0.74)))
}

export function resolveDesktopLyricsDisplay(
  state: Pick<DesktopLyricsState, 'song' | 'lyrics' | 'currentTime' | 'duration'>,
  lines: readonly LyricLine[],
  plain: readonly string[],
  active: number,
): DesktopLyricsDisplay {
  const songLabel = formatDesktopSongLabel(state.song)
  const duration = Number.isFinite(state.duration) ? state.duration : 0
  const currentTime = Number.isFinite(state.currentTime) ? state.currentTime : 0
  const progressRatio =
    duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0

  const hasLyrics = state.lyrics.trim() !== ''
  if (!hasLyrics) {
    return {
      hasLyrics: false,
      primaryText: '暂无歌词',
      secondaryText: songLabel,
      secondaryKind: songLabel != null ? 'song' : null,
      songLabel,
      progressRatio,
    }
  }

  if (lines.length > 0) {
    const currentEntry = active >= 0 ? lines[active] : lines[0]
    const currentSplit = splitLyricText(currentEntry?.text ?? '')
    const primaryText = currentSplit.primary !== '' ? currentSplit.primary : '♪'

    if (currentSplit.translation != null) {
      return {
        hasLyrics: true,
        primaryText,
        secondaryText: currentSplit.translation,
        secondaryKind: 'translation',
        songLabel,
        progressRatio,
      }
    }

    const nextEntry = active >= 0 ? lines[active + 1] : lines[1]
    const nextPrimary = nextEntry != null ? splitLyricText(nextEntry.text).primary : ''
    return {
      hasLyrics: true,
      primaryText,
      secondaryText: nextPrimary !== '' ? nextPrimary : null,
      secondaryKind: nextPrimary !== '' ? 'next' : null,
      songLabel,
      progressRatio,
    }
  }

  const primaryPlain = plain[0] ?? '暂无歌词'
  const nextPlain = plain[1] ?? null
  return {
    hasLyrics: true,
    primaryText: primaryPlain,
    secondaryText: nextPlain,
    secondaryKind: nextPlain != null ? 'next' : null,
    songLabel,
    progressRatio,
  }
}
