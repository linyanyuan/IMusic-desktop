/**
 * 队列下一首 URL 纯内存预解析测试：覆盖触发门控（仅顺序播放、剩余 25s、最短 30s、回绕）、
 * 单槽位替换、幂等去重、5 分钟 TTL、消费即焚与 clear 失效语义。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { playbackUrl, songFromJson, type PlaybackUrl, type Song } from '../src/services/models'
import {
  NEXT_TRACK_PREFETCH_LEAD_SECONDS,
  NEXT_TRACK_PREFETCH_MIN_DURATION_SECONDS,
  NEXT_TRACK_PREFETCH_TTL_MS,
  createNextTrackPrefetchCache,
  queueKey,
  selectNextTrackToPrefetch,
} from '../src/state/nextTrackPrefetch'

function makeSong(id: string, source = 'ChKSz'): Song {
  return songFromJson({
    id,
    title: `歌曲 ${id}`,
    artist: '测试歌手',
    source,
    duration: '03:30',
  })
}

test('queueKey 按 id + 小写 source 归一，空 id 返回空串', () => {
  assert.equal(queueKey({ id: 'chksz:163:1', source: 'ChKSz' }), 'chksz:163:1@chksz')
  assert.equal(queueKey({ id: ' chksz:163:1 ', source: '  chksz ' }), 'chksz:163:1@chksz')
  assert.equal(queueKey({ id: 'chksz:163:1', source: 'Bilibili' }), 'chksz:163:1@bilibili')
  assert.equal(queueKey({ id: '   ', source: 'ChKSz' }), '')
})

test('selectNextTrackToPrefetch：仅在 list 播放中且进入最后 25s、总时长 >= 30s 时触发并支持末尾回绕', () => {
  assert.equal(NEXT_TRACK_PREFETCH_TTL_MS, 5 * 60 * 1000)
  assert.equal(NEXT_TRACK_PREFETCH_LEAD_SECONDS, 25)
  assert.equal(NEXT_TRACK_PREFETCH_MIN_DURATION_SECONDS, 30)

  // 正常命中：剩余 25s 与 10s
  assert.equal(
    selectNextTrackToPrefetch({
      playMode: 'list',
      queueLength: 3,
      currentIndex: 0,
      currentTime: 175,
      duration: 200,
      isPlaying: true,
      isLoadingTrack: false,
    }),
    1,
  )
  // 末尾回绕到 0
  assert.equal(
    selectNextTrackToPrefetch({
      playMode: 'list',
      queueLength: 3,
      currentIndex: 2,
      currentTime: 190,
      duration: 200,
      isPlaying: true,
      isLoadingTrack: false,
    }),
    0,
  )

  // 非 list 模式零消耗
  for (const playMode of ['single', 'shuffle'] as const) {
    assert.equal(
      selectNextTrackToPrefetch({
        playMode,
        queueLength: 3,
        currentIndex: 0,
        currentTime: 190,
        duration: 200,
        isPlaying: true,
        isLoadingTrack: false,
      }),
      -1,
    )
  }

  // 暂停 / 加载中 / 单曲队列 / 越界下标 / 短曲 / 未进入最后 25s / 已播完 / NaN
  const base = {
    playMode: 'list' as const,
    queueLength: 3,
    currentIndex: 0,
    currentTime: 190,
    duration: 200,
    isPlaying: true,
    isLoadingTrack: false,
  }
  assert.equal(selectNextTrackToPrefetch({ ...base, isPlaying: false }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, isLoadingTrack: true }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, queueLength: 1 }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, currentIndex: -1 }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, currentIndex: 3 }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, duration: 29, currentTime: 20 }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, duration: 200, currentTime: 174.9 }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, duration: 200, currentTime: 200 }), -1)
  assert.equal(selectNextTrackToPrefetch({ ...base, duration: Number.NaN }), -1)
})

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

test('createNextTrackPrefetchCache：就绪后消费即焚，同曲重复 prefetch 幂等', async () => {
  const nowMs = 1_000
  const cache = createNextTrackPrefetchCache({ now: () => nowMs })
  const songA = makeSong('song-a')
  let calls = 0

  const resolver = async (song: Song): Promise<PlaybackUrl> => {
    calls += 1
    return playbackUrl(`https://cdn.example.com/${song.id}.mp3`, { resolvedId: song.id })
  }

  cache.prefetch(songA, resolver)
  cache.prefetch(songA, resolver) // 在飞幂等
  await flushMicrotasks()
  cache.prefetch(songA, resolver) // 已就绪未过期幂等
  assert.equal(calls, 1)
  assert.equal(cache.peekKey(), queueKey(songA))

  const hit = await cache.consume(songA)
  assert.equal(hit?.url, 'https://cdn.example.com/song-a.mp3')
  assert.equal(cache.peekKey(), '', 'consume 后必须用完即焚')
  assert.equal(await cache.consume(songA), null)
})

test('createNextTrackPrefetchCache：单槽位替换（旧在飞结果不能覆盖新槽位）与同 id 不同 source 隔离', async () => {
  const cache = createNextTrackPrefetchCache()
  const songA = makeSong('id-1', 'ChKSz')
  const songB = makeSong('id-1', 'Bilibili')

  let resolveA!: (value: PlaybackUrl) => void
  cache.prefetch(
    songA,
    () =>
      new Promise<PlaybackUrl>((resolve) => {
        resolveA = resolve
      }),
  )
  await flushMicrotasks()
  assert.equal(cache.peekKey(), queueKey(songA))

  // 新曲（同 id 不同 source）直接替换旧槽位
  cache.prefetch(songB, async () => playbackUrl('https://cdn.example.com/b.m4a'))
  assert.equal(cache.peekKey(), queueKey(songB))

  // 旧在飞晚到：不得覆盖 songB
  resolveA(playbackUrl('https://cdn.example.com/a.mp3'))
  await flushMicrotasks()

  assert.equal(await cache.consume(songA), null)
  const hitB = await cache.consume(songB)
  assert.equal(hitB?.url, 'https://cdn.example.com/b.m4a')
})

test('createNextTrackPrefetchCache：TTL 过期自动失效，clear 使在飞结果作废', async () => {
  let nowMs = 10_000
  const cache = createNextTrackPrefetchCache({ ttlMs: 5_000, now: () => nowMs })
  const song = makeSong('ttl-song')
  let calls = 0

  cache.prefetch(song, async () => {
    calls += 1
    return playbackUrl(`https://cdn.example.com/v${calls}.mp3`)
  })
  await flushMicrotasks()
  assert.equal(cache.peekKey(), queueKey(song))

  // 推进超过 TTL
  nowMs += 5_000
  assert.equal(cache.peekKey(), '')
  assert.equal(await cache.consume(song), null)

  // 过期后允许重新预解析
  let resolveSecond!: (value: PlaybackUrl) => void
  cache.prefetch(
    song,
    () =>
      new Promise<PlaybackUrl>((resolve) => {
        calls += 1
        resolveSecond = resolve
      }),
  )
  await flushMicrotasks()
  assert.equal(calls, 2)

  // 飞行途中 clear → 正在等待 consume 的调用拿到 null，后续槽位也保持为空
  const pendingConsume = cache.consume(song)
  cache.clear()
  resolveSecond(playbackUrl('https://cdn.example.com/v2.mp3'))
  assert.equal(await pendingConsume, null)
  assert.equal(cache.peekKey(), '')
})

test('createNextTrackPrefetchCache：resolver 抛错或返回空 URL 时清空槽位', async () => {
  const cache = createNextTrackPrefetchCache()
  const songFail = makeSong('fail-song')
  cache.prefetch(songFail, async () => {
    throw new Error('network error')
  })
  assert.equal(await cache.consume(songFail), null)
  assert.equal(cache.peekKey(), '')

  const songEmpty = makeSong('empty-song')
  cache.prefetch(songEmpty, async () => playbackUrl('   '))
  assert.equal(await cache.consume(songEmpty), null)
  assert.equal(cache.peekKey(), '')
})
