/**
 * 精准歌词管线专项测试：
 * - B 站彻底弃用 CC 字幕，走 getLyricContext → buildBilibiliLyricPlan → 三源严格匹配
 * - B 站单曲精准匹配 / 多段章节时间轴拼接 / 无边界曲目表估算 / 无上下文降级
 * - 网易云歌词解析（原站优先 → GDStudio → ChKSz 兜底、占位文本拒绝、缓存与单飞）
 * - QQ / 酷狗跨源歌词与封面补全（getSongDetail 与 getLyricsDetail 单飞共用、严格跨源补词不写库）
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { HybridMusicProvider } from '../src/services/hybrid'
import { BilibiliMusicProvider } from '../src/services/bilibili'
import { GdStudioMusicClient } from '../src/services/gdstudio'
import { NeteasePublicClient } from '../src/services/netease'
import { BILIBILI_LYRICS_ALGORITHM, type BilibiliLyricContext } from '../src/services/bilibiliLyrics'
import { playbackUrl } from '../src/services/models'
import type { MusicProvider, RawSong } from '../src/services/musicProvider'
import type { ChkszMusicProvider } from '../src/services/chksz'

const SAMPLE_LRC = '[00:01.00]第一行歌词\n[00:05.00]第二行歌词'
const GD_LRC = '[00:01.00]GD 兜底歌词'
const CHKSZ_LRC = '[00:01.00]ChKSz 兜底歌词'

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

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

function stubFetch(handler: (url: URL) => Response | Promise<Response>): {
  calls: string[]
  restore: () => void
} {
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    calls.push(url.toString())
    return handler(url)
  }) as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

function bilibiliSong(patch: Partial<RawSong> = {}): RawSong {
  return {
    id: 'bilibili:BV1xx411c7mD:p1',
    title: '素颜',
    artist: 'UP主',
    source: 'bilibili',
    duration: 238_000,
    bvid: 'BV1xx411c7mD',
    page: 1,
    cid: '111',
    ...patch,
  }
}

// === 1. B 站彻底弃用 CC 字幕 + 单曲精准匹配 ===

test('B 站单曲精准歌词：彻底弃用 CC 字幕，走 getLyricContext + 网易云匹配并带算法缓存字段', async () => {
  let ccGetLyricsCalls = 0
  const context: BilibiliLyricContext = {
    bvid: 'BV1xx411c7mD',
    cid: '111',
    page: 1,
    pageCount: 1,
    parentTitle: '【许嵩】素颜',
    partTitle: '素颜',
    description: '',
    pageDurationMs: 238_000,
    chapters: [],
  }

  const playback = {
    ...emptyProvider({
      getLyrics: async () => {
        ccGetLyricsCalls += 1
        return '[00:00.00]绝不应被使用的 CC 字幕'
      },
    }),
    getLyricContext: async () => context,
  } as MusicProvider

  const netease = {
    searchSongs: async () => [
      {
        id: 'gdstudio:netease:167827',
        url_id: '167827',
        lyric_id: '167827',
        title: '素颜',
        artist: '许嵩',
        duration: 238_608,
        album: '素颜',
      },
    ],
    getLyric: async (id: string) => {
      assert.equal(id, '167827')
      return SAMPLE_LRC
    },
  } as unknown as NeteasePublicClient

  const hybrid = new HybridMusicProvider(
    emptyProvider(),
    playback,
    new GdStudioMusicClient(),
    () => null,
    netease,
  )

  const detail = await hybrid.getLyricsDetail(bilibiliSong({ title: '【许嵩】素颜' }))
  assert.equal(ccGetLyricsCalls, 0, 'B 站歌词链路必须彻底弃用 playback.getLyrics（CC 字幕）')
  assert.equal(detail.lyrics, SAMPLE_LRC)
  assert.equal(detail.estimated, undefined)
  assert.equal(detail.cache?.['lyricsAlgorithm'], BILIBILI_LYRICS_ALGORITHM)
  assert.equal(detail.cache?.['lyricsBvid'], 'BV1xx411c7mD')
  assert.equal(detail.cache?.['lyricsCid'], '111')
  assert.equal(detail.cache?.['lyricsKind'], 'single')
})

// === 2. B 站多段章节时间轴 + 无边界估算歌词 ===

test('B 站多段章节时间轴：逐段匹配并按精确边界平移拼接 + 插入清屏时间戳', async () => {
  const context: BilibiliLyricContext = {
    bvid: 'BV1multi',
    cid: '222',
    page: 1,
    pageCount: 1,
    parentTitle: '周杰伦两首连播',
    partTitle: '周杰伦两首连播',
    description: '',
    pageDurationMs: 240_000,
    chapters: [
      { startMs: 0, endMs: 120_000, title: '周杰伦 - 晴天' },
      { startMs: 120_000, endMs: 240_000, title: '周杰伦 - 夜曲' },
    ],
  }

  const playback = {
    ...emptyProvider(),
    getLyricContext: async () => context,
  } as MusicProvider

  const netease = {
    searchSongs: async (query: string) => {
      if (query.includes('晴天')) {
        return [{ url_id: '101', title: '晴天', artist: '周杰伦', duration: 120_000, album: '叶惠美' }]
      }
      if (query.includes('夜曲')) {
        return [{ url_id: '102', title: '夜曲', artist: '周杰伦', duration: 120_000, album: '十一月的萧邦' }]
      }
      return []
    },
    getLyric: async (id: string) => {
      if (id === '101') return '[00:05.00]晴天第一句\n[02:10.00]超出本段应被裁掉'
      if (id === '102') return '[00:03.00]夜曲第一句'
      return ''
    },
  } as unknown as NeteasePublicClient

  const hybrid = new HybridMusicProvider(
    emptyProvider(),
    playback,
    new GdStudioMusicClient(),
    () => null,
    netease,
  )

  const detail = await hybrid.getLyricsDetail(bilibiliSong({ bvid: 'BV1multi', cid: '222' }))
  assert.match(detail.lyrics, /\[00:05\.00\]晴天第一句/)
  assert.doesNotMatch(detail.lyrics, /超出本段应被裁掉/, '跨过章节边界的歌词行必须裁掉')
  assert.match(detail.lyrics, /\[02:00\.00\]\n\[02:03\.00\]夜曲第一句/, '段间需插入清屏时间戳并正确平移第二段')
  assert.equal(detail.cache?.['lyricsKind'], 'timeline')
  assert.match(detail.note ?? '', /全部 2 段/)
})

test('B 站无边界完整曲目表：按真实曲长估算时间轴，标记 estimated 且不回写曲库', async () => {
  const context: BilibiliLyricContext = {
    bvid: 'BV1est',
    cid: '333',
    page: 1,
    pageCount: 1,
    parentTitle: '《晴天》《夜曲》合集',
    partTitle: '《晴天》《夜曲》合集',
    description: '',
    pageDurationMs: 300_000, // 150s + 150s = 300s，吻合容差
    chapters: [],
  }

  const playback = {
    ...emptyProvider(),
    getLyricContext: async () => context,
  } as MusicProvider

  const netease = {
    searchSongs: async (query: string) => {
      if (query.includes('晴天')) {
        return [{ url_id: '201', title: '晴天', artist: '周杰伦', duration: 150_000, album: '叶惠美' }]
      }
      if (query.includes('夜曲')) {
        return [{ url_id: '202', title: '夜曲', artist: '周杰伦', duration: 150_000, album: '十一月的萧邦' }]
      }
      return []
    },
    getLyric: async (id: string) =>
      id === '201' ? '[00:02.00]晴天歌词' : id === '202' ? '[00:04.00]夜曲歌词' : '',
  } as unknown as NeteasePublicClient

  const hybrid = new HybridMusicProvider(
    emptyProvider(),
    playback,
    new GdStudioMusicClient(),
    () => null,
    netease,
  )

  const detail = await hybrid.getLyricsDetail(bilibiliSong({ bvid: 'BV1est', cid: '333' }))
  assert.equal(detail.estimated, true, '无边界曲目表结果必须标明 estimated')
  assert.equal(detail.cache, undefined, '估算歌词不得提供 cache 字段写入曲库')
  assert.match(detail.lyrics, /\[00:02\.00\]晴天歌词/)
  assert.match(detail.lyrics, /\[02:34\.00\]夜曲歌词/)
})

// === 3. 网易云原站 → GDStudio → ChKSz 三级歌词解析 ===

test('网易云歌词解析：原站优先，原站失败降级 GDStudio，均失败再降级 ChKSz；忽略占位歌词', async () => {
  // 3.1 原站优先（GD 403 不影响原站命中）
  const stub1 = stubFetch((url) => {
    if (url.hostname === 'music.163.com' && url.pathname === '/api/song/lyric') {
      return json({ code: 200, lrc: { lyric: SAMPLE_LRC } })
    }
    if (url.pathname === '/api.php') {
      return new Response('Forbidden', { status: 403 })
    }
    throw new Error(`意外请求: ${url.toString()}`)
  })
  try {
    const hybrid = new HybridMusicProvider(
      emptyProvider(),
      new BilibiliMusicProvider(),
      new GdStudioMusicClient(),
      () => null,
      new NeteasePublicClient(),
    )
    // 已有歌词是「纯音乐，请欣赏」占位文本时应视为未命中并重新拉取
    const detail = await hybrid.getLyricsDetail({
      id: 'gdstudio:netease:167827',
      title: '素颜',
      artist: '许嵩',
      lyrics: '[00:00.00]纯音乐，请欣赏',
    })
    assert.equal(detail.lyrics, SAMPLE_LRC)
    assert.ok(detail.cache != null)
    assert.equal(stub1.calls.filter((u) => u.includes('/api.php')).length, 0, '原站快路径不应打 GD')
  } finally {
    stub1.restore()
  }

  // 3.2 原站 500 → GDStudio 兜底
  const stub2 = stubFetch((url) => {
    if (url.hostname === 'music.163.com' && url.pathname === '/api/song/lyric') {
      return new Response('err', { status: 500 })
    }
    if (url.pathname === '/api.php') {
      return json({ lyric: GD_LRC })
    }
    throw new Error(`意外请求: ${url.toString()}`)
  })
  try {
    const hybrid = new HybridMusicProvider(
      emptyProvider(),
      emptyProvider(),
      new GdStudioMusicClient(),
      () => null,
      new NeteasePublicClient(),
    )
    const detail = await hybrid.getLyricsDetail({ id: 'gdstudio:netease:167827', title: '素颜', artist: '许嵩' })
    assert.equal(detail.lyrics, GD_LRC)
  } finally {
    stub2.restore()
  }

  // 3.3 原站 + GD 均失败 → ChKSz 兜底（chksz:163:* 与 gdstudio:netease:* 共用同一 NeteaseLyricsResolver）
  const stub3 = stubFetch((url) => {
    if (url.hostname === 'music.163.com' && url.pathname === '/api/song/lyric') {
      return new Response('err', { status: 500 })
    }
    if (url.pathname === '/api.php') {
      return new Response('err', { status: 503 })
    }
    throw new Error(`意外请求: ${url.toString()}`)
  })
  try {
    const chksz = {
      getLyrics: async () => CHKSZ_LRC,
    } as unknown as ChkszMusicProvider
    const hybrid = new HybridMusicProvider(
      emptyProvider(),
      emptyProvider(),
      new GdStudioMusicClient(),
      () => chksz,
      new NeteasePublicClient(),
    )
    const detail = await hybrid.getLyricsDetail({ id: 'chksz:163:167827', title: '素颜', artist: '许嵩' })
    assert.equal(detail.lyrics, CHKSZ_LRC)
  } finally {
    stub3.restore()
  }
})

// === 4. QQ 跨源歌词封面补全（单飞共用 + 严格跨源兜底） ===

test('QQ 跨源补全：getSongDetail 与 getLyricsDetail 并发单飞共用一轮网络，补齐歌词与封面', async () => {
  let metingCalls = 0
  let chkszCalls = 0

  const metadata = emptyProvider({
    getSongDetail: async (id) => {
      metingCalls += 1
      assert.equal(id, 'meting:tencent:QQ_MID_1')
      // Meting 只给了封面、没给歌词 → 触发 ChKSz 补词
      return { id, coverUrl: 'http://y.gtimg.cn/qq_cover.jpg', lyrics: '' }
    },
  })

  const chksz = {
    getCrossSourceDetail: async (id: string) => {
      chkszCalls += 1
      assert.equal(id, 'chksz:qq:QQ_MID_1')
      return { id, lyrics: '[00:03.00]QQ 精确补齐歌词', coverUrl: '' }
    },
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    metadata,
    emptyProvider(),
    new GdStudioMusicClient(),
    () => chksz,
    new NeteasePublicClient(),
  )

  const raw: RawSong = { id: 'chksz:qq:QQ_MID_1', title: '花海', artist: '周杰伦' }
  hybrid.rememberSongs([raw])

  // 播放器并行调用封面(getSongDetail)与歌词(getLyricsDetail)：必须单飞共用，只各打一次
  const [detail, lyricsResult] = await Promise.all([
    hybrid.getSongDetail('chksz:qq:QQ_MID_1'),
    hybrid.getLyricsDetail(raw),
  ])

  assert.equal(metingCalls, 1, '单飞共享：Meting 详情只能请求一次')
  assert.equal(chkszCalls, 1, '单飞共享：ChKSz 跨源详情只能请求一次')
  assert.equal(detail['coverUrl'], 'https://y.gtimg.cn/qq_cover.jpg', '封面 http 应升级为 https')
  assert.equal(detail['lyrics'], '[00:03.00]QQ 精确补齐歌词')
  assert.equal(lyricsResult.lyrics, '[00:03.00]QQ 精确补齐歌词')
  assert.deepEqual(lyricsResult.cache, {})

  // 二次调用直接命中已补齐的缓存，不再发网络请求
  const cachedAgain = await hybrid.getSongDetail('chksz:qq:QQ_MID_1')
  assert.equal(cachedAgain['coverUrl'], 'https://y.gtimg.cn/qq_cover.jpg')
  assert.equal(metingCalls, 1)
  assert.equal(chkszCalls, 1)
})

test('QQ 跨源精确 MID 均无词时走严格标题+歌手跨目录补词，结果标记临时且不写库', async () => {
  const netease = {
    searchSongs: async () => [
      {
        url_id: '8888',
        title: '七里香',
        artist: '周杰伦',
        duration: 299_000,
        album: '七里香',
      },
    ],
    getLyric: async (id: string) => (id === '8888' ? '[00:05.00]窗外的麻雀' : ''),
  } as unknown as NeteasePublicClient

  const chksz = {
    getCrossSourceDetail: async (id: string) => ({ id, lyrics: '', coverUrl: '' }),
    searchSongs: async () => [],
  } as unknown as ChkszMusicProvider

  const hybrid = new HybridMusicProvider(
    emptyProvider({ getSongDetail: async (id) => ({ id, lyrics: '', coverUrl: '' }) }),
    emptyProvider(),
    new GdStudioMusicClient(),
    () => chksz,
    netease,
  )

  const res = await hybrid.getLyricsDetail({
    id: 'chksz:qq:NO_LRC_MID',
    title: '七里香',
    artist: '周杰伦',
    duration: 299_000,
  })
  assert.equal(res.lyrics, '[00:05.00]窗外的麻雀')
  assert.equal(res.estimated, true, '跨目录严格匹配结果应标记临时')
  assert.equal(res.cache, undefined, '非精确身份补词不得写入曲库')
  assert.match(res.note ?? '', /跨源匹配/)
})
