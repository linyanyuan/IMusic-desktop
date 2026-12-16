/**
 * 数据模型 —— 移植自 lib/core/models/song.dart 与 lib/services/music_provider.dart。
 * 保持与 Flutter 版一致的 JSON 结构，以便本地/远端数据互通。
 */

export interface Song {
  id: string
  title: string
  artist: string
  /** 播放来源，如 "Bilibili" */
  source: string
  /** 元数据来源，如 "Tencent Music metadata" */
  metaSource?: string
  duration: string
  coverUrl?: string
  resultType: string // 'song' | 'playlist'
  songCount: number
  isFavorite: boolean
  isCached: boolean
  /** 保留未知原始字段（播放/歌词元数据随 extra 回传管线） */
  extra: Record<string, unknown>
}

export function isPlaylist(song: Song): boolean {
  return song.resultType === 'playlist'
}

/** "Tencent Music metadata · Bilibili 播放" */
export function sourceLabel(song: Song): string {
  return song.metaSource == null ? song.source : `${song.metaSource} · ${song.source} 播放`
}

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

/** 解码 B站/上游接口标题中残留的常见 HTML 实体（如 `朴信惠&amp;李敏镐` → `朴信惠&李敏镐`） */
export function decodeHtmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full
    }
    return HTML_NAMED_ENTITIES[body.toLowerCase()] ?? full
  })
}

export function songFromJson(json: Record<string, unknown>): Song {
  const rawDuration = json['duration']
  return {
    id: json['id']?.toString() ?? '',
    title: decodeHtmlEntities(json['title']?.toString() ?? '未知歌曲'),
    artist: decodeHtmlEntities(json['artist']?.toString() ?? '未知艺人'),
    source: json['source']?.toString() ?? 'Unknown',
    metaSource: json['metaSource']?.toString(),
    duration: rawDuration?.toString() ?? '0:00',
    coverUrl: json['coverUrl']?.toString(),
    resultType: json['resultType']?.toString() ?? 'song',
    songCount: typeof json['songCount'] === 'number' ? (json['songCount'] as number) : 0,
    isFavorite: json['isFavorite'] === true,
    isCached: json['isCached'] === true,
    extra: { ...json },
  }
}

export function songToJson(song: Song): Record<string, unknown> {
  return {
    ...song.extra,
    id: song.id,
    title: song.title,
    artist: song.artist,
    source: song.source,
    metaSource: song.metaSource,
    duration: 'duration' in song.extra ? song.extra['duration'] : song.duration,
    coverUrl: song.coverUrl,
    resultType: song.resultType,
    songCount: song.songCount,
    isFavorite: song.isFavorite,
    isCached: song.isCached,
  }
}

export function songCopyWith(song: Song, patch: Partial<Song>): Song {
  return { ...song, ...patch, extra: patch.extra ?? song.extra }
}

/**
 * 运行时判断一个对象是不是已经归一化的 Song（而不是原始 RawSong）。
 * 依据：Song 必有 `resultType` 与 `extra` 两个字段，且 `extra` 是非数组对象。
 */
export function isSong(value: unknown): value is Song {
  if (value == null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record['resultType'] === 'string' &&
    record['extra'] != null &&
    typeof record['extra'] === 'object' &&
    !Array.isArray(record['extra'])
  )
}

/** 下载音质档位（从高到低依次降级，供下载与直链取链共用） */
export type DownloadQuality = 'lossless' | 'high' | 'standard'

/** 自建歌单（含服务端同步字段） */
export interface UserPlaylist {
  id: string
  name: string
  songIds: string[]
  createdAt: number
  updatedAt: number
}

/** 播放地址 —— 与 Dart PlaybackUrl 一致 */
export interface PlaybackUrl {
  url: string
  headers: Record<string, string>
  lyrics: string
  resolvedId: string
  /** 解析过程中发现的封面（如 ChKSz 163_music 返回的 picUrl） */
  coverUrl: string
  /** 可选的同曲备用直链（如 B 站其他镜像 CDN / 备用音频轨），主链加载失败时自动切换 */
  fallbackUrls?: string[]
}

export function playbackUrl(
  url: string,
  init?: Partial<Omit<PlaybackUrl, 'url'>>,
): PlaybackUrl {
  const trimmedUrl = url.trim()
  const fallbackUrls = [
    ...new Set(
      (init?.fallbackUrls ?? [])
        .map((u) => u.trim())
        .filter((u) => u !== '' && u !== trimmedUrl),
    ),
  ]
  return {
    url: trimmedUrl,
    headers: init?.headers ?? {},
    lyrics: init?.lyrics ?? '',
    resolvedId: init?.resolvedId ?? '',
    coverUrl: init?.coverUrl ?? '',
    ...(fallbackUrls.length > 0 ? { fallbackUrls } : {}),
  }
}

/** 歌词结果 —— 普通 provider 只回字符串，B 站等需要区分「估算/精确」的链路回这个结构 */
export interface LyricsResult {
  /** LRC 或纯文本；'' 表示暂无歌词 */
  lyrics: string
  /** 时间轴为歌曲时长累计估算，或沿用尚未与视频校准的来源 LRC 时间戳 */
  estimated?: boolean
  /** UI 展示用的来源/状态说明（如「章节时间轴」「网易云匹配」） */
  note?: string
  /**
   * 仅精确结果提供的曲库回写字段（算法版本、bvid/cid/page 等）。
   * 估算/部分/空结果必须为空 —— 否则会把不可信歌词永久写进曲库。
   */
  cache?: Record<string, unknown>
}

export interface PlaybackPage {
  songs: Song[]
  hasMore: boolean
  nextPage: number
  total?: number
}

export interface SearchPageResult {
  songs: Song[]
  hasMore: boolean
  nextPage: number
}

/** 搜索范围 —— 与 Flutter MusicSearchScope 一致 */
/** 播放模式 —— 对应 Flutter PlayMode */
export const PlayMode = {
  List: 'list',
  Single: 'single',
  Shuffle: 'shuffle',
} as const
export type PlayMode = (typeof PlayMode)[keyof typeof PlayMode]

export const MusicSearchScope = {
  All: 'all',
  MetadataSongs: 'metadataSongs',
  BilibiliPlaylists: 'bilibiliPlaylists',
  /** ChKSz 默认搜索源：网易云 */
  ChkszSongs: 'chkszSongs',
  /** ChKSz QQ 音乐搜索 */
  ChkszQqSongs: 'chkszQqSongs',
  /** ChKSz 酷狗音乐搜索 */
  ChkszKugouSongs: 'chkszKugouSongs',
} as const
export type MusicSearchScope =
  (typeof MusicSearchScope)[keyof typeof MusicSearchScope]
