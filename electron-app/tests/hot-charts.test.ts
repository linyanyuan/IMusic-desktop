import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HOT_ARTIST_AREAS,
  HOT_ARTIST_INITIALS,
  HOT_ARTIST_SEXES,
  HOT_CHARTS,
  HotChartsClient,
  NETEASE_ARTIST_PREFIX,
  NEW_SONG_AREAS,
  QQ_ARTIST_PREFIX,
  QQ_TOPLIST_PREFIX,
  buildHotChartPlaylistId,
  classifyToplistCategory,
  hotChartMetaByKey,
  isHotArtistCollectionId,
  isHotChartPlaylistId,
  isNeteaseArtistId,
  isPromoToplistTitle,
  isQqArtistId,
  isQqToplistId,
  isToplistCollectionId,
  mergeHotChartSongs,
} from '../src/services/hotCharts'
import { HybridMusicProvider } from '../src/services/hybrid'
import { MusicService } from '../src/services/musicService'
import { NeteasePublicClient } from '../src/services/netease'
import { GdStudioMusicClient } from '../src/services/gdstudio'
import { playbackUrl } from '../src/services/models'
import type { MusicProvider, RawSong } from '../src/services/musicProvider'
import { applySourceRequestHeaders } from '../electron/headers'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function makeStubProvider(): MusicProvider {
  return {
    async searchSongs() {
      return []
    },
    async getRecommendedSongs() {
      return []
    },
    async getHotPlaylists() {
      return []
    },
    async getPlaylist(id: string) {
      return { id, title: 'stub', songs: [] }
    },
    async getSongDetail(id: string) {
      return { id }
    },
    async getPlayUrl() {
      return playbackUrl('https://example.com/audio.mp3')
    },
  }
}

test('constants and id helpers cover desktop 3D artist filters and charts', () => {
  assert.equal(HOT_CHARTS.length, 4)
  assert.equal(hotChartMetaByKey('soar').qqTopId, 62)
  assert.equal(hotChartMetaByKey('unknown').key, 'hot')

  assert.equal(HOT_ARTIST_AREAS.length, 6)
  assert.deepEqual(
    HOT_ARTIST_SEXES.map((s) => [s.key, s.qqSex]),
    [
      ['all', -100],
      ['male', 0],
      ['female', 1],
      ['group', 2],
    ],
  )
  assert.equal(HOT_ARTIST_INITIALS.length, 28)
  assert.deepEqual(HOT_ARTIST_INITIALS[0], { key: 'hot', label: '热门', qqIndex: -100 })
  assert.deepEqual(HOT_ARTIST_INITIALS[1], { key: 'A', label: 'A', qqIndex: 1 })
  assert.deepEqual(HOT_ARTIST_INITIALS[10], { key: 'J', label: 'J', qqIndex: 10 })
  assert.deepEqual(HOT_ARTIST_INITIALS[26], { key: 'Z', label: 'Z', qqIndex: 26 })
  assert.deepEqual(HOT_ARTIST_INITIALS[27], { key: '#', label: '#', qqIndex: 27 })

  assert.equal(isQqArtistId(`${QQ_ARTIST_PREFIX}0025NhlN2yWrP4`), true)
  assert.equal(isQqArtistId(QQ_ARTIST_PREFIX), false)
  assert.equal(isNeteaseArtistId(`${NETEASE_ARTIST_PREFIX}6452`), true)
  assert.equal(isNeteaseArtistId(NETEASE_ARTIST_PREFIX), false)
  assert.equal(isHotArtistCollectionId(`${QQ_ARTIST_PREFIX}abc`), true)
  assert.equal(isHotArtistCollectionId(`${NETEASE_ARTIST_PREFIX}123`), true)
  assert.equal(isHotArtistCollectionId('netease-playlist:123'), false)
})

test('mergeHotChartSongs prefers free Netease over QQ, prefers QQ over Netease VIP, borrows covers, and respects preferNeteaseOrder', () => {
  const qqSongs: RawSong[] = [
    {
      id: 'meting:tencent:qq-free-dup',
      title: '晴天',
      artist: '周杰伦',
      coverUrl: 'https://y.gtimg.cn/qq-cover-1.jpg',
    },
    {
      id: 'meting:tencent:qq-vip-dup',
      title: '七里香',
      artist: '周杰伦',
      coverUrl: '',
    },
    {
      id: 'meting:tencent:qq-only',
      title: '夜曲',
      artist: '周杰伦',
      coverUrl: 'https://y.gtimg.cn/qq-cover-3.jpg',
    },
  ]

  const neteaseSongs: RawSong[] = [
    {
      id: 'gdstudio:netease:ne-vip-dup',
      title: '七里香 (完整版)',
      artist: '周杰伦',
      neteaseFee: 1,
      coverUrl: 'https://p1.music.126.net/ne-cover-2.jpg?param=500y500',
    },
    {
      id: 'gdstudio:netease:ne-free-dup',
      title: '晴天',
      artist: '周杰伦',
      neteaseFee: 8,
      coverUrl: '',
    },
    {
      id: 'gdstudio:netease:ne-only',
      title: '孤勇者',
      artist: '陈奕迅',
      neteaseFee: 0,
      coverUrl: 'https://p1.music.126.net/ne-cover-3.jpg?param=500y500',
    },
  ]

  // Default order (QQ first)
  const mergedDefault = mergeHotChartSongs(qqSongs, neteaseSongs, { limit: 10 })
  assert.equal(mergedDefault.length, 4)

  // 晴天: free Netease (fee=8) replaces QQ and borrows QQ's cover since Netease cover was empty
  const qingtian = mergedDefault.find((s) => s['title'] === '晴天')
  assert.equal(qingtian?.['id'], 'gdstudio:netease:ne-free-dup')
  assert.equal(qingtian?.['coverUrl'], 'https://y.gtimg.cn/qq-cover-1.jpg')

  // 七里香: Netease VIP (fee=1) came first in interleaving (index 1) before QQ (index 2),
  // then QQ replaces VIP and borrows Netease's cover since QQ cover was empty
  const qilixiang = mergedDefault.find((s) => s['id'] === 'meting:tencent:qq-vip-dup')
  assert.ok(qilixiang != null)
  assert.equal(qilixiang['coverUrl'], 'https://p1.music.126.net/ne-cover-2.jpg?param=500y500')

  // Check default interleaving starts with slot 0 (晴天, originally from qqSongs[0])
  assert.equal(mergedDefault[0]?.['id'], 'gdstudio:netease:ne-free-dup')

  // preferNeteaseOrder=true puts Netease items first
  const mergedPreferNe = mergeHotChartSongs(
    [{ id: 'meting:tencent:q1', title: 'QQ独占', artist: 'A' }],
    [{ id: 'gdstudio:netease:n1', title: '网易独占', artist: 'B', neteaseFee: 0 }],
    { preferNeteaseOrder: true, limit: 2 },
  )
  assert.deepEqual(
    mergedPreferNe.map((s) => s['id']),
    ['gdstudio:netease:n1', 'meting:tencent:q1'],
  )

  // Kept song missing cover borrows from dropped duplicate
  const coverBorrow = mergeHotChartSongs(
    [{ id: 'meting:tencent:q2', title: '同曲', artist: '歌手', coverUrl: 'https://y.gtimg.cn/donor.jpg' }],
    [{ id: 'gdstudio:netease:n2', title: '同曲', artist: '歌手', neteaseFee: 0, coverUrl: '' }],
    { preferNeteaseOrder: true },
  )
  assert.equal(coverBorrow.length, 1)
  assert.equal(coverBorrow[0]?.['id'], 'gdstudio:netease:n2')
  assert.equal(coverBorrow[0]?.['coverUrl'], 'https://y.gtimg.cn/donor.jpg')
})

test('mergeHotChartSongs preserves distinct recording versions (Live / 伴奏 / 翻唱 / Remix) for the same song', () => {
  const qqSongs: RawSong[] = [
    {
      id: 'meting:tencent:qq-orig',
      title: '晴天',
      artist: '周杰伦',
      coverUrl: 'https://y.gtimg.cn/orig.jpg',
    },
    {
      id: 'meting:tencent:qq-live',
      title: '晴天 (Live)',
      artist: '周杰伦',
      coverUrl: 'https://y.gtimg.cn/live.jpg',
    },
  ]
  const neteaseSongs: RawSong[] = [
    {
      id: 'gdstudio:netease:ne-live',
      title: '晴天 (现场版)',
      artist: '周杰伦',
      neteaseFee: 0,
      coverUrl: 'https://p1.music.126.net/live.jpg',
    },
    {
      id: 'gdstudio:netease:ne-inst',
      title: '晴天 (伴奏)',
      artist: '周杰伦',
      neteaseFee: 0,
      coverUrl: 'https://p1.music.126.net/inst.jpg',
    },
    {
      id: 'gdstudio:netease:ne-cover',
      title: '晴天 (翻唱)',
      artist: '周杰伦',
      neteaseFee: 0,
      coverUrl: 'https://p1.music.126.net/cover.jpg',
    },
    {
      id: 'gdstudio:netease:ne-remix',
      title: '晴天 (Remix)',
      artist: '周杰伦',
      neteaseFee: 0,
      coverUrl: 'https://p1.music.126.net/remix.jpg',
    },
  ]

  const merged = mergeHotChartSongs(qqSongs, neteaseSongs, { limit: 10 })
  // 原版、Live（QQ Live 与 网易云现场版合并为免费网易云版）、伴奏、翻唱、Remix 全部保留
  assert.equal(merged.length, 5)
  const ids = merged.map((s) => s['id'])
  assert.equal(ids.includes('meting:tencent:qq-orig'), true, '原版不应被 Live/伴奏/翻唱/Remix 替换')
  assert.equal(ids.includes('gdstudio:netease:ne-live'), true, '同为 Live 版本应跨源合并并优选免费网易云')
  assert.equal(ids.includes('meting:tencent:qq-live'), false, 'QQ Live 已被网易云免费现场版替换')
  assert.equal(ids.includes('gdstudio:netease:ne-inst'), true, '伴奏版应保留')
  assert.equal(ids.includes('gdstudio:netease:ne-cover'), true, '翻唱版应保留')
  assert.equal(ids.includes('gdstudio:netease:ne-remix'), true, 'Remix 版应保留')
})

test('HotChartsClient.getHotArtists sends QQ 3D filter params, isolates cache per filter, and supports pagination', async () => {
  const qqPayloads: Array<Record<string, unknown>> = []

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    assert.equal(url, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      req_0: { param: Record<string, unknown> }
    }
    qqPayloads.push(body.req_0.param)

    const param = body.req_0.param
    const singerlist = Array.from({ length: 80 }, (_, idx) => {
      const n = Number(param['sin'] ?? 0) + idx + 1
      return {
        singer_mid: `mid_${param['area']}_${param['sex']}_${param['index']}_${n}`,
        singer_name: `歌手${n}`,
      }
    })
    return jsonResponse({
      req_0: {
        data: {
          total: 120,
          singerlist,
        },
      },
    })
  }

  const client = new HotChartsClient({ fetchFn: mockFetch })

  // 1) Specific 3D filter: hk_tw + male + J, page 1, limit 20
  const page1 = await client.getHotArtists({
    area: 'hk_tw',
    sex: 'male',
    initial: 'J',
    page: 1,
    limit: 20,
  })
  assert.equal(qqPayloads.length, 1)
  assert.deepEqual(qqPayloads[0], {
    area: 2,
    sex: 0,
    genre: -100,
    index: 10,
    sin: 0,
    cur_page: 1,
  })
  assert.equal(page1.source, 'qq')
  assert.deepEqual(page1.filtersApplied, { sex: true, initial: true })
  assert.equal(page1.items.length, 20)
  assert.equal(page1.total, 120)
  assert.equal(page1.hasMore, true)
  assert.equal(page1.items[0]?.id, 'qq-artist:mid_2_0_10_1')
  assert.equal(page1.items[0]?.rank, 1)
  assert.equal(
    page1.items[0]?.avatarUrl,
    'https://y.gtimg.cn/music/photo_new/T001R300x300M000mid_2_0_10_1.jpg',
  )

  // 2) Same filters hit cache (no extra fetch)
  const page1Cached = await client.getHotArtists({
    area: 'hk_tw',
    sex: 'male',
    initial: 'J',
    page: 1,
    limit: 20,
  })
  assert.equal(qqPayloads.length, 1)
  assert.equal(page1Cached.items[0]?.id, page1.items[0]?.id)

  // 3) Changing sex misses cache and sends sex=2 (group)
  const groupPage = await client.getHotArtists({
    area: 'hk_tw',
    sex: 'group',
    initial: 'J',
    page: 1,
    limit: 20,
  })
  assert.equal(qqPayloads.length, 2)
  assert.equal(qqPayloads[1]?.['sex'], 2)
  assert.equal(qqPayloads[1]?.['index'], 10)
  assert.equal(groupPage.items[0]?.id, 'qq-artist:mid_2_2_10_1')

  // 4) Changing initial to '#' misses cache and sends index=27
  await client.getHotArtists({
    area: 'hk_tw',
    sex: 'group',
    initial: '#',
    page: 1,
    limit: 20,
  })
  assert.equal(qqPayloads.length, 3)
  assert.equal(qqPayloads[2]?.['index'], 27)

  // 5) Pagination crossing QQ 80-item page boundary (page 5, limit 20 -> globalOffset=80, cur_page=2, sin=80)
  const page5 = await client.getHotArtists({
    area: 'hk_tw',
    sex: 'male',
    initial: 'J',
    page: 5,
    limit: 20,
  })
  assert.equal(qqPayloads.length, 4)
  assert.equal(qqPayloads[3]?.['sin'], 80)
  assert.equal(qqPayloads[3]?.['cur_page'], 2)
  assert.equal(page5.items[0]?.rank, 81)
  assert.equal(page5.hasMore, true)

  // 6) fresh=true bypasses cache
  await client.getHotArtists({
    area: 'hk_tw',
    sex: 'male',
    initial: 'J',
    page: 1,
    limit: 20,
    fresh: true,
  })
  assert.equal(qqPayloads.length, 5)
})

test('HotChartsClient.getHotArtists falls back to Netease with filtersApplied={sex:false, initial:false}', async () => {
  const visited: string[] = []
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    visited.push(url)
    if (url.includes('u.y.qq.com')) {
      return new Response('upstream error', { status: 503 })
    }
    if (url.includes('music.163.com/api/toplist/artist')) {
      return jsonResponse({
        list: {
          artists: [
            {
              id: 6452,
              name: '周杰伦',
              img1v1Url: 'http://p2.music.126.net/jay.jpg?param=130y130',
            },
            {
              id: 2116,
              name: '陈奕迅',
              picUrl: 'http://p1.music.126.net/eason.jpg',
            },
            {
              id: 3684,
              name: '林俊杰',
              picUrl: 'https://p1.music.126.net/jj.jpg',
            },
          ],
        },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const client = new HotChartsClient({ fetchFn: mockFetch })
  const page = await client.getHotArtists({
    area: 'japan',
    sex: 'female',
    initial: 'A',
    page: 1,
    limit: 2,
  })

  assert.equal(visited.length, 2)
  assert.ok(visited[1]?.endsWith('/api/toplist/artist?type=4'))
  assert.equal(page.source, 'netease')
  assert.deepEqual(page.filtersApplied, { sex: false, initial: false })
  assert.equal(page.total, 3)
  assert.equal(page.hasMore, true)
  assert.equal(page.items.length, 2)
  assert.deepEqual(page.items[0], {
    id: 'netease-artist:6452',
    name: '周杰伦',
    avatarUrl: 'https://p2.music.126.net/jay.jpg?param=300y300',
    source: 'netease',
    rank: 1,
    area: 'japan',
  })
})

test('HotChartsClient.getArtistPlaylist maps qq-artist and netease-artist playlists correctly', async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('u.y.qq.com')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        req_0: { method: string; param: Record<string, unknown> }
      }
      assert.equal(body.req_0.method, 'GetSingerSongList')
      assert.equal(body.req_0.param['singerMid'], '0025NhlN2yWrP4')
      return jsonResponse({
        req_0: {
          data: {
            totalNum: 512,
            songList: [
              {
                songInfo: {
                  mid: '0039MnYb0qxYhV',
                  title: '晴天',
                  interval: 269,
                  singer: [{ mid: '0025NhlN2yWrP4', name: '周杰伦' }],
                  album: { name: '叶惠美', pmid: '000MkMni19ClKG_1' },
                },
              },
            ],
          },
        },
      })
    }
    if (url.includes('music.163.com/api/v1/artist/6452')) {
      return jsonResponse({
        artist: {
          id: 6452,
          name: '周杰伦',
          img1v1Url: 'http://p2.music.126.net/jay_avatar.jpg',
        },
        hotSongs: [
          {
            id: 186016,
            name: '晴天',
            ar: [{ name: '周杰伦' }],
            al: { name: '叶惠美', picUrl: 'http://p1.music.126.net/yhm.jpg' },
            dt: 269000,
            fee: 1,
          },
        ],
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const client = new HotChartsClient({ fetchFn: mockFetch })

  const qqPl = await client.getArtistPlaylist('qq-artist:0025NhlN2yWrP4', 50)
  assert.equal(qqPl['id'], 'qq-artist:0025NhlN2yWrP4')
  assert.equal(qqPl['title'], '周杰伦')
  assert.equal(qqPl['resultType'], 'artist')
  assert.equal(qqPl['source'], 'meting-tencent')
  assert.equal(qqPl['songCount'], 512)
  assert.equal(
    qqPl['coverUrl'],
    'https://y.gtimg.cn/music/photo_new/T001R300x300M0000025NhlN2yWrP4.jpg',
  )
  const qqSongs = qqPl['songs'] as RawSong[]
  assert.equal(qqSongs.length, 1)
  assert.equal(qqSongs[0]?.['id'], 'meting:tencent:0039MnYb0qxYhV')
  assert.equal(qqSongs[0]?.['duration'], 269000)
  assert.equal(
    qqSongs[0]?.['coverUrl'],
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000000MkMni19ClKG.jpg',
  )

  const nePl = await client.getArtistPlaylist('netease-artist:6452', 50)
  assert.equal(nePl['id'], 'netease-artist:6452')
  assert.equal(nePl['title'], '周杰伦')
  assert.equal(nePl['resultType'], 'artist')
  assert.equal(nePl['source'], 'netease')
  assert.equal(nePl['coverUrl'], 'https://p2.music.126.net/jay_avatar.jpg?param=300y300')
  const neSongs = nePl['songs'] as RawSong[]
  assert.equal(neSongs.length, 1)
  assert.equal(neSongs[0]?.['id'], 'gdstudio:netease:186016')
  assert.equal(neSongs[0]?.['neteaseFee'], 1)

  await assert.rejects(() => client.getArtistPlaylist('invalid:123'), /不支持的歌手合集/)
})

test('HybridMusicProvider and MusicService wire getHotArtists, getHotChartSongs, and artist getPlaylist', async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('u.y.qq.com')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        req_0: { method: string }
      }
      if (body.req_0.method === 'GetDetail') {
        return jsonResponse({
          req_0: {
            data: {
              data: { updateTime: '2026-12-11' },
              songInfoList: [
                {
                  mid: 'qqMid1',
                  title: '稻香',
                  interval: 223,
                  singer: [{ name: '周杰伦' }],
                  album: { name: '魔杰座', pmid: 'alb1' },
                },
              ],
            },
          },
        })
      }
      if (body.req_0.method === 'GetSingerSongList') {
        return jsonResponse({
          req_0: {
            data: {
              totalNum: 2,
              songList: [
                {
                  songInfo: {
                    mid: 'dupMid',
                    title: '花海',
                    interval: 264,
                    singer: [{ mid: 'jayMid', name: '周杰伦' }],
                  },
                },
                {
                  songInfo: {
                    mid: 'dupMid',
                    title: '花海',
                    interval: 264,
                    singer: [{ mid: 'jayMid', name: '周杰伦' }],
                  },
                },
              ],
            },
          },
        })
      }
    }
    if (url.includes('music.163.com/api/v6/playlist/detail')) {
      return jsonResponse({
        playlist: {
          name: '热歌榜',
          tracks: [
            {
              id: 9001,
              name: '稻香',
              ar: [{ name: '周杰伦' }],
              al: { name: '魔杰座', picUrl: 'https://p1.music.126.net/dx.jpg' },
              dt: 223000,
              fee: 0,
            },
          ],
          trackIds: [{ id: 9001 }],
        },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const netease = new NeteasePublicClient({ fetchImpl: mockFetch })
  const hotCharts = new HotChartsClient({ netease, fetchFn: mockFetch })
  const hybrid = new HybridMusicProvider(
    makeStubProvider(),
    makeStubProvider(),
    new GdStudioMusicClient(),
    () => null,
    netease,
    undefined,
    undefined,
    undefined,
    undefined,
    hotCharts,
  )
  const service = new MusicService(hybrid, netease)

  const chart = await service.getHotChartSongs('hot', { limit: 10 })
  assert.equal(chart.key, 'hot')
  assert.equal(chart.updatedAt, '2026-12-11')
  assert.equal(chart.songs.length, 1)
  assert.equal(chart.songs[0]?.['id'], 'gdstudio:netease:9001')

  const artistPlaylist = await service.getPlaylist('qq-artist:jayMid', 20)
  assert.equal(artistPlaylist['id'], 'qq-artist:jayMid')
  assert.equal((artistPlaylist['songs'] as RawSong[]).length, 1)

  // Non-hybrid provider returns safe empty fallbacks
  const plainService = new MusicService(makeStubProvider())
  const emptyArtists = await plainService.getHotArtists({ page: 2 })
  assert.deepEqual(emptyArtists, {
    items: [],
    total: 0,
    page: 2,
    hasMore: false,
    source: 'qq',
    filtersApplied: { sex: true, initial: true },
  })
  const emptyChart = await plainService.getHotChartSongs('original')
  assert.equal(emptyChart.key, 'original')
  assert.equal(emptyChart.title, '原创榜')
  assert.deepEqual(emptyChart.songs, [])
})

test('HotChartsClient.getHotArtists stitches across QQ 80-item page boundary for non-divisor limits', async () => {
  const seenPages: number[] = []
  const mockFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      req_0: { param: { cur_page: number; sin: number } }
    }
    const curPage = body.req_0.param.cur_page
    seenPages.push(curPage)
    const startIdx = (curPage - 1) * 80
    const count = curPage === 1 ? 80 : 40
    const singerlist = Array.from({ length: count }, (_, i) => ({
      singer_mid: `mid_${startIdx + i + 1}`,
      singer_name: `歌手${startIdx + i + 1}`,
    }))
    return jsonResponse({
      req_0: { data: { total: 120, singerlist } },
    })
  }

  const client = new HotChartsClient({ fetchFn: mockFetch })
  const page3 = await client.getHotArtists({ area: 'all', page: 3, limit: 35 })
  assert.deepEqual(seenPages, [1, 2])
  assert.equal(page3.items.length, 35)
  assert.equal(page3.items[0]?.name, '歌手71')
  assert.equal(page3.items[0]?.rank, 71)
  assert.equal(page3.items[9]?.name, '歌手80')
  assert.equal(page3.items[10]?.name, '歌手81')
  assert.equal(page3.items[34]?.name, '歌手105')
  assert.equal(page3.items[34]?.rank, 105)
  assert.equal(page3.hasMore, true)
})

test('HotChartsClient.getHotChartSongs throws when both QQ and Netease fail', async () => {
  const failingFetch: typeof fetch = async () => {
    throw new Error('network offline')
  }
  const netease = new NeteasePublicClient({ fetchImpl: failingFetch })
  const client = new HotChartsClient({ fetchFn: failingFetch, netease })
  await assert.rejects(() => client.getHotChartSongs('hot', { limit: 20 }), /network offline/)
})

test('HotChartsClient invokes fetchFn without binding client instance as this', async () => {
  let receivedThis: unknown = 'UNSET'
  const strictFetch = (function (this: unknown) {
    receivedThis = this
    return Promise.resolve(
      jsonResponse({
        req_0: {
          data: {
            total: 1,
            singerlist: [{ singer_mid: '0025NhlN2yWrP4', singer_name: '周杰伦' }],
          },
        },
      }),
    )
  }) as unknown as typeof fetch

  const client = new HotChartsClient({ fetchFn: strictFetch })
  const page = await client.getHotArtists({ area: 'all', limit: 1 })
  assert.equal(page.items.length, 1)
  assert.notEqual(receivedThis, client)
})

test('applySourceRequestHeaders sets Referer + Origin and strips Cookie for u.y.qq.com', () => {
  const musicuHeaders = applySourceRequestHeaders('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    Cookie: 'uin=123; qm_keyst=secret',
    cookie: 'dup=1',
    referer: 'http://localhost:5173/',
    origin: 'http://localhost:5173',
    'Content-Type': 'application/json',
  })

  assert.equal(musicuHeaders.Referer, 'https://y.qq.com/')
  assert.equal(musicuHeaders.Origin, 'https://y.qq.com')
  assert.equal(musicuHeaders.referer, undefined)
  assert.equal(musicuHeaders.origin, undefined)
  assert.equal(musicuHeaders.Cookie, undefined)
  assert.equal(musicuHeaders.cookie, undefined)
  assert.equal(musicuHeaders['Content-Type'], 'application/json')

  // Non-musicu QQ/gtimg host sets Referer without forcing Origin
  const cdnHeaders = applySourceRequestHeaders(
    'https://y.gtimg.cn/music/photo_new/T001R300x300M000abc.jpg',
    {
      Cookie: 'foo=bar',
      referer: 'http://localhost:5173/',
    },
  )
  assert.equal(cdnHeaders.Referer, 'https://y.qq.com/')
  assert.equal(cdnHeaders.Origin, undefined)
  assert.equal(cdnHeaders.Cookie, undefined)
})

test('NeteasePublicClient.getHighQualityPlaylists supports cursor before, copywriter, lasttime fallback, more, and caching', async () => {
  const visited: string[] = []
  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    visited.push(url)
    if (url.includes('lasttime=1710000000000')) {
      return jsonResponse({
        more: false,
        playlists: [
          {
            id: 202,
            name: '深夜爵士精选',
            creator: { nickname: '官方编辑' },
            coverImgUrl: 'http://p1.music.126.net/hq2.jpg?param=140y140',
            trackCount: 40,
            playCount: 98000,
            copywriter: '慵懒微醺夜色',
            updateFrequency: '每周更新',
            updateTime: 1709000000000,
          },
        ],
      })
    }
    return jsonResponse({
      lasttime: 1710000000000,
      more: true,
      playlists: [
        {
          id: 101,
          name: '华语质感流行',
          creator: { nickname: '云音乐精品' },
          coverImgUrl: 'http://p2.music.126.net/hq1.jpg',
          trackCount: 55,
          playCount: 234567,
          copywriter: '编辑严选耐听旋律',
          updateTime: 1710000000000,
        },
      ],
    })
  }

  const client = new NeteasePublicClient({ fetchImpl: mockFetch })

  const page1 = await client.getHighQualityPlaylists({ cat: '华语', limit: 12 })
  assert.equal(visited.length, 1)
  assert.ok(visited[0]?.includes('/api/playlist/highquality/list?cat=%E5%8D%8E%E8%AF%AD&limit=12'))
  assert.equal(visited[0]?.includes('lasttime='), false)
  assert.equal(page1.lasttime, 1710000000000)
  assert.equal(page1.more, true)
  assert.equal(page1.playlists.length, 1)
  assert.equal(page1.playlists[0]?.['id'], 'netease-playlist:101')
  assert.equal(page1.playlists[0]?.['copywriter'], '编辑严选耐听旋律')
  assert.equal(page1.playlists[0]?.['coverUrl'], 'https://p2.music.126.net/hq1.jpg?param=500y500')

  // Cache hit
  await client.getHighQualityPlaylists({ cat: '华语', limit: 12 })
  assert.equal(visited.length, 1)

  // Cursor before + fallback lasttime from last playlist's updateTime
  const page2 = await client.getHighQualityPlaylists({
    cat: '华语',
    limit: 12,
    before: page1.lasttime,
  })
  assert.equal(visited.length, 2)
  assert.ok(visited[1]?.includes('lasttime=1710000000000'))
  assert.equal(page2.lasttime, 1709000000000)
  assert.equal(page2.more, false)
  assert.equal(page2.playlists[0]?.['copywriter'], '慵懒微醺夜色')
  assert.equal(page2.playlists[0]?.['updateFrequency'], '每周更新')
})

test('HotChartsClient.getToplistPlaylist and HybridMusicProvider.getPlaylist load qq-toplist:<topId>', async () => {
  assert.equal(isQqToplistId(`${QQ_TOPLIST_PREFIX}60`), true)
  assert.equal(isQqToplistId(QQ_TOPLIST_PREFIX), false)
  assert.equal(isQqToplistId('qq-toplist:abc'), false)
  assert.equal(isQqToplistId('netease-playlist:60'), false)

  const seenTopIds: number[] = []
  const mockFetch: typeof fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      req_0: { method: string; param: { topId: number; num: number } }
    }
    assert.equal(body.req_0.method, 'GetDetail')
    seenTopIds.push(body.req_0.param.topId)
    return jsonResponse({
      req_0: {
        data: {
          data: {
            title: '抖音排行榜',
            headPicUrl: 'http://y.gtimg.cn/toplist_60.jpg',
            updateTime: '2026-12-11',
          },
          songInfoList: [
            {
              mid: 'mid60a',
              title: '热门BGM',
              interval: 185,
              singer: [{ name: '歌手A' }],
              album: { name: '专辑A', pmid: 'alb60a' },
            },
            {
              mid: 'mid60a',
              title: '热门BGM',
              interval: 185,
              singer: [{ name: '歌手A' }],
              album: { name: '专辑A', pmid: 'alb60a' },
            },
          ],
        },
      },
    })
  }

  const netease = new NeteasePublicClient({ fetchImpl: mockFetch })
  const hotCharts = new HotChartsClient({ netease, fetchFn: mockFetch })
  const pl = await hotCharts.getToplistPlaylist('qq-toplist:60', 50)
  assert.deepEqual(seenTopIds, [60])
  assert.equal(pl['id'], 'qq-toplist:60')
  assert.equal(pl['title'], '抖音排行榜')
  assert.equal(pl['artist'], 'QQ 音乐榜单')
  assert.equal(pl['resultType'], 'playlist')
  assert.equal(pl['source'], 'meting-tencent')
  assert.equal(pl['sourceLabel'], '腾讯音乐')
  assert.equal(pl['coverUrl'], 'https://y.gtimg.cn/toplist_60.jpg')
  assert.equal((pl['songs'] as RawSong[]).length, 2)

  // HybridMusicProvider intercepts qq-toplist:<topId>, dedupes tracks, and caches songs
  const hybrid = new HybridMusicProvider(
    makeStubProvider(),
    makeStubProvider(),
    new GdStudioMusicClient(),
    () => null,
    netease,
    undefined,
    undefined,
    undefined,
    undefined,
    hotCharts,
  )
  const hybridPl = await hybrid.getPlaylist('qq-toplist:60', 50)
  assert.equal(hybridPl['id'], 'qq-toplist:60')
  assert.equal(hybridPl['title'], '抖音排行榜')
  assert.equal((hybridPl['songs'] as RawSong[]).length, 1)
  assert.equal((hybridPl['songs'] as RawSong[])[0]?.['id'], 'meting:tencent:mid60a')

  await assert.rejects(() => hotCharts.getToplistPlaylist('qq-toplist:bad'), /不支持的 QQ 榜单/)
})

test('HotChartsClient.getNewSongs merges dual sources, maps region params, and throws when both fail', async () => {
  assert.deepEqual(
    NEW_SONG_AREAS.map((a) => [a.key, a.qqType, a.neteaseAreaId]),
    [
      ['all', 5, 0],
      ['chinese', 1, 7],
      ['western', 2, 96],
      ['japan', 3, 8],
      ['korea', 4, 16],
    ],
  )

  const seenQqTypes: number[] = []
  const seenNeteaseUrls: string[] = []

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('u.y.qq.com')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        req_0: { module: string; method: string; param: { type: number } }
      }
      assert.equal(body.req_0.module, 'newsong.NewSongServer')
      assert.equal(body.req_0.method, 'get_new_song_info')
      seenQqTypes.push(body.req_0.param.type)
      return jsonResponse({
        req_0: {
          data: {
            songlist: [
              {
                mid: 'qqNew1',
                title: 'Same Track',
                interval: 210,
                singer: [{ name: 'Artist X' }],
                album: { name: 'Alb X', pmid: 'qqAlbX' },
              },
              {
                mid: 'qqNew2',
                title: 'QQ Only Track',
                interval: 200,
                singer: [{ name: 'Artist Y' }],
                album: { name: 'Alb Y', pmid: 'qqAlbY' },
              },
            ],
          },
        },
      })
    }
    if (url.includes('music.163.com/api/v1/discovery/new/songs')) {
      seenNeteaseUrls.push(url)
      return jsonResponse({
        data: [
          {
            id: 88001,
            name: 'Same Track',
            artists: [{ name: 'Artist X' }],
            album: { name: 'Alb X', picUrl: 'http://p1.music.126.net/ne_new.jpg' },
            duration: 210000,
            fee: 0,
          },
          {
            id: 88002,
            name: 'Netease Only Track',
            artists: [{ name: 'Artist Z' }],
            album: { name: 'Alb Z', picUrl: 'http://p1.music.126.net/ne_new2.jpg' },
            duration: 195000,
            fee: 8,
          },
        ],
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const netease = new NeteasePublicClient({ fetchImpl: mockFetch })
  const client = new HotChartsClient({ netease, fetchFn: mockFetch })

  const western = await client.getNewSongs('western', { limit: 10 })
  assert.deepEqual(seenQqTypes, [2])
  assert.equal(seenNeteaseUrls.length, 1)
  assert.ok(seenNeteaseUrls[0]?.includes('areaId=96'))
  assert.equal(western.area, 'western')
  assert.equal(western.songs.length, 3)
  // Same Track deduped in favor of free Netease (fee=0)
  const same = western.songs.find((s) => s['title'] === 'Same Track')
  assert.equal(same?.['id'], 'gdstudio:netease:88001')
  assert.equal(same?.['coverUrl'], 'https://p1.music.126.net/ne_new.jpg?param=500y500')

  // Cache hit
  await client.getNewSongs('western', { limit: 10 })
  assert.deepEqual(seenQqTypes, [2])

  // Throws when both fail
  const failingFetch: typeof fetch = async () => {
    throw new Error('upstream down')
  }
  const failNetease = new NeteasePublicClient({ fetchImpl: failingFetch })
  const failClient = new HotChartsClient({ netease: failNetease, fetchFn: failingFetch })
  await assert.rejects(() => failClient.getNewSongs('japan'), /upstream down/)
})

test('HotChartsClient.getHotChartPlaylist & HybridMusicProvider.getPlaylist route hot-chart:<key>', async () => {
  assert.equal(buildHotChartPlaylistId('hot'), 'hot-chart:hot')
  assert.equal(isHotChartPlaylistId('hot-chart:soar'), true)
  assert.equal(isHotChartPlaylistId('hot-chart:unknown'), false)

  assert.equal(isPromoToplistTitle('VIP热歌榜'), true)
  assert.equal(isPromoToplistTitle('蛋仔派对听歌榜'), true)
  assert.equal(isPromoToplistTitle('网易云古典榜'), false)

  assert.equal(classifyToplistCategory('网易云电音榜'), 'genre')
  assert.equal(classifyToplistCategory('美国Billboard榜'), 'global')
  assert.equal(classifyToplistCategory('听歌识曲榜', '巅峰榜'), 'featured')

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('u.y.qq.com')) {
      return jsonResponse({
        req_0: {
          data: {
            data: { updateTime: '2026-12-11' },
            songInfoList: [
              {
                mid: 'qq_hc_1',
                title: '晴天',
                interval: 269,
                singer: [{ name: '周杰伦' }],
                album: { name: '叶惠美', pmid: 'alb_hc_1' },
              },
            ],
          },
        },
      })
    }
    if (url.includes('music.163.com')) {
      return jsonResponse({
        code: 200,
        playlist: {
          id: 3778678,
          name: '热歌榜',
          tracks: [
            {
              id: 186016,
              name: '七里香',
              ar: [{ name: '周杰伦' }],
              al: { name: '七里香', picUrl: 'http://p1.music.126.net/qlx.jpg' },
              dt: 299000,
              fee: 0,
            },
          ],
        },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const netease = new NeteasePublicClient({ fetchImpl: mockFetch })
  const hotCharts = new HotChartsClient({ netease, fetchFn: mockFetch })
  const stub = makeStubProvider()
  const hybrid = new HybridMusicProvider(
    stub,
    stub,
    new GdStudioMusicClient(),
    () => null,
    netease,
    undefined,
    undefined,
    undefined,
    undefined,
    hotCharts,
  )

  const detail = await hybrid.getPlaylist('hot-chart:hot', 50)
  assert.equal(detail['id'], 'hot-chart:hot')
  assert.equal(detail['title'], '热歌榜')
  assert.equal(detail['resultType'], 'playlist')
  assert.equal((detail['songs'] as RawSong[]).length, 2)
  assert.ok(String(detail['coverUrl']).startsWith('https://'))
})

test('HotChartsClient.getExtraToplists excludes core 4 charts, dedupes normalized titles, and upgrades cover https', async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('u.y.qq.com')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        req_0: { module: string; method: string }
      }
      assert.equal(body.req_0.module, 'musicToplist.ToplistInfoServer')
      assert.equal(body.req_0.method, 'GetAll')
      return jsonResponse({
        req_0: {
          data: {
            group: [
              {
                groupName: '巅峰榜',
                toplist: [
                  // Core 4 QQ charts — must be excluded
                  { topId: 26, title: '热歌榜', headPicUrl: 'http://y.gtimg.cn/26.jpg' },
                  { topId: 62, title: '飙升榜', headPicUrl: 'http://y.gtimg.cn/62.jpg' },
                  { topId: 27, title: '新歌榜', headPicUrl: 'http://y.gtimg.cn/27.jpg' },
                  { topId: 4, title: '流行指数榜', headPicUrl: 'http://y.gtimg.cn/4.jpg' },
                  // Valid extra QQ chart
                  {
                    topId: 60,
                    title: 'QQ音乐欧美榜',
                    headPicUrl: 'http://y.gtimg.cn/60.jpg',
                    updateTips: '每周四更新',
                    song: [{ title: 'Espresso', singerName: 'Sabrina Carpenter' }],
                  },
                ],
              },
              {
                groupName: '全球榜',
                toplist: [
                  {
                    topId: 108,
                    title: '美国公告牌榜',
                    frontPicUrl: '//y.gtimg.cn/108.jpg',
                    updateTips: '每周更新',
                    song: [{ title: 'Die With A Smile', singerName: 'Lady Gaga' }],
                  },
                ],
              },
            ],
          },
        },
      })
    }
    if (url.includes('music.163.com/api/toplist/detail')) {
      return jsonResponse({
        list: [
          // Core 4 Netease charts — must be excluded
          { id: 3778678, name: '热歌榜', coverImgUrl: 'http://p1.music.126.net/hot.jpg' },
          { id: 19723756, name: '飙升榜', coverImgUrl: 'http://p1.music.126.net/soar.jpg' },
          { id: 3779629, name: '新歌榜', coverImgUrl: 'http://p1.music.126.net/new.jpg' },
          { id: 2884035, name: '原创榜', coverImgUrl: 'http://p1.music.126.net/orig.jpg' },
          // Duplicate normalized title with QQ 'QQ音乐欧美榜' -> should be deduped
          {
            id: 2809513713,
            name: '网易云欧美榜',
            coverImgUrl: 'http://p1.music.126.net/west.jpg',
            updateFrequency: '每周五更新',
          },
          // Distinct Netease chart
          {
            id: 1978921795,
            name: '云音乐电音榜',
            coverImgUrl: 'http://p2.music.126.net/edm.jpg',
            updateFrequency: '每周五更新',
            tracks: [{ first: 'Faded', second: 'Alan Walker' }],
          },
        ],
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const netease = new NeteasePublicClient({ fetchImpl: mockFetch })
  const client = new HotChartsClient({ netease, fetchFn: mockFetch })

  const toplists = await client.getExtraToplists()
  assert.equal(toplists.length, 3)

  // Ensure none of the core 4 QQ/Netease IDs exist
  const ids = toplists.map((t) => t.id)
  for (const excluded of [
    'qq-toplist:26',
    'qq-toplist:62',
    'qq-toplist:27',
    'qq-toplist:4',
    'netease-playlist:3778678',
    'netease-playlist:19723756',
    'netease-playlist:3779629',
    'netease-playlist:2884035',
    'netease-playlist:2809513713',
  ]) {
    assert.equal(ids.includes(excluded), false, `expected ${excluded} to be excluded/deduped`)
  }

  const qqWest = toplists.find((t) => t.id === 'qq-toplist:60')
  assert.ok(qqWest != null)
  assert.equal(qqWest.coverUrl, 'https://y.gtimg.cn/60.jpg')
  assert.equal(qqWest.groupName, '巅峰榜')
  assert.equal(qqWest.updateFrequency, '每周四更新')
  assert.deepEqual(qqWest.previewTracks, [{ title: 'Espresso', artist: 'Sabrina Carpenter' }])

  const qqBillboard = toplists.find((t) => t.id === 'qq-toplist:108')
  assert.equal(qqBillboard?.coverUrl, 'https://y.gtimg.cn/108.jpg')

  const neEdm = toplists.find((t) => t.id === 'netease-playlist:1978921795')
  assert.ok(neEdm != null)
  assert.equal(neEdm.source, 'netease')
  assert.equal(neEdm.coverUrl, 'https://p2.music.126.net/edm.jpg?param=500y500')
  assert.equal(neEdm.updateFrequency, '每周五更新')
  assert.deepEqual(neEdm.previewTracks, [{ title: 'Faded', artist: 'Alan Walker' }])
})

test('HotChartsClient.getSearchHotkeys filters out ads (jump_url / type=2), dedupes queries, and MusicService wires safe fallbacks', async () => {
  let fetchCount = 0
  const mockFetch: typeof fetch = async (input, init) => {
    fetchCount += 1
    const url = typeof input === 'string' ? input : input.toString()
    assert.equal(url, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      req_0: { module: string; method: string; param: Record<string, unknown> }
    }
    assert.equal(body.req_0.module, 'tencent_musicsoso_hotkey.HotkeyService')
    assert.equal(body.req_0.method, 'GetHotkeyForQQMusicMobile')
    assert.equal(body.req_0.param['remoteplace'], 'txt.miniapp.wxada7aab80ba27074')
    return jsonResponse({
      req_0: {
        data: {
          vec_hotkey: [
            {
              query: 'VIP 促销活动',
              title: 'VIP 促销活动',
              description: '限时半价',
              score: 999999,
              jump_url: 'https://y.qq.com/m/act/vip',
              type: 0,
            },
            {
              query: '广告推广词',
              title: '广告推广词',
              description: '赞助',
              score: 888888,
              jump_url: '',
              type: 2,
            },
            {
              query: '周杰伦',
              title: '周杰伦',
              description: '热搜第一',
              score: 500000,
              jump_url: '',
              type: 1,
            },
            {
              query: 'Jay Chou',
              title: 'Jay Chou',
              description: '经典回顾',
              score: 400000,
              jump_url: '',
              type: 0,
            },
            {
              query: 'jay chou',
              title: 'jay chou 重复',
              description: '重复项',
              score: 300000,
              jump_url: '',
              type: 0,
            },
            {
              query: '林俊杰',
              title: '林俊杰',
              description: '',
              score: 250000,
              jump_url: '',
              type: 0,
            },
          ],
        },
      },
    })
  }

  const netease = new NeteasePublicClient({ fetchImpl: mockFetch })
  const hotCharts = new HotChartsClient({ netease, fetchFn: mockFetch })
  const hybrid = new HybridMusicProvider(
    makeStubProvider(),
    makeStubProvider(),
    new GdStudioMusicClient(),
    () => null,
    netease,
    undefined,
    undefined,
    undefined,
    undefined,
    hotCharts,
  )
  const service = new MusicService(hybrid, netease)

  const hotkeys = await service.getSearchHotkeys(2)
  assert.equal(fetchCount, 1)
  assert.deepEqual(hotkeys, [
    { query: '周杰伦', title: '周杰伦', description: '热搜第一', score: 500000 },
    { query: 'Jay Chou', title: 'Jay Chou', description: '经典回顾', score: 400000 },
  ])

  // Cache hit
  await service.getSearchHotkeys(2)
  assert.equal(fetchCount, 1)

  // Fresh bypasses cache
  await service.getSearchHotkeys(2, { fresh: true })
  assert.equal(fetchCount, 2)

  // Non-hybrid MusicService safe fallbacks
  const plainService = new MusicService(makeStubProvider())
  assert.deepEqual(await plainService.getHighQualityPlaylists(), {
    playlists: [],
    lasttime: 0,
    more: false,
  })
  assert.deepEqual(await plainService.getNewSongs('korea'), {
    area: 'korea',
    songs: [],
  })
  assert.deepEqual(await plainService.getExtraToplists(), [])
  assert.deepEqual(await plainService.getSearchHotkeys(), [])
})

test('isToplistCollectionId recognizes hot-chart, qq-toplist, preset Netease toplists, and dynamic getExtraToplists entries', async () => {
  assert.equal(isToplistCollectionId('hot-chart:hot'), true)
  assert.equal(isToplistCollectionId('  hot-chart:soar  '), true)
  assert.equal(isToplistCollectionId('hot-chart:unknown'), false)
  assert.equal(isToplistCollectionId('qq-toplist:60'), true)
  assert.equal(isToplistCollectionId('qq-toplist:abc'), false)

  // Preset Netease official / extra toplist IDs
  assert.equal(isToplistCollectionId('netease-playlist:3778678'), true)
  assert.equal(isToplistCollectionId('netease-playlist:19723756'), true)
  assert.equal(isToplistCollectionId('netease-playlist:1978921795'), true)
  assert.equal(isToplistCollectionId('netease-playlist:60198'), true)

  // Ordinary Netease playlist should NOT be treated as a toplist
  assert.equal(isToplistCollectionId('netease-playlist:123456'), false)
  assert.equal(isToplistCollectionId('qq-artist:0025NhlN2yWrP4'), false)

  // Dynamic Netease toplist ID returned by getExtraToplists gets registered
  const dynamicId = 'netease-playlist:9876543210'
  assert.equal(isToplistCollectionId(dynamicId), false)

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url.includes('u.y.qq.com')) {
      return jsonResponse({ req_0: { data: { group: [] } } })
    }
    if (url.includes('music.163.com/api/toplist/detail')) {
      return jsonResponse({
        list: [
          {
            id: 9876543210,
            name: '云音乐动态新榜',
            coverImgUrl: 'http://p2.music.126.net/dyn.jpg',
            updateFrequency: '每周更新',
          },
        ],
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }

  const netease = new NeteasePublicClient({ fetchImpl: mockFetch })
  const client = new HotChartsClient({ netease, fetchFn: mockFetch })
  const list = await client.getExtraToplists({ fresh: true })
  assert.equal(list.some((item) => item.id === dynamicId), true)
  assert.equal(isToplistCollectionId(dynamicId), true)
})
