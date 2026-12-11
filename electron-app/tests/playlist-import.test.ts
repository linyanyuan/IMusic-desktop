// 外部歌单一键导入（网易云 / QQ 音乐 / 酷狗含酷狗码）与曲库原子导入回归测试。

import assert from 'node:assert/strict'
import test from 'node:test'

import { LibraryService, compactImportedSong } from '../src/services/library'
import {
  PlaylistImportError,
  parsePlaylistImportInput,
  resolveExternalPlaylist,
  type PlaylistImportProgress,
} from '../src/services/playlistImport'
import { songFromJson, type Song } from '../src/services/models'
import type { KeyValueStorage } from '../src/services/storage'

function memoryStorage(): KeyValueStorage {
  const map = new Map<string, string>()
  return {
    getString: (k) => map.get(k) ?? null,
    setString: (k, v) => void map.set(k, v),
    remove: (k) => void map.delete(k),
    getStringList: () => [],
    setStringList: () => {},
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// ---------- 输入识别测试 ----------

test('parsePlaylistImportInput：识别网易云、QQ 与酷狗各类链接与分享文案', () => {
  // 网易云长链 + hash query
  const ne1 = parsePlaylistImportInput(
    '分享xxx创建的歌单《夜色》https://music.163.com/#/playlist?id=3778678 (@网易云音乐)',
  )
  assert.deepEqual(ne1, { kind: 'resolved', platform: 'netease', externalId: '3778678' })

  // 网易云短链
  const neShort = parsePlaylistImportInput('快来看这个歌单 http://163cn.tv/abcXYZ 来自网易云')
  assert.deepEqual(neShort, {
    kind: 'shortlink',
    url: 'http://163cn.tv/abcXYZ',
    platformHint: 'netease',
  })

  // QQ 音乐网页链接
  const qq1 = parsePlaylistImportInput('https://y.qq.com/n/ryqq/playlist/7570659434')
  assert.deepEqual(qq1, { kind: 'resolved', platform: 'qq', externalId: '7570659434' })

  // QQ 音乐分享页与短链
  const qq2 = parsePlaylistImportInput(
    'https://i.y.qq.com/n2/m/share/details/taoge.html?id=7570659434&platform=11',
  )
  assert.deepEqual(qq2, { kind: 'resolved', platform: 'qq', externalId: '7570659434' })
  const qqShort = parsePlaylistImportInput(
    '分享歌单 https://c6.y.qq.com/base/fcgi-bin/u?__=AbCdEf12 @QQ音乐',
  )
  assert.deepEqual(qqShort, {
    kind: 'shortlink',
    url: 'https://c6.y.qq.com/base/fcgi-bin/u?__=AbCdEf12',
    platformHint: 'qq',
  })

  // 酷狗歌单码（分享文案带链接时仍优先抽酷狗码）
  const kgCode = parsePlaylistImportInput(
    '分享你的歌单【酷狗码：8849201】复制后打开酷狗音乐 https://t1.kugou.com/abc',
  )
  assert.deepEqual(kgCode, {
    kind: 'resolved',
    platform: 'kugou',
    externalId: '8849201',
    kugouKind: 'code',
  })

  // 酷狗公开歌单与 gcid
  const kgSpecial = parsePlaylistImportInput('https://www.kugou.com/yy/special/single/125032.html')
  assert.deepEqual(kgSpecial, {
    kind: 'resolved',
    platform: 'kugou',
    externalId: '125032',
    kugouKind: 'special',
  })
  const kgGcid = parsePlaylistImportInput(
    'https://wwwapi.kugou.com/share/zlist.html?global_collection_id=gcid_3z17seve8z2z051&uid=123',
  )
  assert.equal(kgGcid.kind, 'resolved')
  if (kgGcid.kind === 'resolved') {
    assert.equal(kgGcid.platform, 'kugou')
    assert.equal(kgGcid.externalId, 'gcid_3z17seve8z2z051')
    assert.equal(kgGcid.kugouKind, 'gcid')
  }
})

test('parsePlaylistImportInput：纯数字触发平台选择，指定平台后直接解析', () => {
  const ambiguous = parsePlaylistImportInput('7570659434')
  assert.equal(ambiguous.kind, 'ambiguous')
  if (ambiguous.kind === 'ambiguous') {
    assert.equal(ambiguous.rawId, '7570659434')
    assert.deepEqual(ambiguous.candidates, ['netease', 'qq', 'kugou'])
  }

  const resolvedKugou = parsePlaylistImportInput('125032', 'kugou')
  assert.deepEqual(resolvedKugou, {
    kind: 'resolved',
    platform: 'kugou',
    externalId: '125032',
    kugouKind: 'code',
    kugouFallbackSpecial: true,
  })

  const invalid = parsePlaylistImportInput('https://example.com/playlist/123')
  assert.equal(invalid.kind, 'invalid')
})

// ---------- 多平台解析测试 ----------

test('resolveExternalPlaylist：网易云短链展开 + song/detail 补全 + 去重与上限截断', async () => {
  const progressEvents: PlaylistImportProgress[] = []
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    if (url === 'http://163cn.tv/demo123') {
      return new Response('', {
        status: 302,
        headers: { location: 'https://y.music.163.com/m/playlist?id=999001' },
      })
    }
    if (url.includes('/api/v6/playlist/detail?id=999001')) {
      return jsonResponse({
        code: 200,
        playlist: {
          name: '深夜歌单',
          coverImgUrl: 'http://p1.music.126.net/abc/cover.jpg?thumbnail=140y140',
          creator: { nickname: '测试用户' },
          trackCount: 4,
          tracks: [
            {
              id: 101,
              name: '第一首',
              ar: [{ name: '歌手A' }],
              al: { name: '专辑A', picUrl: 'http://p1.music.126.net/a.jpg' },
              dt: 210000,
              fee: 0,
            },
          ],
          trackIds: [{ id: 101 }, { id: 102 }, { id: 101 }, { id: 103 }],
        },
      })
    }
    if (url.includes('/api/v3/song/detail')) {
      return jsonResponse({
        code: 200,
        songs: [
          {
            id: 102,
            name: '第二首',
            ar: [{ name: '歌手B' }],
            al: { name: '专辑B', picUrl: 'http://p1.music.126.net/b.jpg' },
            dt: 185000,
            fee: 1,
          },
        ],
      })
    }
    throw new Error(`unexpected url: ${url}`)
  }) as unknown as typeof fetch

  const preview = await resolveExternalPlaylist('快听 http://163cn.tv/demo123', {
    fetchFn: fakeFetch,
    maxSongs: 3,
    onProgress: (p) => progressEvents.push(p),
  })

  assert.equal(preview.platform, 'netease')
  assert.equal(preview.name, '深夜歌单')
  assert.equal(preview.creator, '测试用户')
  assert.equal(preview.coverUrl, 'https://p1.music.126.net/abc/cover.jpg?param=500y500')
  assert.equal(preview.songs.length, 2) // 101 重复自动去重，第 4 首被 maxSongs=3 截断
  assert.equal(preview.dedupedCount, 1)
  assert.equal(preview.truncated, true)
  assert.equal(preview.songs[0].id, 'gdstudio:netease:101')
  assert.equal(preview.songs[1].id, 'gdstudio:netease:102')
  assert.equal(preview.songs[1].extra['neteaseFee'], 1)
  assert.ok(progressEvents.some((e) => e.stage === 'resolving_link'))
  assert.ok(progressEvents.some((e) => e.stage === 'fetching_tracks'))
})

test('resolveExternalPlaylist：拒绝跳转到白名单外域名', async () => {
  const fakeFetch = (async () =>
    new Response('', {
      status: 302,
      headers: { location: 'https://evil.example.org/phish' },
    })) as unknown as typeof fetch

  await assert.rejects(
    () => resolveExternalPlaylist('http://163cn.tv/bad', { fetchFn: fakeFetch }),
    (err: unknown) =>
      err instanceof PlaylistImportError && err.code === 'shortlink_failed',
  )
})

test('resolveExternalPlaylist：QQ 音乐优先 musicu.fcg，失败回退 legacy fcg_v8', async () => {
  const calls: string[] = []
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('musicu.fcg')) {
      return jsonResponse({ code: 0, req_0: { code: -1 } })
    }
    if (url.includes('fcg_v8_playlist_cp.fcg')) {
      return jsonResponse({
        code: 0,
        data: {
          cdlist: [
            {
              dissname: '伍佰精选',
              nickname: '星野',
              logo: 'http://qpic.y.qq.com/music_cover/demo/300',
              songnum: 1,
              songlist: [
                {
                  mid: '002YWMiQ2rB62Q',
                  title: '突然的自我',
                  interval: 215,
                  singer: [{ name: '伍佰 & China Blue' }],
                  album: { name: '忘情1015精选辑', pmid: '004JF1BR18UKuH_2' },
                },
              ],
            },
          ],
        },
      })
    }
    throw new Error(`unexpected url: ${url}`)
  }) as unknown as typeof fetch

  const preview = await resolveExternalPlaylist('https://y.qq.com/n/ryqq/playlist/7570659434', {
    fetchFn: fakeFetch,
  })

  assert.equal(calls.length, 2)
  assert.equal(preview.platform, 'qq')
  assert.equal(preview.name, '伍佰精选')
  assert.equal(preview.coverUrl, 'https://qpic.y.qq.com/music_cover/demo/300')
  assert.equal(preview.songs.length, 1)
  assert.equal(preview.songs[0].id, 'meting:tencent:002YWMiQ2rB62Q')
  assert.equal(preview.songs[0].duration, '215000')
  assert.equal(preview.songs[0].extra['duration'], 215000)
  assert.equal(
    preview.songs[0].coverUrl,
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000004JF1BR18UKuH.jpg',
  )
})

test('resolveExternalPlaylist：酷狗码经 command 接口换取自建歌单曲目', async () => {
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    if (url.startsWith('https://t.kugou.com/command/')) {
      return jsonResponse({
        status: 1,
        data: {
          info: {
            name: '我的酷狗自建单',
            username: '小酷',
            imgurl: 'http://imge.kugou.com/soft/collection/{size}/demo.jpg',
            global_collection_id: 'gcid_abc123',
            list_create_userid: '42',
            list_create_listid: '7',
            type: 2,
          },
        },
      })
    }
    if (url.includes('pubsongs.kugou.com/v2/get_other_list_file')) {
      return jsonResponse({
        status: 1,
        data: {
          count: 1,
          info: [
            {
              hash: '3DF3765CAFA28D7BD9A2ACCAC8A69917',
              filename: '陈明真 - 我用自己的方式爱你',
              duration: 288,
              trans_param: {
                union_cover: 'http://imge.kugou.com/stdmusic/{size}/cover.jpg',
              },
            },
          ],
        },
      })
    }
    throw new Error(`unexpected url: ${url}`)
  }) as unknown as typeof fetch

  const preview = await resolveExternalPlaylist('分享歌单【酷狗码：8849201】', {
    fetchFn: fakeFetch,
  })

  assert.equal(preview.platform, 'kugou')
  assert.equal(preview.name, '我的酷狗自建单')
  assert.equal(preview.coverUrl, 'https://imge.kugou.com/soft/collection/400/demo.jpg')
  assert.equal(preview.songs.length, 1)
  assert.equal(preview.songs[0].id, 'meting:kugou:3DF3765CAFA28D7BD9A2ACCAC8A69917')
  assert.equal(preview.songs[0].title, '我用自己的方式爱你')
  assert.equal(preview.songs[0].artist, '陈明真')
  assert.equal(preview.songs[0].duration, '288000')
  assert.equal(preview.songs[0].extra['duration'], 288000)
  assert.equal(preview.songs[0].coverUrl, 'https://imge.kugou.com/stdmusic/400/cover.jpg')
})

test('resolveExternalPlaylist：酷狗公开歌单从 mobilecdn 第 1 页补全不跳过中间曲目且防重复页死循环', async () => {
  const mobileCdnPages: number[] = []
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    if (url.startsWith('https://m.kugou.com/plist/list/125032')) {
      return jsonResponse({
        info: { list: { specialname: '经典华语', imgurl: 'http://imge.kugou.com/{size}/a.jpg' } },
        list: {
          list: {
            total: 3,
            info: [{ hash: 'H1', filename: '歌手1 - 歌曲1', timelen: 8000 }],
          },
        },
      })
    }
    if (url.includes('mobilecdn.kugou.com/api/v3/special/song')) {
      const page = Number(new URL(url).searchParams.get('page'))
      mobileCdnPages.push(page)
      // 模拟第 1 页含 H1/H2/H3，即使后续页重复返回相同数据也会因 addedThisPage===0 立刻收敛
      return jsonResponse({
        errcode: 0,
        data: {
          total: 0,
          info: [
            { hash: 'H1', filename: '歌手1 - 歌曲1', timelen: 8000 },
            { hash: 'H2', filename: '歌手2 - 歌曲2', duration: 200 },
            { hash: 'H3', filename: '歌手3 - 歌曲3', duration: 150 },
          ],
        },
      })
    }
    throw new Error(`unexpected url: ${url}`)
  }) as unknown as typeof fetch

  const preview = await resolveExternalPlaylist(
    'https://www.kugou.com/yy/special/single/125032.html',
    { fetchFn: fakeFetch },
  )

  assert.equal(mobileCdnPages[0], 1)
  assert.ok(mobileCdnPages.length <= 2)
  assert.equal(preview.songs.length, 3)
  // timelen: 8000 毫秒不得被误乘 1000 变成 8_000_000
  assert.equal(preview.songs[0].extra['duration'], 8000)
  assert.equal(preview.songs[1].extra['duration'], 200000)
})

test('resolveExternalPlaylist：酷狗码请求强制走 HTTPS', async () => {
  const seenUrls: string[] = []
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    seenUrls.push(url)
    return jsonResponse({ status: 0, err_code: 33010, data: [] })
  }) as unknown as typeof fetch

  await assert.rejects(
    () => resolveExternalPlaylist('【酷狗码：1234567】', { fetchFn: fakeFetch }),
    (err: unknown) => err instanceof PlaylistImportError && err.code === 'private_or_not_found',
  )
  assert.equal(seenUrls[0], 'https://t.kugou.com/command/')
})

test('resolveExternalPlaylist：私密或不存在的歌单抛出 private_or_not_found', async () => {
  const fakeFetch = (async () => jsonResponse({ code: 401, playlist: null })) as unknown as typeof fetch

  await assert.rejects(
    () => resolveExternalPlaylist('https://music.163.com/playlist?id=123456', { fetchFn: fakeFetch }),
    (err: unknown) =>
      err instanceof PlaylistImportError && err.code === 'private_or_not_found',
  )
})

// ---------- 曲库原子导入与字段瘦身测试 ----------

function makeService(opts?: { failRemote?: boolean; initialPlaylists?: Record<string, unknown>[] }) {
  let remotePutCount = 0
  let resolverCalls = 0
  const fetchImpl = (async () => {
    remotePutCount += 1
    if (opts?.failRemote) return new Response('err', { status: 500 })
    return jsonResponse({ ok: true })
  }) as unknown as typeof fetch

  const library = new LibraryService({
    storage: memoryStorage(),
    tokenProvider: () => 'tok-test',
    fetchImpl,
    playbackResolver: async () => {
      resolverCalls += 1
      return {}
    },
  })
  library.setLibraryFromLogin({
    likedSongs: [],
    userPlaylists: opts?.initialPlaylists ?? [],
    themeMode: 'light',
  })
  return {
    library,
    getRemotePutCount: () => remotePutCount,
    getResolverCalls: () => resolverCalls,
  }
}

test('LibraryService.importPlaylist：新建歌单单次远端同步、剥离歌词且不触发逐曲取链', async () => {
  const { library, getRemotePutCount, getResolverCalls } = makeService()
  const s1: Song = songFromJson({
    id: 'gdstudio:netease:101',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    duration: 269000,
    coverUrl: 'https://p1.music.126.net/a.jpg',
    source: 'netease',
    sourceLabel: '网易云',
    neteaseFee: 1,
    lyrics: '[00:00.00]超长歌词内容不应该进同步包'.repeat(50),
  })
  const s2: Song = songFromJson({
    id: 'meting:tencent:002YWMiQ2rB62Q',
    title: '突然的自我',
    artist: '伍佰',
    duration: 215000,
    coverUrl: 'https://y.gtimg.cn/demo.jpg',
    source: 'meting-tencent',
    sourceLabel: '腾讯音乐',
  })

  const compact = compactImportedSong(s1)
  assert.equal('lyrics' in compact, false)
  assert.equal(compact['neteaseFee'], 1)
  assert.equal(compact['duration'], 269000)
  const compactStrDur = compactImportedSong(
    songFromJson({ id: 'gdstudio:netease:2', title: 'B', artist: 'C', duration: '3:45' }),
  )
  assert.equal(compactStrDur['duration'], '3:45')

  const res = await library.importPlaylist({
    name: '导入测试单',
    description: '导入自 QQ 音乐',
    songs: [s1, s1, s2],
    importSource: { platform: 'qq', externalId: '7570659434' },
  })

  assert.equal(res.created, true)
  assert.equal(res.addedCount, 2)
  assert.equal(res.skippedCount, 1)
  assert.equal(getRemotePutCount(), 1)
  assert.equal(getResolverCalls(), 0)
  assert.equal(library.userPlaylists.length, 1)
  assert.equal(library.userPlaylists[0]['songCount'], 2)
  assert.equal(library.userPlaylists[0]['isCollected'], false)
  assert.equal(library.userPlaylists[0]['coverUrl'], 'https://p1.music.126.net/a.jpg')
})

test('LibraryService.importPlaylist：新建远端失败时干净回滚', async () => {
  const { library } = makeService({ failRemote: true })
  const s1 = songFromJson({ id: 'gdstudio:netease:1', title: 'A', artist: 'B' })

  await assert.rejects(() => library.importPlaylist({ name: '会失败', songs: [s1] }))
  assert.equal(library.userPlaylists.length, 0)
})

test('LibraryService.importPlaylist：追加模式去重回填封面，失败回滚，拒绝收藏歌单', async () => {
  const { library, getRemotePutCount, getResolverCalls } = makeService({
    initialPlaylists: [
      {
        id: 'mine-1',
        name: '我的歌单',
        title: '我的歌单',
        subtitle: '',
        songs: [{ id: 'gdstudio:netease:1', title: '旧歌', artist: 'A' }],
        isCollected: false,
      },
      {
        id: 'col-1',
        name: '收藏歌单',
        songs: [],
        isCollected: true,
      },
    ],
  })

  const res = await library.importPlaylist({
    targetPlaylistId: 'mine-1',
    songs: [
      songFromJson({ id: 'gdstudio:netease:1', title: '旧歌', artist: 'A' }),
      songFromJson({
        id: 'meting:tencent:abc',
        title: '新歌',
        artist: 'B',
        coverUrl: 'https://y.gtimg.cn/new.jpg',
      }),
    ],
  })

  assert.equal(res.created, false)
  assert.equal(res.addedCount, 1)
  assert.equal(res.skippedCount, 1)
  assert.equal(getRemotePutCount(), 1)
  assert.equal(getResolverCalls(), 0)
  assert.equal((library.userPlaylists[0]['songs'] as unknown[]).length, 2)
  assert.equal(library.userPlaylists[0]['coverUrl'], 'https://y.gtimg.cn/new.jpg')

  await assert.rejects(() =>
    library.importPlaylist({
      targetPlaylistId: 'col-1',
      songs: [songFromJson({ id: 'meting:tencent:xyz', title: 'X', artist: 'Y' })],
    }),
  )
})

test('resolveExternalPlaylist：酷狗 special 翻页从 page=1 补齐不漏歌，且 timelen<10000ms 不误乘 1000', async () => {
  const mobileCdnPages: string[] = []
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    if (url.includes('m.kugou.com/plist/list/125032')) {
      return jsonResponse({
        info: { list: { specialname: '经典合集', nickname: '官号', imgurl: 'http://imge.kugou.com/{size}/a.jpg' } },
        list: {
          list: {
            total: 4,
            info: [
              { hash: 'H1', filename: '歌手1 - 歌1', timelen: 8000 },
              { hash: 'H2', filename: '歌手2 - 歌2', duration: 200 },
            ],
          },
        },
      })
    }
    if (url.includes('mobilecdn.kugou.com/api/v3/special/song')) {
      const parsed = new URL(url)
      mobileCdnPages.push(parsed.searchParams.get('page') ?? '')
      return jsonResponse({
        errcode: 0,
        data: {
          total: 4,
          info: [
            { hash: 'H1', filename: '歌手1 - 歌1', timelen: 8000 },
            { hash: 'H2', filename: '歌手2 - 歌2', duration: 200 },
            { hash: 'H3', filename: '歌手3 - 歌3', duration: 180 },
            { hash: 'H4', filename: '歌手4 - 歌4', duration: 210 },
          ],
        },
      })
    }
    throw new Error(`unexpected url: ${url}`)
  }) as unknown as typeof fetch

  const preview = await resolveExternalPlaylist(
    'https://www.kugou.com/yy/special/single/125032.html',
    { fetchFn: fakeFetch },
  )

  assert.deepEqual(mobileCdnPages, ['1'])
  assert.equal(preview.songs.length, 4)
  assert.deepEqual(
    preview.songs.map((s) => s.id),
    ['meting:kugou:H1', 'meting:kugou:H2', 'meting:kugou:H3', 'meting:kugou:H4'],
  )
  assert.equal(preview.songs[0].extra['duration'], 8000)
  assert.equal(preview.songs[1].extra['duration'], 200000)
})

test('resolveExternalPlaylist：酷狗分页持续返回重复页且无 total 时自动终止不死循环', async () => {
  let requestCount = 0
  const repeatedPage = Array.from({ length: 100 }, (_, i) => ({
    hash: `DUP_${i}`,
    filename: `歌手 - 曲目${i}`,
    duration: 180,
  }))
  const fakeFetch = (async (input: string | URL) => {
    const url = String(input)
    if (url.includes('pubsongs.kugou.com/v2/get_other_list_file')) {
      requestCount += 1
      return jsonResponse({
        status: 1,
        data: {
          name: '重复分页歌单',
          count: 0,
          info: repeatedPage,
        },
      })
    }
    throw new Error(`unexpected url: ${url}`)
  }) as unknown as typeof fetch

  const preview = await resolveExternalPlaylist('gcid_3zrepeatguard01', {
    fetchFn: fakeFetch,
    maxSongs: 300,
  })

  // 第 1 页收录 100 首，第 2 页全重复（addedThisPage=0）立刻终止，绝不会无限请求
  assert.equal(requestCount, 2)
  assert.equal(preview.songs.length, 100)
})
