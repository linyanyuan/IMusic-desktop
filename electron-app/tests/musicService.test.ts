// MusicService：空载荷 id 兜底过滤 + scope 分派。
//
// 背景（项目记忆 #77）：provider 层已按来源剔除无 bvid 条目，但 Gateway 推荐、
// 热点歌单等其它来源仍可能吐出 `bilibili:` / `gdstudio::` 这类空 id，
// MusicService 出口再兜一层，避免空 id 流入 UI 与播放链路。

import assert from 'node:assert/strict'
import test from 'node:test'
import { MusicService, createMusicService } from '../src/services/musicService'
import { HybridMusicProvider } from '../src/services/hybrid'
import { GdStudioMusicClient } from '../src/services/gdstudio'
import { NeteasePublicClient, type CategorySongOptions } from '../src/services/netease'
import { MusicSearchScope, playbackUrl, songFromJson } from '../src/services/models'
import type { MusicProvider, RawSong } from '../src/services/musicProvider'
import type { ChkszMusicProvider } from '../src/services/chksz'

function song(id: string): RawSong {
  return { id, title: id, artist: 'a', source: 'x', sourceLabel: 'x' } as RawSong
}

/** 最小假 provider：只实现被 MusicService 用到的几个出口 */
function fakeProvider(songs: RawSong[]) {
  const calls: string[] = []
  const provider = {
    searchSongs: (query: string, page = 1) => {
      calls.push(`search:${query}:${page}`)
      return Promise.resolve(songs)
    },
    getRecommendedSongs: () => {
      calls.push('recommended')
      return Promise.resolve(songs)
    },
    getHotPlaylists: () => {
      calls.push('hot')
      return Promise.resolve(songs)
    },
    getPlaylist: () => Promise.resolve(songs[0]),
    getSongDetail: () => Promise.resolve(songs[0]),
    getPlayUrl: () => Promise.resolve({ url: '', br: -1, lyrics: null, resolvedId: null, coverUrl: null }),
  } as unknown as MusicProvider
  return { provider, calls }
}

const MIXED = [
  song('gdstudio:netease:12345'),
  song('bilibili:BV1xx411c7mD'),
  song('bilibili:'),
  song('gdstudio::'),
  song('plain-id-without-colon'),
]

test('searchSongs 丢弃空载荷 id，保留可用 id', async () => {
  const { provider } = fakeProvider(MIXED)
  const service = new MusicService(provider)
  const ids = (await service.searchSongs('周杰伦')).map((s) => s.id)
  assert.deepEqual(ids, ['gdstudio:netease:12345', 'bilibili:BV1xx411c7mD', 'plain-id-without-colon'])
})

test('推荐与热点歌单同样兜底过滤', async () => {
  const { provider } = fakeProvider(MIXED)
  const service = new MusicService(provider)
  assert.equal((await service.getRecommendedSongs()).length, 3)
  assert.equal((await service.getHotPlaylists()).length, 3)
})

test('scope=All 走 provider.searchSongs，MetadataSongs 在非 Hybrid 时也回落同一出口', async () => {
  const { provider, calls } = fakeProvider([song('gdstudio:netease:1')])
  const service = new MusicService(provider)
  await service.searchSongs('q', 2, MusicSearchScope.All)
  await service.searchSongs('q', 3, MusicSearchScope.MetadataSongs)
  assert.deepEqual(calls, ['search:q:2', 'search:q:3'])
})

test('scope=BilibiliPlaylists 在非 Hybrid 时返回空数组（不误报 provider 搜索）', async () => {
  const { provider, calls } = fakeProvider([song('bilibili:BV1')])
  const service = new MusicService(provider)
  assert.deepEqual(await service.searchSongs('q', 1, MusicSearchScope.BilibiliPlaylists), [])
  assert.deepEqual(calls, [])
})

test('scope=ChkszSongs 在未配置 ChKSz 时拒绝而不是静默空列表', async () => {
  const { provider } = fakeProvider([])
  const service = new MusicService(provider)
  await assert.rejects(() => service.searchSongs('q', 1, MusicSearchScope.ChkszSongs), /ChKSz/)
})

test('所有条目都不可播时返回空数组（UI 显示空态而不是空行）', async () => {
  const { provider } = fakeProvider([song('bilibili:'), song('gdstudio:')])
  const service = new MusicService(provider)
  assert.deepEqual(await service.searchSongs('课程'), [])
})

// 回归锚点：metadata 链的主源是 Meting，不是 Bilibili。
// FallbackMusicProvider 默认判定是 `id.startsWith('bilibili:')`，若 createMusicService
// 不覆盖该谓词，meting:* 的歌会被路由到 DefaultMusicProvider（Karpov Gateway），
// 用 meting id 去请求 QQMusic 详情，导致元数据/歌词全丢。
// 对照 Dart 端 music_service.dart 传入的 isPrimaryId。
test('meting:* 的歌详情走 Meting 主源，不落到 Default/Karpov Gateway', async () => {
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input))
    return new Response(JSON.stringify({ code: 200, data: { id: 'meting:tencent:abc' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const service = createMusicService({
      tokenProvider: () => '',
      chkszApiKeyProvider: () => '',
      metingBaseUrl: 'http://meting.test/api',
    })
    await service.getSongDetail('meting:tencent:abc')
    assert.ok(
      urls.some((u) => u.startsWith('http://meting.test/api/music/songs/tencent/abc')),
      `详情必须打到 Meting 主源，实际: ${urls.join(', ')}`,
    )
    assert.ok(
      urls.every((u) => !u.includes('karpov')),
      '不得把 meting id 发给 Default provider 的 Gateway',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

// 用户反馈「配置 ChKSz key 后搜索没打通」的回归锚点：
// 修复前 key 在 createMusicService 时就快照了，设置页后填的 key 永远不生效（要重启）。
test('ChKSz：设置页后填的 key 立即可用（无需重建服务/重启）', async () => {
  let key = ''
  const originalFetch = globalThis.fetch
  const urls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input))
    return new Response(
      JSON.stringify({
        code: 200,
        msg: 'success',
        data: {
          songs: [
            {
              id: 509781655,
              name: '想你就写信 (Live)',
              artists: '周杰伦/李硕/张鑫',
              album: '中国新歌声第二季 第13期',
              picUrl: 'http://p3.music.126.net/cover.jpg',
              duration: 238300,
            },
          ],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  try {
    const service = createMusicService({
      tokenProvider: () => '',
      chkszApiKeyProvider: () => key,
    })

    await assert.rejects(
      () => service.searchSongs('周杰伦', 1, MusicSearchScope.ChkszSongs),
      /ChKSz/,
      '未配置 key 时必须明确报错而不是静默空列表',
    )
    assert.equal(urls.length, 0, '没有 key 时不应发任何请求')

    key = 'chksz_live_test'
    const songs = await service.searchSongs('周杰伦', 1, MusicSearchScope.ChkszSongs)
    assert.equal(songs.length, 1)
    assert.equal(songs[0].id, 'chksz:163:509781655')
    assert.equal(songs[0].title, '想你就写信 (Live)')
    assert.equal(songs[0].artist, '周杰伦/李硕/张鑫', 'artists 是斜杠字符串')
    assert.equal(songs[0].coverUrl, 'https://p3.music.126.net/cover.jpg', 'http:// 要升级为 https')
    assert.equal(songs[0].duration, 238300)
    assert.ok(
      urls.some((u) => u.includes('apikey=chksz_live_test')),
      '新 key 必须真的带到请求上',
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('scope=ChkszQqSongs / ChkszKugouSongs 路由到 Hybrid 对应跨源方法，非 Hybrid 时拒绝', async () => {
  const { provider } = fakeProvider([])
  const plainService = new MusicService(provider)
  await assert.rejects(() => plainService.searchSongs('周杰伦', 1, MusicSearchScope.ChkszQqSongs), /ChKSz/)
  await assert.rejects(() => plainService.searchSongs('周杰伦', 1, MusicSearchScope.ChkszKugouSongs), /ChKSz/)

  const calls: string[] = []
  const fakeChksz = {
    searchQQSongs: async (q: string, p: number) => {
      calls.push(`qq:${q}:${p}`)
      return [{ id: 'chksz:qq:MID1', title: '晴天', artist: '周杰伦', resultType: 'song' }]
    },
    searchKugouSongs: async (q: string, p: number) => {
      calls.push(`kg:${q}:${p}`)
      return [{ id: 'chksz:kugou:HASH1', title: '七里香', artist: '周杰伦', resultType: 'song' }]
    },
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    provider,
    provider,
    new GdStudioMusicClient(),
    () => fakeChksz,
    new NeteasePublicClient(),
  )
  const service = new MusicService(hybrid)

  const qq = await service.searchSongs('晴天', 1, MusicSearchScope.ChkszQqSongs)
  const kg = await service.searchSongs('七里香', 1, MusicSearchScope.ChkszKugouSongs)
  assert.deepEqual(qq.map((s) => s['id']), ['chksz:qq:MID1'])
  assert.deepEqual(kg.map((s) => s['id']), ['chksz:kugou:HASH1'])
  assert.deepEqual(calls, ['qq:晴天:1', 'kg:七里香:1'])
})

test('getPlayUrl / getDownloadUrl 支持 Song / RawSong / string，传对象自动 rememberSongs', async () => {
  const remembered: RawSong[][] = []
  const playCalls: string[] = []
  const dlCalls: Array<{ id: string; quality: string }> = []

  const provider: MusicProvider = {
    rememberSongs: (songs) => {
      remembered.push(songs)
    },
    searchSongs: async () => [],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async (id) => ({ id }),
    getSongDetail: async (id) => ({ id }),
    getPlayUrl: async (id) => {
      playCalls.push(id)
      return playbackUrl(`https://play.test/${id}.mp3`, { resolvedId: id })
    },
    getDownloadUrl: async (id, quality) => {
      dlCalls.push({ id, quality })
      return playbackUrl(`https://dl.test/${id}/${quality}.flac`, { resolvedId: id })
    },
  }

  const service = new MusicService(provider)
  const structuredSong = songFromJson({
    id: 'gdstudio:netease:1001',
    title: '晴天',
    artist: '周杰伦',
    source: 'netease',
    duration: 269000,
    neteaseFee: 1,
  })

  // 1) 传 Song 对象：自动 rememberSongs + 走 getPlayUrl
  const p1 = await service.getPlayUrl(structuredSong)
  assert.equal(p1.url, 'https://play.test/gdstudio:netease:1001.mp3')
  assert.equal(remembered.length, 1)
  assert.equal(remembered[0][0]['id'], 'gdstudio:netease:1001')
  assert.equal(remembered[0][0]['neteaseFee'], 1)

  // 2) 传裸 string：trim 且不写入空条目
  const p2 = await service.getPlayUrl('  gdstudio:netease:1002  ')
  assert.equal(p2.url, 'https://play.test/gdstudio:netease:1002.mp3')
  assert.equal(remembered.length, 1, '传字符串不应写入 rememberSongs')

  // 3) 空 id 拒绝
  await assert.rejects(() => service.getPlayUrl('   '), /缺少歌曲 id/)
  await assert.rejects(() => service.getDownloadUrl({ id: '' }), /缺少歌曲 id/)

  // 4) getDownloadUrl 透传 quality 且自动 rememberSongs
  const d1 = await service.getDownloadUrl(structuredSong, 'high')
  assert.equal(d1.url, 'https://dl.test/gdstudio:netease:1001/high.flac')
  assert.deepEqual(dlCalls, [{ id: 'gdstudio:netease:1001', quality: 'high' }])
  assert.equal(remembered.length, 2)

  // 5) provider 未实现 getDownloadUrl 时自动退化到 getPlayUrl
  const { provider: fallbackOnly } = fakeProvider([])
  fallbackOnly.getPlayUrl = async (id) => playbackUrl(`https://fallback.test/${id}.mp3`)
  const fallbackService = new MusicService(fallbackOnly)
  const d2 = await fallbackService.getDownloadUrl('bilibili:BV1')
  assert.equal(d2.url, 'https://fallback.test/bilibili:BV1.mp3')
  assert.deepEqual(playCalls, ['gdstudio:netease:1001', 'gdstudio:netease:1002'])
})

test('getLyrics / getLyricsDetail 支持 Song 对象与回退语义', async () => {
  const songObj = songFromJson({
    id: 'gdstudio:netease:777',
    title: '素颜',
    artist: '许嵩',
    source: 'netease',
    duration: 238000,
    lyrics: '[00:01.00]第一行',
  })

  // 未实现 getLyricsDetail 时退化到 getLyrics 并按是否非空附带 cache: {}
  const basicProvider: MusicProvider = {
    searchSongs: async () => [],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async (id) => ({ id }),
    getSongDetail: async (id) => ({ id }),
    getPlayUrl: async () => playbackUrl(''),
    getLyrics: async (raw) => raw['lyrics']?.toString() ?? '',
  }
  const basicService = new MusicService(basicProvider)
  assert.equal(await basicService.getLyrics(songObj), '[00:01.00]第一行')
  const detail = await basicService.getLyricsDetail(songObj)
  assert.equal(detail.lyrics, '[00:01.00]第一行')
  assert.deepEqual(detail.cache, {})

  // 实现 getLyricsDetail 时透传完整元数据
  const richProvider: MusicProvider = {
    ...basicProvider,
    getLyricsDetail: async () => ({
      lyrics: '[00:02.00]估算歌词',
      estimated: true,
      note: '来源 网易云',
    }),
  }
  const richService = new MusicService(richProvider)
  const richDetail = await richService.getLyricsDetail(songObj)
  assert.equal(richDetail.lyrics, '[00:02.00]估算歌词')
  assert.equal(richDetail.estimated, true)
  assert.equal(richDetail.note, '来源 网易云')
})

test('getCategorySongs 透传 CategorySongOptions，getHotPlaylists 优先网易云并支持回落', async () => {
  const capturedOpts: Array<{ cat: string; page: number; opts?: CategorySongOptions }> = []
  let hotPlaylistsFromNetease: RawSong[] = [{ id: 'netease-playlist:1', title: '热单', resultType: 'playlist' }]

  const fakeNetease = {
    getCategorySongs: async (cat: string, page: number, opts?: CategorySongOptions) => {
      capturedOpts.push({ cat, page, opts })
      return [{ id: 'gdstudio:netease:10', title: '歌A', artist: 'A', resultType: 'song' }]
    },
    getCategoryPlaylists: async () => hotPlaylistsFromNetease,
  } as unknown as NeteasePublicClient

  const { provider: playback } = fakeProvider([
    { id: 'bilibili:pl1', title: 'B站热单', resultType: 'playlist' },
  ])
  const hybrid = new HybridMusicProvider(
    fakeProvider([]).provider,
    playback,
    new GdStudioMusicClient(),
    () => null,
    fakeNetease,
  )
  const service = new MusicService(hybrid)

  const catSongs = await service.getCategorySongs('华语', 2, {
    fresh: true,
    playlistsPerPage: 1,
    maxTracksPerPlaylist: 10,
  })
  assert.equal(catSongs.length, 1)
  assert.deepEqual(capturedOpts, [
    { cat: '华语', page: 2, opts: { fresh: true, playlistsPerPage: 1, maxTracksPerPlaylist: 10 } },
  ])

  // 网易云热门歌单有值时优先返回网易云
  const hot1 = await service.getHotPlaylists({ limit: 10, offset: 0 })
  assert.deepEqual(hot1.map((p) => p['id']), ['netease-playlist:1'])

  // 网易云返回空时回落 provider 链（B站）
  hotPlaylistsFromNetease = []
  const hot2 = await service.getHotPlaylists({ limit: 10, offset: 0 })
  assert.deepEqual(hot2.map((p) => p['id']), ['bilibili:pl1'])
})
