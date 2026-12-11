import assert from 'node:assert/strict'
import test from 'node:test'
import { playbackUrl, type Song } from '../src/services/models'
import { HybridMusicProvider } from '../src/services/hybrid'
import {
  __resetDownloadManagerForTests,
  __setDownloadManagerDepsForTests,
  enqueueDownloadBatch,
  enqueueDownloadSong,
  findActiveDownloadMatch,
  findDownloadedMatch,
  getDownloadManagerState,
  refreshCompletedDownloads,
} from '../src/state/downloadManager'

function makeSong(patch: Partial<Song> & { id: string }): Song {
  return {
    title: '天龙八部之宿敌',
    artist: '许嵩',
    source: 'meting-kugou',
    coverUrl: '',
    duration: '4:23',
    resultType: 'song',
    songCount: 0,
    isFavorite: false,
    isCached: false,
    extra: {},
    ...patch,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve()
  }
}

test('downloadManager: 进度从 0% 起严格单调增长，乱序低进度不得回跳，verifying 置 100%', async () => {
  __resetDownloadManagerForTests()
  const holder: { cb: ((p: CacheDownloadProgress) => void) | null } = { cb: null }
  let resolveDownload!: (v: { url: string; bytes: number; format?: string }) => void
  const downloadPromise = new Promise<{ url: string; bytes: number; format?: string }>((r) => {
    resolveDownload = r
  })
  let now = 1_700_000_000_000

  __setDownloadManagerDepsForTests({
    getApi: () =>
      ({
        cacheList: async () => [],
        cacheDownload: () => downloadPromise,
        onCacheProgress: (cb: (p: CacheDownloadProgress) => void) => {
          holder.cb = cb
          return () => {
            holder.cb = null
          }
        },
      }) as unknown as Window['imusicAPI'],
    getDefaultQuality: () => 'lossless',
    resolveDownloadUrl: async () => playbackUrl('https://cdn.test/sudi.flac'),
    notify: () => undefined,
    now: () => now,
  })

  const status = enqueueDownloadSong(makeSong({ id: 'gdstudio:netease:167691' }))
  assert.equal(status, 'queued')
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 0)

  await flushMicrotasks()
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 0)

  const emit = holder.cb!
  now += 200
  emit({ id: 'gdstudio:netease:167691', received: 500_000, total: 2_000_000, stage: 'downloading' })
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 25)

  // 乱序低字节或丢失 total 不得让 percent 倒退
  now += 200
  emit({ id: 'gdstudio:netease:167691', received: 100_000, total: null, stage: 'downloading' })
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 25)
  assert.equal(getDownloadManagerState().tasks[0]?.total, 2_000_000)

  now += 200
  emit({ id: 'gdstudio:netease:167691', received: 1_500_000, total: 2_000_000, stage: 'downloading' })
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 75)
  assert.ok((getDownloadManagerState().tasks[0]?.speedBps ?? 0) > 0)

  emit({ id: 'gdstudio:netease:167691', received: 2_000_000, total: 2_000_000, stage: 'verifying' })
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 100)

  resolveDownload({ url: 'imusic-audio://local/x', bytes: 2_000_000, format: 'FLAC' })
  await flushMicrotasks()
  __resetDownloadManagerForTests()
})

test('downloadManager: 跨音源同曲（酷狗 vs 网易云）自动拦截重复下载，Live 版本不误判', async () => {
  __resetDownloadManagerForTests()
  const completed: CachedTrack[] = [
    {
      id: 'meting:kugou:9092283e08915874302a9c64032bc79d',
      title: '天龙八部之宿敌',
      artist: '许嵩',
      source: 'meting-kugou',
      bytes: 50_000_000,
      cachedAt: 1_700_000_000_000,
      format: 'FLAC',
    },
  ]

  __setDownloadManagerDepsForTests({
    getApi: () =>
      ({
        cacheList: async () => [...completed],
        cacheDownload: () => new Promise(() => undefined),
        onCacheProgress: () => () => undefined,
      }) as unknown as Window['imusicAPI'],
    getDefaultQuality: () => 'lossless',
    resolveDownloadUrl: async () => playbackUrl('https://cdn.test/live.flac'),
    notify: () => undefined,
  })

  await refreshCompletedDownloads()

  // 搜索许嵩得到的网易云版《天龙八部之宿敌》应识别为已下载，拒绝重复入队
  const neteaseSameSong = makeSong({
    id: 'gdstudio:netease:167691',
    title: '天龙八部之宿敌 (《天龙八部3》网游主题曲)',
    artist: '许嵩',
    source: 'netease',
  })
  assert.equal(findDownloadedMatch(neteaseSameSong)?.id, completed[0].id)
  assert.equal(enqueueDownloadSong(neteaseSameSong), 'already_downloaded')
  assert.equal(enqueueDownloadBatch([neteaseSameSong]), 0)
  assert.equal(getDownloadManagerState().tasks.length, 0)

  // Live 版本不误判为同一首，允许正常入队
  const liveSong = makeSong({
    id: 'gdstudio:netease:999999',
    title: '天龙八部之宿敌 (Live)',
    artist: '许嵩',
    source: 'netease',
  })
  assert.equal(findDownloadedMatch(liveSong), null)
  assert.equal(enqueueDownloadSong(liveSong), 'queued')
  assert.ok(findActiveDownloadMatch(liveSong) != null)
  // 同一首 Live 的跨源重复入队被拦截
  assert.equal(
    enqueueDownloadSong(
      makeSong({
        id: 'meting:tencent:live-mid',
        title: '天龙八部之宿敌 (Live)',
        artist: '许嵩',
        source: 'meting-tencent',
      }),
    ),
    'already_downloading',
  )

  __resetDownloadManagerForTests()
})

test('HybridMusicProvider: meting:kugou 无 ChKSz Key 时通过免费网易云精确匹配桥拿到 GDStudio FLAC，而非退回 B 站 M4A', async () => {
  const gdsCalls: Array<{ id: string; quality: string }> = []
  let biliCalled = false

  const metadata = {
    searchSongs: async () => [],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async () => ({ id: '' }),
    getSongDetail: async (id: string) => ({ id, title: '天龙八部之宿敌', artist: '许嵩' }),
    getPlayUrl: async () => playbackUrl(''),
  }
  const playback = {
    searchSongs: async () => [{ id: 'bilibili:BV1xx', title: '天龙八部之宿敌 许嵩', artist: 'UP' }],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async () => ({ id: '' }),
    getSongDetail: async () => ({ id: '' }),
    getPlayUrl: async () => {
      biliCalled = true
      return playbackUrl('https://bili.test/sudi.m4a')
    },
    getDownloadUrl: async () => {
      biliCalled = true
      return playbackUrl('https://bili.test/sudi.m4a')
    },
  }
  const gdStudio = {
    searchSongs: async () => [],
    getPlayUrl: async () => playbackUrl(''),
    getDownloadUrl: async (id: string, quality: string) => {
      gdsCalls.push({ id, quality })
      return playbackUrl(`https://cdn.gdstudio.test/${id}.flac`)
    },
    getPicUrl: async () => '',
    getLyrics: async () => '',
  }
  const netease = {
    searchSongs: async () => [
      {
        id: 'gdstudio:netease:167691',
        title: '天龙八部之宿敌',
        artist: '许嵩',
        duration: 263340,
        neteaseFee: 1,
      },
    ],
  }

  const hybrid = new HybridMusicProvider(
    metadata as any,
    playback as any,
    gdStudio as any,
    () => null,
    netease as any,
  )

  hybrid.rememberSongs([
    {
      id: 'meting:kugou:9092283e08915874302a9c64032bc79d',
      title: '天龙八部之宿敌',
      artist: '许嵩',
      duration: 263000,
    },
  ])

  const res = await hybrid.getDownloadUrl('meting:kugou:9092283e08915874302a9c64032bc79d', 'lossless')
  assert.equal(res.url, 'https://cdn.gdstudio.test/gdstudio:netease:167691.flac')
  assert.deepEqual(gdsCalls, [{ id: 'gdstudio:netease:167691', quality: 'lossless' }])
  assert.equal(biliCalled, false, '命中网易云无损桥接后不应退回 B 站 M4A')
})

test('downloadManager: 仅共享部分合作歌手不误判重复，且显式请求升级音质允许重新入队', async () => {
  __resetDownloadManagerForTests()
  const completed: CachedTrack[] = [
    {
      id: 'gdstudio:netease:std-1',
      title: 'Intro',
      artist: '歌手A / 歌手B',
      source: 'netease',
      bytes: 4_000_000,
      cachedAt: 1_700_000_000_000,
      format: 'MP3',
      quality: 'standard',
    },
  ]

  __setDownloadManagerDepsForTests({
    getApi: () =>
      ({
        cacheList: async () => [...completed],
        cacheDownload: () => new Promise(() => undefined),
        onCacheProgress: () => () => undefined,
      }) as unknown as Window['imusicAPI'],
    getDefaultQuality: () => 'standard',
    resolveDownloadUrl: async () => playbackUrl('https://cdn.test/upgrade.flac'),
    notify: () => undefined,
  })

  await refreshCompletedDownloads()

  // 仅命中单个合作歌手不应误判为已下载
  const soloSong = makeSong({ id: 'gdstudio:netease:solo-b', title: 'Intro', artist: '歌手B' })
  assert.equal(findDownloadedMatch(soloSong), null)

  // 同曲同歌手默认重复入队被拦截，但显式指定升级到 lossless 允许重新入队
  const sameSong = makeSong({ id: 'gdstudio:netease:std-1', title: 'Intro', artist: '歌手A / 歌手B' })
  assert.equal(enqueueDownloadSong(sameSong), 'already_downloaded')
  assert.equal(enqueueDownloadSong(sameSong, 'lossless'), 'queued')

  __resetDownloadManagerForTests()
})

test('HybridMusicProvider: meting:kugou 经 ChKSz 已预取详情后，网易云桥接复用 prefetchedDetail 不重复调用 getSongDetail', async () => {
  let detailCalls = 0
  let biliCalled = false

  const metadata = {
    searchSongs: async () => [],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async () => ({ id: '' }),
    getSongDetail: async (id: string) => {
      detailCalls += 1
      // 返回缺少有效歌手名的详情（触发 hasUsableKugouMatchMeta 为 false），验证后续桥接不再重复拉详情
      return { id, title: '纯音乐测试', artist: '未知艺人' }
    },
    getPlayUrl: async () => playbackUrl(''),
  }
  const playback = {
    searchSongs: async () => [{ id: 'bilibili:BV1test', title: '纯音乐测试', artist: 'UP' }],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async () => ({ id: '' }),
    getSongDetail: async () => ({ id: '' }),
    getPlayUrl: async () => {
      biliCalled = true
      return playbackUrl('https://bili.test/pure.m4a')
    },
    getDownloadUrl: async () => {
      biliCalled = true
      return playbackUrl('https://bili.test/pure.m4a')
    },
  }
  const gdStudio = {
    searchSongs: async () => [],
    getPlayUrl: async () => playbackUrl(''),
    getDownloadUrl: async () => playbackUrl(''),
    getPicUrl: async () => '',
    getLyrics: async () => '',
  }
  const chksz = {
    searchKugouSongs: async () => [],
    searchQQSongs: async () => [],
    getPlayUrl: async () => playbackUrl(''),
    getDownloadUrl: async () => playbackUrl(''),
  }
  const netease = {
    searchSongs: async () => [],
    searchCloudSongs: async () => [],
  }

  const hybrid = new HybridMusicProvider(
    metadata as any,
    playback as any,
    gdStudio as any,
    () => chksz as any,
    netease as any,
  )

  const res = await hybrid.getDownloadUrl('meting:kugou:deadbeef0011', 'lossless')
  assert.equal(res.url, 'https://bili.test/pure.m4a')
  assert.equal(biliCalled, true)
  assert.equal(detailCalls, 1, 'getSongDetail 仅应调用 1 次，不得在 tryNeteaseDownloadBridge 重复拉取')
})
