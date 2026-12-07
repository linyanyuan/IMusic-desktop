// 网易云搜索与歌词 / Meting 腾讯歌词搜索与超时优化 / B 站歌词上下文 单元测试

import assert from 'node:assert/strict'
import test from 'node:test'
import { NeteasePublicClient } from '../src/services/netease'
import {
  MetingMusicProvider,
  metingTencentMid,
  metingTencentSongId,
} from '../src/services/meting'
import { isLyricSearchProvider } from '../src/services/musicProvider'
import { BilibiliMusicProvider } from '../src/services/bilibili'

interface MockRoute {
  test: (url: string) => boolean
  body: unknown
  status?: number
  delayMs?: number
}

function mockFetch(routes: MockRoute[]): { impl: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    const route = routes.find((item) => item.test(url))
    if (route == null) {
      return new Response('not found', { status: 404 })
    }
    if (route.delayMs != null && route.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, route.delayMs)
        const onAbort = () => {
          clearTimeout(timer)
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        }
        if (init?.signal?.aborted) {
          onAbort()
          return
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return { impl, calls }
}

function stubGlobalFetch(routes: MockRoute[]): { calls: string[]; restore: () => void } {
  const original = globalThis.fetch
  const { impl, calls } = mockFetch(routes)
  globalThis.fetch = impl
  return {
    calls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

// ================= NeteasePublicClient =================

test('searchCloudSongs：返回带 neteaseFee 与归一化高清封面的标准单曲，且空结果不缓存', async () => {
  let attempt = 0
  const calls: string[] = []
  const impl = (async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    attempt += 1
    const body =
      attempt === 1
        ? { code: 200, result: { songs: [] } }
        : {
            code: 200,
            result: {
              songs: [
                {
                  id: 186016,
                  name: '晴天',
                  fee: 1,
                  ar: [{ name: '周杰伦' }],
                  al: {
                    name: '叶惠美',
                    picUrl: 'http://p1.music.126.net/abc.jpg?thumbnail=140y140',
                  },
                  dt: 269000,
                },
                {
                  id: 186017,
                  name: '免费曲',
                  fee: 0,
                  ar: [{ name: '歌手A' }, { name: '歌手B' }],
                  al: { name: '专辑', picUrl: 'https://p2.music.126.net/def.jpg' },
                  dt: 210000,
                  lyric_id: 'custom-lyric-17',
                },
              ],
            },
          }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch

  const client = new NeteasePublicClient({ fetchImpl: impl, timeoutMs: 2000 })

  // 第一次空结果不应缓存
  assert.deepEqual(await client.searchCloudSongs('晴天', 1, 20), [])
  const songs = await client.searchCloudSongs('晴天', 1, 20)
  assert.equal(calls.length, 2)
  assert.ok(calls[0].includes('/api/cloudsearch/pc?s=%E6%99%B4%E5%A4%A9&type=1&limit=20&offset=0'))

  assert.equal(songs.length, 2)
  assert.equal(songs[0]['id'], 'gdstudio:netease:186016')
  assert.equal(songs[0]['neteaseFee'], 1)
  assert.equal(songs[0]['coverUrl'], 'https://p1.music.126.net/abc.jpg?param=500y500')
  assert.equal(songs[0]['pic_id'], 'https://p1.music.126.net/abc.jpg?param=500y500')
  assert.equal(songs[0]['duration'], 269000)

  assert.equal(songs[1]['neteaseFee'], 0)
  assert.equal(songs[1]['artist'], '歌手A / 歌手B')
  assert.equal(songs[1]['lyric_id'], 'custom-lyric-17')

  // 非空结果命中缓存
  await client.searchCloudSongs('晴天', 1, 20)
  assert.equal(calls.length, 2)
})

test('searchSongs：兼容 /api/search/get 的 album/artists 字段', async () => {
  const { impl, calls } = mockFetch([
    {
      test: (url) => url.includes('/api/search/get') && url.includes('type=1'),
      body: {
        code: 200,
        result: {
          songs: [
            {
              id: 523251118,
              name: '夜曲',
              artists: [{ name: '周杰伦' }],
              album: { name: '十一月的萧邦', picUrl: 'http://p1.music.126.net/yq.jpg' },
              duration: 226000,
            },
          ],
        },
      },
    },
  ])
  const client = new NeteasePublicClient({ fetchImpl: impl, timeoutMs: 2000 })
  const songs = await client.searchSongs('夜曲', 2, 10)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('type=1&limit=10&offset=10'))
  assert.equal(songs.length, 1)
  assert.equal(songs[0]['id'], 'gdstudio:netease:523251118')
  assert.equal(songs[0]['artist'], '周杰伦')
  assert.equal(songs[0]['album'], '十一月的萧邦')
  assert.equal(songs[0]['coverUrl'], 'https://p1.music.126.net/yq.jpg?param=500y500')
})

test('searchPlaylists：/api/search/get?type=1000 映射为 netease-playlist:', async () => {
  const { impl, calls } = mockFetch([
    {
      test: (url) => url.includes('/api/search/get') && url.includes('type=1000'),
      body: {
        code: 200,
        result: {
          playlists: [
            {
              id: 987654,
              name: '华语精选',
              coverImgUrl: 'http://p2.music.126.net/pl.jpg?thumbnail=140y140',
              trackCount: 35,
              playCount: 99000,
              creator: { nickname: '精选君' },
            },
          ],
        },
      },
    },
  ])
  const client = new NeteasePublicClient({ fetchImpl: impl, timeoutMs: 2000 })
  const playlists = await client.searchPlaylists('华语', 1, 15)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('type=1000&limit=15&offset=0'))
  assert.equal(playlists.length, 1)
  assert.equal(playlists[0]['id'], 'netease-playlist:987654')
  assert.equal(playlists[0]['resultType'], 'playlist')
  assert.equal(playlists[0]['coverUrl'], 'https://p2.music.126.net/pl.jpg?param=500y500')
  assert.equal(playlists[0]['songCount'], 35)
})

test('getSongDetail：获取单曲详情并校验空/缺失异常', async () => {
  const { impl } = mockFetch([
    {
      test: (url) => url.includes('/api/v3/song/detail') && url.includes('1001'),
      body: {
        code: 200,
        songs: [
          {
            id: 1001,
            name: '稻香',
            fee: 8,
            ar: [{ name: '周杰伦' }],
            al: { name: '魔杰座', picUrl: 'http://p1.music.126.net/dx.jpg' },
            dt: 223000,
          },
        ],
      },
    },
    {
      test: (url) => url.includes('/api/v3/song/detail'),
      body: { code: 200, songs: [] },
    },
  ])
  const client = new NeteasePublicClient({ fetchImpl: impl, timeoutMs: 2000 })
  const song = await client.getSongDetail('1001')
  assert.equal(song['id'], 'gdstudio:netease:1001')
  assert.equal(song['neteaseFee'], 8)
  assert.equal(song['coverUrl'], 'https://p1.music.126.net/dx.jpg?param=500y500')

  await assert.rejects(() => client.getSongDetail(''), /缺少网易云歌曲 id/)
  await assert.rejects(() => client.getSongDetail('9999'), /网易云歌曲不存在/)
})

test('getLyric：正常返回、占位降级翻译、无歌词返回空、业务码非 200 抛错与外部 abort', async () => {
  const { impl } = mockFetch([
    {
      test: (url) => url.includes('id=1&'),
      body: { code: 200, lrc: { lyric: '[00:01.00]故事的小黄花\n[00:04.00]从出生那年就飘着' } },
    },
    {
      test: (url) => url.includes('id=2&'),
      body: {
        code: 200,
        lrc: { lyric: '[ti:Demo]\n作词 : A\n[00:00.00]纯音乐，请欣赏' },
        tlyric: { lyric: '[00:02.00]Translated real line' },
      },
    },
    {
      test: (url) => url.includes('id=3&'),
      body: { code: 200, nolyric: true, lrc: { lyric: '[00:01.00]should ignore' } },
    },
    {
      test: (url) => url.includes('id=4&'),
      body: { code: 301, message: 'rate limited' },
    },
    {
      test: (url) => url.includes('id=5&'),
      body: { code: 200, lrc: { lyric: '[00:01.00]slow' } },
      delayMs: 500,
    },
  ])
  const client = new NeteasePublicClient({ fetchImpl: impl, timeoutMs: 2000 })

  assert.equal(
    await client.getLyric('1'),
    '[00:01.00]故事的小黄花\n[00:04.00]从出生那年就飘着',
  )
  assert.equal(await client.getLyric('2'), '[00:02.00]Translated real line')
  assert.equal(await client.getLyric('3'), '')
  await assert.rejects(() => client.getLyric('4'), /业务失败: code=301/)

  const ac = new AbortController()
  setTimeout(() => ac.abort(), 20)
  await assert.rejects(() => client.getLyric('5', { signal: ac.signal }))
})

test('getCategorySongs 支持 fresh 与 playlistsPerPage/maxTracksPerPlaylist', async () => {
  let listCalls = 0
  const { impl, calls } = mockFetch([
    {
      test: (url) => url.includes('/api/playlist/list'),
      body: {
        code: 200,
        playlists: [
          { id: 10, name: 'P10', trackCount: 3, creator: { nickname: 'u' } },
          { id: 11, name: 'P11', trackCount: 3, creator: { nickname: 'u' } },
        ],
      },
    },
    {
      test: (url) => url.includes('/api/v6/playlist/detail'),
      body: {
        code: 200,
        playlist: {
          name: 'P',
          creator: { nickname: 'u' },
          tracks: [
            { id: 1, name: 'S1', ar: [{ name: 'A' }], al: { name: 'Al' }, dt: 180000 },
            { id: 2, name: 'S2', ar: [{ name: 'B' }], al: { name: 'Al' }, dt: 180000 },
          ],
          trackIds: [{ id: 1 }, { id: 2 }],
        },
      },
    },
  ])
  const countingImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes('/api/playlist/list')) listCalls += 1
    return impl(input, init)
  }) as unknown as typeof fetch

  const client = new NeteasePublicClient({ fetchImpl: countingImpl, timeoutMs: 2000 })
  const first = await client.getCategorySongs('民谣', 1, {
    playlistsPerPage: 1,
    maxTracksPerPlaylist: 1,
  })
  assert.equal(first.length, 1)
  assert.ok(calls.some((u) => u.includes('limit=1&offset=0')))
  assert.equal(listCalls, 1)

  await client.getCategorySongs('民谣', 1, { playlistsPerPage: 1, fresh: true })
  assert.equal(listCalls, 2, 'fresh=true 必须跳过分类歌单缓存')
})

// ================= MetingMusicProvider =================

test('metingTencentSongId / metingTencentMid 双向转换', () => {
  assert.equal(metingTencentSongId('0039MnYb0qxYhV'), 'meting:tencent:0039MnYb0qxYhV')
  assert.equal(metingTencentSongId('  abc  '), 'meting:tencent:abc')
  assert.equal(metingTencentSongId('   '), '')

  assert.equal(metingTencentMid('meting:tencent:0039MnYb0qxYhV'), '0039MnYb0qxYhV')
  assert.equal(metingTencentMid('  meting:tencent:xyz  '), 'xyz')
  assert.equal(metingTencentMid('meting:kugou:123'), '')
  assert.equal(metingTencentMid(''), '')
})

test('MetingMusicProvider.searchLyricSongs：实现 LyricSearchProvider，只查 tencent 且过滤艺人', async () => {
  const stub = stubGlobalFetch([
    {
      test: (url) => url.includes('/music/search') && url.includes('vendor=tencent'),
      body: {
        data: {
          items: [
            { id: 'meting-artist:tencent:1', title: '周杰伦', resultType: 'artist' },
            { id: 'meting:tencent:mid1', title: '晴天', artist: '周杰伦', pic_id: 'p1' },
            { id: 'meting:kugou:kg1', title: '其它源', artist: 'X' },
          ],
        },
      },
    },
  ])
  const provider = new MetingMusicProvider({ baseUrl: 'http://mock.local/api' })
  assert.equal(isLyricSearchProvider(provider), true)

  try {
    const rows = await provider.searchLyricSongs('晴天')
    assert.equal(rows.length, 1)
    assert.equal(rows[0]['id'], 'meting:tencent:mid1')
    assert.equal(
      rows[0]['coverUrl'],
      'https://y.gtimg.cn/music/photo_new/T002R300x300M000p1.jpg',
    )
    assert.equal(
      stub.calls.some((u) => u.includes('vendor=kugou')),
      false,
      '歌词检索不得触发酷狗查询',
    )
  } finally {
    stub.restore()
  }
})

test('MetingMusicProvider.searchSongs：腾讯超优先窗口时立刻返回就绪的酷狗，艺人条目带 resultType', async () => {
  const stub = stubGlobalFetch([
    {
      test: (url) => url.includes('vendor=tencent'),
      body: { data: { items: [{ id: 'meting:tencent:slow', title: '慢歌' }] } },
      delayMs: 250,
    },
    {
      test: (url) => url.includes('vendor=kugou'),
      body: {
        data: {
          items: [
            { id: 'meting-artist:kugou:88', title: '陈奕迅' },
            { id: 'meting:kugou:kg1', title: '十年', artist: '陈奕迅' },
          ],
        },
      },
      delayMs: 5,
    },
  ])
  const provider = new MetingMusicProvider({
    baseUrl: 'http://mock.local/api',
    tencentPreferredWaitMs: 30,
    kugouArtistTailMs: 30,
  })
  try {
    const started = Date.now()
    const results = await provider.searchSongs('陈奕迅')
    const elapsed = Date.now() - started
    assert.ok(elapsed < 200, `不应被慢腾讯阻塞，实际耗时 ${elapsed}ms`)
    assert.equal(results.length, 2)
    assert.equal(results[0]['id'], 'meting-artist:kugou:88')
    assert.equal(results[0]['resultType'], 'artist')
    assert.equal(results[1]['id'], 'meting:kugou:kg1')
  } finally {
    stub.restore()
  }
})

// ================= BilibiliMusicProvider =================

test('BilibiliMusicProvider.getLyricContext：单P解析章节与简介换行并缓存，分P跳过 player/v2', async () => {
  const stub = stubGlobalFetch([
    {
      test: (url) => url.includes('/x/web-interface/view') && url.includes('BV1single'),
      body: {
        code: 0,
        data: {
          title: '<em>精选</em>合集',
          desc: '00:00 歌一<br/>03:00 歌二',
          duration: 360,
          pages: [{ page: 1, cid: 1111, part: '精选合集', duration: 360 }],
        },
      },
    },
    {
      test: (url) => url.includes('/x/player/v2') && url.includes('BV1single'),
      body: {
        code: 0,
        data: {
          view_points: [
            { from: 0, to: 180, content: 'Song &amp; One' },
            { from: 180, to: 360, content: 'Song Two' },
          ],
        },
      },
    },
    {
      test: (url) => url.includes('/x/web-interface/view') && url.includes('BV1multi'),
      body: {
        code: 0,
        data: {
          title: '合集父标题',
          desc: '简介内容',
          duration: 600,
          pages: [
            { page: 1, cid: 2001, part: '第一首', duration: 200 },
            { page: 2, cid: 2002, part: '第二首', duration: 210 },
          ],
        },
      },
    },
  ])
  const provider = new BilibiliMusicProvider()
  try {
    const single = await provider.getLyricContext(
      { id: 'bilibili:BV1single' },
      { deadline: Date.now() + 5000 },
    )
    assert.ok(single != null)
    assert.equal(single.bvid, 'BV1single')
    assert.equal(single.cid, '1111')
    assert.equal(single.pageCount, 1)
    assert.equal(single.parentTitle, '精选合集')
    assert.equal(single.description, '00:00 歌一\n03:00 歌二')
    assert.equal(single.pageDurationMs, 360_000)
    assert.deepEqual(single.chapters, [
      { startMs: 0, endMs: 180_000, title: 'Song & One' },
      { startMs: 180_000, endMs: 360_000, title: 'Song Two' },
    ])

    // 命中缓存不再发请求
    const countBeforeCache = stub.calls.length
    const cached = await provider.getLyricContext({ id: 'bilibili:BV1single' })
    assert.equal(stub.calls.length, countBeforeCache)
    assert.deepEqual(cached, single)

    // 分P（p2）跳过 /x/player/v2
    const multi = await provider.getLyricContext({ id: 'bilibili:BV1multi:p2' })
    assert.ok(multi != null)
    assert.equal(multi.page, 2)
    assert.equal(multi.pageCount, 2)
    assert.equal(multi.cid, '2002')
    assert.equal(multi.partTitle, '第二首')
    assert.equal(multi.pageDurationMs, 210_000)
    assert.deepEqual(multi.chapters, [])
    assert.equal(
      stub.calls.some((u) => u.includes('/x/player/v2') && u.includes('BV1multi')),
      false,
    )
  } finally {
    stub.restore()
  }
})

test('BilibiliMusicProvider.getLyricContext：deadline 耗尽直接返回 null，player 失败不写坏缓存', async () => {
  let playerCalls = 0
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('/x/web-interface/view')) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            title: '单P标题',
            desc: '',
            duration: 240,
            pages: [{ page: 1, cid: 3333, part: '单P标题', duration: 240 }],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/x/player/v2')) {
      playerCalls += 1
      if (playerCalls === 1) {
        return new Response('server error', { status: 500 })
      }
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            view_points: [
              { from: 0, to: 120, content: 'A' },
              { from: 120, to: 240, content: 'B' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response('not found', { status: 404 })
  }) as unknown as typeof fetch

  const provider = new BilibiliMusicProvider()
  try {
    // deadline 已过：不发任何网络请求
    const expired = await provider.getLyricContext(
      { id: 'bilibili:BV1retry' },
      { deadline: Date.now() - 10 },
    )
    assert.equal(expired, null)
    assert.equal(calls.length, 0)

    // 第一次 player 失败：返回 chapters=[] 但不写入缓存
    const degraded = await provider.getLyricContext({ id: 'bilibili:BV1retry' })
    assert.ok(degraded != null)
    assert.deepEqual(degraded.chapters, [])

    // 第二次重新请求拿到章节
    const recovered = await provider.getLyricContext({ id: 'bilibili:BV1retry' })
    assert.ok(recovered != null)
    assert.equal(recovered.chapters.length, 2)
  } finally {
    globalThis.fetch = original
  }
})
