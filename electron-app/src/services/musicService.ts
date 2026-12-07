/**
 * MusicService —— 移植自 lib/services/music_service.dart。
 * 对外唯一入口：聚合 HybridMusicProvider（Meting 元数据 + Bilibili 播放 + GDStudio + ChKSz + Netease）。
 */

import type { MusicProvider, RawSong, PlaylistSummary } from './musicProvider'
import type { DownloadQuality, PlaybackUrl, LyricsResult, Song } from './models'
import { MusicSearchScope, isSong, songToJson } from './models'
import {
  getPlaylistSummaryOf,
  resolvePlaybackIdOf,
  defaultGetLyrics,
} from './musicProvider'
import { HybridMusicProvider } from './hybrid'
import {
  NeteasePublicClient,
  type CategoryPlaylistOptions,
  type CategorySongOptions,
} from './netease'
import { GdStudioMusicClient } from './gdstudio'
import { MetingMusicProvider } from './meting'
import { BilibiliMusicProvider } from './bilibili'
import { createChkszResolver } from './chksz'
import type { ChkszKeyPool } from './chkszKeyPool'

/**
 * 兜底过滤「空载荷 id」的条目（如 `bilibili:`、`gdstudio::`）。
 * 上游搜索会混入 B 站课堂/番剧/影视等没有 bvid 的结果，provider 层已按来源剔除，
 * 这里对推荐、热点歌单等其它来源再兜一层，避免空 id 流入 UI 与播放链路。
 */
function dropUnplayableSongs(songs: RawSong[]): RawSong[] {
  return songs.filter((song) => {
    const segments = String(song.id ?? '')
      .split(':')
      .slice(1)
    return segments.length === 0 || segments.some((seg) => seg.trim() !== '')
  })
}

export class MusicService {
  constructor(private readonly provider: MusicProvider) {}

  rememberSongs(songs: RawSong[]): void {
    this.provider.rememberSongs?.(songs)
  }

  searchSongs(
    query: string,
    page = 1,
    scope: MusicSearchScope = MusicSearchScope.All,
  ): Promise<RawSong[]> {
    return this.searchSongsByScope(query, page, scope).then(dropUnplayableSongs)
  }

  private searchSongsByScope(
    query: string,
    page: number,
    scope: MusicSearchScope,
  ): Promise<RawSong[]> {
    const hybrid =
      this.provider instanceof HybridMusicProvider ? this.provider : null
    switch (scope) {
      case MusicSearchScope.MetadataSongs:
        return (
          hybrid?.searchMetadataSongs(query, page) ??
          this.provider.searchSongs(query, page)
        )
      case MusicSearchScope.BilibiliPlaylists:
        return hybrid?.searchBilibiliPlaylists(query, page) ?? Promise.resolve([])
      case MusicSearchScope.ChkszSongs:
        return (
          hybrid?.searchChkszSongs(query, page) ??
          Promise.reject(new Error('ChKSz 未启用'))
        )
      case MusicSearchScope.ChkszQqSongs:
        return (
          hybrid?.searchChkszQqSongs(query, page) ??
          Promise.reject(new Error('ChKSz 未启用'))
        )
      case MusicSearchScope.ChkszKugouSongs:
        return (
          hybrid?.searchChkszKugouSongs(query, page) ??
          Promise.reject(new Error('ChKSz 未启用'))
        )
      case MusicSearchScope.All:
        return this.provider.searchSongs(query, page)
    }
  }

  getRecommendedSongs(page = 1): Promise<RawSong[]> {
    return this.provider.getRecommendedSongs(page).then(dropUnplayableSongs)
  }

  /**
   * 热门歌单：优先走网易云公开接口「全部」分类按热度排序，空/失败时回落 provider 链。
   */
  async getHotPlaylists(opts?: { limit?: number; offset?: number }): Promise<RawSong[]> {
    const limit = opts?.limit ?? 12
    const offset = opts?.offset ?? 0

    const hybrid =
      this.provider instanceof HybridMusicProvider ? this.provider : null
    if (hybrid != null) {
      try {
        const hot = await hybrid.getCategoryPlaylists('全部', { limit, offset })
        const playable = dropUnplayableSongs(hot)
        if (playable.length > 0) return playable
        console.log('[MusicService] 网易云热门歌单为空，回落到 provider 链')
      } catch (error) {
        console.log(
          `[MusicService] 网易云热门歌单失败，回落到 provider 链: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }

    return this.provider.getHotPlaylists(opts).then(dropUnplayableSongs)
  }

  /**
   * 分类热门歌单（网易云公开接口）—— 非 Hybrid provider（如单测的假 provider）
   * 没有该能力时返回空数组，页面层自然落到空态。
   */
  getCategoryPlaylists(
    cat: string,
    opts?: CategoryPlaylistOptions,
  ): Promise<RawSong[]> {
    const hybrid =
      this.provider instanceof HybridMusicProvider ? this.provider : null
    if (hybrid == null) return Promise.resolve([])
    return hybrid.getCategoryPlaylists(cat, opts).then(dropUnplayableSongs)
  }

  /** 分类热门单曲（交错去重后约 30 首）；`opts.fresh` 跳过 30 分钟列表缓存 */
  getCategorySongs(
    cat: string,
    page = 1,
    opts?: CategorySongOptions,
  ): Promise<RawSong[]> {
    const hybrid =
      this.provider instanceof HybridMusicProvider ? this.provider : null
    if (hybrid == null) return Promise.resolve([])
    return hybrid.getCategorySongs(cat, page, opts).then(dropUnplayableSongs)
  }

  /**
   * 基于口味偏好的个性化推荐；无偏好或全部失败时 provider 内部已回退
   * 默认推荐 feed（getRecommendedSongs）。
   */
  getPersonalizedSongs(genreKeys: string[], page = 1): Promise<RawSong[]> {
    const hybrid =
      this.provider instanceof HybridMusicProvider ? this.provider : null
    if (hybrid == null || genreKeys.length === 0) {
      return this.getRecommendedSongs(page)
    }
    return hybrid.getPersonalizedSongs(genreKeys, page).then(dropUnplayableSongs)
  }

  getPlaylist(id: string, limit?: number): Promise<RawSong> {
    return this.provider.getPlaylist(id, limit)
  }

  getPlaylistSummary(playlist: RawSong): Promise<PlaylistSummary> {
    return getPlaylistSummaryOf(this.provider, playlist)
  }

  resolvePlaybackId(song: RawSong): Promise<string> {
    return resolvePlaybackIdOf(this.provider, song)
  }

  getSongDetail(id: string): Promise<RawSong> {
    return this.provider.getSongDetail(id)
  }

  /**
   * 取播放地址：兼容整首歌（Song / RawSong）与裸 id。
   * 传对象时自动写入 songCache（只补不删），保障冷启动直链失败回退 B 站时具备歌名与歌手。
   */
  getPlayUrl(source: RawSong | Song | string): Promise<PlaybackUrl> {
    if (typeof source === 'string') {
      const id = source.trim()
      if (id === '') {
        return Promise.reject(new Error('缺少歌曲 id，无法获取播放地址'))
      }
      return this.provider.getPlayUrl(id)
    }

    const raw: RawSong = isSong(source) ? songToJson(source) : source
    const id = raw['id']?.toString().trim() ?? ''
    if (id === '') {
      return Promise.reject(new Error('缺少歌曲 id，无法获取播放地址'))
    }
    this.rememberSongs([raw])
    return this.provider.getPlayUrl(id)
  }

  /**
   * 下载专用按最高音质取链（始终支持整首歌，保留冷启动 B 站回退元数据）。
   * 若 provider 未实现 getDownloadUrl，自动退化到 getPlayUrl。
   */
  getDownloadUrl(
    source: RawSong | Song | string,
    quality: DownloadQuality = 'lossless',
  ): Promise<PlaybackUrl> {
    const call = (id: string): Promise<PlaybackUrl> =>
      this.provider.getDownloadUrl?.(id, quality) ?? this.provider.getPlayUrl(id)

    if (typeof source === 'string') {
      const id = source.trim()
      if (id === '') {
        return Promise.reject(new Error('缺少歌曲 id，无法获取下载地址'))
      }
      return call(id)
    }

    const raw: RawSong = isSong(source) ? songToJson(source) : source
    const id = raw['id']?.toString().trim() ?? ''
    if (id === '') {
      return Promise.reject(new Error('缺少歌曲 id，无法获取下载地址'))
    }
    this.rememberSongs([raw])
    return call(id)
  }

  /** 取歌词：兼容 Song 与 RawSong */
  getLyrics(song: RawSong | Song): Promise<string> {
    const raw: RawSong = isSong(song) ? songToJson(song) : song
    return this.provider.getLyrics?.(raw) ?? defaultGetLyrics(raw)
  }

  /**
   * 带元数据的歌词结果。provider 未实现 getLyricsDetail 时退化为 `{ lyrics }`，
   * 播放层据此区分「精确/估算」并决定是否回写曲库。
   */
  async getLyricsDetail(song: RawSong | Song): Promise<LyricsResult> {
    const raw: RawSong = isSong(song) ? songToJson(song) : song
    if (this.provider.getLyricsDetail != null) {
      const detail = await this.provider.getLyricsDetail(raw)
      if (detail != null) return detail
    }
    const lyrics = await this.getLyrics(raw)
    return lyrics.trim() === '' ? { lyrics } : { lyrics, cache: {} }
  }
}

export interface MusicServiceDeps {
  /** Bearer token（meting 后端鉴权） */
  tokenProvider: () => string
  /** ChKSz key provider（Key 池为空时的单 key 兜底）；返回 '' 表示未配置。每次取用都会重新询问 */
  chkszApiKeyProvider: () => string
  /** ChKSz Key 池（设置页多条 key）；非空时优先于 chkszApiKeyProvider */
  chkszKeyPool?: ChkszKeyPool
  metingBaseUrl?: string
  /** 网易云公开接口反代前缀（可选；默认直连 music.163.com） */
  neteaseProxyPrefix?: string
}

/** 组装完整服务（等价 Flutter 的 musicServiceProvider） */
export function createMusicService(deps: MusicServiceDeps): MusicService {
  // DefaultMusicProvider (gateway.karpov.cn) 已长期不可达，主元数据链直接使用阿里云 Meting
  const metadata = new MetingMusicProvider({
    baseUrl: deps.metingBaseUrl,
    tokenProvider: deps.tokenProvider,
  })
  const playback = new BilibiliMusicProvider()
  const gdStudio = new GdStudioMusicClient()
  // 解析器而不是快照：设置页改了 key/池立即生效（对应 Dart 端 provider 重建）
  const chksz = createChkszResolver(deps.chkszApiKeyProvider, {
    keyPool: deps.chkszKeyPool,
  })
  return new MusicService(
    new HybridMusicProvider(
      metadata,
      playback,
      gdStudio,
      chksz,
      new NeteasePublicClient({ proxyPrefix: deps.neteaseProxyPrefix }),
    ),
  )
}
