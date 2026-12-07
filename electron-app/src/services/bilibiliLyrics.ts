/**
 * B 站歌词计划 —— 纯函数，负责回答三件事：
 *
 *   1. 这个视频的**可靠**曲目边界是什么（章节 / 简介时间轴 / 分P / 没有）
 *   2. 每一段对应哪首歌（标题来自 part / 父标题 / 曲目表，UP 主不当歌手）
 *   3. 多段 LRC 如何拼成一条全局时间轴（精确边界裁切，空段不残留上一首高亮）
 *
 * 没有可靠边界时**不猜**：要么返回空计划（暂无歌词），要么只给完整曲目表让
 * 上层用「匹配到的真实歌曲时长」估算（调用方必须把结果标记为估算）。
 * 这里不读网络、不读用户密钥，全部可单测。
 */

import { LRC_TIMESTAMP_PATTERN, lrcToMilliseconds } from './lrcTimestamp'
import {
  decodeHtmlEntities,
  normalizeLyricTitle,
  parseBilibiliTitle,
  quotedTitles,
} from './lyricMatch'
import type { RawSong } from './musicProvider'

/**
 * 缓存算法版本。旧版本（B 站 CC 字幕 / 首版匹配）没有这个字段或版本更旧时，必须视为不可复用。
 *
 * v1 会永久回写上传文件名当曲名、把韩文/日文标题洗空、把不同歌手当同一首；
 * 这些坏词已存在用户库里，升到 v2 才能让它们失效并重新取词。
 */
export const BILIBILI_LYRICS_ALGORITHM = 'bilibili-lyrics-v2'

export interface BilibiliChapter {
  startMs: number
  endMs: number
  title: string
}

export interface BilibiliLyricContext {
  bvid: string
  cid: string
  page: number
  pageCount: number
  parentTitle: string
  partTitle: string
  description: string
  pageDurationMs: number
  /** 播放器信息端点 data.view_points 解析结果；无章节时为空数组 */
  chapters: BilibiliChapter[]
}

export interface LyricPlanSegment {
  /** 原始标题（保留 UP 主标题里的歌手提示/版本词，交给 lyricMatch 解析） */
  title: string
  startMs: number
  endMs: number
}

export interface BilibiliLyricPlan {
  kind: 'single' | 'timeline' | 'estimated' | 'none'
  segments: LyricPlanSegment[]
  /** 无时间轴但曲目表完整时，按顺序列出（保留重复 occurrence） */
  trackTitles: string[]
  reason: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function toSecondsMs(value: unknown): number {
  const seconds = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(seconds)) return Number.NaN
  return Math.round(seconds * 1000)
}

/**
 * `data.view_points` → 章节。真实结构是
 * `{ type, from, to, content, imgUrl, ... }`，`from`/`to` 单位是秒。
 *
 * 任何一条越界、倒序、明显重叠都整份拒绝：宁可没有时间轴，也不生成错位的边界。
 */
export function parseChapterPoints(raw: unknown, durationMs: number): BilibiliChapter[] {
  if (!Array.isArray(raw)) return []
  const chapters: BilibiliChapter[] = []
  for (const item of raw) {
    if (!isRecord(item)) return []
    const startMs = toSecondsMs(item['from'])
    const endMs = toSecondsMs(item['to'])
    const title = decodeHtmlEntities(
      (item['content'] ?? item['title'] ?? '').toString(),
    ).trim()
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return []
    if (startMs < 0 || endMs <= startMs) return []
    if (durationMs > 0 && (startMs >= durationMs || endMs > durationMs + 1000)) return []
    const previous = chapters[chapters.length - 1]
    if (previous != null && startMs < previous.startMs) return []
    chapters.push({ startMs, endMs, title })
  }
  for (let i = 0; i < chapters.length; i += 1) {
    if (i > 0) {
      const previous = chapters[i - 1] as BilibiliChapter
      const current = chapters[i] as BilibiliChapter
      // 允许正向 gap（片头/广告/口白空档），只拒绝倒序与明显重叠
      if (current.startMs < previous.startMs) return []
      // 允许 1s 以内的相接误差，明显重叠直接拒绝
      if (current.startMs < previous.endMs - 1000) return []
    }
  }
  if (chapters.length < 2) return []
  return chapters
}

const TIMELINE_LINE =
  /^\s*[\[(（【]?\s*(\d{1,3}):([0-5]\d)(?::([0-5]\d))?(?!\d)\s*[\])）】]?\s*(?:[-–—:：.、,，]\s*)?(\S.*)$/

function timelineLine(line: string): { startMs: number; title: string } | null {
  // 先跳过 HH:MM:SS 之外的纯数字列表行（"1. 歌名"）
  const match = TIMELINE_LINE.exec(line)
  if (match == null) return null
  const first = Number.parseInt(match[1] ?? '', 10)
  const second = Number.parseInt(match[2] ?? '', 10)
  const third = match[3] == null ? null : Number.parseInt(match[3], 10)
  if (!Number.isFinite(first) || !Number.isFinite(second)) return null
  const seconds =
    third == null ? first * 60 + second : first * 3600 + second * 60 + third
  const title = (match[4] ?? '').trim()
  if (title === '') return null
  return { startMs: seconds * 1000, title }
}

/**
 * 简介时间轴：支持 `00:12 歌名`、`[00:12] 歌名`、`00:12:34 歌名`、
 * `00:12 - 歌名`、`00:12、歌名`、`0:12 歌名`。必须是严格递增且落在时长内。
 */
export function parseDescriptionTimeline(
  description: string,
  durationMs = 0,
): BilibiliChapter[] {
  const entries: { startMs: number; title: string }[] = []
  for (const line of decodeHtmlEntities(description).split(/\r?\n/)) {
    if (line.includes(':')) {
      const parsed = timelineLine(line)
      if (parsed == null) continue
      // 越界不是「跳过这一行」：静默丢一条会让后面的边界整体错位
      if (durationMs > 0 && parsed.startMs >= durationMs) return []
      entries.push(parsed)
    }
  }
  if (entries.length < 2) return []
  for (let i = 1; i < entries.length; i += 1) {
    if ((entries[i] as { startMs: number }).startMs <= (entries[i - 1] as { startMs: number }).startMs) {
      return []
    }
  }
  const chapters: BilibiliChapter[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i] as { startMs: number; title: string }
    const next = entries[i + 1]
    if (durationMs > 0 && entry.startMs >= durationMs) return []
    // 未知时长：最后一段没有可信终点，用 Infinity 表示「到视频结束」；
    // 不能填 0（会让 endMs <= startMs 整份被丢弃）
    const endMs = next == null ? (durationMs > 0 ? durationMs : Number.POSITIVE_INFINITY) : next.startMs
    if (durationMs > 0 && endMs <= entry.startMs) return []
    chapters.push({ startMs: entry.startMs, endMs, title: entry.title })
  }
  return chapters
}

/**
 * 有序曲目表：`01 歌名`、`1. 歌名`、`P1 歌名`、`第1首 歌名`。
 * 编号必须从 1 连续递增，否则视为不可靠（返回空）—— 不允许「数量不符还盲配前 N 段」。
 */
export function extractNumberedTrackList(text: string): string[] {
  const found: { index: number; title: string }[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || /\d\s*:\s*[0-5]\d/.test(trimmed)) continue
    const match =
      /^(?:[pP]|第)?\s*(\d{1,3})\s*(?:[.、,，:：)）\]\-—–]\s*|\s*[pP集首话期]\s*|\s+)(\S.*)$/.exec(
        trimmed,
      )
    if (match == null) continue
    const index = Number.parseInt(match[1] ?? '', 10)
    const title = (match[2] ?? '').replace(/^[\s.、,，:：\-—–]+/, '').trim()
    if (!Number.isFinite(index) || index < 1 || title === '') continue
    if (title.includes('《') || title.includes('》')) continue
    found.push({ index, title })
  }
  if (found.length < 2) return []
  found.sort((a, b) => a.index - b.index)
  for (let i = 0; i < found.length; i += 1) {
    if ((found[i] as { index: number }).index !== i + 1) return []
  }
  return found.map((item) => item.title)
}

/**
 * 上传工具/压制流程写进分P名的技术占位名（不是歌名）。
 *
 * 真实例子：`视频_3840x2160_alq-13_Mux`、`Video_1080p_x264`、`audio_mux`。
 * 判据只用通用形状（分辨率/媒体扩展名/下划线拼接的技术词），不针对具体视频或歌手。
 */
const ENCODED_PART_TOKEN =
  /^(?:video|audio|视频|音频|mux|muxed|remux|avc|hevc|h26[45]|x26[45]|aac|opus|flac|mp3|hdr|sdr|dolby|alq|export|导出|合成|未命名|\d{3,4}[pi]|\d{1,4}fps)$/i
const ENCODED_PART_GENERIC_TOKEN = /^(?:high|low|full|part|track|out|final|new|copy|最终)$/i
const ENCODED_PART_NUMBER = /^(?:\d{1,4}(?:[pi]|fps)?|p\d{1,3}|\d{3,4}x\d{3,4})$/i

function looksLikeEncodedPartTitle(partTitle: string): boolean {
  const text = partTitle.trim()
  if (text === '') return false
  // 分辨率 / 帧率标签
  if (/\d{3,4}\s*[x×]\s*\d{3,4}/i.test(text)) return true
  // 带媒体扩展名的文件名
  if (/\.(?:mp4|mkv|flv|mov|webm|avi|m4a|wav|flac|mp3|aac)\b/i.test(text)) return true
  // 拼接名必须带技术证据；High_Low / New_Full 这类普通词组合仍可能是真歌名。
  if (!/[_\-.·—–]/.test(text)) return false
  // 先合并点分编解码名，避免 h.264 被拆成 h + 264。
  const tokens = text.replace(/h\.(26[45])/gi, 'h$1').split(/[\s_\-.·—–]+/).filter((token) => token !== '')
  if (tokens.length < 2 || !tokens.some((token) => ENCODED_PART_TOKEN.test(token))) return false
  return tokens.every(
    (token) =>
      ENCODED_PART_TOKEN.test(token) ||
      ENCODED_PART_GENERIC_TOKEN.test(token) ||
      ENCODED_PART_NUMBER.test(token) ||
      /^\d+$/.test(token),
  )
}

/** 分P标题是否是可用的真实歌名（而不是 "P1"/"第1P"/父标题重复/上传文件名占位） */
export function isMeaningfulPartTitle(partTitle: string, parentTitle: string): boolean {
  const part = partTitle.trim()
  if (part === '') return false
  if (/^(?:[pP]|第)?\s*\d+\s*(?:[pP集首话期])?$/i.test(part)) return false
  if (looksLikeEncodedPartTitle(part)) return false
  const parsed = parseBilibiliTitle(part)
  const partWhole = normalizeLyricTitle(part) || normalizeLyricTitle(parsed.title)
  if (partWhole === '') return false
  // 与父标题整体相同 → 不是曲目名（同一视频的单P常见）
  if (partWhole === normalizeLyricTitle(parentTitle)) return false
  if (normalizeLyricTitle(parsed.title) === '') return false
  // 两段式（`歌名 - 歌手` / `歌手 - 歌名`）不是父标题重复，即使它选中的主标题恰好等于父标题
  if (parsed.searchTitles.length >= 2) return true
  const parent = parseBilibiliTitle(parentTitle)
  return normalizeLyricTitle(parsed.title) !== normalizeLyricTitle(parent.title)
}

/**
 * 分P → 当前页曲目名。
 *
 * 优先级：part 真实歌名 → 父标题《歌名》数量与 pageCount 相符 → 简介/父标题有序曲目表
 * 数量与 pageCount 相符。数量不符时返回 null，绝不按「前 N 段」盲配。
 */
export function resolvePaginatedTitle(context: BilibiliLyricContext): string | null {
  const { page, pageCount } = context
  if (page < 1 || pageCount < 1 || page > pageCount) return null
  if (isMeaningfulPartTitle(context.partTitle, context.parentTitle)) {
    return context.partTitle
  }
  const quoted = quotedTitles(context.parentTitle)
  if (quoted.length === pageCount) return quoted[page - 1] ?? null
  for (const source of [context.description, context.parentTitle]) {
    const list = extractNumberedTrackList(source)
    if (list.length === pageCount) return list[page - 1] ?? null
  }
  return null
}

/** 单P多曲：章节 / 简介时间轴优先，其次完整曲目表（估算），最后单曲 */
export function buildBilibiliLyricPlan(context: BilibiliLyricContext): BilibiliLyricPlan {
  const duration = context.pageDurationMs
  if (context.pageCount > 1) {
    const title = resolvePaginatedTitle(context)
    if (title == null) {
      return { kind: 'none', segments: [], trackTitles: [], reason: '分P无可靠曲目名' }
    }
    return {
      kind: 'single',
      segments: [{ title, startMs: 0, endMs: duration }],
      trackTitles: [],
      reason: '分P曲目',
    }
  }

  if (context.chapters.length >= 2) {
    return {
      kind: 'timeline',
      segments: context.chapters.map((chapter) => ({
        title: chapter.title,
        startMs: chapter.startMs,
        endMs: chapter.endMs,
      })),
      trackTitles: [],
      reason: '章节时间轴',
    }
  }

  const descriptionTimeline = parseDescriptionTimeline(context.description, duration)
  if (descriptionTimeline.length >= 2) {
    return {
      kind: 'timeline',
      segments: descriptionTimeline.map((chapter) => ({
        title: chapter.title,
        startMs: chapter.startMs,
        endMs: chapter.endMs,
      })),
      trackTitles: [],
      reason: '简介时间轴',
    }
  }

  const quoted = quotedTitles(context.parentTitle)
  if (quoted.length > 1) {
    return {
      kind: 'estimated',
      segments: [],
      trackTitles: quoted,
      reason: '完整曲目表（无边界）',
    }
  }
  const numbered = extractNumberedTrackList(context.description)
  if (numbered.length > 1) {
    return {
      kind: 'estimated',
      segments: [],
      trackTitles: numbered,
      reason: '简介曲目表（无边界）',
    }
  }

  const source = isMeaningfulPartTitle(context.partTitle, context.parentTitle)
    ? context.partTitle
    : context.parentTitle
  const parsed = parseBilibiliTitle(source)
  if (normalizeLyricTitle(parsed.title) === '') {
    return { kind: 'none', segments: [], trackTitles: [], reason: '无可用歌名' }
  }
  return {
    kind: 'single',
    segments: [{ title: source, startMs: 0, endMs: duration }],
    trackTitles: [],
    reason: '单曲',
  }
}

/**
 * 按匹配到的真实歌曲时长累计估算边界。
 *
 * 只有「每首都知道时长」且「总和与视频时长的差异在合理界限内」才成立；
 * 不缩放、不补齐、不按人数均分 —— 宁可不出同步歌词。
 */
export function estimateTimelineSegments(
  trackDurationsMs: number[],
  videoDurationMs: number,
): LyricPlanSegment[] | null {
  if (trackDurationsMs.length < 2) return null
  if (trackDurationsMs.some((duration) => !Number.isFinite(duration) || duration <= 0)) {
    return null
  }
  const total = trackDurationsMs.reduce((sum, duration) => sum + duration, 0)
  const tolerance = Math.max(30_000, Math.round(videoDurationMs * 0.06))
  if (Math.abs(total - videoDurationMs) > tolerance) return null
  const segments: LyricPlanSegment[] = []
  let offset = 0
  for (const duration of trackDurationsMs) {
    segments.push({ title: '', startMs: offset, endMs: offset + duration })
    offset += duration
  }
  return segments
}

const GLOBAL_TIMESTAMP = new RegExp(LRC_TIMESTAMP_PATTERN, 'g')

function formatTimestamp(totalMs: number): string {
  const safe = Math.max(0, Math.round(totalMs))
  const minutes = Math.floor(safe / 60000).toString().padStart(2, '0')
  const seconds = (Math.floor(safe / 1000) % 60).toString().padStart(2, '0')
  const hundredths = Math.floor((safe % 1000) / 10).toString().padStart(2, '0')
  return `[${minutes}:${seconds}.${hundredths}]`
}

function shiftSegmentLyrics(lyrics: string, startMs: number, endMs: number): string[] {
  const output: string[] = []
  let openLine = -1
  for (const rawLine of lyrics.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    if (/^\[[a-zA-Z#]+:[^\]]*\]$/.test(line)) continue
    const stamps: number[] = []
    GLOBAL_TIMESTAMP.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = GLOBAL_TIMESTAMP.exec(line)) != null) {
      stamps.push(lrcToMilliseconds(match[1] ?? '0', match[2] ?? '0', match[3]))
    }
    const content = line.replace(GLOBAL_TIMESTAMP, '').trim()
    if (stamps.length === 0) {
      // 无时间戳行只可能是上一行的翻译；不能当成新歌词伪造时间
      if (content !== '' && openLine >= 0) output[openLine] = `${output[openLine]}\n${content}`
      continue
    }
    const shifted = stamps
      .map((stamp) => stamp + startMs)
      .filter((stamp) => stamp >= startMs && stamp < endMs)
    if (shifted.length === 0) {
      // 本行被 endMs 裁掉：后续无时间戳翻译不能粘到更早的保留行上
      openLine = -1
      continue
    }
    const prefix = shifted.map((stamp) => formatTimestamp(stamp)).join('')
    output.push(`${prefix}${content}`)
    openLine = output.length - 1
  }
  return output
}

export interface TimedLyricSegment {
  startMs: number
  endMs: number
  lyrics: string
}

/**
 * 多段 LRC → 一条全局时间轴。
 *
 * - 每段按自己的边界平移，跨过下一段起点的行直接裁掉；
 * - 某段没有歌词时插入一个空行时间戳作为「清屏」边界；
 * - 两段之间有正向空档（片头/广告/口白）时，在空档起点插清屏标记，
 *   否则上一首的最后一行会在整个空档里持续高亮；
 * - 连续段边界也插清屏标记：LRC 末行常早于真实曲末，不清就会残留到下一首；
 * - 纯文本（无时间戳）在合集里无法定位，直接跳过，不按行数伪造时间。
 */
export function assembleTimelineLyrics(segments: TimedLyricSegment[]): string {
  const output: string[] = []
  let previousHadLyrics = false
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] as TimedLyricSegment
    const previous = segments[i - 1]
    const lines = shiftSegmentLyrics(segment.lyrics, segment.startMs, segment.endMs)
    /*
      清屏点：有空档时是上一段结束（否则上一首最后一行会横跨整个片头/广告），
      连续段时是本段开始（LRC 末行常早于真实曲末，不清就会残留到下一首第一行）。
    */
    const clearAt =
      previous != null && segment.startMs > previous.endMs ? previous.endMs : segment.startMs
    if (previousHadLyrics && previous != null && clearAt > 0) {
      output.push(formatTimestamp(clearAt))
    }
    if (lines.length === 0) continue
    output.push(...lines)
    previousHadLyrics = true
  }
  return output.join('\n')
}

/** 该段是否至少有一行时间戳落在自己的边界内（assemble 会不会真的贡献歌词） */
export function segmentHasTimedLines(lyrics: string, startMs: number, endMs: number): boolean {
  return shiftSegmentLyrics(lyrics, startMs, endMs).length > 0
}

function bvidFromSong(song: RawSong): string {
  const explicit = song['bvid']?.toString().trim() ?? ''
  if (explicit !== '') return explicit
  const id = (song['playbackId'] ?? song['id'] ?? '').toString().trim()
  if (!id.startsWith('bilibili:')) return ''
  return id.split(':')[1] ?? ''
}

function pageFromSong(song: RawSong): number {
  const explicit = Number(song['page'])
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const id = (song['playbackId'] ?? song['id'] ?? '').toString().trim()
  const match = /:p(\d+)$/.exec(id)
  return match == null ? 1 : Number.parseInt(match[1] ?? '1', 10)
}

/**
 * 旧 B 站歌词（CC 字幕）没有算法版本/边界信息，必须视为不可复用。
 *
 * 新缓存要求 bvid + page + cid 都对得上：cid 是「同一 P 的具体音轨」，
 * 只比 page 会把重传/替换过的视频旧歌词贴上来。传入 context 时以它为准，
 * 这样搜索结果（歌对象没有 cid）也能正确校验而不是跳过 cid。
 */
export function reusableBilibiliLyrics(
  song: RawSong,
  context?: BilibiliLyricContext | null,
): string {
  const lyrics = song['lyrics']?.toString().trim() ?? ''
  if (lyrics === '') return ''
  if (song['lyricsAlgorithm']?.toString() !== BILIBILI_LYRICS_ALGORITHM) return ''
  if (song['lyricsEstimated'] === true) return ''
  const expectedBvid = context?.bvid?.trim() || bvidFromSong(song)
  const cachedBvid = song['lyricsBvid']?.toString().trim() ?? ''
  if (cachedBvid === '' || cachedBvid !== expectedBvid) return ''
  const expectedPage = context?.page ?? pageFromSong(song)
  const cachedPage = Number(song['lyricsPage'])
  if (!Number.isFinite(cachedPage) || cachedPage !== expectedPage) return ''
  const cachedCid = song['lyricsCid']?.toString().trim() ?? ''
  const expectedCid = context?.cid?.trim() || song['cid']?.toString().trim() || ''
  // context 明确不可用（null）时无法校验 cid，退回 bvid/page 校验以保留离线缓存；
  // 其余情况新缓存必须带 cid 且一致，否则无法证明是同一音轨。
  if (context !== null) {
    if (cachedCid === '' || expectedCid === '' || cachedCid !== expectedCid) return ''
  }
  return lyrics
}

/** 可安全回写曲库的字段（只给精确结果用） */
export function bilibiliLyricsCacheFields(
  context: BilibiliLyricContext,
  kind: 'single' | 'timeline',
): Record<string, unknown> {
  return {
    lyricsAlgorithm: BILIBILI_LYRICS_ALGORITHM,
    lyricsSource: 'bilibili-match',
    lyricsBvid: context.bvid,
    lyricsCid: context.cid,
    lyricsPage: context.page,
    lyricsKind: kind,
    lyricsEstimated: false,
  }
}
