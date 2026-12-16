/**
 * 混合 provider —— 移植自 lib/services/hybrid_music_provider.dart 并同步最新搜播解耦架构。
 *
 * 协调：
 * - 搜索元数据：网易云公开 cloudsearch/pc + 阿里云 Meting（腾讯/酷狗）+ B 站（按需 ChKSz 兜底）
 * - 播放/下载：按平台与免费/VIP 分级路由 GDStudio / ChKSz / B 站（含 2.5s B 站 Hedge 竞速）
 * - 歌词：B 站彻底弃用 CC 字幕，走曲目计划 + 三源严格匹配；网易云走 NeteaseLyricsResolver；QQ/酷狗走跨源详情补全
 * - ChKSz 独立范围（保留接口）缺 Key 仍上抛；播放/下载中 401/402/403/429/5xx 静默降级至备用链
 */

import type { MusicProvider, RawSong, PlaylistSummary } from './musicProvider'
import { isLyricSearchProvider, isPlaylistSummaryProvider } from './musicProvider'
import type { DownloadQuality, LyricsResult, PlaybackUrl } from './models'
import { playbackUrl } from './models'
import { raceWithTimeout } from './fallback'
import {
  chooseLyricCandidate,
  chooseReferenceCandidate,
  detectVersionKinds,
  normalizeLyricTitle,
  parseBilibiliTitle,
  quotedTitles,
  type LyricCandidate,
  type LyricMatchDecision,
  type LyricMatchTarget,
} from './lyricMatch'
import {
  assembleTimelineLyrics,
  bilibiliLyricsCacheFields,
  buildBilibiliLyricPlan,
  estimateTimelineSegments,
  reusableBilibiliLyrics,
  segmentHasTimedLines,
  type BilibiliLyricContext,
  type LyricPlanSegment,
} from './bilibiliLyrics'
import { GdStudioMusicClient } from './gdstudio'
import {
  NeteasePublicClient,
  interleaveSongs,
  type CategoryPlaylistOptions,
  type CategorySongOptions,
  type HighQualityPlaylistOptions,
  type HighQualityPlaylistsPage,
} from './netease'
import { neteaseCatsForGenreKeys } from '../state/genres'
import type { ChkszMusicProvider } from './chksz'
import {
  ChkszMusicClient,
  ChkszApiKeyMissingError,
  ChkszApiError,
  ChkszRequestTimeoutError,
  ChkszTransportError,
  type ChkszResolver,
} from './chksz'
import {
  NeteaseLyricsResolver,
  neteaseLyricProviderLabel,
  type NeteaseLyricProvider,
} from './lyricResolver'
import { isUsableLyric } from './lyricText'
import { metingKugouId, metingTencentMid, metingTencentSongId } from './meting'
import {
  isSubstituteSongTitle,
  mergeUnifiedAllResults,
  mergeUnifiedSearchSongs,
  normalizeArtistDedupeKey,
  normalizeArtistTokens,
  normalizeSearchDedupeText,
} from './unifiedSearch'
import {
  HotChartsClient,
  isHotArtistCollectionId,
  isHotChartPlaylistId,
  isQqToplistId,
  type ExtraToplistEntry,
  type HotArtistsPage,
  type HotArtistsQueryOptions,
  type HotChartKey,
  type HotChartQueryOptions,
  type HotChartResult,
  type NewSongArea,
  type NewSongsResult,
  type SearchHotkey,
} from './hotCharts'

const HARD_INSTRUMENTAL_MARKERS = [
  '伴奏',
  '纯音乐',
  '背景音乐',
  'bgm',
  'instrumental',
  'karaoke',
  'off vocal',
  'offvocal',
  '无人声',
  '消音',
]

/** 「为你推荐」单页目标首数（与默认推荐 feed 的 30 首对齐） */
const PERSONALIZED_SONGS_TARGET = 30
/** 多口味并发抽样阈值与收紧参数（避免首屏同时拉 15 个歌单详情造成峰值负荷） */
const PERSONALIZED_MULTI_GENRE_THRESHOLD = 3
const PERSONALIZED_MULTI_GENRE_OPTIONS: CategorySongOptions = {
  playlistsPerPage: 1,
  maxTracksPerPlaylist: 15,
}

/**
 * B 站歌词链路总预算。
 *
 * 播放器侧歌词超时是 15s，这里必须明显小于它；
 * 到期后不再启动新的网络任务，已发出的请求由各 client 自身超时兜底。
 */
const BILIBILI_LYRIC_BUDGET_MS = 10_000

/**
 * 腾讯（Meting）歌词候选搜索的等待上限。
 */
export const METING_LYRIC_SEARCH_BUDGET_MS = 4500

/** 腾讯取详情（详情里已带 lyrics）的等待上限 */
const METING_LYRIC_FETCH_BUDGET_MS = 4000
/** 腾讯详情稍慢时提前启动 ChKSz QQ MID，避免等满 4s 才开始兜底。 */
const METING_LYRIC_HEDGE_MS = 1200

/**
 * ChKSz QQ/酷狗歌曲「歌词 + 封面」补全的总预算。
 */
export const CHKSZ_CROSS_SOURCE_DETAIL_BUDGET_MS = 6_000

/** Meting 详情迟迟不回时提前并行问 ChKSz，避免等满预算才开始兜底。 */
const CHKSZ_CROSS_SOURCE_HEDGE_MS = 1_500

/**
 * 精确 MID 取不到词时，用已有严格匹配（标题/歌手/版本/时长）跨目录补词的预算。
 * 结果只作临时展示，不写曲库。
 */
const CHKSZ_CROSS_SOURCE_STRICT_BUDGET_MS = 4_000
const CHKSZ_KUGOU_DOWNLOAD_SEARCH_TIMEOUT_MS = 6_000
const KUGOU_CHKSZ_MATCH_CACHE_LIMIT = 200

/**
 * 单轮最多发多少个不同的腾讯查询。
 */
const METING_LYRIC_MAX_QUERIES = 8

/**
 * 其中分给「拿上下文」（view + 可选 player 章节）的上限。
 */
const BILIBILI_LYRIC_CONTEXT_BUDGET_MS = 4000
/** 搜索必须给取词留出预算，不能让一个慢搜索源占满整轮 10s。 */
const BILIBILI_LYRIC_FETCH_RESERVE_MS = 2000

/** 单轮腾讯查询去重/上限（长曲目表逐段匹配时共享） */
interface MetingLyricScope {
  queries: Map<string, Promise<RawSong[]>>
  started: number
  /** 去掉时长重判时复用同一批候选，不重复消耗请求/Key 额度。 */
  candidates?: Map<string, Promise<LyricCandidate[]>>
}

interface LyricMatchOutcome {
  decision: LyricMatchDecision
  /** 并行起跑的腾讯候选；网易云取词为空时才需要等它 */
  meting: Promise<LyricCandidate[]>
  /** 无歌手证据时的参考候选；保留原 LRC，但标明时间轴/演唱版本尚未确认。 */
  reference: LyricCandidate | null
}

/**
 * 统一快源聚合搜索的等待预算（毫秒）：
 * - 核心双快源为「网易云 cloudsearch/pc + 阿里云 Meting（腾讯/酷狗）」；
 * - 两者版权互补，首条返回后给另一条 UNIFIED_SEARCH_CORE_PAIR_GRACE_MS（2800ms）宽限窗，
 *   两者齐回即 0ms 立即返回；
 * - 若一直没有歌曲，软等待上限 UNIFIED_SEARCH_SOFT_WAIT_MS（3000ms），
 *   全部仍空且无 B 站兜底时再追加有界等待 UNIFIED_SEARCH_EXTENDED_WAIT_MS（2500ms）；
 * - 第 1 页快源合计正式歌曲少于 5 首、或 Meting 未返回任何歌曲且已配置 Key 时，
 *   按需触发 ChKSz 兜底搜索（上限 2500ms），双快源均正常时 0 消耗 ChKSz 额度。
 */
export const UNIFIED_SEARCH_CORE_PAIR_GRACE_MS = 2800
const UNIFIED_SEARCH_SOFT_WAIT_MS = 3000
const UNIFIED_SEARCH_EXTENDED_WAIT_MS = 2500
export const UNIFIED_SEARCH_LOW_RESULTS_THRESHOLD = 5
const UNIFIED_SEARCH_CHKSZ_FALLBACK_BUDGET_MS = 2500
const UNIFIED_SEARCH_CHKSZ_FALLBACK_GRACE_MS = 300

/** 在线播放直链（GDStudio / ChKSz）超过该时间未返回时，并行拉起 B 站兜底竞速，防止长转圈。 */
export const PLAYBACK_FALLBACK_HEDGE_MS = 2500

/** 跨 Tab（全部 ↔ 歌曲 / 歌单）复用单源搜索结果的短期内存缓存时长。 */
const UNIFIED_SEARCH_CACHE_TTL_MS = 120_000
const UNIFIED_SEARCH_CACHE_MAX_ENTRIES = 48
const UNIFIED_PLAYLIST_EXTRA_WAIT_MS = 1500
/** 主歌曲源已就绪后，额外留给歌单源的收尾预算（避免慢 B 站拖死「全部」首屏） */
const UNIFIED_PLAYLIST_TAIL_WAIT_MS = 250
const UNIFIED_PLAYLIST_HIT_GRACE_MS = 80
const UNIFIED_FALLBACK_PLAYLIST_TAIL_MS = 150

interface UnifiedSourceFetchResult {
  items: RawSong[]
  ok: boolean
  error?: unknown
}

export const GDSTUDIO_METADATA_BUDGET_MS = 4000

const SOFT_DOWNGRADE_MARKERS = [
  'dance practice',
  '练习室',
  'live',
  '现场',
  '翻唱',
  'cover',
]

export class HybridMusicProvider implements MusicProvider {
  private readonly songCache = new Map<string, RawSong>()
  /** 在飞的元数据补全（同一 id 只发一次请求） */
  private readonly metadataInflight = new Map<string, Promise<RawSong | null>>()

  /** 腾讯/Meting 歌词缓存（只存非空）与在飞请求 */
  private readonly metingLyricCache = new Map<string, { lyrics: string; provider: LyricFetchProvider }>()
  private readonly metingLyricInflight = new Map<string, Promise<FetchedLyrics>>()

  /** ChKSz 跨源（QQ/酷狗）歌曲的「歌词 + 封面」补全：同一 id 只跑一轮 */
  private readonly chkszDetailInflight = new Map<string, Promise<RawSong>>()

  /**
   * 统一多源搜索的单源短期缓存与单飞表：
   * 「全部」与「歌曲」Tab 同词第 1 页共享同一批上游响应，避免切 Tab 重复消耗 ChKSz 额度。
   * 仅缓存非空成功结果；Key 变更时自动清掉 ChKSz 条目。
   */
  private readonly searchSourceCache = new Map<string, { items: RawSong[]; expiresAt: number }>()
  private readonly searchSourceInflight = new Map<string, Promise<RawSong[]>>()
  private lastChkszForSearchCache: ChkszMusicProvider | null = null
  /** `meting:kugou:*` 下载模式精确命中并成功取链的 ChKSz ID 映射（仅存成功，不写负缓存） */
  private readonly kugouChkszMatchCache = new Map<string, string>()

  /** 「按网易云歌曲 id 取歌词」的唯一入口（原站 → GD → ChKSz，带缓存/单飞） */
  private readonly neteaseLyrics: NeteaseLyricsResolver
  /** 热门歌手与官方热歌榜单客户端（QQ 主源 + 网易云双源互补） */
  private readonly hotCharts: HotChartsClient

  constructor(
    private readonly metadata: MusicProvider,
    private readonly playback: MusicProvider,
    private readonly gdStudio: GdStudioMusicClient,
    /**
     * ChKSz provider 解析器（而不是固定实例）。
     * 每次取用都按当前 key/keyPool 解析（解析器内部按 key 缓存实例），设置页修改后立即生效。
     */
    private readonly resolveChksz: ChkszResolver,
    /** 网易云公开接口客户端（分类歌单 / 分类热门单曲 / 网易歌单详情 / 搜索 / 歌词） */
    private readonly netease: NeteasePublicClient = new NeteasePublicClient(),
    /** 补元数据（网易云 `song/detail`）的等待上限，默认 `GDSTUDIO_METADATA_BUDGET_MS` */
    private readonly metadataBudgetMs: number = GDSTUDIO_METADATA_BUDGET_MS,
    /** 腾讯歌词的搜索/取详情预算（ms） */
    private readonly metingLyricBudgetMs: { search: number; fetch: number } = {
      search: METING_LYRIC_SEARCH_BUDGET_MS,
      fetch: METING_LYRIC_FETCH_BUDGET_MS,
    },
    /** ChKSz 跨源歌词/封面补全的等待上限（ms），默认 `CHKSZ_CROSS_SOURCE_DETAIL_BUDGET_MS` */
    private readonly chkszDetailBudgetMs: number = CHKSZ_CROSS_SOURCE_DETAIL_BUDGET_MS,
    /** 在线播放直链超过该时长未返回时并行拉起 B 站兜底的宽限（ms），默认 `PLAYBACK_FALLBACK_HEDGE_MS` */
    private readonly playbackHedgeMs: number = PLAYBACK_FALLBACK_HEDGE_MS,
    /** 热门歌手与热歌榜单客户端（可选，便于单测注入） */
    hotCharts?: HotChartsClient,
  ) {
    this.neteaseLyrics = new NeteaseLyricsResolver({
      netease: this.netease,
      gdStudio: this.gdStudio,
      resolveChksz: this.resolveChksz,
    })
    this.hotCharts = hotCharts ?? new HotChartsClient({ netease: this.netease })
  }

  /** 当前 key 对应的 ChKSz provider；未配置 key 时为 null */
  private get chksz(): ChkszMusicProvider | null {
    return this.resolveChksz()
  }

  // ---------- 搜索 ----------

  private invalidateChkszSearchCacheIfChanged(current: ChkszMusicProvider | null): void {
    if (current === this.lastChkszForSearchCache) return
    this.lastChkszForSearchCache = current
    for (const key of [...this.searchSourceCache.keys()]) {
      if (key.startsWith('chksz-')) this.searchSourceCache.delete(key)
    }
  }

  private cachedSourceSearch(
    cacheKey: string,
    fetcher: () => Promise<RawSong[]>,
  ): Promise<RawSong[]> {
    const now = Date.now()
    const cached = this.searchSourceCache.get(cacheKey)
    if (cached != null) {
      if (cached.expiresAt > now) {
        return Promise.resolve(cached.items.map((item) => ({ ...item })))
      }
      this.searchSourceCache.delete(cacheKey)
    }

    const inflight = this.searchSourceInflight.get(cacheKey)
    if (inflight != null) {
      return inflight.then((items) => items.map((item) => ({ ...item })))
    }

    const task = fetcher()
      .then((items) => {
        if (items.length > 0) {
          if (this.searchSourceCache.size >= UNIFIED_SEARCH_CACHE_MAX_ENTRIES) {
            const oldestKey = this.searchSourceCache.keys().next().value
            if (oldestKey != null) this.searchSourceCache.delete(oldestKey)
          }
          this.searchSourceCache.set(cacheKey, {
            items: items.map((item) => ({ ...item })),
            expiresAt: Date.now() + UNIFIED_SEARCH_CACHE_TTL_MS,
          })
        }
        return items
      })
      .finally(() => {
        if (this.searchSourceInflight.get(cacheKey) === task) {
          this.searchSourceInflight.delete(cacheKey)
        }
      })

    this.searchSourceInflight.set(cacheKey, task)
    return task
  }

  private runUnifiedSource(
    cacheKey: string,
    label: string,
    fetcher: () => Promise<RawSong[]>,
  ): Promise<UnifiedSourceFetchResult> {
    return this.cachedSourceSearch(cacheKey, fetcher).then(
      (items) => ({ items, ok: true }),
      (error: unknown) => {
        console.log(
          `[Hybrid] 聚合搜索 ${label} 失败（已静默降级）: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return { items: [], ok: false, error }
      },
    )
  }

  /**
   * 并发拉取核心快源歌曲：网易云公开 cloudsearch/pc（免鉴权、带封面与 fee）+ 阿里云 Meting（腾讯/酷狗与歌手）。
   * - 常规搜索不再并发慢速 GDStudio 或扣额度的 ChKSz；
   * - 仅第 1 页快源正式歌曲少于 UNIFIED_SEARCH_LOW_RESULTS_THRESHOLD 或 Meting 未返回歌曲且配置了 Key 时，
   *   按需触发一次 ChKSz 兜底搜索（QQ 独家 + 网易云缺失补充），平时 0 消耗 ChKSz 额度；
   * - 单源失败静默降级，仅当所有活跃源全部失败时才向外报错。
   */
  private async fetchUnifiedSongSources(
    query: string,
    safePage: number,
    options?: { hasFallbackSongs?: () => boolean },
  ): Promise<{
    chkszNetease: RawSong[]
    chkszQq: RawSong[]
    neteaseCloud: RawSong[]
    gdStudio: RawSong[]
    metadata: RawSong[]
    anySucceeded: boolean
    firstError: unknown
  }> {
    const q = query.trim()
    if (q === '') {
      return {
        chkszNetease: [],
        chkszQq: [],
        neteaseCloud: [],
        gdStudio: [],
        metadata: [],
        anySucceeded: true,
        firstError: null,
      }
    }

    const chksz = this.chksz
    this.invalidateChkszSearchCacheIfChanged(chksz)

    const useNeteaseCloud = typeof this.netease.searchCloudSongs === 'function'
    const neteaseCloudPromise = useNeteaseCloud
      ? this.runUnifiedSource(
          `netease-cloud:${q}:${safePage}`,
          '网易云公开源',
          () => this.netease.searchCloudSongs(q, safePage, 20),
        )
      : null
    const gdStudioPromise = !useNeteaseCloud
      ? this.runUnifiedSource(
          `gdstudio:${q}:${safePage}`,
          'GDStudio',
          () => this.gdStudio.searchSongs(q, safePage),
        )
      : null
    const metadataPromise = safePage === 1
      ? this.runUnifiedSource(
          `metadata:${q}:1`,
          'Metadata',
          () => this.metadata.searchSongs(q, 1),
        )
      : null

    const [neteaseCloudSlot, gdStudioSlot, metadataSlot] = await collectWithGrace(
      [neteaseCloudPromise, gdStudioPromise, metadataPromise],
      (res) => res.items.some(isSongResult),
      {
        softMs: UNIFIED_SEARCH_SOFT_WAIT_MS,
        graceMs: UNIFIED_SEARCH_CORE_PAIR_GRACE_MS,
        extendedMs: UNIFIED_SEARCH_EXTENDED_WAIT_MS,
        canSkipExtended: options?.hasFallbackSongs,
      },
    )

    const neteaseCloudRes = neteaseCloudSlot ?? { items: [], ok: false }
    const gdStudioRes = gdStudioSlot ?? { items: [], ok: false }
    const metadataRes = metadataSlot ?? { items: [], ok: false }

    const neteaseCloudMapped = neteaseCloudRes.items.map(withSourceLabel)
    const metadataMapped = metadataRes.items.map((item) =>
      isSongResult(item) ? withBilibiliPlaybackSource(item) : item,
    )
    const gdStudioMapped = gdStudioRes.items.map(withSourceLabel)
    if (gdStudioMapped.length > 0) {
      void this.fillMissingCovers(gdStudioMapped)
        .then((filled) => {
          if (filled.length > 0) this.rememberSongs(filled)
        })
        .catch(() => {})
    }

    // 第 1 页快源正式歌曲极少（<5 首）或阿里云 Meting 未返回歌曲且已配 Key 时，
    // 按需触发 ChKSz 兜底补全腾讯独家曲库；平时双快源均正常时 0 消耗 ChKSz 额度。
    const neteaseSongCount =
      neteaseCloudMapped.filter(isSongResult).length +
      gdStudioMapped.filter(isSongResult).length
    const metingSongCount = metadataMapped.filter(isSongResult).length
    const quickSongCount = neteaseSongCount + metingSongCount

    let chkszNeteaseRes: UnifiedSourceFetchResult = { items: [], ok: false }
    let chkszQqRes: UnifiedSourceFetchResult = { items: [], ok: false }
    let attemptedChkszNetease = false
    let attemptedChkszQq = false

    if (
      safePage === 1 &&
      chksz != null &&
      (quickSongCount < UNIFIED_SEARCH_LOW_RESULTS_THRESHOLD || metingSongCount === 0)
    ) {
      const needNeteaseBackup = neteaseSongCount === 0
      attemptedChkszQq = true
      attemptedChkszNetease = needNeteaseBackup
      const chkszQqPromise = this.runUnifiedSource(
        `chksz-qq:${q}:1`,
        'ChKSz QQ音乐(兜底)',
        () => chksz.searchQQSongs(q, 1),
      )
      const chkszNeteasePromise = needNeteaseBackup
        ? this.runUnifiedSource(
            `chksz-163:${q}:1`,
            'ChKSz 网易云(兜底)',
            () => chksz.searchSongs(q, 1),
          )
        : null
      const [c163Slot, cQqSlot] = await collectWithGrace(
        [chkszNeteasePromise, chkszQqPromise],
        (res) => res.items.some(isSongResult),
        {
          softMs: UNIFIED_SEARCH_CHKSZ_FALLBACK_BUDGET_MS,
          graceMs: UNIFIED_SEARCH_CHKSZ_FALLBACK_GRACE_MS,
          extendedMs: 0,
        },
      )
      if (c163Slot != null) chkszNeteaseRes = c163Slot
      if (cQqSlot != null) chkszQqRes = cQqSlot
    }

    const attempted = [
      ...(neteaseCloudPromise != null ? [neteaseCloudRes] : []),
      ...(gdStudioPromise != null ? [gdStudioRes] : []),
      ...(metadataPromise != null ? [metadataRes] : []),
      ...(attemptedChkszNetease ? [chkszNeteaseRes] : []),
      ...(attemptedChkszQq ? [chkszQqRes] : []),
    ]
    const anySucceeded = attempted.some((res) => res.ok)
    const firstError = attempted.find((res) => !res.ok && res.error != null)?.error ?? null

    return {
      chkszNetease: chkszNeteaseRes.items,
      chkszQq: chkszQqRes.items,
      neteaseCloud: neteaseCloudMapped,
      gdStudio: gdStudioMapped,
      metadata: metadataMapped,
      anySucceeded,
      firstError,
    }
  }

  async searchSongs(query: string, page = 1): Promise<RawSong[]> {
    const safePage = page < 1 ? 1 : page
    const q = query.trim()
    if (q === '') return []

    // 与主歌曲源并行起跑，但主歌曲源返回后不再硬等 1500ms 慢歌单源，防止 B 站慢响应拖死「全部」首屏
    let fallbackHasSongs = false
    const playbackPromise = this.runUnifiedSource(
      `playback:${q}:${safePage}`,
      'B站',
      () => this.searchPlayback(q, safePage),
    ).then((res) => {
      if (res.items.some(isSongResult)) fallbackHasSongs = true
      return res
    })
    const extraPlaylistPromise: Promise<RawSong[]> | null =
      safePage === 1 && !looksLikePlaylistQuery(q)
        ? this.cachedSourceSearch(
            `playback-pl:${q}:1`,
            () => this.searchPlayback(`${q} 歌单`, 1),
          ).catch(() => [] as RawSong[])
        : null
    const neteasePlaylistFallbackPromise: Promise<RawSong[]> | null =
      safePage === 1 && typeof this.netease.searchPlaylists === 'function'
        ? this.cachedSourceSearch(
            `netease-pl:${q}:1`,
            () => this.netease.searchPlaylists(q, 1),
          ).catch(() => [] as RawSong[])
        : null
    const neteaseArtistCoversPromise: Promise<RawSong[]> | null =
      safePage === 1 && typeof this.netease.searchCloudArtists === 'function'
        ? this.cachedSourceSearch(
            `netease-artists:${q}:1`,
            () => this.netease.searchCloudArtists(q, 10),
          ).catch(() => [] as RawSong[])
        : null

    const sources = await this.fetchUnifiedSongSources(q, safePage, {
      hasFallbackSongs: () => fallbackHasSongs,
    })
    const hasOfficialSongs =
      sources.chkszNetease.length > 0 ||
      sources.chkszQq.length > 0 ||
      sources.neteaseCloud.length > 0 ||
      sources.gdStudio.length > 0 ||
      sources.metadata.some(isSongResult)

    let playbackSettled: UnifiedSourceFetchResult | null
    let extraPlaylistRaw: RawSong[] | null
    let neteaseFallbackRaw: RawSong[] | null

    const hasPlaylistEntry = (items: readonly RawSong[]): boolean =>
      items.some((item) => item['resultType']?.toString() === 'playlist')

    if (hasOfficialSongs) {
      // 主歌曲源已就绪：若歌单源已在并行阶段返回则 0ms 直接取走，否则最多再给 250ms 收尾
      const [pbSlot, extraSlot, neteaseSlot] = await collectWithGrace<
        UnifiedSourceFetchResult | RawSong[]
      >(
        [playbackPromise, extraPlaylistPromise, neteasePlaylistFallbackPromise],
        (value) =>
          Array.isArray(value) ? hasPlaylistEntry(value) : hasPlaylistEntry(value.items),
        {
          softMs: UNIFIED_PLAYLIST_TAIL_WAIT_MS,
          graceMs: UNIFIED_PLAYLIST_HIT_GRACE_MS,
          extendedMs: 0,
        },
      )
      playbackSettled = (pbSlot as UnifiedSourceFetchResult | null) ?? null
      extraPlaylistRaw = (extraSlot as RawSong[] | null) ?? null
      neteaseFallbackRaw = (neteaseSlot as RawSong[] | null) ?? null
    } else {
      // 正式源全空时依赖 B 站兜底单曲：先等 playback，再给附加歌单极短收尾窗
      playbackSettled = await settleWithin(playbackPromise, UNIFIED_PLAYLIST_EXTRA_WAIT_MS)
      const [extraSlot, neteaseSlot] = await collectWithGrace(
        [extraPlaylistPromise, neteasePlaylistFallbackPromise],
        (items) => hasPlaylistEntry(items),
        {
          softMs: UNIFIED_FALLBACK_PLAYLIST_TAIL_MS,
          graceMs: UNIFIED_PLAYLIST_HIT_GRACE_MS,
          extendedMs: 0,
        },
      )
      extraPlaylistRaw = extraSlot
      neteaseFallbackRaw = neteaseSlot
    }

    const playbackRes = playbackSettled ?? { items: [] as RawSong[], ok: false }

    let extraPlaylists = (extraPlaylistRaw ?? []).filter(
      (item) => item['resultType']?.toString() === 'playlist',
    )
    const hasAnyPlaylist =
      extraPlaylists.length > 0 ||
      playbackRes.items.some((item) => item['resultType']?.toString() === 'playlist') ||
      sources.metadata.some((item) => item['resultType']?.toString() === 'playlist')

    if (safePage === 1 && !hasAnyPlaylist && neteaseFallbackRaw != null && neteaseFallbackRaw.length > 0) {
      extraPlaylists = neteaseFallbackRaw.map(withSourceLabel)
    }

    const hasMissingArtistCover = sources.metadata.some(
      (item) =>
        item['resultType']?.toString() === 'artist' &&
        (item['coverUrl']?.toString().trim() ?? '') === '',
    )
    const artistCovers =
      hasMissingArtistCover && neteaseArtistCoversPromise != null
        ? ((await settleWithin(neteaseArtistCoversPromise, 400)) ?? [])
        : []

    const merged = mergeUnifiedAllResults(q, {
      chkszNetease: sources.chkszNetease,
      chkszQq: sources.chkszQq,
      neteaseCloud: sources.neteaseCloud,
      gdStudio: sources.gdStudio,
      metadata: sources.metadata,
      playback: playbackRes.items,
      extraPlaylists,
      artistCovers,
    })

    const songsToCache = merged.filter(isSongResult)
    if (songsToCache.length > 0) this.cacheSongs(songsToCache)

    if (merged.length === 0 && !sources.anySucceeded && !playbackRes.ok && sources.firstError != null) {
      throw sources.firstError
    }
    return merged
  }

  /** 单曲 tab：聚合快源（网易云 cloudsearch + Meting + 按需 ChKSz），正式源全空时回落 B 站单曲 */
  async searchMetadataSongs(query: string, page = 1): Promise<RawSong[]> {
    const safePage = page < 1 ? 1 : page
    const q = query.trim()
    if (q === '') return []

    const sources = await this.fetchUnifiedSongSources(q, safePage)
    let songs = mergeUnifiedSearchSongs(q, {
      chkszNetease: sources.chkszNetease,
      chkszQq: sources.chkszQq,
      neteaseCloud: sources.neteaseCloud,
      gdStudio: sources.gdStudio,
      metadata: sources.metadata,
    })

    // 与「全部」Tab 保持一致：正式曲库均无歌曲时，兜底回落 B 站播放源并复用短期缓存
    let playbackFallbackOk = false
    if (songs.length === 0) {
      const playbackFallback = await settleWithin(
        this.runUnifiedSource(
          `playback:${q}:${safePage}`,
          'B站',
          () => this.searchPlayback(q, safePage),
        ),
        UNIFIED_PLAYLIST_EXTRA_WAIT_MS,
      )
      if (playbackFallback != null) {
        playbackFallbackOk = playbackFallback.ok
        songs = mergeUnifiedSearchSongs(q, { playback: playbackFallback.items })
      }
    }

    if (songs.length > 0) this.cacheSongs(songs)

    if (songs.length === 0 && !sources.anySucceeded && !playbackFallbackOk && sources.firstError != null) {
      throw sources.firstError
    }
    return songs
  }

  /**
   * 「B站歌单」范围。
   *
   * ⚠️ 有意偏离 Dart：Flutter 的 searchBilibiliPlaylists 只保留 playlist，这里按用户要求
   * 把主查询返回的 **B站歌曲与歌单都收进来**（选「B站歌单」时也要能搜到歌）。
   * 追加的「<query> 歌单」扩展查询仍然只收歌单，避免标题含「歌单」的歌曲混入；
   * 若仍无任何歌单，则用网易云公开歌单搜索兜底。
   */
  async searchBilibiliPlaylists(query: string, page = 1): Promise<RawSong[]> {
    const safePage = page < 1 ? 1 : page
    const results: RawSong[] = []
    const seenIds = new Set<string>()

    const add = (item: RawSong) => {
      const id = item['id']?.toString() ?? ''
      if (id === '' || seenIds.has(id)) return
      seenIds.add(id)
      results.push(withSourceLabel(item))
    }

    /** 主查询：歌曲与歌单都收（有意偏离 Dart，见上方 doc 注释） */
    const addSongsAndPlaylists = (items: RawSong[]) => {
      for (const item of items) add(item)
    }

    /** 追加的「<query> 歌单」扩展：只补歌单，避免标题含「歌单」的歌曲混入 */
    const addPlaylists = (items: RawSong[]) => {
      for (const item of items) {
        if (item['resultType']?.toString() !== 'playlist') continue
        add(item)
      }
    }

    try {
      addSongsAndPlaylists(
        await this.cachedSourceSearch(
          `playback:${query.trim()}:${safePage}`,
          () => this.searchPlayback(query, safePage),
        ),
      )
    } catch {
      /* ignore */
    }

    // 仅第一页扩展 "歌单" 后缀，避免重复集合
    if (safePage === 1 && (!looksLikePlaylistQuery(query) || results.length === 0)) {
      try {
        addPlaylists(
          await this.cachedSourceSearch(
            `playback-pl:${query.trim()}:1`,
            () => this.searchPlayback(`${query} 歌单`, 1),
          ),
        )
      } catch {
        /* ignore */
      }
    }

    // 网易云公开歌单兜底（B 站无歌单结果时）
    if (results.filter((item) => item['resultType']?.toString() === 'playlist').length === 0) {
      try {
        const neteasePlaylists = await this.cachedSourceSearch(
          `netease-pl:${query.trim()}:${safePage}`,
          () => this.netease.searchPlaylists(query, safePage),
        )
        for (const item of neteasePlaylists) add(item)
      } catch {
        /* ignore */
      }
    }

    return results
  }

  async searchChkszSongs(query: string, page = 1): Promise<RawSong[]> {
    if (this.chksz == null) {
      throw new ChkszApiKeyMissingError('ChKSz 未启用')
    }
    const results = await this.chksz.searchSongs(query, page)
    this.cacheSongs(results)
    return results
  }

  async searchChkszQqSongs(query: string, page = 1): Promise<RawSong[]> {
    if (this.chksz == null) throw new ChkszApiKeyMissingError('ChKSz 未启用')
    const results = await this.chksz.searchQQSongs(query, page)
    this.cacheSongs(results)
    return results
  }

  async searchChkszKugouSongs(query: string, page = 1): Promise<RawSong[]> {
    if (this.chksz == null) throw new ChkszApiKeyMissingError('ChKSz 未启用')
    const results = await this.chksz.searchKugouSongs(query, page)
    this.cacheSongs(results)
    return results
  }

  private async searchPlayback(query: string, page = 1): Promise<RawSong[]> {
    const songs = await this.playback.searchSongs(query, page)
    return songs.map((song) => ({
      ...song,
      sourceLabel: hasUsefulText(song['sourceLabel']) ? song['sourceLabel'] : 'B站',
    }))
  }

  // ---------- 推荐/热门 ----------

  async getRecommendedSongs(page = 1): Promise<RawSong[]> {
    const metadataFuture = this.metadata.getRecommendedSongs(page).catch(() => [] as RawSong[])
    const playbackFuture = this.playback.getRecommendedSongs(page).catch(() => [] as RawSong[])

    const metadataEarly = await raceWithTimeout(metadataFuture, 180)
    if (metadataEarly.length > 0) {
      const mapped = metadataEarly.map(withBilibiliPlaybackSource)
      this.cacheSongs(mapped)
      return mapped
    }

    const playbackSongs = await playbackFuture
    if (playbackSongs.length > 0) return playbackSongs.map(withSourceLabel)

    const metadataSongs = await metadataFuture
    const mapped = metadataSongs.map(withBilibiliPlaybackSource)
    this.cacheSongs(mapped)
    return mapped
  }

  /**
   * 分类热门歌单（网易云公开接口）—— 搜索页「热门分类」与分类详情页使用。
   * 失败/空由调用方决定展示（页面层有重试按钮）。
   */
  getCategoryPlaylists(
    cat: string,
    opts?: CategoryPlaylistOptions,
  ): Promise<RawSong[]> {
    return this.netease.getCategoryPlaylists(cat, opts)
  }

  /** 分类热门单曲：取该分类第 page 批热门歌单的曲目交错去重（约 30 首） */
  async getCategorySongs(
    cat: string,
    page = 1,
    opts?: CategorySongOptions,
  ): Promise<RawSong[]> {
    const songs = await this.netease.getCategorySongs(cat, page, opts)
    this.cacheSongs(songs)
    return songs
  }

  /**
   * 按用户口味偏好的个性化推荐：对每个已选分类取同一页的「分类热门单曲」，
   * 按分类轮询交错、去重后取 30 首；多口味（≥3 个）自动收紧每分类抓取量；
   * 全部为空/失败时回退默认推荐 feed。
   */
  async getPersonalizedSongs(genreKeys: string[], page = 1): Promise<RawSong[]> {
    const cats = neteaseCatsForGenreKeys(genreKeys)
    if (cats.length > 0) {
      const categoryOpts =
        cats.length >= PERSONALIZED_MULTI_GENRE_THRESHOLD
          ? PERSONALIZED_MULTI_GENRE_OPTIONS
          : undefined
      const lists = await Promise.all(
        cats.map((cat) =>
          this.netease.getCategorySongs(cat, page, categoryOpts).catch(() => [] as RawSong[]),
        ),
      )
      const merged = interleaveSongs(lists, PERSONALIZED_SONGS_TARGET)
      if (merged.length > 0) {
        this.cacheSongs(merged)
        return merged
      }
      console.log('[Hybrid] 个性化推荐为空，回退默认推荐 feed')
    }
    return this.getRecommendedSongs(page)
  }

  async getHotPlaylists(opts?: { limit?: number; offset?: number }): Promise<RawSong[]> {
    const metadataFuture = this.metadata.getHotPlaylists(opts).catch(() => [] as RawSong[])
    const playbackFuture = this.playback.getHotPlaylists(opts).catch(() => [] as RawSong[])

    const metadataFirst = await raceWithTimeout(metadataFuture, 180)
    if (metadataFirst.length > 0) return metadataFirst.map(withSourceLabel)

    const playbackPlaylists = await playbackFuture
    if (playbackPlaylists.length > 0) return playbackPlaylists.map(withSourceLabel)

    const metadataPlaylists = await metadataFuture
    return metadataPlaylists.map(withSourceLabel)
  }

  /** 热门歌手分页（QQ 主源支持三维筛选 + 网易云歌手榜自动回退） */
  getHotArtists(opts?: HotArtistsQueryOptions): Promise<HotArtistsPage> {
    return this.hotCharts.getHotArtists(opts)
  }

  /** 官方热门歌曲榜单（QQ + 网易云双源去重聚合） */
  async getHotChartSongs(
    key: HotChartKey = 'hot',
    opts?: HotChartQueryOptions,
  ): Promise<HotChartResult> {
    const result = await this.hotCharts.getHotChartSongs(key, opts)
    if (result.songs.length > 0) this.cacheSongs(result.songs)
    return result
  }

  /** 网易云官方精品歌单分页（游标 before 翻页） */
  getHighQualityPlaylists(opts?: HighQualityPlaylistOptions): Promise<HighQualityPlaylistsPage> {
    return this.netease.getHighQualityPlaylists(opts)
  }

  /** 双源新歌速递（QQ + 网易云按地区并行聚合去重） */
  async getNewSongs(
    area: NewSongArea = 'all',
    opts?: { limit?: number; fresh?: boolean },
  ): Promise<NewSongsResult> {
    const result = await this.hotCharts.getNewSongs(area, opts)
    if (result.songs.length > 0) this.cacheSongs(result.songs)
    return result
  }

  /** 扩展官方/全球榜单列表（排除 4 个核心主榜） */
  getExtraToplists(opts?: { fresh?: boolean }): Promise<ExtraToplistEntry[]> {
    return this.hotCharts.getExtraToplists(opts)
  }

  /** 实时搜索热词（QQ 音乐移动端热搜，已过滤广告跳转项） */
  getSearchHotkeys(limit = 16, opts?: { fresh?: boolean }): Promise<SearchHotkey[]> {
    return this.hotCharts.getSearchHotkeys(limit, opts)
  }

  // ---------- 歌单/详情 ----------

  async getPlaylist(id: string, limit?: number): Promise<RawSong> {
    // 热门歌手合集（`qq-artist:<mid>` / `netease-artist:<id>`）
    if (isHotArtistCollectionId(id)) {
      const playlist = dedupePlaylistSongs(await this.hotCharts.getArtistPlaylist(id, limit))
      this.cachePlaylistSongs(playlist)
      return playlist
    }
    // 4 大官方双源聚合榜（`hot-chart:<key>`）
    if (isHotChartPlaylistId(id)) {
      const playlist = dedupePlaylistSongs(await this.hotCharts.getHotChartPlaylist(id, limit))
      this.cachePlaylistSongs(playlist)
      return playlist
    }
    // QQ 官方榜单合集（`qq-toplist:<topId>`）
    if (isQqToplistId(id)) {
      const playlist = dedupePlaylistSongs(await this.hotCharts.getToplistPlaylist(id, limit))
      this.cachePlaylistSongs(playlist)
      return playlist
    }
    // 网易云公开歌单（分类浏览/首页进入）：id 形如 `netease-playlist:<id>`
    if (NeteasePublicClient.isNeteasePlaylistId(id)) {
      const playlist = dedupePlaylistSongs(await this.netease.getPlaylist(id, limit))
      this.cachePlaylistSongs(playlist)
      return playlist
    }
    if (ChkszMusicClient.isChkszPlaylistId(id)) {
      if (this.chksz == null) throw new ChkszApiKeyMissingError('ChKSz 未启用')
      const playlist = dedupePlaylistSongs(await this.chksz.getPlaylist(id, limit))
      this.cachePlaylistSongs(playlist)
      return playlist
    }
    const playlist = dedupePlaylistSongs(
      isMetingCollectionId(id)
        ? await this.metadata.getPlaylist(id, limit)
        : await this.playback.getPlaylist(id, limit),
    )
    this.cachePlaylistSongs(playlist)
    return playlist
  }

  getPlaylistSummary(playlist: RawSong): Promise<PlaylistSummary> {
    if (isPlaylistSummaryProvider(this.playback)) {
      return this.playback.getPlaylistSummary(playlist)
    }
    return Promise.resolve({ available: false, songCount: 0, durationSeconds: 0 })
  }

  async resolvePlaybackId(song: RawSong): Promise<string> {
    const id = song['id']?.toString().trim() ?? ''
    const playbackId = song['playbackId']?.toString().trim() ?? ''
    if (playbackId.startsWith('bilibili:')) {
      return canonicalBilibiliPlaybackId(playbackId)
    }
    if (!isMetingId(id)) return canonicalBilibiliPlaybackId(id)

    const cached = this.songCache.get(id)
    const metadataSong = cached == null ? song : { ...cached, ...song }
    return this.resolveBilibiliPlaybackId(metadataSong)
  }

  async getSongDetail(id: string): Promise<RawSong> {
    if (ChkszMusicClient.isChkszId(id)) {
      if (isChkszCrossSourceSongId(id)) return this.ensureChkszCrossSourceDetail(id)
      return (await this.chksz?.getSongDetail(id)) ?? { id }
    }
    if (!isMetingId(id)) return this.playback.getSongDetail(id)
    const detail = await this.metadata.getSongDetail(id)
    return this.mergeCachedDetail(id, detail)
  }

  // ---------- 取链 ----------

  async getPlayUrl(id: string): Promise<PlaybackUrl> {
    return this.resolveTrackUrl(id, {
      mode: 'play',
      errorPrefix: '无法获取播放地址',
      chkszBudgetMs: 19000,
      resolveGdStudio: (songId) => this.gdStudio.getPlayUrl(songId),
      resolveChkszUrl: (provider, songId) => provider.getPlayUrl(songId),
      resolvePlayback: (playbackId) => this.playback.getPlayUrl(playbackId),
    })
  }

  /**
   * 下载专用按最高音质降级取链（与 getPlayUrl 共用同一份源路由、回退与超时预算规则）。
   */
  async getDownloadUrl(id: string, quality: DownloadQuality): Promise<PlaybackUrl> {
    return this.resolveTrackUrl(id, {
      mode: 'download',
      quality,
      errorPrefix: '无法获取下载地址',
      chkszBudgetMs: 25000,
      resolveGdStudio: (songId) => this.gdStudio.getDownloadUrl(songId, quality),
      resolveChkszUrl: (provider, songId) => provider.getDownloadUrl(songId, quality),
      resolvePlayback: (playbackId) =>
        this.playback.getDownloadUrl?.(playbackId, quality) ??
        this.playback.getPlayUrl(playbackId),
    })
  }

  private async runDirectWithPlayHedge(
    mode: 'play' | 'download',
    directTask: () => Promise<PlaybackUrl | null>,
    fallbackTask: () => Promise<PlaybackUrl>,
  ): Promise<PlaybackUrl> {
    if (mode !== 'play' || this.playbackHedgeMs <= 0) {
      const direct = await directTask()
      if (direct != null && direct.url.trim() !== '') return direct
      return fallbackTask()
    }

    return new Promise<PlaybackUrl>((resolve, reject) => {
      let settled = false
      let directDone = false
      let fallbackStarted = false
      let fallbackDone = false
      let directError: unknown = null
      let fallbackError: unknown = null
      let timer: ReturnType<typeof setTimeout> | null = null

      const clearTimer = (): void => {
        if (timer != null) {
          clearTimeout(timer)
          timer = null
        }
      }

      const finishResolve = (value: PlaybackUrl): void => {
        if (settled) return
        settled = true
        clearTimer()
        resolve(value)
      }

      const finishRejectIfAllDone = (): void => {
        if (settled) return
        if (directDone && fallbackDone) {
          settled = true
          clearTimer()
          reject(fallbackError ?? directError ?? new Error('未获取到有效音频地址'))
        }
      }

      const startFallback = (): void => {
        if (settled || fallbackStarted) return
        fallbackStarted = true
        clearTimer()
        void fallbackTask().then(
          (res) => {
            fallbackDone = true
            if (res.url.trim() !== '') {
              finishResolve(res)
              return
            }
            fallbackError = new Error('备用源未返回有效地址')
            finishRejectIfAllDone()
          },
          (err: unknown) => {
            fallbackDone = true
            fallbackError = err
            finishRejectIfAllDone()
          },
        )
      }

      timer = setTimeout(startFallback, this.playbackHedgeMs)

      void directTask().then(
        (res) => {
          directDone = true
          if (res != null && res.url.trim() !== '') {
            finishResolve(res)
            return
          }
          if (!fallbackStarted) startFallback()
          else finishRejectIfAllDone()
        },
        (err: unknown) => {
          directDone = true
          directError = err
          if (err instanceof ChkszApiKeyMissingError) {
            settled = true
            clearTimer()
            reject(err)
            return
          }
          if (!fallbackStarted) startFallback()
          else finishRejectIfAllDone()
        },
      )
    })
  }

  private async tryChkszDirectUrl(
    originalId: string,
    chkszSongId: string,
    chksz: ChkszMusicProvider,
    opts: {
      verb: string
      resolveChkszUrl: (provider: ChkszMusicProvider, songId: string) => Promise<PlaybackUrl>
      onError?: (error: unknown) => void
    },
  ): Promise<PlaybackUrl | null> {
    try {
      const direct = await opts.resolveChkszUrl(chksz, chkszSongId)
      if (direct.url.trim() === '') return null
      console.log(`[Hybrid] ChKSz 直链${opts.verb}: ${originalId} (${chkszSongId})`)
      if (direct.lyrics.trim() !== '' || direct.coverUrl.trim() !== '') {
        this.rememberSongs([{
          id: originalId,
          ...(direct.lyrics.trim() !== '' ? { lyrics: direct.lyrics } : {}),
          ...(direct.coverUrl.trim() !== '' ? { coverUrl: direct.coverUrl } : {}),
        }])
      }
      const cached = this.songCache.get(originalId)
      return playbackUrl(direct.url, {
        headers: direct.headers,
        lyrics: direct.lyrics.trim() !== ''
          ? direct.lyrics
          : usableLyricText(cached?.['lyrics']),
        // 仅原生 chksz:* 曲目返回 ChKSz resolvedId；对 meting:tencent:* / gdstudio:netease:* / meting:kugou:*
        // 留空，避免播放层把 chksz:* 写进 song.extra.playbackId 毒死后续 B 站回退。
        resolvedId: ChkszMusicClient.isChkszId(originalId) ? direct.resolvedId || originalId : '',
        coverUrl: direct.coverUrl.trim() !== ''
          ? direct.coverUrl
          : httpsUrlOf(cached?.['coverUrl']),
        fallbackUrls: direct.fallbackUrls,
      })
    } catch (e) {
      opts.onError?.(e)
      if (e instanceof ChkszApiKeyMissingError) throw e
      // 播放/下载取链时，401/402/403/429/503/5xx 与网络波动统一静默降级至备用链，
      // 避免中断听歌（Key 失效/额度状态由设置页「测试连接」独立诊断上报）。
      console.log(`[Hybrid] ChKSz ${opts.verb}取链降级 (${originalId}): ${e}`)
      return null
    }
  }

  private rememberKugouChkszMatch(metingId: string, chkszId: string): void {
    if (this.kugouChkszMatchCache.has(metingId)) {
      this.kugouChkszMatchCache.delete(metingId)
    } else if (this.kugouChkszMatchCache.size >= KUGOU_CHKSZ_MATCH_CACHE_LIMIT) {
      const oldest = this.kugouChkszMatchCache.keys().next().value
      if (oldest !== undefined) this.kugouChkszMatchCache.delete(oldest)
    }
    this.kugouChkszMatchCache.set(metingId, chkszId)
  }

  /**
   * `meting:kugou:*` 下载专用 ChKSz 精确匹配（酷狗 → QQ，失败静默返回 null 交由 B 站兜底）。
   *
   * 仅在下载模式且配置了 ChKSz Key 时调用：
   * - 按「歌名 + 歌手」依次检索 ChKSz 酷狗与 QQ，通过 `pickExactChkszDownloadMatch` 严格防翻唱/错歌；
   * - 命中并成功取到直链后缓存 `meting:kugou:* → chksz:*` 映射，避免重复下载反复消耗搜索额度；
   * - 全程严格受 `deadline` 约束（含 `tryDirect` 本身），区分整池错误 / 瞬时错误 / 确定性失效，
   *   避免瞬时抖动误清已验证映射，并透传 `prefetchedDetail` 给 B 站兜底复用（不重复拉详情）。
   */
  private async tryChkszDownloadForMetingKugou(
    id: string,
    chksz: ChkszMusicProvider,
    deadline: number,
    opts: {
      verb: string
      resolveChkszUrl: (provider: ChkszMusicProvider, songId: string) => Promise<PlaybackUrl>
    },
  ): Promise<{ url: PlaybackUrl | null; prefetchedDetail?: RawSong }> {
    let poolUnavailable = false
    let prefetchedDetail: RawSong | undefined

    const tryDirect = async (
      chkszSongId: string,
    ): Promise<{ url: PlaybackUrl | null; transient: boolean }> => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { url: null, transient: true }

      let lastError: unknown = null
      try {
        const direct = await withTimeout(
          this.tryChkszDirectUrl(id, chkszSongId, chksz, {
            verb: opts.verb,
            resolveChkszUrl: opts.resolveChkszUrl,
            onError: (err) => {
              lastError = err
              if (isChkszPoolStopError(err)) poolUnavailable = true
            },
          }),
          remaining,
        )
        return {
          url: direct,
          // 空直链且无明确确定性 API 错误时按瞬态处理，避免误删已验证的酷狗→ChKSz 映射
          transient: direct == null && (lastError == null || isTransientChkszError(lastError)),
        }
      } catch (e) {
        if (isChkszPoolStopError(e)) poolUnavailable = true
        return {
          url: null,
          transient: isTransientChkszError(e) || isTimeoutError(e),
        }
      }
    }

    // 1) 进程内已验证的映射直出：仅在确定性失效时清除缓存，瞬时网络/5xx/超时保留映射并直接降级
    const cachedChkszId = this.kugouChkszMatchCache.get(id)
    if (cachedChkszId != null && cachedChkszId !== '') {
      const cachedAttempt = await tryDirect(cachedChkszId)
      if (cachedAttempt.url != null) return { url: cachedAttempt.url }
      if (poolUnavailable || cachedAttempt.transient) return { url: null }
      this.kugouChkszMatchCache.delete(id)
    }

    // 2) 补齐歌名与歌手（冷启动仅传裸 id 时向 Meting 拉一次详情并写回缓存，供回退复用）
    let target: RawSong | undefined = this.songCache.get(id)
    if (!hasUsableKugouMatchMeta(target)) {
      const detailRemaining = deadline - Date.now()
      if (detailRemaining <= 0) return { url: null }
      try {
        const detail = await withTimeout(
          this.metadata.getSongDetail(id),
          Math.min(CHKSZ_KUGOU_DOWNLOAD_SEARCH_TIMEOUT_MS, detailRemaining),
        )
        target = this.mergeCachedDetail(id, detail)
        prefetchedDetail = target
        this.rememberSongs([{ ...target, id }])
      } catch (e) {
        console.log(`[Hybrid] meting:kugou 补全元数据失败 (${id}): ${e}`)
        return { url: null }
      }
    }

    if (target == null || !hasUsableKugouMatchMeta(target)) {
      return { url: null, prefetchedDetail }
    }
    const rawTitle = target['title']?.toString().trim() ?? ''
    const rawArtist = target['artist']?.toString().trim() ?? ''
    const query = `${rawTitle} ${rawArtist}`.replace(/\s+/g, ' ').trim()
    if (query === '') return { url: null, prefetchedDetail }

    // 3) 先 ChKSz 酷狗，未命中/取链失败再 ChKSz QQ；任意一步遇整池鉴权/额度错误立刻短路
    const searchSteps: Array<{
      label: string
      search: (q: string) => Promise<RawSong[]>
    }> = [
      { label: '酷狗', search: (q) => chksz.searchKugouSongs(q, 1) },
      { label: 'QQ', search: (q) => chksz.searchQQSongs(q, 1) },
    ]

    for (const step of searchSteps) {
      if (poolUnavailable) return { url: null, prefetchedDetail }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return { url: null, prefetchedDetail }

      let candidates: RawSong[]
      try {
        candidates = await withTimeout(
          step.search(query),
          Math.min(CHKSZ_KUGOU_DOWNLOAD_SEARCH_TIMEOUT_MS, remaining),
        )
      } catch (e) {
        if (isChkszPoolStopError(e)) poolUnavailable = true
        console.log(`[Hybrid] ChKSz ${step.label}下载匹配搜索降级 (${id}): ${e}`)
        if (poolUnavailable) return { url: null, prefetchedDetail }
        continue
      }

      const matched = pickExactChkszDownloadMatch(target, candidates)
      if (matched == null) continue

      const matchedId = matched['id']?.toString().trim() ?? ''
      if (matchedId === '') continue

      const attempt = await tryDirect(matchedId)
      if (attempt.url != null) {
        this.rememberKugouChkszMatch(id, matchedId)
        return { url: attempt.url, prefetchedDetail }
      }
    }

    return { url: null, prefetchedDetail }
  }

  /**
   * 跨目录下载的免费网易云精确匹配桥（用于 `meting:kugou:*` / `meting:tencent:*` 在 ChKSz QQ/酷狗未命中或无 Key 时）：
   * 先走免费网易云公开搜索精确匹配到 `neteaseId`，再按「无损/VIP 优先 ChKSz 网易云 → GDStudio 无损/320K → ChKSz 网易云兜底」取高音质，
   * 避免一上来就退回 B 站 M4A。
   */
  private async tryNeteaseDownloadBridge(
    id: string,
    deadline: number,
    opts: {
      verb: string
      quality?: DownloadQuality
      resolveGdStudio: (songId: string) => Promise<PlaybackUrl>
      resolveChkszUrl: (provider: ChkszMusicProvider, songId: string) => Promise<PlaybackUrl>
    },
    prefetchedDetail?: RawSong,
  ): Promise<{ url: PlaybackUrl | null; prefetchedDetail?: RawSong }> {
    let target: RawSong | undefined = prefetchedDetail ?? this.songCache.get(id)
    let resolvedDetail = prefetchedDetail
    if (prefetchedDetail == null && !hasUsableKugouMatchMeta(target) && isMetingId(id)) {
      const detailRemaining = deadline - Date.now()
      if (detailRemaining <= 0) return { url: null, prefetchedDetail: resolvedDetail }
      try {
        const detail = await withTimeout(
          this.metadata.getSongDetail(id),
          Math.min(CHKSZ_KUGOU_DOWNLOAD_SEARCH_TIMEOUT_MS, detailRemaining),
        )
        target = this.mergeCachedDetail(id, detail)
        resolvedDetail = target
        this.rememberSongs([{ ...target, id }])
      } catch {
        return { url: null, prefetchedDetail: resolvedDetail }
      }
    }

    if (target == null || !hasUsableKugouMatchMeta(target)) {
      return { url: null, prefetchedDetail: resolvedDetail }
    }

    const rawTitle = target['title']?.toString().trim() ?? ''
    const rawArtist = target['artist']?.toString().trim() ?? ''
    const query = `${rawTitle} ${rawArtist}`.replace(/\s+/g, ' ').trim()
    if (query === '') return { url: null, prefetchedDetail: resolvedDetail }

    const searchRemaining = deadline - Date.now()
    if (searchRemaining <= 0) return { url: null, prefetchedDetail: resolvedDetail }

    let candidates: RawSong[]
    try {
      const searchPromise =
        typeof this.netease.searchCloudSongs === 'function'
          ? this.netease.searchCloudSongs(query, 1, 10)
          : this.netease.searchSongs(query, 1, 10)
      candidates = await withTimeout(
        searchPromise,
        Math.min(CHKSZ_KUGOU_DOWNLOAD_SEARCH_TIMEOUT_MS, searchRemaining),
      )
    } catch (e) {
      console.log(`[Hybrid] 网易云下载桥接搜索降级 (${id}): ${e}`)
      return { url: null, prefetchedDetail: resolvedDetail }
    }

    const matched = pickExactNeteaseDownloadMatch(target, candidates)
    if (matched == null) return { url: null, prefetchedDetail: resolvedDetail }

    const matchedId = matched['id']?.toString().trim() ?? ''
    const gdsParsed = GdStudioMusicClient.parseSongId(matchedId)
    const chksz163 = ChkszMusicClient.parseSongId(matchedId)
    const neteaseId =
      chksz163 ?? (gdsParsed != null && gdsParsed[0] === 'netease' ? gdsParsed[1] : null)
    if (neteaseId == null || neteaseId === '') {
      return { url: null, prefetchedDetail: resolvedDetail }
    }

    const gdsSongId = GdStudioMusicClient.buildSongId({ source: 'netease', mediaId: neteaseId })
    const chkszSongId = ChkszMusicClient.buildSongId(neteaseId)
    const fee = matched['neteaseFee']
    const isVip = fee === 1 || fee === 4
    const chksz = this.chksz
    const preferChksz = chksz != null && (isVip || opts.quality === 'lossless')

    const tryChksz = async (): Promise<PlaybackUrl | null> => {
      if (chksz == null) return null
      const rem = deadline - Date.now()
      if (rem <= 0) return null
      try {
        return await withTimeout(
          this.tryChkszDirectUrl(id, chkszSongId, chksz, {
            verb: opts.verb,
            resolveChkszUrl: opts.resolveChkszUrl,
          }),
          rem,
        )
      } catch {
        return null
      }
    }

    const tryGds = async (): Promise<PlaybackUrl | null> => {
      const rem = deadline - Date.now()
      if (rem <= 0) return null
      try {
        return await withTimeout(
          this.tryGdStudioDirectUrl(gdsSongId, {
            verb: opts.verb,
            resolveGdStudio: opts.resolveGdStudio,
          }),
          rem,
        )
      } catch {
        return null
      }
    }

    if (preferChksz) {
      const fromChksz = await tryChksz()
      if (fromChksz != null) return { url: fromChksz, prefetchedDetail: resolvedDetail }
      const fromGds = await tryGds()
      if (fromGds != null) return { url: fromGds, prefetchedDetail: resolvedDetail }
      return { url: null, prefetchedDetail: resolvedDetail }
    }

    const fromGds = await tryGds()
    if (fromGds != null) return { url: fromGds, prefetchedDetail: resolvedDetail }
    const fromChksz = await tryChksz()
    return { url: fromChksz, prefetchedDetail: resolvedDetail }
  }

  private async tryGdStudioDirectUrl(
    gdStudioId: string,
    opts: {
      verb: string
      resolveGdStudio: (songId: string) => Promise<PlaybackUrl>
    },
  ): Promise<PlaybackUrl | null> {
    try {
      const direct = await opts.resolveGdStudio(gdStudioId)
      if (direct.url.trim() !== '') {
        console.log(`[Hybrid] GDStudio 直链${opts.verb}: ${gdStudioId}`)
        void this.ensureGdStudioCover(gdStudioId)
        return direct
      }
    } catch (e) {
      console.log(`[Hybrid] GDStudio ${opts.verb}取链降级 (${gdStudioId}): ${e}`)
    }
    return null
  }

  private async resolveBilibiliFallbackForNeteaseOrGd(
    id: string,
    gdStudioId: string,
    opts: {
      errorPrefix: string
      resolvePlayback: (playbackId: string) => Promise<PlaybackUrl>
    },
  ): Promise<PlaybackUrl> {
    const cached = await this.songFor(id, this.ensureGdStudioMetadata(gdStudioId))
    try {
      const resolvedId = await this.resolveBilibiliPlaybackId(cached)
      const playUrl = await opts.resolvePlayback(resolvedId)
      return playbackUrl(playUrl.url, {
        headers: playUrl.headers,
        lyrics: playUrl.lyrics,
        resolvedId,
        coverUrl: cached['coverUrl']?.toString().trim() ?? '',
        fallbackUrls: playUrl.fallbackUrls,
      })
    } catch (e) {
      throw new Error(`${opts.errorPrefix}: ${e}`)
    }
  }

  private async resolveBilibiliFallbackForMeting(
    id: string,
    opts: {
      errorPrefix: string
      resolvePlayback: (playbackId: string) => Promise<PlaybackUrl>
    },
    prefetchedDetail?: RawSong,
  ): Promise<PlaybackUrl> {
    try {
      const usableBilibiliId = (raw: unknown): string => {
        const value = raw?.toString().trim() ?? ''
        return value.startsWith('bilibili:') ? value : ''
      }
      const cached = this.songCache.get(id)
      const existingPlaybackId = usableBilibiliId(cached?.['playbackId'])
      const detail = this.mergeCachedDetail(
        id,
        prefetchedDetail ??
          (existingPlaybackId !== '' && cached != null
            ? cached
            : await this.metadata.getSongDetail(id)),
      )
      const detailPlaybackId = usableBilibiliId(detail['playbackId'])
      let resolvedId = detailPlaybackId
      if (resolvedId === '') resolvedId = existingPlaybackId
      if (resolvedId === '') resolvedId = await this.resolveBilibiliPlaybackId(detail)
      const playUrl = await opts.resolvePlayback(resolvedId)
      const lyrics = detail['lyrics']?.toString() ?? ''
      return playbackUrl(playUrl.url, {
        headers: playUrl.headers,
        lyrics: lyrics !== '' ? lyrics : playUrl.lyrics,
        resolvedId,
        coverUrl: detail['coverUrl']?.toString().trim() ?? '',
        fallbackUrls: playUrl.fallbackUrls,
      })
    } catch (e) {
      throw new Error(`${opts.errorPrefix}: ${e}`)
    }
  }

  private async resolveBilibiliFallbackForChksz(
    id: string,
    deadline: number,
    opts: {
      errorPrefix: string
      resolvePlayback: (playbackId: string) => Promise<PlaybackUrl>
    },
  ): Promise<PlaybackUrl> {
    let cached = this.songCache.get(id) ?? { id }
    // 冷启动未缓存歌名时，先免费补网易云公开 song/detail，再按需兜底 chksz.getSongDetail，
    // 避免空歌名直接查 B 站失败。
    if (!hasUsableTitle(cached)) {
      const chksz163Id = ChkszMusicClient.parseSongId(id)
      if (chksz163Id != null) {
        const gdsSongId = GdStudioMusicClient.buildSongId({
          source: 'netease',
          mediaId: chksz163Id,
        })
        const meta = await (
          this.ensureGdStudioMetadata(gdsSongId) ??
          Promise.resolve(this.songCache.get(gdsSongId) ?? null)
        ).catch(() => null)
        if (meta != null) {
          cached = mergeCachedEntry(cached, {
            id,
            title: meta['title'],
            artist: meta['artist'],
            album: meta['album'],
            coverUrl: meta['coverUrl'],
            duration: meta['duration'],
            neteaseFee: meta['neteaseFee'],
          })
        }
      }
      if (!hasUsableTitle(cached) && this.chksz != null) {
        const remainingForDetail = deadline - Date.now()
        if (remainingForDetail > 0) {
          try {
            const detail = await withTimeout(
              this.chksz.getSongDetail(id),
              Math.min(remainingForDetail, this.metadataBudgetMs),
            )
            cached = mergeCachedEntry(cached, detail)
          } catch {
            /* ignore */
          }
        }
      }
      if (hasUsableTitle(cached)) {
        this.rememberSongs([cached])
      }
    }

    try {
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) throw new Error('ChKSz 取链超时')
      return await withTimeout((async () => {
        const resolvedId = await this.resolveBilibiliPlaybackId(cached)
        const playUrl = await opts.resolvePlayback(resolvedId)
        return playbackUrl(playUrl.url, {
          headers: playUrl.headers,
          lyrics: playUrl.lyrics,
          resolvedId,
          coverUrl: cached['coverUrl']?.toString().trim() ?? '',
          fallbackUrls: playUrl.fallbackUrls,
        })
      })(), Math.min(remainingMs, ChkszMusicClient.fallbackTimeout))
    } catch (e) {
      throw new Error(`${opts.errorPrefix}: ${e}`)
    }
  }

  private async resolveTrackUrl(
    id: string,
    opts: {
      mode: 'play' | 'download'
      quality?: DownloadQuality
      errorPrefix: string
      chkszBudgetMs: number
      resolveGdStudio: (songId: string) => Promise<PlaybackUrl>
      resolveChkszUrl: (provider: ChkszMusicProvider, songId: string) => Promise<PlaybackUrl>
      resolvePlayback: (playbackId: string) => Promise<PlaybackUrl>
    },
  ): Promise<PlaybackUrl> {
    const verb = opts.mode === 'download' ? '下载' : '播放'

    if (ChkszMusicClient.isChkszId(id) && !ChkszMusicClient.isChkszPlayableSongId(id)) {
      throw new Error(`ChKSz 歌单不能直接${verb}: ${id}`)
    }

    // 1) 网易云身份（gdstudio:netease:<id> 与历史 chksz:163:<id>）按免费/VIP/下载档分级直链 + 2.5s B站 Hedge
    const gdsParsed = GdStudioMusicClient.parseSongId(id)
    const chksz163Id = ChkszMusicClient.parseSongId(id)
    const neteaseId =
      chksz163Id ?? (gdsParsed != null && gdsParsed[0] === 'netease' ? gdsParsed[1] : null)

    if (neteaseId != null && neteaseId !== '') {
      const chksz = this.chksz
      if (chksz163Id != null && chksz == null) {
        throw new ChkszApiKeyMissingError('ChKSz 未启用')
      }
      const gdsSongId = GdStudioMusicClient.buildSongId({ source: 'netease', mediaId: neteaseId })
      const chkszSongId = ChkszMusicClient.buildSongId(neteaseId)
      const fee = this.songCache.get(id)?.['neteaseFee']
      const isVip = fee === 1 || fee === 4
      const preferChksz =
        chksz != null &&
        (chksz163Id != null ||
          isVip ||
          (opts.mode === 'download' && opts.quality === 'lossless'))

      const directTask = async (): Promise<PlaybackUrl | null> => {
        if (preferChksz && chksz != null) {
          const fromChksz = await this.tryChkszDirectUrl(id, chkszSongId, chksz, {
            verb,
            resolveChkszUrl: opts.resolveChkszUrl,
          })
          if (fromChksz != null) return fromChksz
          return this.tryGdStudioDirectUrl(gdsSongId, {
            verb,
            resolveGdStudio: opts.resolveGdStudio,
          })
        }
        const fromGds = await this.tryGdStudioDirectUrl(gdsSongId, {
          verb,
          resolveGdStudio: opts.resolveGdStudio,
        })
        if (fromGds != null) return fromGds
        if (chksz != null) {
          return this.tryChkszDirectUrl(id, chkszSongId, chksz, {
            verb,
            resolveChkszUrl: opts.resolveChkszUrl,
          })
        }
        return null
      }

      const deadline = Date.now() + opts.chkszBudgetMs
      const fallbackTask = () =>
        chksz163Id != null
          ? this.resolveBilibiliFallbackForChksz(id, deadline, opts)
          : this.resolveBilibiliFallbackForNeteaseOrGd(id, gdsSongId, opts)

      return this.runDirectWithPlayHedge(opts.mode, directTask, fallbackTask)
    }

    // 2) 非网易云的 GDStudio 单曲（如历史收藏的 kuwo/joox）
    if (GdStudioMusicClient.isGdStudioId(id)) {
      return this.runDirectWithPlayHedge(
        opts.mode,
        () => this.tryGdStudioDirectUrl(id, { verb, resolveGdStudio: opts.resolveGdStudio }),
        () => this.resolveBilibiliFallbackForNeteaseOrGd(id, id, opts),
      )
    }

    // 3) QQ 曲目（meting:tencent:<mid> 与历史 chksz:qq:<mid>）：有 Key 优先 ChKSz QQ 直链 + 2.5s B站 Hedge
    const chkszQqMid = ChkszMusicClient.parseQqSongId(id)
    const metingQqMid = metingTencentMid(id)
    const qqMid = chkszQqMid ?? (metingQqMid !== '' ? metingQqMid : null)
    if (qqMid != null && qqMid !== '') {
      const chksz = this.chksz
      if (chkszQqMid != null && chksz == null) {
        throw new ChkszApiKeyMissingError('ChKSz 未启用')
      }
      const deadline = Date.now() + opts.chkszBudgetMs
      const fallbackTask = async (): Promise<PlaybackUrl> => {
        if (opts.mode === 'download' && chkszQqMid == null) {
          const bridged = await this.tryNeteaseDownloadBridge(id, deadline, { ...opts, verb })
          if (bridged.url != null) return bridged.url
          return this.resolveBilibiliFallbackForMeting(id, opts, bridged.prefetchedDetail)
        }
        return chkszQqMid != null
          ? this.resolveBilibiliFallbackForChksz(id, deadline, opts)
          : this.resolveBilibiliFallbackForMeting(id, opts)
      }

      if (chksz == null) return fallbackTask()

      const chkszQqId = ChkszMusicClient.buildQqSongId(qqMid)
      return this.runDirectWithPlayHedge(
        opts.mode,
        () =>
          this.tryChkszDirectUrl(id, chkszQqId, chksz, {
            verb,
            resolveChkszUrl: opts.resolveChkszUrl,
          }),
        fallbackTask,
      )
    }

    // 4) 历史 ChKSz 酷狗单曲：ChKSz 酷狗 → 失败/402/429 静默回退 B 站
    if (ChkszMusicClient.isChkszKugouSongId(id)) {
      const chksz = this.chksz
      if (chksz == null) throw new ChkszApiKeyMissingError('ChKSz 未启用')
      const deadline = Date.now() + opts.chkszBudgetMs
      return this.runDirectWithPlayHedge(
        opts.mode,
        () =>
          this.tryChkszDirectUrl(id, id, chksz, {
            verb,
            resolveChkszUrl: opts.resolveChkszUrl,
          }),
        () => this.resolveBilibiliFallbackForChksz(id, deadline, opts),
      )
    }

    // 5) 纯 B 站歌曲
    if (!isMetingId(id)) {
      const playUrl = await opts.resolvePlayback(id)
      return playbackUrl(playUrl.url, {
        headers: playUrl.headers,
        lyrics: playUrl.lyrics,
        resolvedId: playUrl.resolvedId,
        fallbackUrls: playUrl.fallbackUrls,
      })
    }

    // 6) Meting 酷狗单曲（meting:kugou:*）：下载模式先走 ChKSz 酷狗/QQ 精确匹配，
    //    未命中或无 Key 时再走免费网易云精确匹配桥（ChKSz 网易云 / GDStudio 无损），全部失败再回退 B 站
    let prefetchedDetail: RawSong | undefined
    if (opts.mode === 'download' && metingKugouId(id) !== '') {
      const deadline = Date.now() + opts.chkszBudgetMs
      if (this.chksz != null) {
        const chksz = this.chksz
        const attempt = await this.tryChkszDownloadForMetingKugou(id, chksz, deadline, {
          verb,
          resolveChkszUrl: opts.resolveChkszUrl,
        })
        if (attempt.url != null) return attempt.url
        prefetchedDetail = attempt.prefetchedDetail
      }
      const bridged = await this.tryNeteaseDownloadBridge(
        id,
        deadline,
        { ...opts, verb },
        prefetchedDetail,
      )
      if (bridged.url != null) return bridged.url
      if (bridged.prefetchedDetail != null) prefetchedDetail = bridged.prefetchedDetail
    }

    // 7) 其余 Meting 歌曲（及在线播放/无 Key/匹配失败的 meting:kugou:*）：走详情 → playbackId / B 站搜索
    return this.resolveBilibiliFallbackForMeting(id, opts, prefetchedDetail)
  }

  // ---------- 歌词 ----------

  rememberSongs(songs: RawSong[]): void {
    /**
     * 只补不删的缓存写入口：播放队列/历史/缓存索引里的 Song 往返后可能缺少 playbackId/lyrics，
     * 逐字段合并避免抹掉已有有效字段。
     */
    for (const song of songs) {
      const id = song['id']?.toString() ?? ''
      if (id === '') continue
      const existing = this.songCache.get(id)
      this.songCache.set(id, existing == null ? song : mergeCachedEntry(existing, song))
    }
  }

  async getLyrics(song: RawSong): Promise<string> {
    if (isLikelyBilibiliSource(song)) {
      return (await this.bilibiliLyricsDetail(song)).lyrics
    }
    return (await this.directLyricsDetail(song)).lyrics
  }

  /**
   * 非 B 站源的歌词：命中已有歌词 / ChKSz / GDStudio 网易云 / meting。
   * 网易云 ID（`gdstudio:netease:*` 与 `chksz:163:*`）统一走 `neteaseLyrics`（原站优先）。
   */
  private async directLyricsDetail(song: RawSong): Promise<LyricsResult> {
    const existing = song['lyrics']?.toString() ?? ''
    if (existing.trim() !== '' && isUsableLyric(existing)) return { lyrics: existing.trim() }

    const id = song['id']?.toString() ?? ''

    if (ChkszMusicClient.isChkszId(id)) {
      const chkszId = ChkszMusicClient.parseSongId(id)
      if (chkszId != null && chkszId !== '') {
        const result = await this.neteaseLyrics.resolve({ songId: chkszId })
        return result.lyrics === ''
          ? { lyrics: '', note: result.note }
          : { lyrics: result.lyrics, cache: {} }
      }
      // QQ MID / 酷狗 ID 不是网易云身份：走各自详情（含同 MID 的 Meting 兜底）。
      if (isChkszCrossSourceSongId(id)) {
        return await this.chkszCrossSourceLyricsDetail(id, song)
      }
      try {
        const lyrics = (await this.chksz?.getLyrics({ ...song, lyrics: '' }))?.trim() ?? ''
        return lyrics === '' ? { lyrics: '' } : { lyrics, cache: {} }
      } catch (error) {
        return {
          lyrics: '',
          note: error instanceof ChkszApiError ? error.message : 'ChKSz 歌词请求失败',
        }
      }
    }

    if (GdStudioMusicClient.isGdStudioId(id)) {
      const parsed = GdStudioMusicClient.parseSongId(id)
      if (parsed == null) return { lyrics: '' }
      const [source, mediaId] = parsed
      const lyricIdRaw = song['lyric_id']?.toString().trim()
      const lyricId = lyricIdRaw != null && lyricIdRaw !== '' ? lyricIdRaw : mediaId
      if (source !== 'netease') {
        try {
          const lyrics = await this.gdStudio.getLyric({ source, lyricId })
          return isUsableLyric(lyrics) ? { lyrics: lyrics.trim(), cache: {} } : { lyrics: '' }
        } catch {
          return { lyrics: '' }
        }
      }
      const result = await this.neteaseLyrics.resolve({ songId: mediaId, lyricId })
      return result.lyrics === ''
        ? { lyrics: '', note: result.note }
        : { lyrics: result.lyrics, cache: {} }
    }

    if (isMetingId(id)) {
      // 1) 优先命中进程内缓存（如刚走 ChKSz QQ 直链起播时顺带回写的歌词，0ms 命中）
      const cachedLyrics = usableLyricText(this.songCache.get(id)?.['lyrics'])
      if (cachedLyrics !== '') return { lyrics: cachedLyrics, cache: {} }

      // 2) Meting 详情（快、免费）
      const deadline = Date.now() + this.chkszDetailBudgetMs
      const metingPromise = this.metadata
        .getSongDetail(id)
        .then((detail) => {
          const merged = this.mergeCachedDetail(id, detail)
          this.rememberSongs([merged])
          return merged
        })
        .catch(() => null)

      const qqMid = metingTencentMid(id)
      const chksz = this.chksz
      const metingFast = await settleWithin(
        metingPromise,
        qqMid !== '' && chksz != null
          ? Math.min(CHKSZ_CROSS_SOURCE_HEDGE_MS, Math.max(0, deadline - Date.now()))
          : Math.max(0, deadline - Date.now()),
      )
      const metingFastLyrics = usableLyricText(metingFast?.['lyrics'])
      if (metingFastLyrics !== '') return { lyrics: metingFastLyrics, cache: {} }

      // 3) QQ 曲目在 Meting 慢/空且配了 ChKSz Key 时，用同一 MID 走 ChKSz QQ 兜底
      if (qqMid !== '' && chksz != null) {
        const remaining = Math.max(0, deadline - Date.now())
        if (remaining > 0) {
          const chkszRow = await settleWithin(
            chksz.getCrossSourceDetail(ChkszMusicClient.buildQqSongId(qqMid), {
              timeoutMs: remaining,
            }),
            remaining,
          )
          const chkszLyrics = usableLyricText(chkszRow?.['lyrics'])
          const chkszCover = httpsUrlOf(chkszRow?.['coverUrl'])
          if (chkszLyrics !== '' || chkszCover !== '') {
            this.rememberSongs([{
              id,
              ...(chkszLyrics !== '' ? { lyrics: chkszLyrics } : {}),
              ...(chkszCover !== '' ? { coverUrl: chkszCover } : {}),
            }])
          }
          if (chkszLyrics !== '') return { lyrics: chkszLyrics, cache: {} }
        }
        if (metingFast == null) {
          const lateMeting = await settleWithin(metingPromise, Math.max(0, deadline - Date.now()))
          const lateLyrics = usableLyricText(lateMeting?.['lyrics'])
          if (lateLyrics !== '') return { lyrics: lateLyrics, cache: {} }
        }
      }

      // 4) 仍缺词时走严格标题 + 歌手跨目录匹配（不写曲库，避免错词持久化）
      const strict = await this.strictCrossSourceLyrics(song)
      if (strict != null) return strict
      return { lyrics: '' }
    }

    return { lyrics: '' }
  }

  /**
   * 带元数据的歌词结果。
   * B 站走「曲目计划 + 三源严格匹配」（见 bilibiliLyrics.ts / lyricMatch.ts）；
   * 其它源走统一精准取词管线。
   */
  async getLyricsDetail(song: RawSong): Promise<LyricsResult> {
    if (isLikelyBilibiliSource(song)) return this.bilibiliLyricsDetail(song)
    return this.directLyricsDetail(song)
  }

  /**
   * B 站歌词：彻底不取 CC 字幕。
   *
   * 流程：上下文（view/pagelist/view_points）→ 曲目计划 → 严格匹配 →
   * 取 LRC → 按精确边界拼全局时间轴。单曲未校准时保留来源时间戳并标注；
   * 明确的歌手/版本冲突仍拒绝，临时参考结果不写入曲库。
   */
  private async bilibiliLyricsDetail(song: RawSong): Promise<LyricsResult> {
    const cachedFast = reusableBilibiliLyrics(song)
    if (cachedFast !== '') return { lyrics: cachedFast, note: '已缓存' }

    if (!hasLyricContext(this.playback)) return { lyrics: '' }
    const deadline = Date.now() + BILIBILI_LYRIC_BUDGET_MS
    const contextDeadline = Date.now() + BILIBILI_LYRIC_CONTEXT_BUDGET_MS
    const context = await this.playback
      .getLyricContext(song, { deadline: contextDeadline })
      .catch(() => null)
    if (context == null) {
      const offlineCached = reusableBilibiliLyrics(song, null)
      if (offlineCached !== '') return { lyrics: offlineCached, note: '已缓存' }
      try {
        return await this.unanchoredLyricsDetail(song, deadline)
      } catch (error) {
        console.log(`[HybridMusicProvider] 无上下文歌词解析失败: ${error}`)
        return { lyrics: '', note: '歌词解析失败' }
      }
    }

    const cached = reusableBilibiliLyrics(song, context)
    if (cached !== '') return { lyrics: cached, note: '已缓存' }

    try {
      const plan = buildBilibiliLyricPlan(context)
      if (plan.kind === 'none') return { lyrics: '', note: plan.reason }

      if (plan.kind === 'single') {
        const segment = plan.segments[0]
        if (segment == null) return { lyrics: '' }
        const target = lyricTargetFor(segment.title, context.pageDurationMs)
        const scope: MetingLyricScope = { queries: new Map(), started: 0 }
        const outcome = await this.matchOne(target, deadline, scope)
        let decision = outcome.decision
        let uncalibrated = false
        let reference = outcome.reference
        if (decision.candidate == null && target.durationMs > 0) {
          const relaxed = await this.matchOne({ ...target, durationMs: 0 }, deadline, scope)
          if (relaxed.decision.candidate != null) {
            decision = relaxed.decision
            uncalibrated = true
          } else if (relaxed.reference != null) {
            reference = relaxed.reference
          }
        }
        const candidate = decision.candidate ?? reference
        if (candidate == null) {
          return {
            lyrics: '',
            note: decision.ambiguous ? '候选接近并列，未采用' : '未匹配到可靠歌词',
          }
        }
        const referenceOnly = decision.candidate == null
        const fetched = await this.fetchLyricsFor(candidate, deadline, outcome.meting, {
          ...target,
          durationMs: 0,
        })
        if (fetched.lyrics === '') return { lyrics: '', note: '匹配到歌曲但取词失败' }
        const label = fetched.provider == null ? '未知来源' : lyricProviderLabel(fetched.provider)
        if (referenceOnly) {
          return provisionalLyricsResult(
            fetched.lyrics,
            `参考歌词（演唱版本未确认）· 来源 ${label}`,
          )
        }
        if (uncalibrated) {
          return provisionalLyricsResult(fetched.lyrics, `时间轴未校准 · 来源 ${label}`)
        }
        return {
          lyrics: fetched.lyrics,
          note: `${label} 匹配`,
          cache: bilibiliLyricsCacheFields(context, 'single'),
        }
      }

      if (plan.kind === 'timeline') {
        return await this.timelineLyricsDetail(context, plan.segments, plan.reason, deadline)
      }

      if (plan.kind === 'estimated') {
        return await this.estimatedLyricsDetail(context, plan.trackTitles, deadline)
      }

      return { lyrics: '', note: '不支持的歌词计划' }
    } catch (error) {
      console.log(`[HybridMusicProvider] B 站歌词解析失败: ${error}`)
      return { lyrics: '', note: '歌词解析失败' }
    }
  }

  /** 章节/简介时间轴：只匹配有可靠标题的段，空段保留为空档 */
  private async timelineLyricsDetail(
    context: BilibiliLyricContext,
    segments: LyricPlanSegment[],
    reason: string,
    deadline: number,
  ): Promise<LyricsResult> {
    const scope: MetingLyricScope = { queries: new Map(), started: 0 }
    const matched = await mapBounded(segments, 3, async (segment) => {
      if (Date.now() >= deadline) return { segment, lyrics: '', provider: null }
      const target = lyricTargetFor(segment.title, 0)
      const decision = await this.matchOne(target, deadline, scope)
      if (decision.decision.candidate == null) return { segment, lyrics: '', provider: null }
      const fetched = await this.fetchLyricsFor(decision.decision.candidate, deadline, decision.meting, target)
      return { segment, lyrics: fetched.lyrics, provider: fetched.provider }
    })

    const lyrics = assembleTimelineLyrics(
      matched.map((item) => ({
        startMs: item.segment.startMs,
        endMs: item.segment.endMs,
        lyrics: item.lyrics,
      })),
    )
    if (lyrics.trim() === '') return { lyrics: '', note: '未匹配到可靠歌词' }

    const contributed = matched.filter((item) =>
      segmentHasTimedLines(
        item.lyrics,
        item.segment.startMs,
        item.segment.endMs,
      ),
    )
    const matchedCount = contributed.length
    const expired = Date.now() >= deadline
    const source = lyricSourceSummary(contributed.map((item) => item.provider))
    const complete = !expired && matchedCount === segments.length
    return {
      lyrics,
      note: complete
        ? `${reason} · 全部 ${segments.length} 段${source === '' ? '' : ` · 来源 ${source}`}`
        : `${reason} · ${matchedCount}/${segments.length} 段（部分）${source === '' ? '' : ` · 来源 ${source}`}`,
      ...(complete ? { cache: bilibiliLyricsCacheFields(context, 'timeline') } : {}),
    }
  }

  /**
   * 无时间轴但曲目表完整：只有每首都匹配到真实时长、且总和与视频时长
   * 差异在合理界限内才估算；否则宁可不显示，也不压缩边界或均分。
   */
  private async estimatedLyricsDetail(
    context: BilibiliLyricContext,
    trackTitles: string[],
    deadline: number,
  ): Promise<LyricsResult> {
    if (trackTitles.length < 2) return { lyrics: '' }
    const scope: MetingLyricScope = { queries: new Map(), started: 0 }
    const matched = await mapBounded(trackTitles, 3, async (title) => {
      if (Date.now() >= deadline) return null
      const target = lyricTargetFor(title, 0)
      const decision = await this.matchOne(target, deadline, scope)
      if (decision.decision.candidate == null) return null
      if (decision.decision.candidate.durationMs <= 0) return null
      const fetched = await this.fetchLyricsFor(decision.decision.candidate, deadline, decision.meting, target)
      return {
        durationMs: decision.decision.candidate.durationMs,
        lyrics: fetched.lyrics,
        provider: fetched.provider,
      }
    })
    if (matched.some((item) => item == null)) {
      return { lyrics: '', note: '曲目匹配不完整，不做估算' }
    }
    const items = matched as {
      durationMs: number
      lyrics: string
      provider: LyricFetchProvider | null
    }[]
    const segments = estimateTimelineSegments(
      items.map((item) => item.durationMs),
      context.pageDurationMs,
    )
    if (segments == null) return { lyrics: '', note: '曲目时长与视频时长差异过大，不做估算' }

    const timed = segments.every((segment, index) =>
      segmentHasTimedLines(items[index]?.lyrics ?? '', segment.startMs, segment.endMs),
    )
    if (!timed) return { lyrics: '', note: '估算歌词不完整，不做估算' }

    const lyrics = assembleTimelineLyrics(
      segments.map((segment, index) => ({
        startMs: segment.startMs,
        endMs: segment.endMs,
        lyrics: items[index]?.lyrics ?? '',
      })),
    )
    if (lyrics.trim() === '') return { lyrics: '' }
    const source = lyricSourceSummary(items.map((item) => item.provider))
    return {
      lyrics,
      estimated: true,
      note: source === '' ? '' : `来源 ${source}`,
    }
  }

  /**
   * 匹配一首曲目：三个候选源同时起跑、独立判定。
   */
  private async matchOne(
    target: LyricMatchTarget,
    deadline: number,
    scope: MetingLyricScope,
  ): Promise<LyricMatchOutcome> {
    const searchDeadline = Math.min(
      deadline - BILIBILI_LYRIC_FETCH_RESERVE_MS,
      Date.now() + this.metingLyricBudgetMs.search,
    )
    const cache = scope.candidates ??= new Map<string, Promise<LyricCandidate[]>>()
    const search = (source: 'meting' | 'netease' | 'chksz') => {
      const key = JSON.stringify([source, target.titles, target.artistHints])
      let pending = cache.get(key)
      if (pending == null) {
        pending = (source === 'meting'
          ? this.searchMetingLyricCandidates(target, searchDeadline, scope)
          : this.searchLyricCandidates(target, searchDeadline, source)
        ).catch(() => [] as LyricCandidate[])
        cache.set(key, pending)
      }
      return pending
    }
    const meting = search('meting')
    const sources = new Map<string, Promise<LyricCandidate[]>>([
      ['netease', search('netease')],
      ['chksz', search('chksz')],
      ['meting', meting],
    ])
    const collected = new Map<string, LyricCandidate[]>()
    let decision = chooseLyricCandidate(target, [])
    if (!hasLyricArtistEvidence(target)) {
      const rows = await meting
      sources.delete('meting')
      collected.set('meting', rows)
      decision = chooseLyricCandidate(target, rows)
      const reference = decision.candidate == null ? chooseReferenceCandidate(target, rows) : null
      if (decision.candidate != null || reference != null) return { decision, meting, reference }
    }

    const pending = new Map([...sources].map(([source, rows]) => [
      source, rows.then((candidates) => ({ source, candidates })),
    ]))
    while (pending.size > 0) {
      const { source, candidates } = await Promise.race(pending.values())
      pending.delete(source)
      collected.set(source, candidates)
      const result = chooseLyricCandidate(target, candidates)
      if (result.candidate != null) return { decision: result, meting, reference: null }
      if (result.ambiguous) decision = result
    }
    return {
      decision,
      meting,
      reference: chooseReferenceCandidate(target, [
        ...(collected.get('meting') ?? []),
        ...(collected.get('netease') ?? []),
        ...(collected.get('chksz') ?? []),
      ]),
    }
  }

  /** 没有视频上下文（view 412/风控/离线）时的单曲取词 */
  private async unanchoredLyricsDetail(song: RawSong, deadline: number): Promise<LyricsResult> {
    const rawTitle = song['title']?.toString() ?? ''
    if (quotedTitles(rawTitle).length > 1) {
      return { lyrics: '', note: '合集标题缺少分段信息，未逐段匹配' }
    }
    const target = lyricTargetFor(rawTitle, durationOf(song))
    if (target.titles.length === 0) return { lyrics: '', note: '无法获取视频歌词上下文' }
    const artist = song['artist']?.toString().trim() ?? ''
    if (target.artistHints.length === 0 && artist !== '' && !isUploaderName(artist)) {
      target.artistCandidates.push(artist)
    }

    const scope: MetingLyricScope = { queries: new Map(), started: 0 }
    let backupTarget: LyricMatchTarget = { ...target }
    let outcome = await this.matchOne(target, deadline, scope)
    if (outcome.decision.candidate == null && outcome.reference == null && target.durationMs > 0) {
      const relaxedTarget: LyricMatchTarget = { ...target, durationMs: 0 }
      const relaxed = await this.matchOne(relaxedTarget, deadline, scope)
      if (relaxed.decision.candidate != null || relaxed.reference != null) {
        outcome = relaxed
        backupTarget = relaxedTarget
      }
    }
    const candidate = outcome.decision.candidate ?? outcome.reference
    if (candidate == null) {
      return {
        lyrics: '',
        note: outcome.decision.ambiguous ? '候选接近并列，未采用' : '未匹配到可靠歌词',
      }
    }
    const referenceOnly = outcome.decision.candidate == null
    const fetched = await this.fetchLyricsFor(candidate, deadline, outcome.meting, backupTarget)
    if (fetched.lyrics === '') return { lyrics: '', note: '匹配到歌曲但取词失败' }
    const label = fetched.provider == null ? '未知来源' : lyricProviderLabel(fetched.provider)
    if (referenceOnly) {
      return provisionalLyricsResult(fetched.lyrics, `参考歌词（演唱版本未确认）· 来源 ${label}`)
    }
    return provisionalLyricsResult(fetched.lyrics, `时间轴未校准 · 来源 ${label}`)
  }

  /** 腾讯（Meting）歌词候选 */
  private async searchMetingLyricCandidates(
    target: LyricMatchTarget,
    deadline: number,
    scope: MetingLyricScope,
  ): Promise<LyricCandidate[]> {
    const metadata = this.metadata
    if (!isLyricSearchProvider(metadata)) return []
    const primary = target.titles[0] ?? ''
    if (primary === '') return []

    const queries: string[] = []
    const primaryKey = normalizeLyricTitle(primary)
    const hint = target.artistHints.find((item) => normalizeLyricTitle(item) !== primaryKey) ?? ''
    if (hint !== '') queries.push(`${hint} ${primary}`)
    queries.push(primary)

    const perQuery = await mapBounded(queries, 2, async (query) => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return [] as RawSong[]
      const started = scope.queries.get(query)
      if (started != null) return started
      if (scope.started >= METING_LYRIC_MAX_QUERIES) return [] as RawSong[]
      scope.started += 1
      const pending = withTimeout(
        metadata.searchLyricSongs(query),
        Math.min(remaining, this.metingLyricBudgetMs.search),
      ).catch(() => [] as RawSong[])
      scope.queries.set(query, pending)
      return pending
    })

    const candidates: LyricCandidate[] = []
    const seen = new Set<string>()
    for (const rows of perQuery) {
      for (const row of rows) {
        const candidate = candidateFromMeting(row)
        if (candidate == null) continue
        const key = candidate.options[0]?.lyricId ?? ''
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        candidates.push(candidate)
      }
    }
    return candidates
  }

  /** ChKSz（有 key 时）+ 网易云公开搜索，有界并发/总 deadline */
  private async searchLyricCandidates(
    target: LyricMatchTarget,
    deadline: number,
    source: 'netease' | 'chksz',
  ): Promise<LyricCandidate[]> {
    const queries: string[] = []
    const accepted = new Set<string>()
    const addQuery = (value: string) => {
      const query = value.trim()
      if (query === '' || accepted.has(query)) return
      accepted.add(query)
      queries.push(query)
    }
    const primary = target.titles[0] ?? ''
    if (primary !== '') {
      for (const hint of target.artistHints.slice(0, 1)) addQuery(`${hint} ${primary}`)
      addQuery(primary)
    }
    for (const alternate of target.titles.slice(1, 3)) {
      addQuery(alternate)
      if (queries.length >= 4) break
    }
    if (queries.length === 0) return []

    const perQuery = await mapBounded(queries, 2, async (query) => {
      const remaining = deadline - Date.now()
      if (remaining <= 0) return [] as RawSong[]
      try {
        if (source === 'chksz') {
          const chksz = this.chksz
          if (chksz == null) return []
          return await withTimeout(chksz.searchSongs(query, 1), remaining)
        }
        return await withTimeout(this.netease.searchSongs(query, 1, 10), remaining)
      } catch {
        return []
      }
    })
    const candidates: LyricCandidate[] = []
    for (const rows of perQuery) {
      for (const row of rows) {
        const candidate = source === 'chksz' ? candidateFromChksz(row) : candidateFromNetease(row)
        if (candidate != null) candidates.push(candidate)
      }
    }
    return candidates
  }

  /** 按候选取词（网易云走 neteaseLyrics，腾讯走 Meting→ChKSz QQ） */
  private async fetchLyricsFor(
    candidate: LyricCandidate,
    deadline: number,
    metingPending?: Promise<LyricCandidate[]>,
    originalTarget?: LyricMatchTarget,
  ): Promise<FetchedLyrics> {
    let netease: Promise<FetchedLyrics> | null = null
    if (candidate.neteaseId !== '') {
      const neteaseOption = candidate.options.find((option) => option.provider === 'netease')
      netease = this.neteaseLyrics.resolve({
        songId: candidate.neteaseId,
        lyricId: neteaseOption?.lyricId,
        deadline,
      }).then((result) => ({ lyrics: result.lyrics, provider: result.provider }))
      const fast = await settleWithin(netease, Math.min(
        METING_LYRIC_HEDGE_MS,
        Math.max(0, (deadline - Date.now()) / 3),
      ))
      if (fast != null && fast.lyrics !== '') return fast
    }
    const meting = (async (): Promise<FetchedLyrics> => {
      let option = candidate.options.find((item) => item.provider === 'meting')
      if (option == null && metingPending != null) {
        const rows = await metingPending.catch(() => [])
        const backup = originalTarget == null
          ? metingBackupFor(candidate, rows)
          : chooseLyricCandidate(originalTarget, rows).candidate
        option = backup?.options.find((item) => item.provider === 'meting')
      }
      return option == null
        ? { lyrics: '', provider: null }
        : this.metingLyricsFor(option.lyricId, deadline)
    })()
    if (netease == null) return meting
    return await firstUsable([netease, meting], Math.max(0, deadline - Date.now())) ??
      { lyrics: '', provider: null }
  }

  /** 腾讯详情优先，失败/空歌词时按同一个 MID 请求 ChKSz QQ 详情 */
  private async metingLyricsFor(metingId: string, deadline: number): Promise<FetchedLyrics> {
    const cached = this.metingLyricCache.get(metingId)
    if (cached != null) return cached
    const remaining = deadline - Date.now()
    if (remaining <= 0) return { lyrics: '', provider: null }

    let pending = this.metingLyricInflight.get(metingId)
    if (pending == null) {
      const task: Promise<FetchedLyrics> = this.fetchMetingOrChkszQq(metingId, deadline)
        .finally(() => {
          this.metingLyricInflight.delete(metingId)
        })
      pending = task
      this.metingLyricInflight.set(metingId, task)
    }

    let fetched: FetchedLyrics
    try {
      fetched = await withTimeout(
        pending,
        Math.min(remaining, this.metingLyricBudgetMs.fetch),
      )
    } catch {
      return { lyrics: '', provider: null }
    }
    if (fetched.lyrics === '') return fetched
    if (fetched.provider != null) {
      this.metingLyricCache.set(metingId, {
        lyrics: fetched.lyrics,
        provider: fetched.provider,
      })
    }
    if (this.metingLyricCache.size > 64) {
      const oldest = this.metingLyricCache.keys().next().value
      if (oldest != null) this.metingLyricCache.delete(oldest)
    }
    return fetched
  }

  private async fetchMetingOrChkszQq(
    metingId: string,
    deadline: number,
  ): Promise<FetchedLyrics> {
    const mid = metingTencentMid(metingId)
    const chksz = this.chksz
    const meting = this.metadata
      .getSongDetail(metingId)
      .then((detail) => detail['lyrics']?.toString() ?? '')
      .catch(() => '')

    const metingFast = await settleWithin(
      meting,
      Math.min(METING_LYRIC_HEDGE_MS, Math.max(0, deadline - Date.now())),
    )
    if (metingFast != null && isUsableLyric(metingFast)) {
      return { lyrics: metingFast.trim(), provider: 'meting' }
    }
    if (mid === '' || chksz == null || Date.now() >= deadline) {
      const rest = await settleWithin(meting, Math.max(0, deadline - Date.now()))
      return rest != null && isUsableLyric(rest)
        ? { lyrics: rest.trim(), provider: 'meting' }
        : { lyrics: '', provider: null }
    }

    const qq = chksz.getLyrics(
      { id: ChkszMusicClient.buildQqSongId(mid) },
      { timeoutMs: Math.max(1, deadline - Date.now()) },
    ).then((lyrics) => (isUsableLyric(lyrics)
      ? { lyrics: lyrics.trim(), provider: 'chksz-qq' as const }
      : { lyrics: '', provider: null }))
      .catch(() => ({ lyrics: '', provider: null }))

    const winner = await firstUsable([
      qq,
      meting.then((lyrics) => isUsableLyric(lyrics)
        ? { lyrics: lyrics.trim(), provider: 'meting' as const }
        : { lyrics: '', provider: null }),
    ], Math.max(0, deadline - Date.now()))
    return winner ?? { lyrics: '', provider: null }
  }

  private async resolveBilibiliPlaybackId(song: RawSong): Promise<string> {
    const title = song['title']?.toString() ?? ''
    const artist = song['artist']?.toString() ?? ''
    const queries = [
      [artist, title].filter((s) => s.trim() !== '').join(' '),
      title,
    ].filter((q) => q.trim() !== '')
    const uniqueQueries = [...new Set(queries)]

    for (const query of uniqueQueries) {
      const candidates = await this.playback.searchSongs(query)
      const best = bestBilibiliMatch(song, candidates)
      const id = best?.['id']?.toString() ?? ''
      if (id !== '') return id
    }
    throw new Error('未找到可播放的 B站版本')
  }

  // ---------- 缓存/封面 ----------

  /**
   * ChKSz 跨源（QQ/酷狗）歌曲的「歌词 + 封面」补全 —— 与 getSongDetail 单飞共用。
   */
  private ensureChkszCrossSourceDetail(id: string): Promise<RawSong> {
    const cached = this.songCache.get(id)
    if (cached != null && hasCrossSourceLyricsAndCover(cached)) return Promise.resolve(cached)
    const inflight = this.chkszDetailInflight.get(id)
    if (inflight != null) return inflight
    const task = this.fetchChkszCrossSourceDetail(id).finally(() => {
      this.chkszDetailInflight.delete(id)
    })
    this.chkszDetailInflight.set(id, task)
    return task
  }

  private async fetchChkszCrossSourceDetail(id: string): Promise<RawSong> {
    const cached = this.songCache.get(id)
    const deadline = Date.now() + this.chkszDetailBudgetMs
    const metingId = metingTencentSongId(ChkszMusicClient.parseQqSongId(id) ?? '')

    const meting: Promise<RawSong | null> = metingId === ''
      ? Promise.resolve(null)
      : this.metadata.getSongDetail(metingId).catch(() => null)

    let metingRow = await settleWithin(
      meting,
      Math.min(CHKSZ_CROSS_SOURCE_HEDGE_MS, Math.max(0, deadline - Date.now())),
    )

    let chkszRow: RawSong | null = null
    const chksz = this.chksz
    if (chksz != null && !hasCrossSourceLyricsAndCover(metingRow)) {
      const remaining = Math.max(0, deadline - Date.now())
      if (remaining > 0) {
        chkszRow = await settleWithin(
          chksz.getCrossSourceDetail(id, { timeoutMs: remaining }),
          remaining,
        )
      }
    }

    if (metingRow == null && !hasCrossSourceLyricsAndCover(chkszRow)) {
      metingRow = await settleWithin(meting, Math.max(0, deadline - Date.now()))
    }

    const merged = mergeChkszCrossSourceFields(id, cached, [metingRow, chkszRow])
    const gainedLyrics = !hasUsableLyric(cached?.['lyrics']) && hasUsableLyric(merged['lyrics'])
    const gainedCover = !hasUsefulText(cached?.['coverUrl']) && hasUsefulText(merged['coverUrl'])
    if (gainedLyrics || gainedCover) {
      this.rememberSongs([merged])
    }
    return this.songCache.get(id) ?? merged
  }

  private async chkszCrossSourceLyricsDetail(id: string, song: RawSong): Promise<LyricsResult> {
    const detail = await this.ensureChkszCrossSourceDetail(id)
    const exact = usableLyricText(detail['lyrics'])
    if (exact !== '') return { lyrics: exact, cache: {} }

    const strict = await this.strictCrossSourceLyrics(song)
    if (strict != null) return strict
    return { lyrics: '', note: '上游暂无歌词' }
  }

  /** 精确 MID 取不到词时的跨目录补词；失败/对不上都返回 null（不阻断播放）。 */
  private async strictCrossSourceLyrics(song: RawSong): Promise<LyricsResult | null> {
    const title = song['title']?.toString() ?? ''
    if (title.trim() === '') return null
    const deadline = Date.now() + CHKSZ_CROSS_SOURCE_STRICT_BUDGET_MS
    const target = lyricTargetFor(title, durationOf(song))
    const artist = song['artist']?.toString().trim() ?? ''
    if (artist !== '' && artist !== '未知艺人' && !isUploaderName(artist)) {
      target.artistHints.push(artist)
    }
    if (target.artistHints.length === 0) return null
    const scope: MetingLyricScope = { queries: new Map(), started: 0 }
    try {
      const outcome = await this.matchOne(target, deadline, scope)
      const candidate = outcome.decision.candidate
      if (candidate == null) return null
      const fetched = await this.fetchLyricsFor(candidate, deadline, outcome.meting, target)
      if (fetched.lyrics === '') return null
      const label = fetched.provider == null ? '未知来源' : lyricProviderLabel(fetched.provider)
      return provisionalLyricsResult(fetched.lyrics, `跨源匹配 · 来源 ${label}`)
    } catch (error) {
      console.log(`[Hybrid] ChKSz 跨源严格匹配取词失败 ${song['id']?.toString() ?? ''}: ${error}`)
      return null
    }
  }

  private async songFor(
    id: string,
    pending: Promise<RawSong | null> | null,
  ): Promise<RawSong> {
    const cached = this.songCache.get(id)
    if (cached != null && hasUsableTitle(cached)) return cached
    if (pending == null) return cached ?? { id }
    const detail = await pending.catch(() => null)
    const latest = this.songCache.get(id) ?? cached
    if (detail == null) return latest ?? { id }
    return latest ?? detail
  }

  /** 为 GDStudio 歌曲补元数据（仅 netease；结果写回 songCache 并去重并发，失败不留负缓存） */
  private ensureGdStudioMetadata(id: string): Promise<RawSong | null> | null {
    const cached = this.songCache.get(id)
    if (cached != null && hasUsableTitle(cached)) return null
    const parsed = GdStudioMusicClient.parseSongId(id)
    if (parsed == null) return null
    const [source, mediaId] = parsed
    if (source !== 'netease' || mediaId.trim() === '') return null

    const inflight = this.metadataInflight.get(id)
    if (inflight != null) return inflight

    const task = withMetadataBudget(
      this.netease.getSongDetail(mediaId),
      this.metadataBudgetMs,
    )
      .then((detail) => {
        const merged = mergeCachedEntry(detail, this.songCache.get(id))
        this.songCache.set(id, merged)
        return merged
      })
      .catch((error: unknown) => {
        console.log(
          `[Hybrid] 网易云元数据补全失败（不缓存失败，下次仍可重试）${id}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return null
      })
      .finally(() => {
        this.metadataInflight.delete(id)
      })

    this.metadataInflight.set(id, task)
    return task
  }

  private cachePlaylistSongs(playlist: RawSong): void {
    const songs = playlist['songs']
    if (Array.isArray(songs)) {
      this.cacheSongs(songs.filter((s) => s != null && typeof s === 'object') as RawSong[])
    }
  }

  private cacheSongs(songs: RawSong[]): void {
    for (const song of songs) {
      const id = song['id']?.toString() ?? ''
      if (id !== '') this.songCache.set(id, song)
    }
  }

  /** 搜索结果里缺封面的网易云歌曲批量补封面（有 2.5s 总时限） */
  private async fillMissingCovers(songs: RawSong[]): Promise<RawSong[]> {
    const targets = songs.filter((song) => {
      if ((song['coverUrl']?.toString().trim() ?? '') !== '') return false
      const source = song['gdstudioSource']?.toString().trim() ?? ''
      return source === 'netease'
    })
    if (targets.length === 0) return songs

    const ids = targets
      .map((song) => song['pic_id']?.toString().trim() ?? '')
      .filter((id) => /^\d+$/.test(id))
      .slice(0, 20)
    if (ids.length === 0) return songs

    const covers = new Map<string, string>()
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 2500))
    await Promise.race([
      (async () => {
        const resolved = await Promise.all(
          ids.map(async (id) => ({
            id,
            cover: await this.neteaseCoverForMediaId(id).catch(() => ''),
          })),
        )
        for (const entry of resolved) {
          if (entry.cover !== '') covers.set(entry.id, entry.cover)
        }
      })(),
      timeout,
    ])
    if (covers.size === 0) return songs

    return songs.map((song) => {
      const id = song['pic_id']?.toString().trim() ?? ''
      const cover = covers.get(id)
      return cover == null ? song : { ...song, coverUrl: cover }
    })
  }

  /** GDStudio 歌曲缺封面时异步补齐（不阻塞播放） */
  private async ensureGdStudioCover(id: string): Promise<void> {
    const cached = this.songCache.get(id)
    if (cached == null) return
    const existing = cached['coverUrl']?.toString().trim() ?? ''
    if (existing !== '') return

    const source = cached['gdstudioSource']?.toString().trim() ?? ''
    const picId = cached['pic_id']?.toString().trim() ?? ''
    if (source === '' || picId === '') return

    const hinted = GdStudioMusicClient.coverUrlHint({ source, picId })
    if (hinted != null && hinted !== '') {
      this.songCache.set(id, { ...cached, coverUrl: hinted })
      return
    }

    if (source === 'netease') {
      const stable = await this.neteaseCoverForMediaId(picId).catch(() => '')
      if (stable !== '') {
        this.songCache.set(id, { ...cached, coverUrl: stable })
        return
      }
    }

    try {
      const url = await this.gdStudio.getPicUrl({ source, picId, size: 300 })
      if (url != null && url !== '') {
        this.songCache.set(id, { ...cached, coverUrl: url })
      }
    } catch {
      /* ignore */
    }
  }

  private async neteaseCoverForMediaId(mediaId: string): Promise<string> {
    const id = mediaId.trim()
    if (id === '') return ''
    const row = await this.netease.getSongDetail(id).catch(() => null)
    if (row == null) return ''
    return row['coverUrl']?.toString().trim() ?? ''
  }

  private mergeCachedDetail(id: string, detail: RawSong): RawSong {
    const cached = this.songCache.get(id)
    if (cached == null) return detail
    const merged: RawSong = { ...detail }
    if (!hasUsefulText(detail['title'], '未知歌曲')) merged['title'] = cached['title']
    if (!hasUsefulText(detail['artist'], '未知艺人')) merged['artist'] = cached['artist']
    if (!hasUsefulText(detail['album'])) merged['album'] = cached['album']
    if (!hasUsefulText(detail['coverUrl'])) merged['coverUrl'] = cached['coverUrl']
    if (!hasUsefulDuration(detail)) merged['duration'] = cached['duration']
    if (!hasUsefulText(detail['playbackId'])) merged['playbackId'] = cached['playbackId']
    if (!hasUsefulText(detail['lyrics'])) merged['lyrics'] = cached['lyrics']
    if (!hasUsefulText(detail['sourceLabel'])) merged['sourceLabel'] = cached['sourceLabel']
    if (!hasUsefulText(detail['playbackSourceLabel']))
      merged['playbackSourceLabel'] = cached['playbackSourceLabel']
    return merged
  }
}

// ================= 匹配/清洗（静态工具） =================

const CHKSZ_EXACT_MATCH_MAX_DURATION_DIFF_MS = 15_000
const CHKSZ_MATCH_MIN_VALID_DURATION_MS = 10_000
const CHKSZ_MATCH_MAX_DURATION_BONUS = 15
const CHKSZ_MATCH_SCORE_EXACT_ARTIST = 100
const CHKSZ_MATCH_SCORE_PARTIAL_ARTIST = 60
const CHKSZ_MATCH_SCORE_EXACT_VERSION = 20

function isChkszPoolStopError(error: unknown): boolean {
  if (error instanceof ChkszApiKeyMissingError) return true
  if (error instanceof ChkszApiError) {
    return (
      error.kind === 'auth' ||
      error.kind === 'quota' ||
      error.kind === 'banned' ||
      error.kind === 'rate_limit'
    )
  }
  return false
}

function isTransientChkszError(error: unknown): boolean {
  if (error instanceof ChkszRequestTimeoutError || error instanceof ChkszTransportError) {
    return true
  }
  if (error instanceof ChkszApiError) {
    return (
      error.kind === 'network' ||
      error.kind === 'server' ||
      error.kind === 'unavailable'
    )
  }
  if (error instanceof Error) {
    return (
      error.name === 'ChkszRequestTimeoutError' ||
      error.name === 'ChkszTransportError' ||
      error.name === 'AbortError' ||
      isTimeoutError(error)
    )
  }
  return false
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('timeout after ')
}

function splitNormalizedArtistTokens(artist: string): string[] {
  const trimmed = artist.trim()
  if (trimmed === '' || trimmed === '未知艺人') return []
  return normalizeArtistTokens(trimmed).filter((segment) => segment !== '未知艺人')
}

function hasUsableKugouMatchMeta(song: RawSong | undefined): boolean {
  if (song == null) return false
  const rawTitle = song['title']?.toString().trim() ?? ''
  if (rawTitle === '' || rawTitle === '未知歌曲') return false
  if (normalizeSearchDedupeText(rawTitle) === '') return false
  const rawArtist = song['artist']?.toString().trim() ?? ''
  return splitNormalizedArtistTokens(rawArtist).length > 0
}

function pickExactDownloadMatchByPredicate(
  target: RawSong,
  candidates: readonly RawSong[],
  acceptId: (candId: string) => boolean,
): RawSong | null {
  if (!hasUsableKugouMatchMeta(target)) return null

  const rawTargetTitle = target['title']?.toString().trim() ?? ''
  const rawTargetArtist = target['artist']?.toString().trim() ?? ''
  const targetTitle = normalizeSearchDedupeText(rawTargetTitle)
  const targetArtistTokens = splitNormalizedArtistTokens(rawTargetArtist)
  const targetArtistSet = new Set(targetArtistTokens)
  const targetArtistFull = normalizeArtistDedupeKey(rawTargetArtist)
  const targetVersions = new Set(detectVersionKinds(rawTargetTitle))
  const targetSubstitute = isSubstituteSongTitle(rawTargetTitle)
  const targetDuration = durationOf(target)

  let best: RawSong | null = null
  let bestScore = -1

  for (const candidate of candidates) {
    const candId = candidate['id']?.toString().trim() ?? ''
    if (!acceptId(candId)) {
      continue
    }

    const rawCandTitle = candidate['title']?.toString().trim() ?? ''
    if (rawCandTitle === '') continue
    if (normalizeSearchDedupeText(rawCandTitle) !== targetTitle) continue

    const candVersions = new Set(detectVersionKinds(rawCandTitle))
    const candSubstitute = isSubstituteSongTitle(rawCandTitle)
    if (!targetSubstitute && candSubstitute) continue
    if (targetVersions.size === 0) {
      if (candVersions.size > 0) continue
    } else {
      let coversAll = true
      for (const kind of targetVersions) {
        if (!candVersions.has(kind)) {
          coversAll = false
          break
        }
      }
      if (!coversAll) continue
    }

    const rawCandArtist = candidate['artist']?.toString().trim() ?? ''
    const candArtistTokens = splitNormalizedArtistTokens(rawCandArtist)
    if (candArtistTokens.length === 0) continue
    const artistOverlap = candArtistTokens.some((token) => targetArtistSet.has(token))
    if (!artistOverlap) continue

    const candDuration = durationOf(candidate)
    let durationBonus = 0
    if (
      targetDuration > CHKSZ_MATCH_MIN_VALID_DURATION_MS &&
      candDuration > CHKSZ_MATCH_MIN_VALID_DURATION_MS
    ) {
      const diffMs = Math.abs(targetDuration - candDuration)
      if (diffMs > CHKSZ_EXACT_MATCH_MAX_DURATION_DIFF_MS) continue
      durationBonus = Math.max(0, CHKSZ_MATCH_MAX_DURATION_BONUS - Math.floor(diffMs / 1000))
    }

    const exactArtist = normalizeArtistDedupeKey(rawCandArtist) === targetArtistFull
    const exactVersion = candVersions.size === targetVersions.size
    const score =
      (exactArtist ? CHKSZ_MATCH_SCORE_EXACT_ARTIST : CHKSZ_MATCH_SCORE_PARTIAL_ARTIST) +
      (exactVersion ? CHKSZ_MATCH_SCORE_EXACT_VERSION : 0) +
      durationBonus

    if (score > bestScore) {
      bestScore = score
      best = candidate
    }
  }

  return best
}

/**
 * 为 `meting:kugou:*` 下载从 ChKSz 酷狗/QQ 候选中挑选**严格精确匹配**的曲目。
 */
export function pickExactChkszDownloadMatch(
  target: RawSong,
  candidates: readonly RawSong[],
): RawSong | null {
  return pickExactDownloadMatchByPredicate(
    target,
    candidates,
    (candId) =>
      ChkszMusicClient.isChkszKugouSongId(candId) || ChkszMusicClient.parseQqSongId(candId) != null,
  )
}

/**
 * 为跨源下载桥接从网易云候选中挑选**严格精确匹配**的曲目。
 */
export function pickExactNeteaseDownloadMatch(
  target: RawSong,
  candidates: readonly RawSong[],
): RawSong | null {
  return pickExactDownloadMatchByPredicate(target, candidates, (candId) => {
    if (ChkszMusicClient.parseSongId(candId) != null) return true
    const gds = GdStudioMusicClient.parseSongId(candId)
    return gds != null && gds[0] === 'netease'
  })
}

export function bestMetadataMatch(
  target: RawSong,
  candidates: RawSong[],
): RawSong | null {
  let bestScore = -1
  let best: RawSong | null = null
  for (const candidate of candidates) {
    if (candidate['resultType']?.toString() === 'playlist') continue
    const score = matchScore(target, candidate)
    if (score > bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return bestScore <= 0 ? null : best
}

export function bestBilibiliMatch(
  target: RawSong,
  candidates: RawSong[],
): RawSong | null {
  let bestScore = -1
  let best: RawSong | null = null
  const targetTitle = target['title']?.toString() ?? ''
  for (const candidate of candidates) {
    if (candidate['resultType']?.toString() === 'playlist') continue
    const candidateTitle = candidate['title']?.toString() ?? ''
    if (isHardExcludedInstrumental(targetTitle, candidateTitle)) continue
    const score = matchScore(target, candidate)
    if (score > bestScore) {
      bestScore = score
      best = candidate
    }
  }
  return bestScore <= 0 ? null : best
}

/** 目标不是纯音乐时，硬排除伴奏/纯音乐候选 */
function isHardExcludedInstrumental(
  targetTitle: string,
  candidateTitle: string,
): boolean {
  if (containsAnyMarker(targetTitle, HARD_INSTRUMENTAL_MARKERS)) return false
  return containsAnyMarker(candidateTitle, HARD_INSTRUMENTAL_MARKERS)
}

function containsAnyMarker(text: string, markers: string[]): boolean {
  const normalized = text.toLowerCase()
  return markers.some((m) => normalized.includes(m.toLowerCase()))
}

function withBilibiliPlaybackSource(song: RawSong): RawSong {
  return { ...song, playbackSource: 'bilibili', playbackSourceLabel: 'B站' }
}

function withSourceLabel(item: RawSong): RawSong {
  const sourceLabel = item['sourceLabel']?.toString().trim() ?? ''
  if (sourceLabel !== '') return item
  return { ...item, sourceLabel: sourceLabelFor(item['source']?.toString() ?? '') }
}

export function matchScore(target: RawSong, candidate: RawSong): number {
  const targetTitle = normalized(target['title'])
  const targetArtist = normalized(target['artist'])
  const candidateTitle = normalized(candidate['title'])
  const candidateArtist = normalized(candidate['artist'])
  let score = 0

  if (targetTitle !== '' && candidateTitle.includes(targetTitle)) score += 60
  if (targetTitle !== '' && targetTitle.includes(candidateTitle)) score += 55

  if (
    targetArtist !== '' &&
    (candidateTitle.includes(targetArtist) || candidateArtist.includes(targetArtist))
  ) {
    score += 24
  }

  const durationDelta = Math.abs(durationOf(target) - durationOf(candidate))
  if (durationDelta <= 5000) {
    score += 20
  } else if (durationDelta <= 45000) {
    score += 10
  } else if (durationOf(target) > 0 && durationOf(candidate) > durationOf(target) * 2) {
    score -= 70
  }

  if (/(合集|歌单|playlist)/i.test(candidate['title']?.toString() ?? '')) score -= 18
  if (containsAnyMarker(candidate['title']?.toString() ?? '', SOFT_DOWNGRADE_MARKERS)) {
    score -= 18
  }
  return score
}

function isMetingId(id: string): boolean {
  return id.startsWith('meting:')
}

function isChkszCrossSourceSongId(id: string): boolean {
  return (
    ChkszMusicClient.parseQqSongId(id) != null ||
    ChkszMusicClient.parseKugouSongId(id) != null
  )
}

function hasUsableLyric(value: unknown): boolean {
  return isUsableLyric(value?.toString() ?? '')
}

function usableLyricText(value: unknown): string {
  const text = value?.toString() ?? ''
  return isUsableLyric(text) ? text : ''
}

function httpsUrlOf(value: unknown): string {
  const text = value?.toString().trim() ?? ''
  if (text === '') return ''
  if (text.startsWith('https://')) return text
  if (text.startsWith('http://')) return `https://${text.substring('http://'.length)}`
  return ''
}

function hasCrossSourceLyricsAndCover(row: RawSong | null | undefined): boolean {
  if (row == null) return false
  return hasUsableLyric(row['lyrics']) && httpsUrlOf(row['coverUrl']) !== ''
}

function mergeChkszCrossSourceFields(
  id: string,
  cached: RawSong | undefined,
  rows: Array<RawSong | null | undefined>,
): RawSong {
  const merged: RawSong = { ...(cached ?? {}), id }
  const qqMid = ChkszMusicClient.parseQqSongId(id)
  if (!hasUsefulText(merged['resultType'])) merged['resultType'] = 'song'
  if (!hasUsefulText(merged['source'])) merged['source'] = qqMid != null ? 'qqmusic' : 'kugou'
  if (!hasUsefulText(merged['sourceLabel'])) {
    merged['sourceLabel'] = qqMid != null ? 'ChKSz · QQ音乐' : 'ChKSz · 酷狗'
  }
  if (!hasUsefulText(merged['metaSource'])) merged['metaSource'] = 'ChKSz'
  if (!hasUsefulText(merged['playbackSource'])) merged['playbackSource'] = 'chksz'
  if (qqMid != null && !hasUsefulText(merged['mid'])) merged['mid'] = qqMid

  for (const row of rows) {
    if (row == null) continue
    if (!hasUsableLyric(merged['lyrics'])) {
      const lyrics = usableLyricText(row['lyrics'])
      if (lyrics !== '') merged['lyrics'] = lyrics
    }
    if (!hasUsefulText(merged['coverUrl'])) {
      const cover = httpsUrlOf(row['coverUrl'])
      if (cover !== '') merged['coverUrl'] = cover
    }
  }
  return merged
}

function isMetingCollectionId(id: string): boolean {
  return id.startsWith('meting-artist:') || id.startsWith('meting-playlist:')
}

function dedupePlaylistSongs(playlist: RawSong): RawSong {
  const rawSongs = playlist['songs']
  if (!Array.isArray(rawSongs)) return playlist
  const seen = new Set<string>()
  const unique: RawSong[] = []
  for (const entry of rawSongs) {
    if (entry == null || typeof entry !== 'object') continue
    const song = entry as RawSong
    const resultType = song['resultType']?.toString().trim() ?? ''
    if (resultType === 'artist' || resultType === 'playlist') continue
    const id = song['id']?.toString().trim() ?? ''
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    unique.push(song)
  }
  if (unique.length === rawSongs.length) return playlist
  const next: RawSong = { ...playlist, songs: unique }
  if (typeof playlist['songCount'] === 'number' && playlist['songCount'] === rawSongs.length) {
    next['songCount'] = unique.length
  }
  return next
}

function isLikelyBilibiliSource(song: RawSong): boolean {
  const id = song['id']?.toString() ?? ''
  const source = song['source']?.toString() ?? ''
  return id.startsWith('bilibili:') || source.includes('bilibili')
}

function looksLikePlaylistQuery(query: string): boolean {
  const n = normalized(query)
  return n.includes('歌单') || n.includes('合集') || n.includes('playlist')
}

function sourceLabelFor(source: string): string {
  if (source.includes('tencent') || source.includes('qqmusic')) return '腾讯音乐'
  if (source.includes('kugou')) return '酷狗音乐'
  if (source.includes('bilibili')) return 'B站'
  return source === '' ? '' : source
}

function hasUsefulText(value: unknown, placeholder = ''): boolean {
  const text = value?.toString().trim() ?? ''
  return text !== '' && (placeholder === '' || text !== placeholder)
}

function hasUsefulDuration(song: RawSong): boolean {
  const d = durationOf(song)
  return d > 0 && d < 12 * 3600 * 1000
}

function hasUsableTitle(song: RawSong): boolean {
  return hasUsefulText(song['title'], '未知歌曲')
}

function isUsefulField(key: string, value: unknown): boolean {
  if (value == null) return false
  if (key === 'title') return hasUsefulText(value, '未知歌曲')
  if (key === 'artist') return hasUsefulText(value, '未知艺人')
  if (key === 'duration') return durationOf({ duration: value }) > 0
  if (key === 'neteaseFee') return typeof value === 'number' && Number.isFinite(value) && value >= 0
  if (Array.isArray(value)) return value.length > 0
  return hasUsefulText(value)
}

function mergeCachedEntry(base: RawSong, patch: RawSong | undefined | null): RawSong {
  if (patch == null) return base
  const merged: RawSong = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'id') continue
    if (!isUsefulField(key, value)) continue
    merged[key] = value
  }
  return merged
}

export function cleanSearchTitle(value: unknown): string {
  return (
    value
      ?.toString()
      .replace(/<[^>]+>/g, '')
      .replace(/【[^】]*】/g, ' ')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/〈[^〉]*〉/g, ' ')
      .replace(/「[^」]*」/g, ' ')
      .replace(/『[^』]*』/g, ' ')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/（[^）]*）/g, ' ')
      .replace(/\{[^}]*\}/g, ' ')
      .replace(
        /(官方|完整版|歌词版?|高音质|无损音质|高品质|HQ|HiFi|Hi-Res|现场版?|live|mv|cover|翻唱|伴奏|remix|重制|混音|纯音乐|背景音乐|BGM|bgm|单人|独奏|乐器|钢琴|吉他|古筝|二胡|小提琴|循环|单曲循环|合集|歌单|精选|串烧|盘点|超清|高清|4k|8k|60fps|60帧|画质|修复|收藏级|我是歌手|中国好声音|歌手|蒙面唱将|动态歌词|滚动歌词|歌词版?|字幕|CC字幕|竖屏|横屏|可视化|推荐|热门|新歌|经典|怀旧|伤感|治愈|车载|驾驶|跑步|运动|学习|工作|好听|循环播放|单曲|神曲|片段|节选|精华|完整|全长)/gi,
        ' ',
      )
      .replace(/[・·•]/g, ' ')
      .replace(/[｜|/\\]+/g, ' ')
      .replace(/\s*[-—–]+\s*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() ?? ''
  )
}

export function metadataTitleCandidates(value: unknown): string[] {
  const raw = value?.toString() ?? ''
  const candidates: string[] = []

  const add = (item: string) => {
    const cleaned = cleanSearchTitle(item)
    const n = normalized(cleaned)
    if (n === '' || n.length < 2) return
    if (/^(gem|邓紫棋|周杰伦|林俊杰|张杰|周深)$/i.test(cleaned.trim())) return
    if (!candidates.some((existing) => normalized(existing) === n)) {
      candidates.push(cleaned)
    }
  }

  for (const part of raw.split(/[｜|/\\]+/)) add(part)
  for (const part of raw.split(/\s+-\s+|\s+—\s+|\s+_\s+/)) add(part)
  add(raw)

  candidates.sort((a, b) => normalized(a).length - normalized(b).length)
  return candidates
}

function normalized(value: unknown): string {
  return (
    value
      ?.toString()
      .toLowerCase()
      .replace(/\s+/g, '')
      .replace(/[^一-龥a-z0-9]/g, '') ?? ''
  )
}

const MMSS_DURATION = /^(\d+):([0-5]?\d)$/

export function durationOf(song: RawSong): number {
  const value = song['duration']
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : 0
  if (value == null) return 0
  const text = value.toString().trim()
  if (text === '') return 0
  const mmss = MMSS_DURATION.exec(text)
  if (mmss != null) {
    const minutes = Number.parseInt(mmss[1], 10)
    const seconds = Number.parseInt(mmss[2], 10)
    return (minutes * 60 + seconds) * 1000
  }
  if (text.includes(':')) return 0
  const ms = Number.parseInt(text, 10)
  return Number.isFinite(ms) ? ms : 0
}

export function canonicalBilibiliPlaybackId(id: string): string {
  if (!id.startsWith('bilibili:')) return id
  const parts = id.split(':')
  if (parts.length < 2) return id
  const pageText = parts.length > 2 ? parts[2] : '1'
  const page = Number.parseInt(pageText.replace(/^[pP]/, ''), 10) || 1
  return `bilibili:${parts[1]}:p${page < 1 ? 1 : page}`
}

function isSongResult(item: RawSong): boolean {
  const type = item['resultType']?.toString().trim() ?? ''
  return type === '' || type === 'song'
}

interface BilibiliLyricContextProvider {
  getLyricContext(
    song: RawSong,
    options?: { deadline?: number },
  ): Promise<BilibiliLyricContext | null>
}

function hasLyricContext(
  provider: MusicProvider,
): provider is MusicProvider & BilibiliLyricContextProvider {
  return typeof (provider as Partial<BilibiliLyricContextProvider>).getLyricContext === 'function'
}

function lyricTargetFor(rawTitle: string, durationMs: number): LyricMatchTarget {
  const parsed = parseBilibiliTitle(rawTitle)
  const titles: string[] = []
  const seen = new Set<string>()
  for (const title of [parsed.title, ...parsed.alternateTitles, ...parsed.searchTitles]) {
    const text = title.trim()
    if (text === '' || seen.has(text.toLowerCase())) continue
    seen.add(text.toLowerCase())
    titles.push(text)
    if (titles.length >= 4) break
  }
  return {
    titles,
    artistHints: parsed.artistHints,
    artistCandidates: parsed.artistCandidates,
    versions: parsed.versions,
    durationMs,
  }
}

function hasLyricArtistEvidence(target: LyricMatchTarget): boolean {
  if (target.artistHints.length > 0) return true
  const primary = normalizeLyricTitle(target.titles[0] ?? '')
  return target.artistCandidates.some((artist) => {
    const key = normalizeLyricTitle(artist)
    return key !== '' && key !== primary
  })
}

function provisionalLyricsResult(lyrics: string, note: string): LyricsResult {
  return {
    lyrics,
    ...(segmentHasTimedLines(lyrics, 0, Number.MAX_SAFE_INTEGER) ? { estimated: true } : {}),
    note,
  }
}

function candidateFromChksz(row: RawSong): LyricCandidate | null {
  const id = row['id']?.toString().trim() ?? ''
  const neteaseId = ChkszMusicClient.parseSongId(id)
  if (neteaseId == null || neteaseId === '') return null
  return {
    neteaseId,
    title: row['title']?.toString() ?? '',
    artist: row['artist']?.toString() ?? '',
    durationMs: durationOf(row),
    album: row['album']?.toString() ?? '',
    options: [{ provider: 'chksz', lyricId: neteaseId }],
  }
}

function candidateFromMeting(row: RawSong): LyricCandidate | null {
  const id = row['id']?.toString().trim() ?? ''
  if (!id.startsWith('meting:tencent:')) return null
  const title = row['title']?.toString() ?? ''
  if (title.trim() === '') return null
  return {
    neteaseId: '',
    title,
    artist: row['artist']?.toString() ?? '',
    durationMs: durationOf(row),
    album: row['album']?.toString() ?? '',
    options: [{ provider: 'meting', lyricId: id }],
  }
}

function candidateFromNetease(row: RawSong): LyricCandidate | null {
  const neteaseId = row['url_id']?.toString().trim() || ''
  if (neteaseId === '') return null
  const lyricId = row['lyric_id']?.toString().trim() || neteaseId
  return {
    neteaseId,
    title: row['title']?.toString() ?? '',
    artist: row['artist']?.toString() ?? '',
    durationMs: durationOf(row),
    album: row['album']?.toString() ?? '',
    options: [{ provider: 'netease', lyricId }],
  }
}

type LyricFetchProvider = NeteaseLyricProvider | 'meting' | 'chksz-qq'

function lyricProviderLabel(provider: LyricFetchProvider): string {
  if (provider === 'meting') return 'Meting · 腾讯'
  if (provider === 'chksz-qq') return 'ChKSz · QQ音乐'
  return neteaseLyricProviderLabel(provider)
}

interface FetchedLyrics {
  lyrics: string
  provider: LyricFetchProvider | null
}

function isUploaderName(artist: string): boolean {
  return /^(up主|up|哔哩哔哩|bilibili)$/i.test(artist.trim())
}

function metingBackupFor(
  candidate: LyricCandidate,
  candidates: LyricCandidate[],
): LyricCandidate | null {
  if (candidates.length === 0) return null
  const target: LyricMatchTarget = {
    titles: [candidate.title],
    artistHints: candidate.artist.trim() === '' ? [] : [candidate.artist],
    artistCandidates: [],
    versions: detectVersionKinds(candidate.title),
    durationMs: candidate.durationMs,
  }
  return chooseLyricCandidate(target, candidates).candidate
}

function lyricSourceSummary(providers: Array<LyricFetchProvider | null>): string {
  const unique = [...new Set(providers.filter((item): item is LyricFetchProvider => item != null))]
  return unique.map(lyricProviderLabel).join(' + ')
}

async function mapBounded<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from(
    { length: Math.max(1, Math.min(limit, items.length)) },
    async () => {
      while (true) {
        const index = next
        next += 1
        if (index >= items.length) return
        results[index] = await fn(items[index] as T)
      }
    },
  )
  await Promise.all(workers)
  return results
}

function collectWithGrace<T>(
  tasks: ReadonlyArray<Promise<T> | null>,
  isHit: (value: T) => boolean,
  options: {
    softMs: number
    graceMs: number
    multiHitGraceMs?: number
    extendedMs: number
    canSkipExtended?: () => boolean
  },
): Promise<Array<T | null>> {
  const results: Array<T | null> = tasks.map(() => null)
  let pending = tasks.filter((task) => task != null).length
  if (pending === 0) return Promise.resolve(results)

  return new Promise<Array<T | null>>((resolve) => {
    let finished = false
    let hitCount = 0
    let inExtendedWait = false
    let graceDeadline = 0
    let softTimer: ReturnType<typeof setTimeout> | null = null
    let graceTimer: ReturnType<typeof setTimeout> | null = null
    let extendedTimer: ReturnType<typeof setTimeout> | null = null

    const clearAll = (): void => {
      if (softTimer != null) clearTimeout(softTimer)
      if (graceTimer != null) clearTimeout(graceTimer)
      if (extendedTimer != null) clearTimeout(extendedTimer)
      softTimer = null
      graceTimer = null
      extendedTimer = null
    }

    const done = (): void => {
      if (finished) return
      finished = true
      clearAll()
      resolve(results)
    }

    const scheduleGrace = (delayMs: number): void => {
      const safeDelay = Math.max(0, delayMs)
      const nextDeadline = Date.now() + safeDelay
      if (graceTimer != null && nextDeadline >= graceDeadline) return
      if (graceTimer != null) clearTimeout(graceTimer)
      graceDeadline = nextDeadline
      graceTimer = setTimeout(() => {
        graceTimer = null
        done()
      }, safeDelay)
    }

    softTimer = setTimeout(() => {
      softTimer = null
      if (
        hitCount > 0 ||
        pending === 0 ||
        options.extendedMs <= 0 ||
        options.canSkipExtended?.() === true
      ) {
        done()
        return
      }
      inExtendedWait = true
      extendedTimer = setTimeout(() => {
        extendedTimer = null
        done()
      }, options.extendedMs)
    }, options.softMs)

    tasks.forEach((task, index) => {
      if (task == null) return
      task.then(
        (value) => {
          if (finished) return
          results[index] = value
          pending -= 1
          if (isHit(value)) {
            hitCount += 1
            if (inExtendedWait || pending === 0) {
              done()
              return
            }
            if (hitCount === 1) {
              scheduleGrace(options.graceMs)
            } else if (hitCount >= 2 && options.multiHitGraceMs != null) {
              scheduleGrace(options.multiHitGraceMs)
            }
            return
          }
          if (pending === 0) done()
        },
        () => {
          if (finished) return
          pending -= 1
          if (pending === 0) done()
        },
      )
    })
  })
}

function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return Promise.resolve(null)
  return new Promise<T | null>((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, ms)
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

function firstUsable(
  promises: Promise<FetchedLyrics>[],
  ms: number,
): Promise<FetchedLyrics | null> {
  if (promises.length === 0 || ms <= 0) return Promise.resolve(null)
  return new Promise<FetchedLyrics | null>((resolve) => {
    let pending = promises.length
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, ms)
    const settleEmpty = (): void => {
      if (settled) return
      pending -= 1
      if (pending === 0) {
        settled = true
        clearTimeout(timer)
        resolve(null)
      }
    }
    for (const promise of promises) {
      void promise.then((result) => {
        if (settled) return
        if (result.lyrics !== '') {
          settled = true
          clearTimeout(timer)
          resolve(result)
          return
        }
        settleEmpty()
      }, settleEmpty)
    }
  })
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error as Error)
      },
    )
  })
}

function withMetadataBudget<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (ms <= 0 || !Number.isFinite(ms)) return promise
  return withTimeout(promise, ms)
}
