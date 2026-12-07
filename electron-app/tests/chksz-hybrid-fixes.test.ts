// ChKSz 与 Hybrid 域 8 项评审修复的单元测试。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ChkszApiError,
  ChkszApiKeyMissingError,
  ChkszMusicClient,
  ChkszMusicProvider,
  ChkszTransportError,
  verifyChkszKey,
} from '../src/services/chksz'
import { ChkszKeyPool } from '../src/services/chkszKeyPool'
import { GdStudioMusicClient } from '../src/services/gdstudio'
import { HybridMusicProvider } from '../src/services/hybrid'
import { playbackUrl } from '../src/services/models'
import type { MusicProvider, RawSong } from '../src/services/musicProvider'
import { NeteasePublicClient } from '../src/services/netease'

type MockFetchStep =
  | { type: 'response'; status: number; body: unknown }
  | { type: 'error'; error: unknown }

function stubFetchSteps(steps: MockFetchStep[]): {
  urls: string[]
  restore: () => void
} {
  const urls: string[] = []
  let index = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input))
    const step = steps[Math.min(index, steps.length - 1)]
    index += 1
    if (step.type === 'error') {
      throw step.error
    }
    return new Response(JSON.stringify(step.body), {
      status: step.status,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return {
    urls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

function fakeProvider(overrides: Partial<MusicProvider> = {}): MusicProvider {
  return {
    searchSongs: async () => [],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async () => ({ id: 'fake', title: 'fake', songs: [] }),
    getSongDetail: async (id) => ({ id }),
    getPlayUrl: async () => playbackUrl(''),
    ...overrides,
  }
}

function makeHybrid(opts: {
  chksz: ChkszMusicProvider | null
  playback?: MusicProvider
  gdStudio?: GdStudioMusicClient
}): HybridMusicProvider {
  const emptyGdStudio = {
    getPlayUrl: async () => playbackUrl(''),
    getDownloadUrl: async () => playbackUrl(''),
    getPicUrl: async () => null,
    getLyric: async () => '',
  } as unknown as GdStudioMusicClient
  return new HybridMusicProvider(
    fakeProvider(),
    opts.playback ?? fakeProvider(),
    opts.gdStudio ?? emptyGdStudio,
    () => opts.chksz,
    new NeteasePublicClient({
      fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
    }),
  )
}

// === 1. ChkszTransportError：5xx / 网络断连与播放阶段 401/403 静默降级回退 B 站；缺 Key 仍上抛 ===

test('HTTP 502 抛出 ChkszTransportError（非 ChkszApiError），触发音质降级并可成功取链', async () => {
  const pool = new ChkszKeyPool()
  pool.setKeys(['k1', 'k2'])
  const stub = stubFetchSteps([
    { type: 'response', status: 502, body: { message: 'Bad Gateway' } },
    {
      type: 'response',
      status: 200,
      body: { code: 200, data: { id: 1, url: 'http://m1.music.126.net/ok.mp3' } },
    },
  ])
  try {
    const client = new ChkszMusicClient({ keyPool: pool })
    const result = await client.getPlayUrl('chksz:163:1')
    assert.equal(result.url, 'https://m1.music.126.net/ok.mp3')
    assert.equal(stub.urls.length, 2, 'exhigh 502 后应降级试 standard')
    assert.ok(stub.urls[0].includes('level=exhigh'))
    assert.ok(stub.urls[1].includes('level=standard'))
    assert.equal(pool.acquire(), 'k1', '502 不应把 k1 打进冷却')
  } finally {
    stub.restore()
  }
})

test('fetch 网络断连抛出 ChkszTransportError，触发音质降级且 Hybrid 回退 B 站', async () => {
  const stub = stubFetchSteps([
    { type: 'error', error: new TypeError('fetch failed') },
    { type: 'error', error: new TypeError('fetch failed') },
  ])
  const searchedQueries: string[] = []
  const playback = fakeProvider({
    searchSongs: async (query) => {
      searchedQueries.push(query)
      return [
        {
          id: 'bilibili:BV1xx411c7mD:p1',
          title: '晴天 周杰伦',
          artist: '周杰伦',
          duration: 269000,
          resultType: 'song',
        },
      ]
    },
    getPlayUrl: async (id) => playbackUrl(`https://bili.example/${id}`),
  })
  try {
    const chksz = new ChkszMusicProvider({ apiKey: 'k' })
    chksz.rememberSongs([
      {
        id: 'chksz:163:100',
        title: '晴天',
        artist: '周杰伦',
        coverUrl: 'https://p1.music.126.net/cover.jpg',
      },
    ])
    const hybrid = makeHybrid({ chksz, playback })
    hybrid.rememberSongs([
      {
        id: 'chksz:163:100',
        title: '晴天',
        artist: '周杰伦',
        coverUrl: 'https://p1.music.126.net/cover.jpg',
      },
    ])

    const play = await hybrid.getPlayUrl('chksz:163:100')
    assert.equal(play.url, 'https://bili.example/bilibili:BV1xx411c7mD:p1')
    assert.equal(play.coverUrl, 'https://p1.music.126.net/cover.jpg')
    assert.ok(searchedQueries.length >= 1, '断连全部音质失败后应回退搜 B 站')
    assert.equal(stub.urls.length, 2, 'exhigh 和 standard 都应尝试一次')
  } finally {
    stub.restore()
  }
})

test('HTTP 502 / 401 / 403 在 Hybrid 播放取链中静默降级回退 B 站；ChkszApiKeyMissingError 仍上抛', async () => {
  const playback = fakeProvider({
    searchSongs: async () => [
      { id: 'bilibili:BV99:p1', title: '夜曲', artist: '周杰伦', resultType: 'song' },
    ],
    getPlayUrl: async (id) => playbackUrl(`https://bili.example/${id}`),
  })

  // 502 -> 回退 B 站
  const stub502 = stubFetchSteps([
    { type: 'response', status: 502, body: {} },
    { type: 'response', status: 502, body: {} },
  ])
  try {
    const chksz = new ChkszMusicProvider({ apiKey: 'k' })
    const hybrid = makeHybrid({ chksz, playback })
    hybrid.rememberSongs([{ id: 'chksz:163:200', title: '夜曲', artist: '周杰伦' }])
    const play = await hybrid.getPlayUrl('chksz:163:200')
    assert.equal(play.url, 'https://bili.example/bilibili:BV99:p1')
  } finally {
    stub502.restore()
  }

  // 401 / 403 -> 播放阶段静默降级回退 B 站（不中断听歌，且 ChKSz 内部遇 401/403 立即停止音质重试）
  for (const status of [401, 403]) {
    const stubAuth = stubFetchSteps([{ type: 'response', status, body: {} }])
    try {
      const chksz = new ChkszMusicProvider({ apiKey: 'bad' })
      const hybrid = makeHybrid({ chksz, playback })
      hybrid.rememberSongs([{ id: 'chksz:163:200', title: '夜曲', artist: '周杰伦' }])
      const play = await hybrid.getPlayUrl('chksz:163:200')
      assert.equal(play.url, 'https://bili.example/bilibili:BV99:p1')
      assert.equal(stubAuth.urls.length, 1, `HTTP ${status} 不应继续消耗更低音质档重试`)
    } finally {
      stubAuth.restore()
    }
  }

  // 未配置 Key（ChkszApiKeyMissingError）仍必须上抛，绝不静默回退 B 站
  const noKeyHybrid = makeHybrid({ chksz: null, playback })
  noKeyHybrid.rememberSongs([{ id: 'chksz:163:200', title: '夜曲', artist: '周杰伦' }])
  await assert.rejects(
    () => noKeyHybrid.getPlayUrl('chksz:163:200'),
    ChkszApiKeyMissingError,
  )

  const throwingChksz = {
    getPlayUrl: async () => {
      throw new ChkszApiKeyMissingError('未配置 ChKSz API 密钥')
    },
  } as unknown as ChkszMusicProvider
  const missingKeyHybrid = makeHybrid({ chksz: throwingChksz, playback })
  missingKeyHybrid.rememberSongs([{ id: 'chksz:163:200', title: '夜曲', artist: '周杰伦' }])
  await assert.rejects(
    () => missingKeyHybrid.getPlayUrl('chksz:163:200'),
    ChkszApiKeyMissingError,
  )
})

test('ChkszTransportError 不继承 ChkszApiError 且 verifyChkszKey 兼容', async () => {
  const err = new ChkszTransportError('ChKSz 请求失败 (HTTP 503)', 503)
  assert.equal(err.name, 'ChkszTransportError')
  assert.equal(err.status, 503)
  assert.equal(err instanceof ChkszApiError, false)
  assert.equal(err instanceof Error, true)

  const stub = stubFetchSteps([{ type: 'response', status: 503, body: {} }])
  try {
    const check = await verifyChkszKey('k')
    assert.equal(check.ok, false)
    assert.match(check.message, /HTTP 503/)
  } finally {
    stub.restore()
  }
})

// === 2. 字符串错误码校验 ===

test('requestJson 支持纯整数字符串 code："400" 抛 ChkszApiError，"200" 正常通过', async () => {
  const stubFail = stubFetchSteps([
    { type: 'response', status: 200, body: { code: '400', msg: '参数错误' } },
  ])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    await assert.rejects(
      () => client.searchSongs('晴天'),
      (e: unknown) =>
        e instanceof ChkszApiError &&
        e.status === undefined &&
        e.message === '参数错误',
    )
  } finally {
    stubFail.restore()
  }

  const stubOk = stubFetchSteps([
    {
      type: 'response',
      status: 200,
      body: { code: '200', data: { songs: [{ id: 1, name: '晴天', ar: [{ name: '周杰伦' }] }] } },
    },
  ])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    const songs = await client.searchSongs('晴天')
    assert.equal(songs.length, 1)
    assert.equal(songs[0]['title'], '晴天')
  } finally {
    stubOk.restore()
  }
})

// === 3. 歌单 songs + tracks 去重 & neteaseId 兜底 ===

test('歌单 songs + tracks 合并按 id 去重，且缺 data.id 时用入参 neteaseId 兜底', async () => {
  const stub = stubFetchSteps([
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        data: {
          // 故意不给 id，验证 fallbackId
          name: '测试歌单',
          creator: { nickname: '作者' },
          songs: [
            { id: 101, name: '第一首', ar: [{ name: 'A' }] },
            { id: 102, name: '第二首', ar: [{ name: 'B' }] },
          ],
          tracks: [
            { id: 102, name: '第二首重复', ar: [{ name: 'B' }] },
            { id: 103, name: '第三首', ar: [{ name: 'C' }] },
          ],
        },
      },
    },
  ])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    const playlist = await client.getPlaylist('chksz:playlist:888999')
    assert.equal(playlist['id'], 'chksz:playlist:888999')
    const songs = playlist['songs'] as RawSong[]
    assert.equal(songs.length, 3)
    assert.equal(playlist['songCount'], 3)
    assert.deepEqual(
      songs.map((s) => s['id']),
      ['chksz:163:101', 'chksz:163:102', 'chksz:163:103'],
    )
  } finally {
    stub.restore()
  }
})

// === 4. album 与 lrc/tlyric 兼容对象与字符串 ===

test('album 兼容对象与字符串；getSongDetail 不再产生 [object Object]', async () => {
  const mappedObj = ChkszMusicClient.mapSearchItem({
    id: 1,
    name: '歌A',
    al: { name: '范特西' },
  })
  assert.equal(mappedObj?.['album'], '范特西')

  const mappedStr = ChkszMusicClient.mapSearchItem({
    id: 2,
    name: '歌B',
    album: '  八度空间  ',
  })
  assert.equal(mappedStr?.['album'], '八度空间')

  const stub = stubFetchSteps([
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        data: {
          name: '七里香',
          artist: '周杰伦',
          album: { name: '七里香专辑' },
          picUrl: 'http://p1.music.126.net/a.jpg',
        },
      },
    },
  ])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    const detail = await client.getSongDetail('chksz:163:123')
    assert.equal(detail['album'], '七里香专辑')
    assert.equal(detail['coverUrl'], 'https://p1.music.126.net/a.jpg')
  } finally {
    stub.restore()
  }
})

test('getLyric 兼容 { lyric } 对象与字符串（含 tlyric 回退与过滤 null）', async () => {
  const stub = stubFetchSteps([
    {
      type: 'response',
      status: 200,
      body: { code: 200, data: { lrc: { lyric: '  [00:01] 原文对象  ' } } },
    },
    {
      type: 'response',
      status: 200,
      body: { code: 200, data: { lrc: 'null', tlyric: { lyric: '[00:02] 翻译对象' } } },
    },
  ])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    assert.equal(await client.getLyric('chksz:163:1'), '[00:01] 原文对象')
    assert.equal(await client.getLyric('chksz:163:2'), '[00:02] 翻译对象')
  } finally {
    stub.restore()
  }
})

// === 5. dtMs 阈值修复 ===

test('dtMs：5000ms 短音轨不被当成 5000s；238s 正常转 238000ms', () => {
  const shortSong = ChkszMusicClient.mapSearchItem({ id: 1, name: '短', dt: 5000 })
  assert.equal(shortSong?.['duration'], 5000)

  const secSong = ChkszMusicClient.mapSearchItem({ id: 2, name: '标准', dt: 238 })
  assert.equal(secSong?.['duration'], 238000)

  const strShort = ChkszMusicClient.mapSearchItem({ id: 3, name: '串短', dt: '5000' })
  assert.equal(strShort?.['duration'], 5000)

  const zeroSong = ChkszMusicClient.mapSearchItem({ id: 4, name: '零', dt: 0 })
  assert.equal(zeroSong?.['duration'], undefined)

  const negSong = ChkszMusicClient.mapSearchItem({ id: 5, name: '负', dt: -10 })
  assert.equal(negSong?.['duration'], undefined)
})

// === 6. ChkszMusicProvider.getSongDetail 缓存安全合并并返回 merged ===

test('ChkszMusicProvider.getSongDetail 不让空串覆盖已有缓存并保留 lyrics 返回 merged', async () => {
  const stub = stubFetchSteps([
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        data: {
          name: '补全歌名',
          artist: '周杰伦',
          album: '',
          picUrl: '',
        },
      },
    },
  ])
  try {
    const provider = new ChkszMusicProvider({ apiKey: 'k' })
    // 预先写入无 title 但有 coverUrl / album / lyrics 的半残缓存
    provider.rememberSongs([
      {
        id: 'chksz:163:777',
        title: '',
        coverUrl: 'https://cached.example/cover.jpg',
        album: '缓存专辑',
        lyrics: '[00:00] 缓存歌词',
      },
    ])

    const merged = await provider.getSongDetail('chksz:163:777')
    assert.equal(merged['title'], '补全歌名')
    assert.equal(merged['artist'], '周杰伦')
    assert.equal(merged['coverUrl'], 'https://cached.example/cover.jpg')
    assert.equal(merged['album'], '缓存专辑')
    assert.equal(merged['lyrics'], '[00:00] 缓存歌词')

    // 二次调用直接命中合并后缓存（不发请求）
    const again = await provider.getSongDetail('chksz:163:777')
    assert.equal(again['lyrics'], '[00:00] 缓存歌词')
    assert.equal(stub.urls.length, 1)
  } finally {
    stub.restore()
  }
})

// === 7. HybridMusicProvider.getPlayUrl 未缓存 chksz: 回退 B 站前先查详情 ===

test('HybridMusicProvider.getPlayUrl 未缓存 chksz: 歌曲直链失败回退 B 站前先查详情并透传封面', async () => {
  // 调用顺序：
  // 1-2: chksz.getPlayUrl(exhigh, standard) -> 502
  // 3: chksz.getSongDetail(id) -> 返回 name/artist/picUrl
  const stub = stubFetchSteps([
    { type: 'response', status: 502, body: {} },
    { type: 'response', status: 502, body: {} },
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        data: {
          name: '稻香',
          artist: '周杰伦',
          album: '魔杰座',
          picUrl: 'http://p1.music.126.net/daoxiang.jpg',
        },
      },
    },
  ])
  const biliSearchQueries: string[] = []
  const playback = fakeProvider({
    searchSongs: async (query) => {
      biliSearchQueries.push(query)
      return [
        {
          id: 'bilibili:BV123456:p1',
          title: '稻香 周杰伦',
          artist: '周杰伦',
          resultType: 'song',
        },
      ]
    },
    getPlayUrl: async (id) => playbackUrl(`https://bili.example/${id}`),
  })
  try {
    const chksz = new ChkszMusicProvider({ apiKey: 'k' })
    const hybrid = makeHybrid({ chksz, playback })
    // 故意不调 hybrid.rememberSongs，模拟收藏直跳/未缓存场景
    const play = await hybrid.getPlayUrl('chksz:163:999')
    assert.equal(play.url, 'https://bili.example/bilibili:BV123456:p1')
    assert.equal(play.coverUrl, 'https://p1.music.126.net/daoxiang.jpg')
    assert.equal(biliSearchQueries[0], '周杰伦 稻香')
    assert.equal(stub.urls.length, 3)

    // 详情已被写入 hybrid.songCache：再次走回退时不再重复拉 163_music 详情
    const stub2 = stubFetchSteps([
      { type: 'response', status: 502, body: {} },
      { type: 'response', status: 502, body: {} },
    ])
    try {
      const play2 = await hybrid.getPlayUrl('chksz:163:999')
      assert.equal(play2.url, 'https://bili.example/bilibili:BV123456:p1')
      assert.equal(stub2.urls.length, 2, '已缓存 title 后不再重复调用 getSongDetail')
    } finally {
      stub2.restore()
    }
  } finally {
    stub.restore()
  }
})
