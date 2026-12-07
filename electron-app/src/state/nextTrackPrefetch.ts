/**
 * 队列下一首 URL 纯内存预解析（单槽位 + 短 TTL）。
 *
 * 设计约束：
 * 1. 只缓存内存里的 `PlaybackUrl` 字符串对象，绝不写磁盘、不预下音频字节；
 * 2. 严格单槽位（maxEntries = 1）：预解析新曲时直接替换旧槽位，内存占用恒定封顶；
 * 3. 短 TTL（默认 5 分钟）：防止 CDN 直链签名过期；
 * 4. 消费即焚（consume 后立即清空槽位），切队列/切模式/重试/退出时显式 clear；
 * 5. 仅在顺序播放（list）且进入当前曲最后 25 秒时触发，单曲循环和随机模式零消耗。
 */

import type { PlayMode, PlaybackUrl, Song } from '../services/models'
import { computeNextIndex, queueKey } from './playbackQueue'

export { queueKey }

/** 预解析直链在内存中的最大保鲜时间（5 分钟，远小于主流音频直链签名有效期） */
export const NEXT_TRACK_PREFETCH_TTL_MS = 5 * 60 * 1000
/** 当前曲剩余多少秒以内触发下一首预解析 */
export const NEXT_TRACK_PREFETCH_LEAD_SECONDS = 25
/** 曲目总时长低于该阈值（短音效/时长未知）时不触发预解析 */
export const NEXT_TRACK_PREFETCH_MIN_DURATION_SECONDS = 30

export interface NextTrackPrefetchCheck {
  playMode: PlayMode
  queueLength: number
  currentIndex: number
  currentTime: number
  duration: number
  isPlaying: boolean
  isLoadingTrack: boolean
}

/**
 * 判断此刻是否应预解析下一首；应触发时返回目标队列下标，否则返回 -1。
 */
export function selectNextTrackToPrefetch(input: NextTrackPrefetchCheck): number {
  if (!input.isPlaying || input.isLoadingTrack) return -1
  if (input.playMode !== 'list') return -1
  if (
    !Number.isFinite(input.currentIndex) ||
    input.queueLength < 2 ||
    input.currentIndex < 0 ||
    input.currentIndex >= input.queueLength
  ) {
    return -1
  }
  if (
    !Number.isFinite(input.duration) ||
    !Number.isFinite(input.currentTime) ||
    input.duration < NEXT_TRACK_PREFETCH_MIN_DURATION_SECONDS
  ) {
    return -1
  }
  const remaining = input.duration - input.currentTime
  if (remaining <= 0 || remaining > NEXT_TRACK_PREFETCH_LEAD_SECONDS) return -1

  const nextIndex = computeNextIndex({
    index: input.currentIndex,
    length: input.queueLength,
    mode: input.playMode,
    auto: true,
  })
  if (nextIndex < 0 || nextIndex === input.currentIndex || nextIndex >= input.queueLength) {
    return -1
  }
  return nextIndex
}

interface ReadySlot {
  kind: 'ready'
  key: string
  token: number
  url: PlaybackUrl
  expiresAt: number
}

interface InflightSlot {
  kind: 'inflight'
  key: string
  token: number
  promise: Promise<PlaybackUrl | null>
}

type PrefetchSlot = ReadySlot | InflightSlot

export interface NextTrackPrefetchCache {
  /** 为指定歌曲启动后台预解析；同一曲已在飞或已就绪（未过期）时幂等跳过 */
  prefetch(song: Song, resolver: (song: Song) => Promise<PlaybackUrl>): void
  /** 尝试消费该歌曲的预解析结果（用完即焚）；未命中或过期返回 null */
  consume(song: Song): Promise<PlaybackUrl | null>
  /** 清空单槽位并使在飞结果失效（队列变更/重试/切模式/卸载时调用） */
  clear(): void
  /** 仅供诊断与测试：当前槽位对应的 queueKey（空串表示无有效槽位） */
  peekKey(): string
}

export function createNextTrackPrefetchCache(options?: {
  ttlMs?: number
  now?: () => number
}): NextTrackPrefetchCache {
  const ttlMs = options?.ttlMs ?? NEXT_TRACK_PREFETCH_TTL_MS
  const now = options?.now ?? (() => Date.now())

  let slot: PrefetchSlot | null = null
  let tokenSeq = 0

  const pruneIfExpired = (): void => {
    if (slot != null && slot.kind === 'ready' && slot.expiresAt <= now()) {
      slot = null
    }
  }

  return {
    prefetch(song, resolver) {
      pruneIfExpired()
      const key = queueKey(song)
      if (key === '') return
      if (slot != null && slot.key === key) return

      const token = ++tokenSeq
      const task = Promise.resolve()
        .then(() => resolver(song))
        .then(
          (resolved) => {
            if (slot == null || slot.kind !== 'inflight' || slot.token !== token) return null
            if (resolved == null || resolved.url.trim() === '') {
              slot = null
              return null
            }
            slot = {
              kind: 'ready',
              key,
              token,
              url: resolved,
              expiresAt: now() + ttlMs,
            }
            return resolved
          },
          () => {
            if (slot != null && slot.kind === 'inflight' && slot.token === token) {
              slot = null
            }
            return null
          },
        )

      slot = {
        kind: 'inflight',
        key,
        token,
        promise: task,
      }
    },

    async consume(song) {
      pruneIfExpired()
      const key = queueKey(song)
      if (key === '' || slot == null || slot.key !== key) return null

      if (slot.kind === 'ready') {
        const hit = slot.url
        slot = null
        return hit
      }

      const inflight = slot
      const resolved = await inflight.promise
      // 消费即焚：仅当仍对应同一次预解析（同 token）时才清槽，避免误清 await 期间新发起的同曲槽位
      if (slot != null && slot.token === inflight.token) {
        slot = null
      }
      if (resolved == null || resolved.url.trim() === '') return null
      return resolved
    },

    clear() {
      tokenSeq += 1
      slot = null
    },

    peekKey() {
      pruneIfExpired()
      return slot?.key ?? ''
    },
  }
}
