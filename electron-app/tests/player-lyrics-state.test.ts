import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LYRICS_CACHE_KEYS,
  LYRICS_TIMEOUT_MS,
  applyLyricsCacheToSong,
  mergePlaybackMetadata,
  pickLyricsCacheFields,
  type LyricsStatus,
} from '../src/contexts/PlayerContext'
import type { RawSong } from '../src/services/musicProvider'

test('LYRICS_TIMEOUT_MS 与 LyricsStatus 导出对齐 15s 契约', () => {
  assert.equal(LYRICS_TIMEOUT_MS, 15_000)
  const statuses: LyricsStatus[] = ['idle', 'loading', 'loaded', 'empty', 'timeout']
  assert.equal(statuses.length, 5)
  assert.deepEqual(
    [...LYRICS_CACHE_KEYS],
    [
      'lyricsAlgorithm',
      'lyricsSource',
      'lyricsBvid',
      'lyricsCid',
      'lyricsPage',
      'lyricsKind',
      'lyricsEstimated',
    ],
  )
})

test('pickLyricsCacheFields 只放行 7 个白名单键并过滤所有非白名单字段', () => {
  assert.deepEqual(pickLyricsCacheFields(undefined), {})

  const rawCache: Record<string, unknown> = {
    // 合法白名单键
    lyricsAlgorithm: 'v2-exact',
    lyricsSource: 'netease',
    lyricsBvid: 'BV1xx411c7mD',
    lyricsCid: 123456,
    lyricsPage: 2,
    lyricsKind: 'lrc',
    lyricsEstimated: false,
    // 非白名单键：绝不能放行，防止污染歌曲身份或覆盖封面/标题
    id: 'hijacked-id',
    title: 'hijacked-title',
    artist: 'hijacked-artist',
    source: 'hijacked-source',
    coverUrl: 'https://evil.example/cover.jpg',
    playbackId: 'bilibili:BVevil:p1',
    lyrics: '[00:00.00]hijacked',
    isFavorite: true,
    extra: { bad: 1 },
  }

  assert.deepEqual(pickLyricsCacheFields(rawCache), {
    lyricsAlgorithm: 'v2-exact',
    lyricsSource: 'netease',
    lyricsBvid: 'BV1xx411c7mD',
    lyricsCid: 123456,
    lyricsPage: 2,
    lyricsKind: 'lrc',
    lyricsEstimated: false,
  })
})

test('pickLyricsCacheFields 跳过值为 undefined 的白名单键', () => {
  const picked = pickLyricsCacheFields({
    lyricsAlgorithm: 'v2',
    lyricsBvid: undefined,
    lyricsPage: 1,
  })
  assert.deepEqual(picked, { lyricsAlgorithm: 'v2', lyricsPage: 1 })
  assert.equal('lyricsBvid' in picked, false)
})

test('applyLyricsCacheToSong 生成白名单最小补丁且不被恶意 cache 键污染', () => {
  const song: RawSong = {
    id: 'bilibili:BV1test:p1',
    title: '原始歌名',
    artist: '原始歌手',
    source: 'Bilibili',
    coverUrl: 'https://cdn.example/original.jpg',
    extra: {
      id: 'bilibili:BV1test:p1',
      album: '测试专辑',
    },
  }

  const { song: updated, storedPatch } = applyLyricsCacheToSong(
    song,
    '  [00:01.00]真实歌词第一行  ',
    {
      lyricsAlgorithm: 'bili-subtitle-v2',
      lyricsSource: 'cc',
      lyricsBvid: 'BV1test',
      lyricsCid: 9988,
      lyricsPage: 1,
      lyricsKind: 'timed',
      lyricsEstimated: false,
      id: 'other-id',
      title: '恶意标题',
      source: 'EvilSource',
      coverUrl: 'https://evil.example/x.jpg',
    },
  )

  assert.equal(updated['id'], 'bilibili:BV1test:p1')
  assert.equal(updated['title'], '原始歌名')
  assert.equal(updated['source'], 'Bilibili')
  assert.equal(updated['coverUrl'], 'https://cdn.example/original.jpg')
  assert.equal(updated['lyrics'], '[00:01.00]真实歌词第一行')
  assert.equal(updated['lyricsAlgorithm'], 'bili-subtitle-v2')
  assert.equal(updated['lyricsBvid'], 'BV1test')
  assert.deepEqual(updated['extra'], {
    id: 'bilibili:BV1test:p1',
    album: '测试专辑',
    lyricsAlgorithm: 'bili-subtitle-v2',
    lyricsSource: 'cc',
    lyricsBvid: 'BV1test',
    lyricsCid: 9988,
    lyricsPage: 1,
    lyricsKind: 'timed',
    lyricsEstimated: false,
    lyrics: '[00:01.00]真实歌词第一行',
  })

  // 曲库回写补丁只含 id + source + 白名单键 + lyrics，不带 title/coverUrl 等无关字段
  assert.deepEqual(storedPatch, {
    id: 'bilibili:BV1test:p1',
    source: 'Bilibili',
    lyricsAlgorithm: 'bili-subtitle-v2',
    lyricsSource: 'cc',
    lyricsBvid: 'BV1test',
    lyricsCid: 9988,
    lyricsPage: 1,
    lyricsKind: 'timed',
    lyricsEstimated: false,
    lyrics: '[00:01.00]真实歌词第一行',
  })
  assert.equal('title' in (storedPatch ?? {}), false)
  assert.equal('coverUrl' in (storedPatch ?? {}), false)
})

test('applyLyricsCacheToSong 对空歌词不修改原对象也不生成回写补丁', () => {
  const song: RawSong = { id: 'netease:1', title: '空词曲', source: 'Netease' }
  const result = applyLyricsCacheToSong(song, '   \n  ', { lyricsSource: 'netease' })
  assert.equal(result.song, song)
  assert.equal(result.storedPatch, null)
})

test('mergePlaybackMetadata 写入 resolvedId → playbackId 并补全缺失封面', () => {
  const song: RawSong = {
    id: 'meting:1001',
    title: '夜曲',
    artist: '周杰伦',
    source: 'Meting',
    coverUrl: '   ',
    extra: {
      id: 'meting:1001',
      album: '十一月的萧邦',
    },
  }

  const { song: merged, storedPatch } = mergePlaybackMetadata(song, {
    resolvedId: 'bilibili:BV1abc123:p1',
    coverUrl: 'https://img.example/cover.jpg',
  })

  assert.equal(merged['playbackId'], 'bilibili:BV1abc123:p1')
  assert.equal(merged['coverUrl'], 'https://img.example/cover.jpg')
  assert.equal(merged['title'], '夜曲')
  assert.deepEqual(merged['extra'], {
    id: 'meting:1001',
    album: '十一月的萧邦',
    playbackId: 'bilibili:BV1abc123:p1',
    coverUrl: 'https://img.example/cover.jpg',
  })
  assert.deepEqual(storedPatch, {
    id: 'meting:1001',
    source: 'Meting',
    playbackId: 'bilibili:BV1abc123:p1',
    coverUrl: 'https://img.example/cover.jpg',
  })
})

test('mergePlaybackMetadata 空串与新封面均不覆盖已有有效封面', () => {
  const song: RawSong = {
    id: 'chksz:2002',
    title: '晴天',
    artist: '周杰伦',
    source: 'ChKSz',
    coverUrl: 'https://img.example/existing.jpg',
  }

  // 空串不覆盖
  const emptyResult = mergePlaybackMetadata(song, {
    resolvedId: '   ',
    coverUrl: '',
  })
  assert.equal(emptyResult.song, song)
  assert.equal(emptyResult.storedPatch, null)
  assert.equal(emptyResult.song['coverUrl'], 'https://img.example/existing.jpg')

  // 已有封面时传入新封面也不覆盖，仅写入新的 resolvedId
  const withResolved = mergePlaybackMetadata(song, {
    resolvedId: 'bilibili:BV1new:p2',
    coverUrl: 'https://img.example/overwrite-attempt.jpg',
  })
  assert.equal(withResolved.song['coverUrl'], 'https://img.example/existing.jpg')
  assert.equal(withResolved.song['playbackId'], 'bilibili:BV1new:p2')
  assert.deepEqual(withResolved.storedPatch, {
    id: 'chksz:2002',
    source: 'ChKSz',
    playbackId: 'bilibili:BV1new:p2',
  })
  assert.equal('coverUrl' in (withResolved.storedPatch ?? {}), false)
})

test('mergePlaybackMetadata 无 id 时仅更新内存对象、不返回曲库补丁', () => {
  const song: RawSong = { title: '匿名本地曲' }
  const { song: merged, storedPatch } = mergePlaybackMetadata(song, {
    resolvedId: 'bilibili:BV1x:p1',
    coverUrl: 'https://img.example/a.jpg',
  })
  assert.equal(merged['playbackId'], 'bilibili:BV1x:p1')
  assert.equal(merged['coverUrl'], 'https://img.example/a.jpg')
  assert.equal(storedPatch, null)
})
