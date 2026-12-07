// ChKSz 跨源（QQ / 酷狗）、配额观测、下载音质阶梯、传输错误分类与 GDStudio 下载取链单测。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ChkszApiError,
  ChkszMusicClient,
  ChkszMusicProvider,
  ChkszTransportError,
  isChkszPlaybackSourceFailure,
  isKeyFailureStatus,
} from '../src/services/chksz'
import { CHKSZ_DAILY_QUOTA_PER_KEY, ChkszKeyPool } from '../src/services/chkszKeyPool'
import { GdStudioMusicClient } from '../src/services/gdstudio'

type StubStep =
  | { type: 'response'; status: number; body: unknown; headers?: Record<string, string> }
  | { type: 'error'; error: unknown }

function stubFetch(steps: StubStep[]): { urls: string[]; restore: () => void } {
  const urls: string[] = []
  let index = 0
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input))
    const step = steps[Math.min(index, steps.length - 1)]
    index += 1
    if (step.type === 'error') throw step.error
    return new Response(JSON.stringify(step.body), {
      status: step.status,
      headers: {
        'content-type': 'application/json',
        ...(step.headers ?? {}),
      },
    })
  }) as typeof fetch
  return {
    urls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

// === 1. QQ / 酷狗 ID 构造、解析与判定 ===

test('QQ / 酷狗 ID helpers 往返一致且正确区分可播放 ID', () => {
  const qqId = ChkszMusicClient.buildQqSongId('001ABC')
  const kgId = ChkszMusicClient.buildKugouSongId('hash_99')
  const neId = ChkszMusicClient.buildSongId('12345')
  const plId = ChkszMusicClient.buildPlaylistId('67890')

  assert.equal(qqId, 'chksz:qq:001ABC')
  assert.equal(kgId, 'chksz:kugou:hash_99')

  assert.equal(ChkszMusicClient.isChkszQqSongId(qqId), true)
  assert.equal(ChkszMusicClient.isChkszQqSongId(kgId), false)
  assert.equal(ChkszMusicClient.isChkszKugouSongId(kgId), true)
  assert.equal(ChkszMusicClient.isChkszKugouSongId(qqId), false)

  assert.equal(ChkszMusicClient.isChkszPlayableSongId(neId), true)
  assert.equal(ChkszMusicClient.isChkszPlayableSongId(qqId), true)
  assert.equal(ChkszMusicClient.isChkszPlayableSongId(kgId), true)
  assert.equal(ChkszMusicClient.isChkszPlayableSongId(plId), false)
  assert.equal(ChkszMusicClient.isChkszPlayableSongId('bilibili:BV1xx'), false)

  assert.equal(ChkszMusicClient.parseQqSongId(qqId), '001ABC')
  assert.equal(ChkszMusicClient.parseQqSongId('chksz:qq:'), null)
  assert.equal(ChkszMusicClient.parseQqSongId(kgId), null)

  assert.equal(ChkszMusicClient.parseKugouSongId(kgId), 'hash_99')
  assert.equal(ChkszMusicClient.parseKugouSongId('chksz:kugou:'), null)
  assert.equal(ChkszMusicClient.parseKugouSongId(qqId), null)
})

// === 2. QQ / 酷狗搜索映射 ===

test('searchQQSongs / searchKugouSongs 映射字段、去重并忽略 page > 1', async () => {
  const stub = stubFetch([
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        list: [
          { mid: 'M1', name: '晴天', singer: '周杰伦', album: '叶惠美', interval: 269 },
          { mid: 'M1', name: '晴天重复', singer: '周杰伦', album: '叶惠美', interval: 269 },
          { mid: 'M2', name: '夜曲', singer: ['周杰伦'], album: { name: '十一月的萧邦' }, interval: '03:46' },
          { mid: '', name: '无ID跳过' },
        ],
      },
    },
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        list: [
          { id: 'KG1', name: '七里香', artist: '周杰伦', album: '七里香', duration: 299 },
        ],
      },
    },
  ])
  try {
    const provider = new ChkszMusicProvider({ apiKey: 'test-key' })
    const qqSongs = await provider.searchQQSongs('周杰伦', 1)
    assert.equal(qqSongs.length, 2)
    assert.equal(qqSongs[0]['id'], 'chksz:qq:M1')
    assert.equal(qqSongs[0]['source'], 'qqmusic')
    assert.equal(qqSongs[0]['sourceLabel'], 'ChKSz · QQ音乐')
    assert.equal(qqSongs[0]['duration'], 269000)
    assert.equal(qqSongs[0]['mid'], 'M1')
    assert.equal(qqSongs[1]['id'], 'chksz:qq:M2')
    assert.equal(qqSongs[1]['album'], '十一月的萧邦')
    assert.equal(qqSongs[1]['duration'], 226000)

    // QQ / 酷狗不支持翻页，page > 1 不发请求直接返回空
    assert.deepEqual(await provider.searchQQSongs('周杰伦', 2), [])
    assert.equal(stub.urls.length, 1)

    const kgSongs = await provider.searchKugouSongs('周杰伦', 1)
    assert.equal(kgSongs.length, 1)
    assert.equal(kgSongs[0]['id'], 'chksz:kugou:KG1')
    assert.equal(kgSongs[0]['source'], 'kugou')
    assert.equal(kgSongs[0]['sourceLabel'], 'ChKSz · 酷狗')
    assert.equal(kgSongs[0]['duration'], 299000)
    assert.deepEqual(await provider.searchKugouSongs('周杰伦', 2), [])
    assert.equal(stub.urls.length, 2)
  } finally {
    stub.restore()
  }
})

// === 3. 跨源播放降级 & getDownloadUrl 阶梯 ===

test('QQ 在线播放：320k 遇到 502 后立即降级到 128k 并升级 HTTPS', async () => {
  const stub = stubFetch([
    { type: 'response', status: 502, body: { msg: 'upstream bad gateway' } },
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        name: '晴天',
        singer: '周杰伦',
        cover: 'http://y.gtimg.cn/cover.jpg',
        lrc: '[00:01.00]故事的小黄花',
        url: 'http://stream.qq.example/128k.mp3',
      },
    },
  ])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    const play = await client.getPlayUrl('chksz:qq:001ABC')
    assert.equal(play.url, 'https://stream.qq.example/128k.mp3')
    assert.equal(play.coverUrl, 'https://y.gtimg.cn/cover.jpg')
    assert.equal(play.lyrics, '[00:01.00]故事的小黄花')
    assert.equal(play.resolvedId, 'chksz:qq:001ABC')
    assert.equal(stub.urls.length, 2)
    assert.ok(stub.urls[0].includes('/api/qq_music'))
    assert.ok(stub.urls[0].includes('size=320k'))
    assert.ok(stub.urls[1].includes('size=128k'))
  } finally {
    stub.restore()
  }
})

test('ChKSz getDownloadUrl：跨源按 lossless(flac→320k→128k) 串行降级，网易云按 lossless→exhigh→standard 降级', async () => {
  const stub = stubFetch([
    // 酷狗 flac 空地址 → 320k 命中
    { type: 'response', status: 200, body: { code: 200, name: '歌', url: '' } },
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        name: '歌',
        cover: 'http://kg.example/c.jpg',
        url: 'http://kg.example/320k.mp3',
      },
    },
    // 网易云 lossless 音质 miss → exhigh 命中
    {
      type: 'response',
      status: 200,
      body: {
        code: 404,
        msg: 'Music URL not found, song may be unavailable at this quality level',
      },
    },
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        data: {
          url: 'http://m701.music.126.net/exhigh.mp3',
          picUrl: 'http://p2.music.126.net/pic.jpg',
        },
      },
    },
  ])
  try {
    const provider = new ChkszMusicProvider({ apiKey: 'k' })

    const kgDl = await provider.getDownloadUrl('chksz:kugou:KG1', 'lossless')
    assert.equal(kgDl.url, 'https://kg.example/320k.mp3')
    assert.equal(kgDl.coverUrl, 'https://kg.example/c.jpg')
    assert.ok(stub.urls[0].includes('size=flac'))
    assert.ok(stub.urls[1].includes('size=320k'))

    const neDl = await provider.getDownloadUrl('chksz:163:888', 'lossless')
    assert.equal(neDl.url, 'https://m701.music.126.net/exhigh.mp3')
    assert.equal(neDl.coverUrl, 'https://p2.music.126.net/pic.jpg')
    assert.ok(stub.urls[2].includes('level=lossless'))
    assert.ok(stub.urls[3].includes('level=exhigh'))
  } finally {
    stub.restore()
  }
})

// === 4. 跨源详情与歌词补全（不因搜索缓存短路） ===

test('ChkszMusicProvider.getCrossSourceDetail & getLyrics：搜索行无词图时不短路，补齐后命中缓存', async () => {
  const stub = stubFetch([
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        list: [{ mid: 'QQ9', name: '花海', singer: '周杰伦', album: '魔杰座', interval: 264 }],
      },
    },
    {
      type: 'response',
      status: 200,
      body: {
        code: 200,
        name: '花海',
        singer: '周杰伦',
        cover: 'http://qq.example/huahai.jpg',
        lrc: '[00:10.00]静止了 所有的花开',
      },
    },
  ])
  try {
    const provider = new ChkszMusicProvider({ apiKey: 'k' })
    const [song] = await provider.searchQQSongs('花海', 1)
    assert.equal(song['coverUrl'], undefined)

    // 搜索行虽有 title，但缺封面和歌词，getLyrics 必须用 size=128k 请求详情
    const lyrics = await provider.getLyrics({ ...song, lyrics: '[00:00.00]纯音乐，请欣赏' })
    assert.equal(lyrics, '[00:10.00]静止了 所有的花开')
    assert.equal(stub.urls.length, 2)
    assert.ok(stub.urls[1].includes('size=128k'))

    // 详情已经同时补齐封面与歌词，二次调用直接命中缓存，不再发请求
    const detail = await provider.getCrossSourceDetail('chksz:qq:QQ9')
    assert.equal(detail['coverUrl'], 'https://qq.example/huahai.jpg')
    assert.equal(detail['lyrics'], '[00:10.00]静止了 所有的花开')
    assert.equal(stub.urls.length, 2)
  } finally {
    stub.restore()
  }
})

// === 5. HTTP 5xx / 网络断连抛 ChkszTransportError + 错误分类 + 配额追踪 ===

test('HTTP 5xx 与网络断连抛出独立 ChkszTransportError，且 isChkszPlaybackSourceFailure 正确分类', async () => {
  const stub503 = stubFetch([{ type: 'response', status: 503, body: { msg: 'down' } }])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    await assert.rejects(
      () => client.searchQQSongs('周杰伦'),
      (error: unknown) =>
        error instanceof ChkszTransportError &&
        !(error instanceof ChkszApiError) &&
        error.status === 503 &&
        isChkszPlaybackSourceFailure(error) === true,
    )
  } finally {
    stub503.restore()
  }

  const stubNet = stubFetch([{ type: 'error', error: new TypeError('fetch failed') }])
  try {
    const client = new ChkszMusicClient({ apiKey: 'k' })
    await assert.rejects(
      () => client.getKugouSongDetail('KG1'),
      (error: unknown) =>
        error instanceof ChkszTransportError &&
        !(error instanceof ChkszApiError) &&
        error.status === undefined &&
        isChkszPlaybackSourceFailure(error) === true,
    )
  } finally {
    stubNet.restore()
  }

  // 401/402/403/429 不是可回退的源故障，仅 401 触发 Key 池轮换
  assert.equal(isKeyFailureStatus(401), true)
  assert.equal(isKeyFailureStatus(403), false)
  assert.equal(isKeyFailureStatus(429), false)
  assert.equal(isChkszPlaybackSourceFailure(new ChkszApiError('auth', 401, { kind: 'auth' })), false)
  assert.equal(isChkszPlaybackSourceFailure(new ChkszApiError('quota', 402, { kind: 'quota' })), false)
  assert.equal(isChkszPlaybackSourceFailure(new ChkszApiError('banned', 403, { kind: 'banned' })), false)
  assert.equal(isChkszPlaybackSourceFailure(new ChkszApiError('rl', 429, { kind: 'rate_limit' })), false)
  assert.equal(isChkszPlaybackSourceFailure(new ChkszApiError('unavail', 503, { kind: 'unavailable' })), true)
})

test('配额响应头同步到 client.getQuota 与 ChkszKeyPool.quota', async () => {
  assert.equal(CHKSZ_DAILY_QUOTA_PER_KEY, 400)
  const pool = new ChkszKeyPool()
  pool.setKeys(['k1', 'k2'])
  const stub = stubFetch([
    {
      type: 'response',
      status: 200,
      headers: {
        'X-RateLimit-Limit': '20',
        'X-Quota-Free-Remaining': '355',
        'X-Quota-Paid-Remaining': '10',
      },
      body: { code: 200, list: [] },
    },
  ])
  try {
    const client = new ChkszMusicClient({ keyPool: pool })
    await client.searchQQSongs('晴天')

    const snapshot = client.getQuota()
    assert.equal(snapshot?.rateLimit, 20)
    assert.equal(snapshot?.freeRemaining, 355)
    assert.equal(snapshot?.paidRemaining, 10)
    assert.equal(pool.quota('k1')?.freeRemaining, 355)
    assert.equal(pool.quota('k1')?.paidRemaining, 10)

    // 删除 key 后额度缓存一并清理
    pool.setKeys(['k2'])
    assert.equal(pool.quota('k1'), undefined)
  } finally {
    stub.restore()
  }
})

// === 6. GDStudio getDownloadUrl & 封面/熔断优化 ===

test('GdStudioMusicClient.getDownloadUrl 按音质阶梯降级并补全相对路径', async () => {
  const stub = stubFetch([
    // lossless: 999 空地址 → 320 命中相对路径
    { type: 'response', status: 200, body: { url: '', br: -1 } },
    { type: 'response', status: 200, body: { url: '/stream/high.mp3', br: 320 } },
    // standard: 128 命中绝对路径
    { type: 'response', status: 200, body: { url: 'https://cdn.example/128.mp3', br: 128 } },
  ])
  try {
    const client = new GdStudioMusicClient()
    const lossless = await client.getDownloadUrl('gdstudio:netease:1001', 'lossless')
    assert.equal(lossless.url, 'https://music.gdstudio.xyz/stream/high.mp3')
    assert.equal(lossless.resolvedId, 'gdstudio:netease:1001')
    assert.ok(stub.urls[0].includes('br=999'))
    assert.ok(stub.urls[1].includes('br=320'))

    const standard = await client.getDownloadUrl('gdstudio:netease:1002', 'standard')
    assert.equal(standard.url, 'https://cdn.example/128.mp3')
    assert.ok(stub.urls[2].includes('br=128'))

    await assert.rejects(() => client.getDownloadUrl('bilibili:BV1', 'high'), /invalid gdstudio id/)
  } finally {
    stub.restore()
  }
})

test('GdStudioMusicClient：coverUrlHint 升级 http→https，且 503 触发搜索短期熔断', async () => {
  assert.equal(
    GdStudioMusicClient.coverUrlHint({ source: 'netease', picId: 'http://p1.music.126.net/a.jpg' }),
    'https://p1.music.126.net/a.jpg',
  )

  const stub = stubFetch([{ type: 'response', status: 503, body: {} }])
  try {
    const client = new GdStudioMusicClient({ searchFailureCooldownMs: 60_000 })
    // 第一次 503：返回 [] 但触发立即熔断
    assert.deepEqual(await client.searchSongs('周杰伦', 1), [])
    assert.equal(stub.urls.length, 1)
    // 冷却期内不再发请求，直接上抛错误
    await assert.rejects(() => client.searchSongs('林俊杰', 1), /HTTP 503/)
    assert.equal(stub.urls.length, 1)
  } finally {
    stub.restore()
  }
})
