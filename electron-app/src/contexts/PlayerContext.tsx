/**
 * 播放引擎 —— 移植 BiliMusic PlayerContext 的抗抖动设计：
 * - 单例 HTMLAudioElement + AbortController source 生命周期（晚到结果不得生效）
 * - error 立即 recover；stalled/waiting 12s 看门狗 → recover（每首歌最多 2 次，续播进度）
 * - waitForMetadata 20s 超时；play() 12s 超时（CDN 挂死时 play() 会永远 pending）
 * - 切歌/暂停 150ms smoothstep 音量斜坡防爆音
 * - >15min 长音频断点记忆（localStorage，容量 200，LRU）
 * - B 站等 headers 非空的 URL 直接流播（主进程 session 已注入 Referer，见 electron/headers.ts）
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import type { RawSong } from '../services/musicProvider'
import { PlayMode, type LyricsResult, type PlaybackUrl } from '../services/models'
import { isUsableLyric } from '../services/lyricText'
import { getServices } from '../services/runtime'
import { casualListen } from '../state/casualListen'
import {
  createNextTrackPrefetchCache,
  selectNextTrackToPrefetch,
  type NextTrackPrefetchCache,
} from '../state/nextTrackPrefetch'
import {
  computeNextIndex,
  pushShuffleHistory,
  queueKey,
  resolvePrevious,
} from '../state/playbackQueue'
import {
  clearQueueKeepingCurrent,
  insertQueueNextEntries,
  moveQueueEntry,
  removeQueueEntry,
} from '../state/queueTransitions'
import { toSong } from '../state/songUtils'
import { describeAudioMediaError, formatUserError } from '../state/errorMessage'

// ---------------- 断点记忆 ----------------

const BOOKMARK_KEY = 'imusic:playBookmarks'
const BOOKMARK_MIN_DURATION = 15 * 60 // >15min 才记忆
const BOOKMARK_CAPACITY = 200
const BOOKMARK_SAVE_INTERVAL_MS = 5000

type BookmarkMap = Record<string, { position: number; updatedAt: number }>

function loadBookmarks(): BookmarkMap {
  try {
    const raw = localStorage.getItem(BOOKMARK_KEY)
    return raw ? (JSON.parse(raw) as BookmarkMap) : {}
  } catch {
    return {}
  }
}

function readBookmark(songId: string): number {
  return loadBookmarks()[songId]?.position ?? 0
}

function writeBookmark(songId: string, position: number): void {
  const map = loadBookmarks()
  map[songId] = { position, updatedAt: Date.now() }
  // LRU 裁剪
  const entries = Object.entries(map).sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  const trimmed = Object.fromEntries(entries.slice(0, BOOKMARK_CAPACITY))
  try {
    localStorage.setItem(BOOKMARK_KEY, JSON.stringify(trimmed))
  } catch {
    /* 存储满等异常忽略 */
  }
}

function clearBookmark(songId: string): void {
  const map = loadBookmarks()
  if (!(songId in map)) return
  delete map[songId]
  try {
    localStorage.setItem(BOOKMARK_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

// ---------------- 音量斜坡（150ms smoothstep） ----------------

// 坑：requestAnimationFrame 只跟着「可见的」页面走。窗口最小化 / 被遮挡 /
// 切到别的 Space 时，Chromium 会停发 rAF —— tick 再也不执行，斜坡永远到不了终点，
// done() 不被调用，fadeVolume 后面那句 startSource(song, bookmark) 就永不执行：
// 表现为「最小化时用全局热键切歌毫无反应」（footer 歌名变了，audio.src 一直是空、
// 进度停在 0:00）。所以除了 rAF 之外必须挂一个挂钟兜底定时器强制收尾。
const FADE_MS = 150

function fadeVolume(
  audio: HTMLAudioElement,
  from: number,
  to: number,
  durationMs: number,
  done: () => void,
): () => void {
  if (durationMs <= 0 || from === to) {
    audio.volume = to
    done()
    return () => {}
  }
  const start = performance.now()
  let raf = 0
  let timer = 0
  // rAF 的 tick 到点、兜底定时器到点、外部 cancel 三者会竞争，用 finished 保证收尾恰好一次
  let finished = false

  const finish = () => {
    if (finished) return
    finished = true
    if (raf) cancelAnimationFrame(raf)
    if (timer) clearTimeout(timer)
    audio.volume = to // 隐藏时直接一步到位，不做斜坡
    done()
  }

  const tick = (now: number) => {
    if (finished) return
    const t = Math.min(1, (now - start) / durationMs)
    const s = t * t * (3 - 2 * t) // smoothstep
    audio.volume = from + (to - from) * s
    if (t < 1) {
      raf = requestAnimationFrame(tick)
    } else {
      finish()
    }
  }

  raf = requestAnimationFrame(tick)
  // 可见时 rAF 先到点；隐藏时 rAF 被停发，由这个定时器兜底收尾
  timer = window.setTimeout(finish, durationMs + 50)

  return () => {
    // 被外部取消（playSong/togglePlay 会先 cancel 上一次斜坡）后不得再触发 done()
    if (finished) return
    finished = true
    if (raf) cancelAnimationFrame(raf)
    if (timer) clearTimeout(timer)
  }
}

// ---------------- 超时工具 ----------------

function withTimeout<T>(promise: Promise<T>, ms: number, timeoutMessage: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) =>
      setTimeout(() => reject(new Error(timeoutMessage)), ms),
    ),
  ])
}

function waitForMetadata(audio: HTMLAudioElement, timeoutMs: number): Promise<void> {
  if (audio.readyState >= 1) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('音频加载超时，请稍后重试'))
    }, timeoutMs)
    const onLoaded = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error(describeAudioMediaError(audio.error)))
    }
    const cleanup = () => {
      clearTimeout(timer)
      audio.removeEventListener('loadedmetadata', onLoaded)
      audio.removeEventListener('error', onError)
    }
    audio.addEventListener('loadedmetadata', onLoaded)
    audio.addEventListener('error', onError)
  })
}

// ---------------- 歌词状态与元数据合并纯函数 ----------------

export type LyricsStatus = 'idle' | 'loading' | 'loaded' | 'empty' | 'timeout'

/** 歌词加载超时（对齐 PC/移动端 15s） */
export const LYRICS_TIMEOUT_MS = 15_000
/** 异步封面补全超时（不阻塞播放） */
const COVER_TIMEOUT_MS = 8_000
const LYRICS_TIMEOUT_SENTINEL = Symbol('lyrics-timeout')

/**
 * 允许回写曲库与队列的歌词元数据字段白名单。
 * 绝不放行 id / title / artist / source / coverUrl 等非白名单键，防止脏 cache 键污染歌曲身份。
 */
export const LYRICS_CACHE_KEYS = [
  'lyricsAlgorithm',
  'lyricsSource',
  'lyricsBvid',
  'lyricsCid',
  'lyricsPage',
  'lyricsKind',
  'lyricsEstimated',
] as const

export function pickLyricsCacheFields(
  cache: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  if (cache == null) return picked
  for (const key of LYRICS_CACHE_KEYS) {
    if (cache[key] !== undefined) picked[key] = cache[key]
  }
  return picked
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function rawFieldText(song: RawSong, key: string): string {
  const value = song[key]
  if (value == null) return ''
  return String(value).trim()
}

function normalizeCoverUrl(raw: unknown): string {
  if (raw == null) return ''
  const text = String(raw).trim()
  if (text === '') return ''
  try {
    const parsed = new URL(text)
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      parsed.hostname === '' ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return ''
    }
    return text
  } catch {
    return ''
  }
}

export interface PlaybackMetadataPatch {
  resolvedId?: string
  coverUrl?: string
}

/**
 * 合并取链/异步详情返回的播放元数据（playbackId / coverUrl）：
 * - resolvedId 非空时写入 playbackId；
 * - coverUrl 非空且当前曲缺封面时才写入 coverUrl（绝不用空串或新值覆盖已有封面）；
 * - 返回合并后的歌曲对象与用于 library.updateStoredSong 的最小补丁（无改动时返回原引用与 null）。
 */
export function mergePlaybackMetadata(
  song: RawSong,
  meta: PlaybackMetadataPatch,
): { song: RawSong; storedPatch: Record<string, unknown> | null } {
  const nextResolvedId = typeof meta.resolvedId === 'string' ? meta.resolvedId.trim() : ''
  const nextCoverUrl = typeof meta.coverUrl === 'string' ? meta.coverUrl.trim() : ''
  const existingPlaybackId = rawFieldText(song, 'playbackId')
  const existingCover = rawFieldText(song, 'coverUrl')

  const shouldWritePlaybackId = nextResolvedId !== '' && nextResolvedId !== existingPlaybackId
  const shouldWriteCover = nextCoverUrl !== '' && existingCover === ''

  if (!shouldWritePlaybackId && !shouldWriteCover) {
    return { song, storedPatch: null }
  }

  const patchFields: Record<string, unknown> = {}
  if (shouldWritePlaybackId) patchFields['playbackId'] = nextResolvedId
  if (shouldWriteCover) patchFields['coverUrl'] = nextCoverUrl

  const nextSong: RawSong = {
    ...song,
    ...patchFields,
    ...(isPlainRecord(song['extra'])
      ? { extra: { ...song['extra'], ...patchFields } }
      : {}),
  }

  const id = rawFieldText(song, 'id')
  const source = rawFieldText(song, 'source')
  const storedPatch =
    id !== ''
      ? {
          id,
          ...(source !== '' ? { source } : {}),
          ...patchFields,
        }
      : null

  return { song: nextSong, storedPatch }
}

/**
 * 将精确可缓存歌词与白名单元数据合并进歌曲对象，并生成曲库回写最小补丁。
 */
export function applyLyricsCacheToSong(
  song: RawSong,
  lyrics: string,
  cache: Record<string, unknown> | undefined,
): { song: RawSong; storedPatch: Record<string, unknown> | null } {
  const text = lyrics.trim()
  if (text === '') return { song, storedPatch: null }

  const cacheFields = pickLyricsCacheFields(cache)
  const lyricsPatch: Record<string, unknown> = { ...cacheFields, lyrics: text }
  const nextSong: RawSong = {
    ...song,
    ...lyricsPatch,
    ...(isPlainRecord(song['extra'])
      ? { extra: { ...song['extra'], ...lyricsPatch } }
      : {}),
  }

  const id = rawFieldText(song, 'id')
  const source = rawFieldText(song, 'source')
  const storedPatch =
    id !== ''
      ? {
          ...cacheFields,
          id,
          ...(source !== '' ? { source } : {}),
          lyrics: text,
        }
      : null

  return { song: nextSong, storedPatch }
}

// ---------------- Context ----------------

export type QueueTag = 'default' | 'casual'

export interface PlayerState {
  currentSong: RawSong | null
  queue: RawSong[]
  currentIndex: number
  queueTag: QueueTag
  isPlaying: boolean
  isLoading: boolean
  volume: number
  /** 静音（音量保留在 lastVolume，取消静音时恢复） */
  isMuted: boolean
  playMode: PlayMode
  lyrics: string
  lyricsStatus: LyricsStatus
  lyricsEstimated: boolean
  lyricsNote: string
  error: string | null
}

export interface PlayerActions {
  playSong: (song: RawSong, queue?: RawSong[], options?: { queueTag?: QueueTag }) => void
  /** 跳到队列中指定下标（播放队列抽屉用） */
  playAt: (index: number) => void
  /** 追加到队尾 */
  enqueue: (song: RawSong) => void
  /** 按顺序批量追加到队尾 */
  enqueueBatch: (songs: readonly RawSong[]) => void
  /** 插入当前曲之后，不切歌；空队列时插队首 */
  enqueueNext: (song: RawSong) => void
  /** 批量按顺序插到当前曲之后，不切歌 */
  enqueueNextBatch: (songs: readonly RawSong[]) => void
  /** 从队列移除指定项 */
  removeAt: (index: number) => void
  /** 清空队列但保留当前曲继续播放；无当前曲则清空 */
  clearQueue: () => void
  /** 拖拽排序，同步修正 currentIndex 与 shuffleHistory */
  moveInQueue: (from: number, to: number) => void
  togglePlay: () => void
  next: () => void
  prev: () => void
  seek: (seconds: number) => void
  setVolume: (v: number) => void
  /** 音量增减一步（快捷键用，步长 0.08 对齐 Flutter playbackVolumeStep） */
  stepVolume: (delta: number) => void
  toggleMute: () => void
  setPlayMode: (mode: PlayMode) => void
  cyclePlayMode: () => void
  /** 重新触发当前曲歌词加载 */
  retryLyrics: () => void
}

const PlayerContext = createContext<(PlayerState & PlayerActions) | null>(null)

/**
 * 播放进度单独一条 context —— 刻意的性能分层。
 *
 * `timeupdate` 大约每 250ms 触发一次，如果 currentTime/duration 摆在主 context 里，
 * 那么每次进度推进都会换掉整个 value 对象，所有 usePlayer() 消费者（含几百行的
 * 收藏/歌单/历史列表）都跟着每秒钟重渲染 4 次 —— 只有播控栏、歌词抽屉、专注页
 * 真的需要进度值。拆开后列表只在换歌/播放状态变化时才重渲染。
 */
export interface PlayerTime {
  currentTime: number
  duration: number
}

const PlayerTimeContext = createContext<PlayerTime | null>(null)

const STALL_WATCHDOG_MS = 12000
const MAX_RECOVER_PER_SONG = 2
const METADATA_TIMEOUT_MS = 20000
const PLAY_TIMEOUT_MS = 12000
/** 单次 startSource 候选节点探测总预算（避免多备用节点连环挂死导致长时间 loading） */
const CANDIDATE_TOTAL_BUDGET_MS = 45000

function songKey(song: RawSong): string {
  return song['id']?.toString() ?? ''
}

function rawSongIdentity(song: RawSong): string {
  return queueKey({
    id: songKey(song),
    source: typeof song['source'] === 'string' ? song['source'] : undefined,
  })
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const sourceCtlRef = useRef<AbortController | null>(null)
  /** startSource 正在加载/探测候选流期间置 true，避免全局 audio error 事件与候选流切换/recover 双重触发 */
  const isLoadingSourceRef = useRef(false)
  const trackSerialRef = useRef(0)
  const recoverCountRef = useRef(0)
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fadeCancelRef = useRef<(() => void) | null>(null)
  const lastBookmarkSaveRef = useRef(0)
  const nextTrackPrefetchRef = useRef<NextTrackPrefetchCache | null>(null)
  if (nextTrackPrefetchRef.current == null) {
    nextTrackPrefetchRef.current = createNextTrackPrefetchCache()
  }
  const lastPrefetchAttemptTagRef = useRef('')
  /** 随机播放历史栈（记录离开的队列下标，按上一首时回溯真正播过的曲目） */
  const shuffleHistoryRef = useRef<number[]>([])

  const [currentSong, setCurrentSong] = useState<RawSong | null>(null)
  const [queue, setQueue] = useState<RawSong[]>([])
  const [currentIndex, setCurrentIndex] = useState(-1)
  const [queueTag, setQueueTag] = useState<QueueTag>('default')
  const [isPlaying, setIsPlaying] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolumeState] = useState(1)
  const [isMuted, setIsMuted] = useState(false)
  const lastVolumeRef = useRef(1)
  const [playMode, setPlayModeState] = useState<PlayMode>(PlayMode.List)
  const [lyrics, setLyrics] = useState('')
  const [lyricsStatus, setLyricsStatus] = useState<LyricsStatus>('idle')
  const [lyricsEstimated, setLyricsEstimated] = useState(false)
  const [lyricsNote, setLyricsNote] = useState('')
  const [error, setError] = useState<string | null>(null)

  // 用 ref 镜像供事件回调读取（避免闭包过期）
  const stateRef = useRef({
    currentSong,
    queue,
    currentIndex,
    queueTag,
    playMode,
    volume,
    isPlaying,
    isLoading,
    lyrics,
  })
  stateRef.current = {
    currentSong,
    queue,
    currentIndex,
    queueTag,
    playMode,
    volume,
    isPlaying,
    isLoading,
    lyrics,
  }

  const getAudio = useCallback((): HTMLAudioElement => {
    if (audioRef.current == null) {
      audioRef.current = new Audio()
      audioRef.current.preload = 'auto'
    }
    return audioRef.current
  }, [])

  const clearStallWatchdog = useCallback(() => {
    if (stallTimerRef.current != null) {
      clearTimeout(stallTimerRef.current)
      stallTimerRef.current = null
    }
  }, [])

  const clearNextTrackPrefetch = useCallback(() => {
    lastPrefetchAttemptTagRef.current = ''
    nextTrackPrefetchRef.current?.clear()
  }, [])

  /** 按身份补丁更新 currentSong 与 queue，防止并发到达的封面/歌词互相覆盖 */
  const patchSongInState = useCallback(
    (targetSong: RawSong, updater: (entry: RawSong) => RawSong) => {
      const targetIdentity = rawSongIdentity(targetSong)
      if (targetIdentity === '') return
      setCurrentSong((prev) =>
        prev != null && rawSongIdentity(prev) === targetIdentity ? updater(prev) : prev,
      )
      setQueue((prev) => {
        let changed = false
        const next = prev.map((entry) => {
          if (rawSongIdentity(entry) !== targetIdentity) return entry
          const updated = updater(entry)
          if (updated !== entry) changed = true
          return updated
        })
        return changed ? next : prev
      })
    },
    [],
  )

  /** 歌词请求序号 —— 切歌后晚到的歌词结果不得覆盖当前歌曲 */
  const lyricsSerialRef = useRef(0)

  /**
   * 歌词加载（对齐移动端/PC 歌词三态 + 15s 超时 + 白名单最小补丁回写）：
   * - 内联歌词先经 isUsableLyric 校验，有效直接置 loaded；
   * - 否则进入 loading，调用 getLyricsDetail（15s 超时）；
   * - 仅精确可缓存结果（result.cache != null 且非估算且正文非空）按白名单回写队列与曲库。
   */
  const loadLyrics = useCallback(
    async (song: RawSong, inline: string, trackSerial: number) => {
      const serial = ++lyricsSerialRef.current
      const inlineText = inline.trim()
      if (inlineText !== '' && isUsableLyric(inlineText)) {
        setLyrics(inlineText)
        setLyricsStatus('loaded')
        setLyricsEstimated(false)
        setLyricsNote('')
        return
      }

      const existing = stateRef.current.lyrics.trim()
      setLyricsStatus('loading')
      if (existing === '') {
        setLyrics('')
        setLyricsEstimated(false)
        setLyricsNote('')
      }

      let timeoutTimer: ReturnType<typeof setTimeout> | null = null
      const timeoutPromise = new Promise<typeof LYRICS_TIMEOUT_SENTINEL>((resolve) => {
        timeoutTimer = setTimeout(() => resolve(LYRICS_TIMEOUT_SENTINEL), LYRICS_TIMEOUT_MS)
      })

      try {
        const raced = await Promise.race<LyricsResult | typeof LYRICS_TIMEOUT_SENTINEL>([
          getServices().music.getLyricsDetail(song),
          timeoutPromise,
        ])
        if (timeoutTimer != null) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }

        if (lyricsSerialRef.current !== serial || trackSerialRef.current !== trackSerial) return
        const current = stateRef.current.currentSong
        if (current == null || rawSongIdentity(current) !== rawSongIdentity(song)) return

        if (raced === LYRICS_TIMEOUT_SENTINEL) {
          const keep = stateRef.current.lyrics.trim() !== ''
          setLyricsStatus(keep ? 'loaded' : 'timeout')
          if (!keep) {
            setLyricsEstimated(false)
            setLyricsNote('')
          }
          return
        }

        const rawText = (raced.lyrics ?? '').trim()
        const text = isUsableLyric(rawText) ? rawText : ''
        const note = raced.note?.trim() ?? ''
        const keep = stateRef.current.lyrics.trim() !== ''

        if (text === '') {
          if (keep) {
            setLyricsStatus('loaded')
          } else {
            setLyrics('')
            setLyricsStatus('empty')
            setLyricsEstimated(false)
            setLyricsNote(note)
          }
          return
        }

        console.info(`[Player] 歌词异步加载成功: ${text.split('\n').length} 行`)
        setLyrics(text)
        setLyricsStatus('loaded')
        setLyricsEstimated(raced.estimated === true)
        setLyricsNote(note)

        // 仅精确可缓存结果写回队列与曲库（白名单过滤 cache 字段）
        if (raced.cache != null && raced.estimated !== true) {
          let storedPatch: Record<string, unknown> | null = null
          patchSongInState(song, (entry) => {
            const applied = applyLyricsCacheToSong(entry, text, raced.cache)
            if (storedPatch == null) storedPatch = applied.storedPatch
            return applied.song
          })
          if (storedPatch == null) {
            storedPatch = applyLyricsCacheToSong(song, text, raced.cache).storedPatch
          }
          if (storedPatch != null) {
            void getServices().library.updateStoredSong(storedPatch).catch(() => {})
          }
        }
      } catch (e) {
        if (timeoutTimer != null) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
        if (lyricsSerialRef.current !== serial || trackSerialRef.current !== trackSerial) return
        console.warn(`[Player] 歌词加载失败: ${e instanceof Error ? e.message : String(e)}`)
        const keep = stateRef.current.lyrics.trim() !== ''
        setLyricsStatus(keep ? 'loaded' : 'empty')
        if (!keep) {
          setLyricsEstimated(false)
          setLyricsNote('')
        }
      } finally {
        if (timeoutTimer != null) clearTimeout(timeoutTimer)
      }
    },
    [patchSongInState],
  )

  /** 异步补全缺失封面（8s 超时，不阻塞播放；按信号与序号防串台） */
  const backfillCover = useCallback(
    async (song: RawSong, signal: AbortSignal, trackSerial: number) => {
      if (rawFieldText(song, 'coverUrl') !== '') return
      const id = songKey(song).trim()
      if (id === '') return

      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        const detail = await Promise.race<RawSong | null>([
          getServices().music.getSongDetail(id),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), COVER_TIMEOUT_MS)
          }),
        ])
        if (timer != null) {
          clearTimeout(timer)
          timer = null
        }
        if (signal.aborted || trackSerialRef.current !== trackSerial || detail == null) return

        const coverUrl = normalizeCoverUrl(detail['coverUrl'])
        if (coverUrl === '') return

        const current = stateRef.current.currentSong
        if (current == null || rawSongIdentity(current) !== rawSongIdentity(song)) return
        if (rawFieldText(current, 'coverUrl') !== '') return

        let storedPatch: Record<string, unknown> | null = null
        patchSongInState(song, (entry) => {
          const merged = mergePlaybackMetadata(entry, { coverUrl })
          if (storedPatch == null) storedPatch = merged.storedPatch
          return merged.song
        })
        if (storedPatch == null) {
          storedPatch = mergePlaybackMetadata(song, { coverUrl }).storedPatch
        }
        if (storedPatch != null) {
          void getServices().library.updateStoredSong(storedPatch).catch(() => {})
        }
      } catch {
        /* 封面补全失败不影响播放与歌词 */
      } finally {
        if (timer != null) clearTimeout(timer)
      }
    },
    [patchSongInState],
  )

  /** 核心：为某首歌建立播放源。resumeAt>0 表示从该进度续播 */
  const startSource = useCallback(
    async (
      song: RawSong,
      resumeAt: number,
      options?: { skipPrefetch?: boolean; isRecover?: boolean },
    ) => {
      const ctl = new AbortController()
      sourceCtlRef.current?.abort()
      sourceCtlRef.current = ctl
      isLoadingSourceRef.current = true
      const trackSerial = ++trackSerialRef.current
      const audio = getAudio()

      setIsLoading(true)
      setError(null)
      try {
        const id = songKey(song)
        const songModel = toSong(song)
        const candidateUrls: string[] = []

        // 离线优先：命中本地缓存直接播 imusic-audio://（断网可播、可 seek），跳过取链。
        const hit = (await window.imusicAPI?.cacheLookup(id).catch(() => null)) ?? null
        if (ctl.signal.aborted) return // 晚到的命中检查结果不得生效

        if (hit != null) {
          candidateUrls.push(hit.url)
          // 命中缓存时没有内联歌词，交给异步补取；离线拉取失败由 loadLyrics 自己兜底，不挡播放
          void loadLyrics(song, '', trackSerial)
          void backfillCover(song, ctl.signal, trackSerial)
        } else {
          // 未命中离线缓存 → 优先消费单槽位下一首预解析结果，未命中再实时取链
          let playUrl: PlaybackUrl | null = null
          if (options?.skipPrefetch !== true) {
            try {
              playUrl = (await nextTrackPrefetchRef.current?.consume(songModel)) ?? null
            } catch {
              playUrl = null
            }
            if (ctl.signal.aborted) return
          }
          if (playUrl == null || playUrl.url.trim() === '') {
            // 传入整首 song，保留冷启动回退元数据（标题/歌手等）
            playUrl = await getServices().music.getPlayUrl(song)
            if (ctl.signal.aborted) return // 晚到的取链结果不得生效
          }

          // 回写 playbackId 与缺失封面到当前曲、队列与曲库
          const { song: enrichedSong, storedPatch } = mergePlaybackMetadata(song, {
            resolvedId: playUrl.resolvedId,
            coverUrl: playUrl.coverUrl,
          })
          if (enrichedSong !== song) {
            patchSongInState(song, (entry) =>
              mergePlaybackMetadata(entry, {
                resolvedId: playUrl.resolvedId,
                coverUrl: playUrl.coverUrl,
              }).song,
            )
          }
          if (storedPatch != null) {
            void getServices().library.updateStoredSong(storedPatch).catch(() => {})
          }

          candidateUrls.push(playUrl.url)
          if (Array.isArray(playUrl.fallbackUrls)) {
            for (const backup of playUrl.fallbackUrls) {
              const trimmed = backup.trim()
              if (trimmed !== '' && !candidateUrls.includes(trimmed)) {
                candidateUrls.push(trimmed)
              }
            }
          }
          void loadLyrics(enrichedSong, playUrl.lyrics ?? '', trackSerial)
          if (rawFieldText(enrichedSong, 'coverUrl') === '') {
            void backfillCover(enrichedSong, ctl.signal, trackSerial)
          }
        }

        if (candidateUrls.length === 0) {
          throw new Error('未获取到可用的播放地址')
        }

        // 依次尝试主链与同曲备用流（如 B 站其他镜像 CDN），单节点异常时无缝切换
        let lastCandidateError: unknown = null
        let started = false
        const probeDeadline = Date.now() + CANDIDATE_TOTAL_BUDGET_MS
        for (let idx = 0; idx < candidateUrls.length; idx++) {
          const targetUrl = candidateUrls[idx]
          if (targetUrl == null || targetUrl === '') continue
          const remainingBudgetMs = probeDeadline - Date.now()
          if (idx > 0 && remainingBudgetMs <= 1000) {
            lastCandidateError = lastCandidateError ?? new Error('音频加载超时，请稍后重试')
            break
          }
          // 清掉上一个候选触发的等待看门狗，避免其在备用流加载期间触发 recover 中止切换
          clearStallWatchdog()
          try {
            audio.src = targetUrl
            const metaBudget = Math.max(1000, Math.min(METADATA_TIMEOUT_MS, remainingBudgetMs))
            await waitForMetadata(audio, metaBudget)
            if (ctl.signal.aborted) return

            if (resumeAt > 0 && resumeAt < (audio.duration || Infinity) - 3) {
              audio.currentTime = resumeAt
            }

            // play() 在 CDN 挂死时可能永远 pending —— 12s 超时（且受总预算约束）交给下一节点/看门狗
            const playBudget = Math.max(1000, Math.min(PLAY_TIMEOUT_MS, probeDeadline - Date.now()))
            await withTimeout(audio.play(), playBudget, '音频起播超时，请检查网络或重试')
            if (ctl.signal.aborted) return
            started = true
            break
          } catch (candidateErr) {
            if (ctl.signal.aborted) return
            const errName = candidateErr instanceof Error ? candidateErr.name : ''
            // 用户在起播等待期间主动暂停导致 play() 抛 AbortError：尊重用户意图，不切节点也不重播
            if (errName === 'AbortError' && audio.paused) {
              isLoadingSourceRef.current = false
              clearStallWatchdog()
              setIsPlaying(false)
              return
            }
            // 自动播放策略受限与节点无关，直接报错而不遍历镜像或进入 recover 重试
            if (errName === 'NotAllowedError') {
              isLoadingSourceRef.current = false
              clearStallWatchdog()
              setError(formatUserError(candidateErr, '播放受限，请点击播放按钮重试'))
              setIsPlaying(false)
              return
            }
            lastCandidateError = candidateErr
            if (idx + 1 < candidateUrls.length) {
              const rawDetail =
                candidateErr instanceof Error ? candidateErr.message : String(candidateErr)
              console.warn(
                `[Player] 音频节点 #${idx + 1} 加载失败，切换备用节点 (${idx + 2}/${candidateUrls.length}): ${rawDetail}`,
              )
            }
          }
        }

        if (!started) {
          throw lastCandidateError ?? new Error('音频源不可用或暂不支持播放')
        }

        isLoadingSourceRef.current = false
        const resolvedDuration = Number.isFinite(audio.duration) ? audio.duration : 0
        setDuration(resolvedDuration)
        setIsPlaying(true)
        const tracker = getServices().listeningTelemetry
        if (options?.isRecover === true) {
          tracker.onTrackResume(songModel, resolvedDuration)
        } else {
          tracker.onTrackStart(songModel, resolvedDuration)
        }
        tracker.onPlaybackStateChange(true, {
          durationSec: resolvedDuration > 0 ? resolvedDuration : undefined,
          buffering: false,
        })
      } catch (e) {
        if (ctl.signal.aborted) return
        isLoadingSourceRef.current = false
        const rawMessage = e instanceof Error ? e.message : String(e)
        const userReason = formatUserError(e, '无法加载音频流')
        console.warn(`[Player] startSource failed: ${rawMessage}`)
        // 交给统一恢复路径（会计数，超限才报错到 UI）
        recoverRef.current(userReason)
      } finally {
        if (!ctl.signal.aborted) {
          isLoadingSourceRef.current = false
          setIsLoading(false)
        }
      }
    },
    [backfillCover, clearStallWatchdog, getAudio, loadLyrics, patchSongInState],
  )

  /** 重取链续播恢复：最多 MAX_RECOVER_PER_SONG 次/首 */
  const recover = useCallback(
    (reason: string) => {
      const { currentSong: song } = stateRef.current
      if (song == null) return
      clearStallWatchdog()
      clearNextTrackPrefetch()
      if (recoverCountRef.current >= MAX_RECOVER_PER_SONG) {
        sourceCtlRef.current?.abort()
        sourceCtlRef.current = null
        isLoadingSourceRef.current = false
        const displayReason = formatUserError(reason, '音频加载失败')
        setError(`播放失败（已重试 ${MAX_RECOVER_PER_SONG} 次）：${displayReason}`)
        setIsPlaying(false)
        setIsLoading(false)
        getServices().listeningTelemetry.onPlaybackStateChange(false, { buffering: false })
        return
      }
      recoverCountRef.current += 1
      getServices().listeningTelemetry.onPlaybackStateChange(false, { buffering: true })
      const resumeAt = getAudio().currentTime || 0
      console.warn(`[Player] recover #${recoverCountRef.current} (${reason}) @${resumeAt}s`)
      void startSource(song, resumeAt, { skipPrefetch: true, isRecover: true })
    },
    [clearNextTrackPrefetch, clearStallWatchdog, getAudio, startSource],
  )
  const recoverRef = useRef(recover)
  recoverRef.current = recover

  const armStallWatchdog = useCallback(() => {
    clearStallWatchdog()
    stallTimerRef.current = setTimeout(() => {
      recoverRef.current('网络缓冲超时')
    }, STALL_WATCHDOG_MS)
  }, [clearStallWatchdog])

  // ---------- 公开动作 ----------

  const stopAndResetPlayback = useCallback(() => {
    getServices().listeningTelemetry.onTrackStop()
    const audio = getAudio()
    sourceCtlRef.current?.abort()
    sourceCtlRef.current = null
    isLoadingSourceRef.current = false
    trackSerialRef.current += 1
    lyricsSerialRef.current += 1
    fadeCancelRef.current?.()
    fadeCancelRef.current = null
    clearStallWatchdog()
    clearNextTrackPrefetch()
    recoverCountRef.current = 0
    shuffleHistoryRef.current = []

    stateRef.current.queue = []
    stateRef.current.currentIndex = -1
    stateRef.current.currentSong = null
    stateRef.current.queueTag = 'default'
    stateRef.current.isPlaying = false
    stateRef.current.isLoading = false
    stateRef.current.lyrics = ''

    audio.pause()
    audio.removeAttribute('src')
    audio.load()

    setQueue([])
    setCurrentIndex(-1)
    setCurrentSong(null)
    setQueueTag('default')
    setIsPlaying(false)
    setIsLoading(false)
    setCurrentTime(0)
    setDuration(0)
    setLyrics('')
    setLyricsStatus('idle')
    setLyricsEstimated(false)
    setLyricsNote('')
    setError(null)
  }, [clearNextTrackPrefetch, clearStallWatchdog, getAudio])

  useEffect(() => {
    return getServices().auth.subscribe(({ invalidated }) => {
      if (!invalidated) return
      // 先作废随便听听的在途推荐，避免清空队列后又自动起播。
      casualListen.exit()
      stopAndResetPlayback()
    })
  }, [stopAndResetPlayback])

  const startTrackInQueue = useCallback(
    (song: RawSong, q: RawSong[], resolvedIdx: number, sameQueue: boolean) => {
      getServices().listeningTelemetry.onTrackStop()
      const audio = getAudio()
      const id = songKey(song)
      const targetIdentity = rawSongIdentity(song)

      // 换新队列时清空随机历史栈
      if (!sameQueue) {
        shuffleHistoryRef.current = []
      }

      // 换队列或切到非预解析目标曲时立刻清空预解析槽位；顺序切到已预解析的下一首时保留给 startSource 消费即焚
      lastPrefetchAttemptTagRef.current = ''
      if (!sameQueue || nextTrackPrefetchRef.current?.peekKey() !== targetIdentity) {
        nextTrackPrefetchRef.current?.clear()
      }

      fadeCancelRef.current?.()
      clearStallWatchdog()
      recoverCountRef.current = 0

      stateRef.current.queue = q
      stateRef.current.currentIndex = resolvedIdx
      stateRef.current.currentSong = song
      stateRef.current.lyrics = ''

      setQueue(q)
      setCurrentIndex(resolvedIdx)
      setCurrentSong(song)
      setCurrentTime(0)
      // 立即清空上一首歌词与状态，并作废仍在途的歌词请求
      lyricsSerialRef.current += 1
      setLyrics('')
      setLyricsStatus('loading')
      setLyricsEstimated(false)
      setLyricsNote('')

      // 断点恢复（长音频）
      const bookmark = readBookmark(id)

      // 150ms 淡出 → 切源（防爆音）
      const from = audio.volume
      fadeCancelRef.current = fadeVolume(audio, from, 0, FADE_MS, () => {
        audio.pause()
        audio.volume = stateRef.current.volume
        void startSource(song, bookmark)
      })
    },
    [clearStallWatchdog, getAudio, startSource],
  )

  const playSong = useCallback(
    (song: RawSong, newQueue?: RawSong[], options?: { queueTag?: QueueTag }) => {
      const q = newQueue ?? [song]
      const sameQueue = newQueue != null && newQueue === stateRef.current.queue
      const nextTag: QueueTag =
        options?.queueTag != null
          ? options.queueTag
          : sameQueue
            ? stateRef.current.queueTag
            : 'default'
      stateRef.current.queueTag = nextTag
      setQueueTag(nextTag)
      const targetIdentity = rawSongIdentity(song)
      const fallbackId = songKey(song)
      let idx =
        targetIdentity !== ''
          ? q.findIndex((s) => rawSongIdentity(s) === targetIdentity)
          : q.findIndex((s) => songKey(s) === fallbackId)
      if (idx < 0) idx = 0
      startTrackInQueue(song, q, idx, sameQueue)
    },
    [startTrackInQueue],
  )

  const togglePlay = useCallback(() => {
    const audio = getAudio()
    const { currentSong: song } = stateRef.current
    if (song == null) return
    if (audio.paused) {
      void audio.play().catch((e) => recoverRef.current(formatUserError(e, '恢复播放失败')))
      setIsPlaying(true)
    } else {
      const from = audio.volume
      fadeCancelRef.current?.()
      fadeCancelRef.current = fadeVolume(audio, from, 0, FADE_MS, () => {
        audio.pause()
        audio.volume = stateRef.current.volume
        setIsPlaying(false)
      })
    }
  }, [getAudio])

  const stepTo = useCallback(
    (nextIndex: number, options?: { recordHistory?: boolean }) => {
      const { queue: q, currentIndex: idx, playMode: mode } = stateRef.current
      if (q.length === 0) return
      if (nextIndex < 0 || nextIndex >= q.length) return
      const song = q[nextIndex]
      if (song == null) return
      if (
        options?.recordHistory !== false &&
        mode === PlayMode.Shuffle &&
        idx >= 0 &&
        idx !== nextIndex
      ) {
        shuffleHistoryRef.current = pushShuffleHistory(shuffleHistoryRef.current, idx)
      }
      startTrackInQueue(song, q, nextIndex, true)
    },
    [startTrackInQueue],
  )

  /** 跳到队列中指定下标（播放队列抽屉用） */
  const playAt = useCallback(
    (index: number) => {
      stepTo(index)
    },
    [stepTo],
  )

  const enqueueBatch = useCallback(
    (songs: readonly RawSong[]) => {
      if (songs.length === 0) return
      clearNextTrackPrefetch()
      const nextQueue = [...stateRef.current.queue, ...songs]
      stateRef.current.queue = nextQueue
      setQueue(nextQueue)
    },
    [clearNextTrackPrefetch],
  )

  const enqueue = useCallback(
    (song: RawSong) => {
      enqueueBatch([song])
    },
    [enqueueBatch],
  )

  const enqueueNextBatch = useCallback(
    (songs: readonly RawSong[]) => {
      if (songs.length === 0) return
      clearNextTrackPrefetch()
      const { queue: q, currentIndex: idx } = stateRef.current
      const patch = insertQueueNextEntries({
        queue: q,
        index: idx,
        history: shuffleHistoryRef.current,
        songs,
      })
      shuffleHistoryRef.current = patch.history
      stateRef.current.queue = patch.queue
      stateRef.current.currentIndex = patch.index
      setQueue(patch.queue)
      setCurrentIndex(patch.index)
    },
    [clearNextTrackPrefetch],
  )

  const enqueueNext = useCallback(
    (song: RawSong) => {
      enqueueNextBatch([song])
    },
    [enqueueNextBatch],
  )

  const removeAt = useCallback(
    (index: number) => {
      const { queue: q, currentIndex: idx, playMode: mode } = stateRef.current
      const result = removeQueueEntry({
        queue: q,
        index: idx,
        history: shuffleHistoryRef.current,
        target: index,
        mode,
      })
      if (result == null) return

      clearNextTrackPrefetch()
      shuffleHistoryRef.current = result.history

      if (result.queue.length === 0) {
        stopAndResetPlayback()
        return
      }

      if (result.restartPlayback && result.index >= 0) {
        const nextSong = result.queue[result.index]
        if (nextSong != null) {
          startTrackInQueue(nextSong, result.queue, result.index, true)
          return
        }
      }

      stateRef.current.queue = result.queue
      stateRef.current.currentIndex = result.index
      setQueue(result.queue)
      setCurrentIndex(result.index)
    },
    [clearNextTrackPrefetch, startTrackInQueue, stopAndResetPlayback],
  )

  const clearQueue = useCallback(() => {
    const { queue: q, currentIndex: idx } = stateRef.current
    if (q.length === 0) {
      if (stateRef.current.queueTag !== 'default') {
        stateRef.current.queueTag = 'default'
        setQueueTag('default')
      }
      return
    }
    clearNextTrackPrefetch()
    const patch = clearQueueKeepingCurrent({
      queue: q,
      index: idx,
      history: shuffleHistoryRef.current,
    })
    if (patch.queue.length === 0) {
      stopAndResetPlayback()
      return
    }
    shuffleHistoryRef.current = patch.history
    stateRef.current.queue = patch.queue
    stateRef.current.currentIndex = patch.index
    stateRef.current.queueTag = 'default'
    setQueue(patch.queue)
    setCurrentIndex(patch.index)
    setQueueTag('default')
  }, [clearNextTrackPrefetch, stopAndResetPlayback])

  const moveInQueue = useCallback(
    (from: number, to: number) => {
      const { queue: q, currentIndex: idx } = stateRef.current
      const patch = moveQueueEntry({
        queue: q,
        index: idx,
        history: shuffleHistoryRef.current,
        from,
        to,
      })
      if (patch == null) return
      clearNextTrackPrefetch()
      shuffleHistoryRef.current = patch.history
      stateRef.current.queue = patch.queue
      stateRef.current.currentIndex = patch.index
      setQueue(patch.queue)
      setCurrentIndex(patch.index)
    },
    [clearNextTrackPrefetch],
  )

  const next = useCallback(() => {
    const { queue: q, currentIndex: idx, playMode: mode } = stateRef.current
    if (q.length === 0) return
    const target = computeNextIndex({
      index: idx,
      length: q.length,
      mode,
      auto: false,
    })
    if (target >= 0) stepTo(target)
  }, [stepTo])

  const prev = useCallback(() => {
    const { queue: q, currentIndex: idx, playMode: mode } = stateRef.current
    if (q.length === 0) return
    if (mode === 'shuffle') {
      const { target, history } = resolvePrevious({
        index: idx,
        length: q.length,
        mode,
        shuffleHistory: shuffleHistoryRef.current,
      })
      shuffleHistoryRef.current = history
      if (target >= 0) stepTo(target, { recordHistory: false })
      return
    }
    // 对齐 Dart playPreviousTrack：始终切队列前一首（首项回绕末项），不看播放进度。
    // 别再在这里加「播放超 N 秒先回开头」—— 那会让全局热键「上一首」变成重播当前曲。
    stepTo(idx < 0 ? 0 : (idx - 1 + q.length) % q.length)
  }, [stepTo])

  const seek = useCallback(
    (seconds: number) => {
      const audio = getAudio()
      if (!Number.isFinite(audio.duration)) return
      const target = Math.max(0, Math.min(seconds, audio.duration))
      // seek 也走 150ms 斜坡防爆音
      const from = audio.volume
      fadeCancelRef.current?.()
      fadeCancelRef.current = fadeVolume(audio, from, 0, FADE_MS, () => {
        audio.currentTime = target
        audio.volume = stateRef.current.volume
        setCurrentTime(target)
      })
    },
    [getAudio],
  )

  const setVolume = useCallback(
    (v: number) => {
      const clamped = Math.max(0, Math.min(1, v))
      if (clamped > 0) {
        lastVolumeRef.current = clamped
        setIsMuted(false)
      }
      setVolumeState(clamped)
      getAudio().volume = clamped
    },
    [getAudio],
  )

  /** 音量增减一步（快捷键）：静音状态下先恢复再增减 */
  const stepVolume = useCallback(
    (delta: number) => {
      const base = isMuted ? 0 : stateRef.current.volume
      setVolume(base + delta)
    },
    [isMuted, setVolume],
  )

  const toggleMute = useCallback(() => {
    if (isMuted) {
      const restore = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1
      lastVolumeRef.current = restore
      setIsMuted(false)
      setVolumeState(restore)
      getAudio().volume = restore
      return
    }
    lastVolumeRef.current = stateRef.current.volume > 0 ? stateRef.current.volume : 1
    setIsMuted(true)
    setVolumeState(0)
    getAudio().volume = 0
  }, [getAudio, isMuted])

  const setPlayMode = useCallback(
    (mode: PlayMode) => {
      if (stateRef.current.playMode === mode) return
      clearNextTrackPrefetch()
      stateRef.current.playMode = mode
      setPlayModeState(mode)
    },
    [clearNextTrackPrefetch],
  )

  const cyclePlayMode = useCallback(() => {
    const current = stateRef.current.playMode
    const nextMode =
      current === PlayMode.List
        ? PlayMode.Single
        : current === PlayMode.Single
          ? PlayMode.Shuffle
          : PlayMode.List
    setPlayMode(nextMode)
  }, [setPlayMode])

  const retryLyrics = useCallback(() => {
    const { currentSong: song } = stateRef.current
    if (song == null) return
    void loadLyrics(song, '', trackSerialRef.current)
  }, [loadLyrics])

  // ---------- audio 事件订阅 ----------

  useEffect(() => {
    const audio = getAudio()

    const onTimeUpdate = () => {
      setCurrentTime(audio.currentTime)
      const {
        currentSong: song,
        queue: q,
        currentIndex: idx,
        playMode: mode,
        isPlaying: playing,
        isLoading: loading,
      } = stateRef.current
      if (song == null) return

      // 1) 断点记忆：长音频每 5s 落一次
      if (
        Number.isFinite(audio.duration) &&
        audio.duration > BOOKMARK_MIN_DURATION &&
        audio.currentTime > 0
      ) {
        const now = Date.now()
        if (now - lastBookmarkSaveRef.current >= BOOKMARK_SAVE_INTERVAL_MS) {
          lastBookmarkSaveRef.current = now
          writeBookmark(songKey(song), audio.currentTime)
        }
      }

      // 2) 下一首 25s 预解析：顺序模式 + 时长 >= 30s + 剩余 <= 25s + 本轮未触发过同 serial:nextKey
      const nextIdx = selectNextTrackToPrefetch({
        playMode: mode,
        queueLength: q.length,
        currentIndex: idx,
        currentTime: audio.currentTime,
        duration: audio.duration,
        isPlaying: playing,
        isLoadingTrack: loading,
      })
      if (nextIdx >= 0) {
        const nextRaw = q[nextIdx]
        if (nextRaw != null) {
          const nextModel = toSong(nextRaw)
          const nextKey = queueKey(nextModel)
          const serial = trackSerialRef.current
          const attemptTag = `${serial}:${nextKey}`
          if (nextKey !== '' && lastPrefetchAttemptTagRef.current !== attemptTag) {
            lastPrefetchAttemptTagRef.current = attemptTag
            const nextId = songKey(nextRaw)
            const canStillPrefetch = (): boolean => {
              if (trackSerialRef.current !== serial) return false
              if (lastPrefetchAttemptTagRef.current !== attemptTag) return false
              const latest = stateRef.current
              if (latest.playMode !== PlayMode.List || latest.isLoading) return false
              const candidate = latest.queue[nextIdx]
              return candidate != null && rawSongIdentity(candidate) === nextKey
            }
            const triggerPrefetch = () => {
              if (!canStillPrefetch()) return
              nextTrackPrefetchRef.current?.prefetch(nextModel, (s) =>
                getServices().music.getPlayUrl(s),
              )
            }
            const cacheLookup = window.imusicAPI?.cacheLookup
            if (cacheLookup == null) {
              triggerPrefetch()
            } else {
              void cacheLookup(nextId)
                .then((hit) => {
                  // 已离线缓存则不预解析远端直链
                  if (hit != null) return
                  triggerPrefetch()
                })
                .catch(() => {
                  triggerPrefetch()
                })
            }
          }
        }
      }
    }
    const onDurationChange = () => {
      const dur = Number.isFinite(audio.duration) ? audio.duration : 0
      setDuration(dur)
      if (dur > 0) {
        getServices().listeningTelemetry.onDurationUpdate(dur)
      }
    }
    const onPlaying = () => {
      setIsPlaying(true)
      clearStallWatchdog()
      getServices().listeningTelemetry.onPlaybackStateChange(true, {
        durationSec: Number.isFinite(audio.duration) ? audio.duration : undefined,
        buffering: false,
      })
    }
    const onPause = () => {
      setIsPlaying(false)
      if (!audio.ended) {
        getServices().listeningTelemetry.onPlaybackStateChange(false, { buffering: false })
      }
    }
    const onWaiting = () => {
      armStallWatchdog()
      getServices().listeningTelemetry.onPlaybackStateChange(false, { buffering: true })
    }
    const onStalled = () => {
      armStallWatchdog()
      getServices().listeningTelemetry.onPlaybackStateChange(false, { buffering: true })
    }
    const onError = () => {
      // startSource 加载/切换候选流期间由 waitForMetadata 直接处理错误，避免重复触发 recover
      if (isLoadingSourceRef.current) return
      recoverRef.current(describeAudioMediaError(audio.error))
    }
    const onEnded = () => {
      const { currentSong: song, queue: q, currentIndex: idx, playMode: mode } = stateRef.current
      if (song != null) clearBookmark(songKey(song))
      const isSingleLoop = mode === PlayMode.Single
      getServices().listeningTelemetry.onTrackComplete({
        keepTrackForLoop: isSingleLoop,
        durationSec: Number.isFinite(audio.duration) ? audio.duration : undefined,
      })
      if (q.length === 0) return
      if (isSingleLoop) {
        audio.currentTime = 0
        void audio.play().catch(() => {})
        return
      }
      const nextIdx = computeNextIndex({
        index: idx,
        length: q.length,
        mode,
        auto: true,
      })
      if (nextIdx >= 0) {
        stepTo(nextIdx)
      } else {
        setIsPlaying(false)
      }
    }

    audio.addEventListener('timeupdate', onTimeUpdate)
    audio.addEventListener('durationchange', onDurationChange)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('waiting', onWaiting)
    audio.addEventListener('stalled', onStalled)
    audio.addEventListener('error', onError)
    audio.addEventListener('ended', onEnded)
    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate)
      audio.removeEventListener('durationchange', onDurationChange)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('waiting', onWaiting)
      audio.removeEventListener('stalled', onStalled)
      audio.removeEventListener('error', onError)
      audio.removeEventListener('ended', onEnded)
    }
  }, [armStallWatchdog, clearStallWatchdog, getAudio, stepTo])

  // Provider 卸载时清理在飞取链、定时器与预解析槽位
  useEffect(() => {
    return () => {
      sourceCtlRef.current?.abort()
      fadeCancelRef.current?.()
      clearStallWatchdog()
      clearNextTrackPrefetch()
    }
  }, [clearNextTrackPrefetch, clearStallWatchdog])

  // MediaSession 由 components/MediaSessionBridge.tsx 统一负责（元数据/播放态/进度/动作），
  // 这里不再重复设置，避免两个组件各写一套 mediaSession 而互相覆盖。

  const value = useMemo<PlayerState & PlayerActions>(
    () => ({
      currentSong,
      queue,
      currentIndex,
      queueTag,
      isPlaying,
      isLoading,
      volume,
      isMuted,
      playMode,
      lyrics,
      lyricsStatus,
      lyricsEstimated,
      lyricsNote,
      error,
      playSong,
      playAt,
      enqueue,
      enqueueBatch,
      enqueueNext,
      enqueueNextBatch,
      removeAt,
      clearQueue,
      moveInQueue,
      togglePlay,
      next,
      prev,
      seek,
      setVolume,
      stepVolume,
      toggleMute,
      setPlayMode,
      cyclePlayMode,
      retryLyrics,
    }),
    [
      currentSong,
      queue,
      currentIndex,
      queueTag,
      isPlaying,
      isLoading,
      volume,
      isMuted,
      playMode,
      lyrics,
      lyricsStatus,
      lyricsEstimated,
      lyricsNote,
      error,
      playSong,
      playAt,
      enqueue,
      enqueueBatch,
      enqueueNext,
      enqueueNextBatch,
      removeAt,
      clearQueue,
      moveInQueue,
      togglePlay,
      next,
      prev,
      seek,
      setVolume,
      stepVolume,
      toggleMute,
      setPlayMode,
      cyclePlayMode,
      retryLyrics,
    ],
  )

  // 进度值另开一层：只有读它的组件（播控栏 / 歌词抽屉 / 专注页）跟着 timeupdate 重渲染
  const timeValue = useMemo<PlayerTime>(
    () => ({ currentTime, duration }),
    [currentTime, duration],
  )

  return (
    <PlayerContext.Provider value={value}>
      <PlayerTimeContext.Provider value={timeValue}>{children}</PlayerTimeContext.Provider>
    </PlayerContext.Provider>
  )
}

export function usePlayer(): PlayerState & PlayerActions {
  const ctx = useContext(PlayerContext)
  if (ctx == null) throw new Error('usePlayer must be used within PlayerProvider')
  return ctx
}

/** 播放进度（currentTime / duration）—— 只有确实需要进度的组件才调这个钩子 */
export function usePlayerTime(): PlayerTime {
  const ctx = useContext(PlayerTimeContext)
  if (ctx == null) throw new Error('usePlayerTime must be used within PlayerProvider')
  return ctx
}
