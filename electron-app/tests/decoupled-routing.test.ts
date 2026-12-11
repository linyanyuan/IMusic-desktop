/**
 * 搜播解耦专项测试：
 * - 双快源并发聚合搜索（全部：歌手 → 歌曲 → 歌单；单曲）
 * - 按需 ChKSz 兜底（双快源正常 0 消耗额度；<5 首或 Meting 无歌触发兜底）
 * - 跨 Tab 120s 搜索缓存复用与 ChKSz Key 切换失效
 * - VIP / 免费分级直链路由与下载 lossless 档分流
 * - 2.5s B 站 Hedge 竞速兜底（播切、下载不切）
 * - QQ 曲目防 playbackId 污染、歌单去重、多口味收紧与 rememberSongs 只补不删
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { HybridMusicProvider, pickExactChkszDownloadMatch } from '../src/services/hybrid'
import { GdStudioMusicClient } from '../src/services/gdstudio'
import { NeteasePublicClient, type CategorySongOptions } from '../src/services/netease'
import { ChkszApiError, ChkszApiKeyMissingError, type ChkszMusicProvider } from '../src/services/chksz'
import { playbackUrl } from '../src/services/models'
import type { MusicProvider, RawSong } from '../src/services/musicProvider'

function emptyProvider(patch: Partial<MusicProvider> = {}): MusicProvider {
  return {
    searchSongs: async () => [],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async (id) => ({ id, title: 'fake', songs: [] }),
    getSongDetail: async (id) => ({ id }),
    getPlayUrl: async () => playbackUrl(''),
    ...patch,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function makeNeteaseStub(overrides: Partial<NeteasePublicClient> = {}): NeteasePublicClient {
  return {
    searchCloudSongs: async () => [],
    searchSongs: async () => [],
    searchPlaylists: async () => [],
    getCategorySongs: async () => [],
    getCategoryPlaylists: async () => [],
    getPlaylist: async (id: string) => ({ id, title: 'pl', songs: [] }),
    getSongDetail: async (id: string) => ({ id: `gdstudio:netease:${id}` }),
    getLyric: async () => '',
    ...overrides,
  } as unknown as NeteasePublicClient
}

// === 1. 双快源并发聚合搜索 & 按需 ChKSz 兜底 ===

test('双快源聚合搜索（全部）：歌手 → 歌曲 → 歌单，双快源充足时 0 消耗 ChKSz 额度', async () => {
  let chkszQqCalls = 0
  let chksz163Calls = 0
  let neteaseCloudCalls = 0
  let metingCalls = 0

  const netease = makeNeteaseStub({
    searchCloudSongs: async () => {
      neteaseCloudCalls += 1
      return [
        { id: 'gdstudio:netease:1', title: '晴天', artist: '周杰伦', resultType: 'song', neteaseFee: 1 },
        { id: 'gdstudio:netease:2', title: '夜曲', artist: '周杰伦', resultType: 'song', neteaseFee: 0 },
        { id: 'gdstudio:netease:3', title: '稻香', artist: '周杰伦', resultType: 'song', neteaseFee: 0 },
      ]
    },
    searchPlaylists: async () => [
      { id: 'netease-playlist:900', title: '周杰伦精选歌单', resultType: 'playlist', source: 'netease' },
    ],
  })

  const metadata = emptyProvider({
    searchSongs: async () => {
      metingCalls += 1
      return [
        { id: 'meting-artist:kugou:1', title: '周杰伦', artist: '周杰伦', resultType: 'artist' },
        { id: 'meting:tencent:M1', title: '七里香', artist: '周杰伦', resultType: 'song' },
        { id: 'meting:tencent:M2', title: '青花瓷', artist: '周杰伦', resultType: 'song' },
      ]
    },
  })

  const playback = emptyProvider({
    searchSongs: async (query) =>
      query.endsWith('歌单')
        ? [{ id: 'bilibili:pl1', title: '周杰伦经典合集', resultType: 'playlist' }]
        : [],
  })

  const chksz = {
    searchQQSongs: async () => {
      chkszQqCalls += 1
      return [{ id: 'chksz:qq:Q1', title: '兜底QQ', artist: '周杰伦', resultType: 'song' }]
    },
    searchSongs: async () => {
      chksz163Calls += 1
      return [{ id: 'chksz:163:99', title: '兜底163', artist: '周杰伦', resultType: 'song' }]
    },
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    metadata,
    playback,
    new GdStudioMusicClient(),
    () => chksz,
    netease,
  )

  const all = await hybrid.searchSongs('周杰伦', 1)
  assert.equal(chkszQqCalls, 0, '双快源合计 ≥5 首且 Meting 有歌时不得消耗 ChKSz QQ 额度')
  assert.equal(chksz163Calls, 0, '网易云有歌时不得消耗 ChKSz 163 额度')

  // 顺序验证：歌手 → 歌曲 → 歌单
  const types = all.map((item) => item['resultType'] ?? 'song')
  const firstSongIdx = types.indexOf('song')
  const firstPlaylistIdx = types.indexOf('playlist')
  assert.equal(types[0], 'artist', '全部范围首个应为歌手卡片')
  assert.ok(firstSongIdx > 0 && firstPlaylistIdx > firstSongIdx, `顺序应为 歌手→歌曲→歌单，实际: ${types.join(',')}`)

  // 跨 Tab 缓存复用：紧接着切到「歌曲」Tab 同词第 1 页应直接命中 120s 缓存
  const songsOnly = await hybrid.searchMetadataSongs('周杰伦', 1)
  assert.equal(songsOnly.length, 5)
  assert.equal(neteaseCloudCalls, 1, '切到单曲 Tab 应复用网易云快源缓存')
  assert.equal(metingCalls, 1, '切到单曲 Tab 应复用 Meting 快源缓存')
})

test('按需 ChKSz 兜底：第 1 页快源 <5 首或 Meting 无歌时触发兜底，且切 Key 自动清缓存', async () => {
  let chkszQqCalls = 0
  let chksz163Calls = 0

  const makeChksz = (tag: string) =>
    ({
      searchQQSongs: async () => {
        chkszQqCalls += 1
        return [{ id: `chksz:qq:${tag}`, title: '独家曲', artist: '周杰伦', resultType: 'song' }]
      },
      searchSongs: async () => {
        chksz163Calls += 1
        return [{ id: `chksz:163:${tag}`, title: '网易兜底', artist: '周杰伦', resultType: 'song' }]
      },
    }) as unknown as ChkszMusicProvider

  let activeChksz = makeChksz('K1')

  const netease = makeNeteaseStub({
    searchCloudSongs: async () => [
      { id: 'gdstudio:netease:10', title: '歌1', artist: 'A', resultType: 'song' },
      { id: 'gdstudio:netease:11', title: '歌2', artist: 'A', resultType: 'song' },
    ],
  })
  // Meting 返回空数组 → 触发 ChKSz QQ 兜底（网易云已有歌，不触发 ChKSz 163）
  const hybrid = new HybridMusicProvider(
    emptyProvider({ searchSongs: async () => [] }),
    emptyProvider(),
    new GdStudioMusicClient(),
    () => activeChksz,
    netease,
  )

  const res1 = await hybrid.searchMetadataSongs('独家曲', 1)
  assert.equal(chkszQqCalls, 1, 'Meting 无歌且有 Key 时应按需触发 ChKSz QQ 兜底')
  assert.equal(chksz163Calls, 0, '网易云公开源已有歌时无需重复消耗 ChKSz 163 额度')
  assert.ok(res1.some((s) => s['id'] === 'chksz:qq:K1'))

  // 同 Key 再次搜：命中 chksz-qq 短期缓存
  await hybrid.searchMetadataSongs('独家曲', 1)
  assert.equal(chkszQqCalls, 1)

  // Key 切换后 ChKSz 实例变更：自动失效 chksz-* 缓存，重新拉取
  activeChksz = makeChksz('K2')
  const res2 = await hybrid.searchMetadataSongs('独家曲', 1)
  assert.equal(chkszQqCalls, 2, 'Key 切换后必须清除旧 chksz-* 搜索缓存')
  assert.ok(res2.some((s) => s['id'] === 'chksz:qq:K2'))
})

test('按需 ChKSz 兜底：双快源全空时同时触发 ChKSz 网易云与 QQ 兜底', async () => {
  let chkszQqCalls = 0
  let chksz163Calls = 0

  const chksz = {
    searchQQSongs: async () => {
      chkszQqCalls += 1
      return [{ id: 'chksz:qq:ONLY_QQ', title: '冷门歌', artist: '歌手', resultType: 'song' }]
    },
    searchSongs: async () => {
      chksz163Calls += 1
      return [{ id: 'chksz:163:ONLY_163', title: '冷门歌B', artist: '歌手', resultType: 'song' }]
    },
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    emptyProvider(),
    emptyProvider(),
    new GdStudioMusicClient(),
    () => chksz,
    makeNeteaseStub(),
  )

  const songs = await hybrid.searchMetadataSongs('冷门歌', 1)
  assert.equal(chkszQqCalls, 1)
  assert.equal(chksz163Calls, 1)
  assert.deepEqual(
    songs.map((s) => s['id']).sort(),
    ['chksz:163:ONLY_163', 'chksz:qq:ONLY_QQ'],
  )
})

// === 2. VIP / 免费分级直链路由与下载无损分流 ===

test('网易云分级直链：免费曲(fee=0/8) GDStudio 优先，VIP曲(fee=1/4) ChKSz 优先，402/429 静默降级，下载 lossless 优先 ChKSz', async () => {
  const order: string[] = []
  let chkszError: Error | null = null

  const gd = {
    getPlayUrl: async (id: string) => {
      order.push(`gd:${id}`)
      return playbackUrl(`https://gd.test/${id}.mp3`, { resolvedId: id })
    },
    getDownloadUrl: async (id: string, q: string) => {
      order.push(`gd-dl:${id}:${q}`)
      return playbackUrl(`https://gd.test/dl/${id}/${q}.mp3`, { resolvedId: id })
    },
  } as unknown as GdStudioMusicClient

  const chksz = {
    getPlayUrl: async (id: string) => {
      order.push(`chksz:${id}`)
      if (chkszError != null) throw chkszError
      return playbackUrl(`https://chksz.test/${id}.mp3`, { resolvedId: id })
    },
    getDownloadUrl: async (id: string, q: string) => {
      order.push(`chksz-dl:${id}:${q}`)
      return playbackUrl(`https://chksz.test/dl/${id}/${q}.flac`, { resolvedId: id })
    },
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    emptyProvider(),
    emptyProvider(),
    gd,
    () => chksz,
    makeNeteaseStub(),
  )

  hybrid.rememberSongs([
    { id: 'gdstudio:netease:1001', title: '免费曲', artist: '歌手', neteaseFee: 0 },
    { id: 'gdstudio:netease:1002', title: 'VIP曲', artist: '陈奕迅', neteaseFee: 1 },
    { id: 'gdstudio:netease:1003', title: '付费专辑曲', artist: '周杰伦', neteaseFee: 4 },
  ])

  // 免费曲：GDStudio 优先，不消耗 ChKSz 额度
  const freePlay = await hybrid.getPlayUrl('gdstudio:netease:1001')
  assert.equal(freePlay.url, 'https://gd.test/gdstudio:netease:1001.mp3')
  assert.deepEqual(order, ['gd:gdstudio:netease:1001'])

  // VIP 曲（fee=1）：优先 ChKSz
  order.length = 0
  const vipPlay = await hybrid.getPlayUrl('gdstudio:netease:1002')
  assert.equal(vipPlay.url, 'https://chksz.test/chksz:163:1002.mp3')
  assert.deepEqual(order, ['chksz:chksz:163:1002'])

  // 付费专辑曲（fee=4）遇 ChKSz 402/429：静默降级至 GDStudio
  for (const err of [
    new ChkszApiError('额度已用尽', 402, { kind: 'quota' }),
    new ChkszApiError('请求过于频繁', 429, { kind: 'rate_limit' }),
  ]) {
    order.length = 0
    chkszError = err
    const degraded = await hybrid.getPlayUrl('gdstudio:netease:1003')
    assert.equal(degraded.url, 'https://gd.test/gdstudio:netease:1003.mp3')
    assert.deepEqual(order, ['chksz:chksz:163:1003', 'gd:gdstudio:netease:1003'])
  }

  // 免费曲下载 lossless 档：有 Key 时优先 ChKSz 无损
  order.length = 0
  chkszError = null
  const dl = await hybrid.getDownloadUrl('gdstudio:netease:1001', 'lossless')
  assert.equal(dl.url, 'https://chksz.test/dl/chksz:163:1001/lossless.flac')
  assert.deepEqual(order, ['chksz-dl:chksz:163:1001:lossless'])
})

// === 3. 2.5s B 站 Hedge 竞速 ===

test('在线播放 2.5s B 站 Hedge：直链超时未回并行起 B 站竞速；下载模式不提前切 B 站', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let biliCalls = 0
  let resolveSlowChksz: ((val: ReturnType<typeof playbackUrl>) => void) | null = null

  const chksz = {
    getPlayUrl: () =>
      new Promise<ReturnType<typeof playbackUrl>>((resolve) => {
        resolveSlowChksz = resolve
      }),
    getDownloadUrl: () =>
      new Promise<ReturnType<typeof playbackUrl>>((resolve) => {
        resolveSlowChksz = resolve
      }),
  } as unknown as ChkszMusicProvider

  const bilibili = emptyProvider({
    searchSongs: async () => {
      biliCalls += 1
      return [{ id: 'bilibili:BV1hedge', title: '晴天 周杰伦', artist: 'UP', duration: 269000, resultType: 'song' }]
    },
    getPlayUrl: async (id) => playbackUrl(`https://bili.test/${id}.m4a`, { resolvedId: id }),
    getDownloadUrl: async (id) => playbackUrl(`https://bili.test/dl/${id}.m4a`, { resolvedId: id }),
  })

  const hybrid = new HybridMusicProvider(
    emptyProvider({
      getSongDetail: async (id) => ({ id, title: '晴天', artist: '周杰伦' }),
    }),
    bilibili,
    new GdStudioMusicClient(),
    () => chksz,
    makeNeteaseStub(),
    undefined,
    undefined,
    undefined,
    2500,
  )

  hybrid.rememberSongs([{ id: 'meting:tencent:mid-slow', title: '晴天', artist: '周杰伦' }])

  // 在线播：2.5s 内不拉起 B 站，满 2.5s 立刻拉起 B 站竞速出声
  const playPending = hybrid.getPlayUrl('meting:tencent:mid-slow')
  await flushMicrotasks()
  assert.equal(biliCalls, 0, '2.5s 内不得提前打 B 站')
  t.mock.timers.tick(2500)
  await flushMicrotasks()
  const playRes = await playPending
  assert.equal(playRes.url, 'https://bili.test/bilibili:BV1hedge.m4a')
  assert.equal(biliCalls, 1)

  // 下载模式：即使超过 2.5s 也不切 B 站，继续等待高音质直链
  biliCalls = 0
  resolveSlowChksz = null
  const dlPending = hybrid.getDownloadUrl('meting:tencent:mid-slow', 'lossless')
  await flushMicrotasks()
  t.mock.timers.tick(4000)
  await flushMicrotasks()
  assert.equal(biliCalls, 0, '下载模式不得提前切 B 站')
  assert.ok(resolveSlowChksz != null)
  ;(resolveSlowChksz as (val: ReturnType<typeof playbackUrl>) => void)(
    playbackUrl('https://chksz.test/qq/lossless.flac', { resolvedId: 'chksz:qq:mid-slow' }),
  )
  const dlRes = await dlPending
  assert.equal(dlRes.url, 'https://chksz.test/qq/lossless.flac')
})

// === 4. QQ 曲目防 playbackId 污染 & 歌单去重 & 多口味收紧 & rememberSongs ===

test('meting:tencent 经 ChKSz 起播不污染 resolvedId，402 回退 B 站忽略脏 playbackId', async () => {
  let quotaExceeded = false
  const biliPlayed: string[] = []
  const chksz = {
    getPlayUrl: async (id: string) => {
      if (quotaExceeded) throw new ChkszApiError('额度已用尽', 402, { kind: 'quota' })
      return playbackUrl('https://chksz.test/qq/320.mp3', {
        resolvedId: id,
        lyrics: '[00:01.00]故事的小黄花',
        coverUrl: 'https://cover.test/qq.jpg',
      })
    },
  } as unknown as ChkszMusicProvider

  const bilibili = emptyProvider({
    searchSongs: async () => [
      { id: 'bilibili:BV1real', title: '晴天 周杰伦', artist: 'UP', duration: 269000, resultType: 'song' },
    ],
    getPlayUrl: async (id) => {
      biliPlayed.push(id)
      assert.ok(id.startsWith('bilibili:'), `不得把非 B 站 ID 交给 Bilibili: ${id}`)
      return playbackUrl(`https://bili.test/${id}.m4a`, { resolvedId: id })
    },
  })

  const hybrid = new HybridMusicProvider(
    emptyProvider({
      getSongDetail: async (id) => ({ id, title: '晴天', artist: '周杰伦' }),
    }),
    bilibili,
    new GdStudioMusicClient(),
    () => chksz,
    makeNeteaseStub(),
  )

  const song: RawSong = { id: 'meting:tencent:0039MnYb0qxYhV', title: '晴天', artist: '周杰伦' }
  hybrid.rememberSongs([song])
  const direct = await hybrid.getPlayUrl('meting:tencent:0039MnYb0qxYhV')
  assert.equal(direct.url, 'https://chksz.test/qq/320.mp3')
  assert.equal(direct.resolvedId, '', '非 chksz 原生曲目不得暴露 chksz:* 作为 resolvedId')

  // 即使缓存里混入了脏 playbackId，402 回退 B 站时也必须忽略并重新搜 B 站
  hybrid.rememberSongs([{ ...song, playbackId: 'chksz:qq:0039MnYb0qxYhV' }])
  quotaExceeded = true
  const fallback = await hybrid.getPlayUrl('meting:tencent:0039MnYb0qxYhV')
  assert.equal(fallback.url, 'https://bili.test/bilibili:BV1real.m4a')
  assert.deepEqual(biliPlayed, ['bilibili:BV1real'])
})

test('getPlaylist 去重 + 多口味（≥3 分类）收紧并发参数 + rememberSongs 只补不删', async () => {
  const capturedOpts: Array<CategorySongOptions | undefined> = []
  const netease = makeNeteaseStub({
    getPlaylist: async (id: string) => ({
      id,
      title: '重复歌单',
      songCount: 4,
      songs: [
        { id: 'gdstudio:netease:1', title: 'A', artist: 'X', resultType: 'song' },
        { id: 'gdstudio:netease:2', title: 'B', artist: 'Y', resultType: 'song' },
        { id: ' gdstudio:netease:1 ', title: 'A重复', artist: 'X', resultType: 'song' },
        { id: 'meting-artist:kugou:9', title: '艺人行', artist: 'Z', resultType: 'artist' },
      ],
    }),
    getCategorySongs: async (cat: string, _page: number, opts?: CategorySongOptions) => {
      capturedOpts.push(opts)
      return [{ id: `gdstudio:netease:${cat}`, title: cat, artist: 'A', resultType: 'song' }]
    },
  })

  const metadata = emptyProvider({
    getSongDetail: async (id) => ({ id, title: '原歌名', artist: '原歌手' }),
  })
  const hybrid = new HybridMusicProvider(
    metadata,
    emptyProvider(),
    new GdStudioMusicClient(),
    () => null,
    netease,
  )

  // 1) getPlaylist 去重并同步更新 songCount
  const playlist = await hybrid.getPlaylist('netease-playlist:123')
  const songs = playlist['songs'] as RawSong[]
  assert.equal(songs.length, 2)
  assert.equal(playlist['songCount'], 2)

  // 2) ≥3 个分类自动收紧 playlistsPerPage=1 / maxTracksPerPlaylist=15
  await hybrid.getPersonalizedSongs(['pop', 'rock', 'folk'], 1)
  assert.equal(capturedOpts.length, 3)
  for (const opt of capturedOpts) {
    assert.deepEqual(opt, { playlistsPerPage: 1, maxTracksPerPlaylist: 15 })
  }

  // 3) rememberSongs 只补不删：不完整补丁不得抹掉已有 playbackId / lyrics / coverUrl
  hybrid.rememberSongs([
    {
      id: 'meting:kugou:keep1',
      title: '完整标题',
      artist: '歌手',
      playbackId: 'bilibili:BV1keep:p1',
      lyrics: '[00:01.00]已缓存歌词',
      coverUrl: 'https://cover.test/keep.jpg',
    },
  ])
  hybrid.rememberSongs([
    {
      id: 'meting:kugou:keep1',
      title: '',
      artist: '未知艺人',
      playbackId: '',
      lyrics: '',
    },
  ])
  const merged = await hybrid.getSongDetail('meting:kugou:keep1')
  assert.equal(merged['playbackId'], 'bilibili:BV1keep:p1')
  assert.equal(merged['lyrics'], '[00:01.00]已缓存歌词')
  assert.equal(merged['coverUrl'], 'https://cover.test/keep.jpg')
})

// === 5. meting:kugou 下载直连 ChKSz 精确匹配与回退 ===

test('pickExactChkszDownloadMatch：过滤翻唱/Live/子串与时长偏差，优选完整同歌手原唱', () => {
  const target: RawSong = {
    id: 'meting:kugou:abc123',
    title: '晴天',
    artist: '周杰伦',
    duration: 269000,
  }

  const picked = pickExactChkszDownloadMatch(target, [
    { id: 'chksz:kugou:1', title: '晴天娃娃', artist: '周杰伦', duration: 269000 },
    { id: 'chksz:kugou:2', title: '晴天 (翻唱)', artist: '周杰伦', duration: 269000 },
    { id: 'chksz:kugou:3', title: '晴天 (Live)', artist: '周杰伦', duration: 270000 },
    { id: 'chksz:kugou:4', title: '晴天', artist: '翻唱歌手', duration: 269000 },
    { id: 'chksz:kugou:5', title: '晴天', artist: '周杰伦', duration: 45000 },
    { id: 'chksz:kugou:6', title: '晴天', artist: '周杰伦 / 合唱嘉宾', duration: 269000 },
    { id: 'chksz:kugou:7', title: '晴天', artist: '周杰伦', duration: 270000 },
  ])
  assert.equal(picked?.['id'], 'chksz:kugou:7')

  assert.equal(
    pickExactChkszDownloadMatch(
      { id: 'meting:kugou:noartist', title: '晴天', artist: '未知艺人' },
      [{ id: 'chksz:kugou:7', title: '晴天', artist: '周杰伦' }],
    ),
    null,
  )
})

test('meting:kugou 下载直连 ChKSz：优先酷狗拿 flac/320k、二次复用缓存；未命中转 QQ 且冷启动仅拉一次详情', async () => {
  const calls: string[] = []
  let detailCalls = 0
  let qqSucceeds = true

  const chksz = {
    searchKugouSongs: async (q: string) => {
      calls.push(`search-kugou:${q}`)
      if (q.includes('稻香')) {
        return [
          { id: 'chksz:kugou:cover1', title: '稻香 (翻唱)', artist: '周杰伦' },
          { id: 'chksz:kugou:kg888', title: '稻香', artist: '周杰伦', duration: 223000 },
        ]
      }
      return [{ id: 'chksz:kugou:dj1', title: '七里香 (DJ版)', artist: '周杰伦' }]
    },
    searchQQSongs: async (q: string) => {
      calls.push(`search-qq:${q}`)
      if (q.includes('七里香')) {
        return [{ id: 'chksz:qq:004Z8Ihr0JIu5s', title: '七里香', artist: '周杰伦' }]
      }
      return []
    },
    getDownloadUrl: async (id: string, quality: string) => {
      calls.push(`dl:${id}:${quality}`)
      if (id.startsWith('chksz:qq:') && !qqSucceeds) throw new Error('该音质暂无地址')
      return playbackUrl(`https://chksz.test/${id}/${quality}.flac`, { resolvedId: id })
    },
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    emptyProvider({
      getSongDetail: async (id) => {
        detailCalls += 1
        if (id === 'meting:kugou:hash-qlx') return { id, title: '七里香', artist: '周杰伦' }
        return { id, title: '冷启动未命中曲', artist: '歌手甲' }
      },
    }),
    emptyProvider({
      searchSongs: async () => [{ id: 'bilibili:BV1fallback:p1', title: '七里香 周杰伦 冷启动未命中曲 歌手甲', artist: 'UP' }],
      getDownloadUrl: async (id) => {
        calls.push(`bili-dl:${id}`)
        return playbackUrl('https://bili.test/audio.m4a', { resolvedId: id })
      },
    }),
    new GdStudioMusicClient(),
    () => chksz,
    makeNeteaseStub(),
  )

  // 1) 酷狗直出，不打 QQ，不污染 resolvedId，二次下载命中映射缓存
  hybrid.rememberSongs([{ id: 'meting:kugou:hash-dx', title: '稻香', artist: '周杰伦', duration: 223000 }])
  const dx1 = await hybrid.getDownloadUrl('meting:kugou:hash-dx', 'lossless')
  assert.equal(dx1.url, 'https://chksz.test/chksz:kugou:kg888/lossless.flac')
  assert.equal(dx1.resolvedId, '')
  assert.deepEqual(calls, ['search-kugou:稻香 周杰伦', 'dl:chksz:kugou:kg888:lossless'])

  calls.length = 0
  const dx2 = await hybrid.getDownloadUrl('meting:kugou:hash-dx', 'high')
  assert.equal(dx2.url, 'https://chksz.test/chksz:kugou:kg888/high.flac')
  assert.deepEqual(calls, ['dl:chksz:kugou:kg888:high'])

  // 2) 酷狗仅翻唱 → 转 QQ 命中，冷启动只拉一次详情
  calls.length = 0
  detailCalls = 0
  const qlx = await hybrid.getDownloadUrl('meting:kugou:hash-qlx', 'lossless')
  assert.equal(qlx.url, 'https://chksz.test/chksz:qq:004Z8Ihr0JIu5s/lossless.flac')
  assert.equal(qlx.resolvedId, '')
  assert.equal(detailCalls, 1)

  // 3) 冷启动双源未命中回退 B 站：复用 prefetchedDetail 不重复打 getSongDetail
  calls.length = 0
  detailCalls = 0
  qqSucceeds = false
  const coldFallback = await hybrid.getDownloadUrl('meting:kugou:hash-cold', 'lossless')
  assert.equal(coldFallback.url, 'https://bili.test/audio.m4a')
  assert.equal(detailCalls, 1)
})

test('meting:kugou 瞬时 503 保留缓存映射、402/KeyMissing 短路回退、在线播不走 ChKSz、超时受 deadline 约束', async (t) => {
  const calls: string[] = []
  let mode: 'ok' | '503' | '402' | 'keymissing' = 'ok'

  const chksz = {
    searchKugouSongs: async (q: string) => {
      calls.push(`search-kugou:${q}`)
      if (mode === '402') throw new ChkszApiError('额度用尽', 402, { kind: 'quota' })
      if (mode === 'keymissing') throw new ChkszApiKeyMissingError('缺少 Key')
      return [{ id: 'chksz:kugou:kg777', title: '兰亭序', artist: '周杰伦' }]
    },
    searchQQSongs: async (q: string) => {
      calls.push(`search-qq:${q}`)
      return []
    },
    getDownloadUrl: async (id: string, quality: string) => {
      calls.push(`dl:${id}:${quality}`)
      if (mode === '503') throw new ChkszApiError('上游 503', 503, { kind: 'server' })
      return playbackUrl(`https://chksz.test/${id}/${quality}.flac`, { resolvedId: id })
    },
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    emptyProvider(),
    emptyProvider({
      searchSongs: async () => [{ id: 'bilibili:BV1ltx:p1', title: '兰亭序 周杰伦', artist: 'UP' }],
      getDownloadUrl: async (id) => {
        calls.push(`bili-dl:${id}`)
        return playbackUrl('https://bili.test/ltx.m4a', { resolvedId: id })
      },
      getPlayUrl: async (id) => {
        calls.push(`bili-play:${id}`)
        return playbackUrl('https://bili.test/ltx-play.m4a', { resolvedId: id })
      },
    }),
    new GdStudioMusicClient(),
    () => chksz,
    makeNeteaseStub(),
  )
  hybrid.rememberSongs([{ id: 'meting:kugou:hash-ltx', title: '兰亭序', artist: '周杰伦' }])

  // 在线播不触发 ChKSz 搜索
  const playRes = await hybrid.getPlayUrl('meting:kugou:hash-ltx')
  assert.equal(playRes.url, 'https://bili.test/ltx-play.m4a')
  assert.deepEqual(calls, ['bili-play:bilibili:BV1ltx:p1'])

  // 首次下载建立缓存映射，随后 503 瞬时故障保留映射不重搜，恢复后 0 搜索命中
  calls.length = 0
  await hybrid.getDownloadUrl('meting:kugou:hash-ltx', 'lossless')
  calls.length = 0
  mode = '503'
  const fb503 = await hybrid.getDownloadUrl('meting:kugou:hash-ltx', 'lossless')
  assert.equal(fb503.url, 'https://bili.test/ltx.m4a')
  assert.deepEqual(calls, ['dl:chksz:kugou:kg777:lossless', 'bili-dl:bilibili:BV1ltx:p1'])

  calls.length = 0
  mode = 'ok'
  const recovered = await hybrid.getDownloadUrl('meting:kugou:hash-ltx', 'high')
  assert.equal(recovered.url, 'https://chksz.test/chksz:kugou:kg777/high.flac')
  assert.deepEqual(calls, ['dl:chksz:kugou:kg777:high'])

  // 新曲遇 402 与 KeyMissing 直接短路不打 QQ，静默回退 B 站
  hybrid.rememberSongs([{ id: 'meting:kugou:hash-q', title: '夜曲', artist: '周杰伦' }])
  calls.length = 0
  mode = '402'
  assert.equal((await hybrid.getDownloadUrl('meting:kugou:hash-q', 'lossless')).url, 'https://bili.test/ltx.m4a')
  assert.deepEqual(calls, ['search-kugou:夜曲 周杰伦', 'bili-dl:bilibili:BV1ltx:p1'])

  calls.length = 0
  mode = 'keymissing'
  assert.equal((await hybrid.getDownloadUrl('meting:kugou:hash-q', 'lossless')).url, 'https://bili.test/ltx.m4a')
  assert.deepEqual(calls, ['search-kugou:夜曲 周杰伦', 'bili-dl:bilibili:BV1ltx:p1'])

  // 取链挂起超过 25s deadline 自动截断回退 B 站
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const hangingHybrid = new HybridMusicProvider(
    emptyProvider(),
    emptyProvider({
      searchSongs: async () => [{ id: 'bilibili:BV1qhc:p1', title: '青花瓷 周杰伦', artist: 'UP' }],
      getDownloadUrl: async (id) => playbackUrl('https://bili.test/qhc.m4a', { resolvedId: id }),
    }),
    new GdStudioMusicClient(),
    () =>
      ({
        searchKugouSongs: async () => [{ id: 'chksz:kugou:hang1', title: '青花瓷', artist: '周杰伦' }],
        searchQQSongs: async () => [],
        getDownloadUrl: () => new Promise<ReturnType<typeof playbackUrl>>(() => {}),
      }) as unknown as ChkszMusicProvider,
    makeNeteaseStub(),
  )
  hangingHybrid.rememberSongs([{ id: 'meting:kugou:hash-qhc', title: '青花瓷', artist: '周杰伦' }])
  const pending = hangingHybrid.getDownloadUrl('meting:kugou:hash-qhc', 'lossless')
  await flushMicrotasks()
  t.mock.timers.tick(25_000)
  await flushMicrotasks()
  assert.equal((await pending).url, 'https://bili.test/qhc.m4a')
})
