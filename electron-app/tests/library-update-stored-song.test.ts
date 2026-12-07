// LibraryService.updateStoredSong 跨音源隔离与安全合并、批量曲库操作、
// songUtils.dedupeSongsById 以及主进程 electron/headers.ts 音源请求头规则单测。

import assert from 'node:assert/strict'
import test from 'node:test'
import { HISTORY_KEY, LibraryService } from '../src/services/library'
import { songFromJson, type Song } from '../src/services/models'
import { dedupeSongsById } from '../src/state/songUtils'
import { applySourceRequestHeaders, SOURCE_URL_PATTERNS } from '../electron/headers'
import type { KeyValueStorage } from '../src/services/storage'

function memoryStorage(): KeyValueStorage & {
  listWrites: number
  readList: (key: string) => string[]
} {
  const strings = new Map<string, string>()
  const lists = new Map<string, string[]>()
  const storage = {
    listWrites: 0,
    getString: (k: string) => strings.get(k) ?? null,
    setString: (k: string, v: string) => void strings.set(k, v),
    remove: (k: string) => {
      strings.delete(k)
      lists.delete(k)
    },
    getStringList: (k: string) => [...(lists.get(k) ?? [])],
    setStringList: (k: string, v: string[]) => {
      storage.listWrites += 1
      lists.set(k, [...v])
    },
    readList: (k: string) => [...(lists.get(k) ?? [])],
  }
  return storage
}

function makeSong(id: string, patch: Record<string, unknown> = {}): Song {
  return songFromJson({
    id,
    title: `Title ${id}`,
    artist: 'Tester',
    source: 'netease',
    coverUrl: `https://example.com/${id}.jpg`,
    ...patch,
  })
}

function createLibrary(opts?: {
  liked?: Record<string, unknown>[]
  history?: Record<string, unknown>[]
  playlists?: Record<string, unknown>[]
  failRemote?: boolean
  failRemoteAt?: number
  playbackResolver?: (song: Song) => Promise<Record<string, unknown>>
}) {
  const storage = memoryStorage()
  if (opts?.history != null && opts.history.length > 0) {
    storage.setStringList(
      HISTORY_KEY,
      opts.history.map((item) => JSON.stringify(item)),
    )
    storage.listWrites = 0
  }

  let remotePutCount = 0
  const fetchImpl = (async () => {
    remotePutCount += 1
    if (opts?.failRemote || (opts?.failRemoteAt != null && remotePutCount === opts.failRemoteAt)) {
      return new Response('server error', { status: 500 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as unknown as typeof fetch

  const library = new LibraryService({
    storage,
    tokenProvider: () => 'tok-1',
    fetchImpl,
    playbackResolver: opts?.playbackResolver,
  })
  library.setLibraryFromLogin({
    likedSongs: opts?.liked ?? [],
    userPlaylists: opts?.playlists ?? [],
    themeMode: 'light',
  })
  return { library, storage, getRemotePutCount: () => remotePutCount }
}

// ---------------------------------------------------------------------------
// updateStoredSong：同 id 跨音源隔离、旧 id-only 兼容、空串保护
// ---------------------------------------------------------------------------

test('updateStoredSong：带非空 source 时按 id + source（忽略大小写和首尾空格）精准匹配，不误改同 id 其它音源', async () => {
  const { library, storage } = createLibrary({
    liked: [
      {
        id: 'shared-1',
        title: '晴天（QQ）',
        artist: '周杰伦',
        source: 'qqmusic',
        coverUrl: 'https://y.gtimg.cn/qq.jpg',
      },
      {
        id: 'shared-1',
        title: '晴天（酷狗）',
        artist: '周杰伦',
        source: 'kugou',
        coverUrl: 'https://imgessl.kugou.com/kg.jpg',
      },
    ],
    history: [
      {
        id: 'shared-1',
        title: '晴天（QQ）',
        artist: '周杰伦',
        source: 'qqmusic',
        coverUrl: 'https://y.gtimg.cn/qq.jpg',
      },
      {
        id: 'shared-1',
        title: '晴天（酷狗）',
        artist: '周杰伦',
        source: 'kugou',
        coverUrl: 'https://imgessl.kugou.com/kg.jpg',
      },
    ],
  })

  await library.updateStoredSong({
    id: 'shared-1',
    source: '  QQMusic ',
    lyrics: '[00:01.00]故事的小黄花',
    coverUrl: 'https://y.gtimg.cn/qq-hd.jpg',
  })

  assert.equal(library.likedSongs[0].extra['lyrics'], '[00:01.00]故事的小黄花')
  assert.equal(library.likedSongs[0].coverUrl, 'https://y.gtimg.cn/qq-hd.jpg')
  assert.equal(library.likedSongs[0].source, 'qqmusic', '已存 source 大小写不被补丁改乱')

  assert.equal(library.likedSongs[1].extra['lyrics'], undefined, '同 id 酷狗条目不得被 QQ 补丁污染')
  assert.equal(library.likedSongs[1].coverUrl, 'https://imgessl.kugou.com/kg.jpg')

  assert.equal(library.playHistory[0].extra['lyrics'], '[00:01.00]故事的小黄花')
  assert.equal(library.playHistory[1].extra['lyrics'], undefined)
  assert.equal(storage.listWrites, 1, '历史有更新时应持久化到存储')
})

test('updateStoredSong：未传 source 或空 source 时保持旧 id-only 兼容，且不清空已有 source', async () => {
  const { library } = createLibrary({
    liked: [
      { id: 'legacy-1', title: '稻香', artist: '周杰伦', source: 'netease' },
      { id: 'legacy-1', title: '稻香', artist: '周杰伦', source: 'qqmusic' },
    ],
  })

  await library.updateStoredSong({
    id: 'legacy-1',
    source: '   ',
    lyrics: '[00:05.00]对这个世界如果你有太多的抱怨',
  })

  assert.equal(library.likedSongs[0].extra['lyrics'], '[00:05.00]对这个世界如果你有太多的抱怨')
  assert.equal(library.likedSongs[1].extra['lyrics'], '[00:05.00]对这个世界如果你有太多的抱怨')
  assert.equal(library.likedSongs[0].source, 'netease')
  assert.equal(library.likedSongs[1].source, 'qqmusic')
})

test('updateStoredSong：空串/空白/null 不覆盖已有的有效封面、标题和歌手', async () => {
  const { library } = createLibrary({
    liked: [
      {
        id: 'protect-1',
        title: '夜曲',
        artist: '周杰伦',
        source: 'qqmusic',
        coverUrl: 'https://y.gtimg.cn/orig.jpg',
      },
    ],
  })

  await library.updateStoredSong({
    id: 'protect-1',
    source: 'qqmusic',
    title: '   ',
    artist: '',
    coverUrl: '',
    lyrics: '[00:00.00]一群嗜血的蚂蚁',
  })

  const updated = library.likedSongs[0]
  assert.equal(updated.title, '夜曲', '空标题不得覆盖已有有效标题')
  assert.equal(updated.artist, '周杰伦', '空歌手不得覆盖已有有效歌手')
  assert.equal(updated.coverUrl, 'https://y.gtimg.cn/orig.jpg', '空封面不得覆盖已有有效封面')
  assert.equal(updated.extra['lyrics'], '[00:00.00]一群嗜血的蚂蚁')

  // 原来没封面的条目仍可被有效封面回填
  const { library: libNoCover } = createLibrary({
    liked: [{ id: 'fill-1', title: '七里香', artist: '周杰伦', source: 'qqmusic', coverUrl: '' }],
  })
  await libNoCover.updateStoredSong({
    id: 'fill-1',
    source: 'qqmusic',
    coverUrl: 'https://y.gtimg.cn/filled.jpg',
  })
  assert.equal(libNoCover.likedSongs[0].coverUrl, 'https://y.gtimg.cn/filled.jpg')
})

test('updateStoredSong：空 id 或无匹配条目时为 no-op，不触发无意义历史写入', async () => {
  const { library, storage } = createLibrary({
    history: [{ id: 'h1', title: 'A', artist: 'B', source: 'netease' }],
  })
  await library.updateStoredSong({ id: '   ', lyrics: 'x' })
  await library.updateStoredSong({ id: 'h1', source: 'kugou', lyrics: 'x' })
  assert.equal(storage.listWrites, 0)
  assert.equal(library.playHistory[0].extra['lyrics'], undefined)
})

// ---------------------------------------------------------------------------
// 批量曲库方法：addSongsToLiked / removeSongsFromLiked / addSongsToPlaylist
// ---------------------------------------------------------------------------

test('addSongsToLiked 与 removeSongsFromLiked：单次同步、自动去重与失败回滚', async () => {
  const { library, getRemotePutCount } = createLibrary({
    liked: [{ id: 's1', title: 'Title s1', artist: 'Tester', source: 'netease' }],
  })

  const added = await library.addSongsToLiked([
    makeSong('s1'),
    makeSong('s2'),
    makeSong('s2'),
    makeSong('s3'),
  ])
  assert.equal(added, 2)
  assert.equal(getRemotePutCount(), 1)
  assert.deepEqual(
    library.likedSongs.map((s) => s.id),
    ['s1', 's2', 's3'],
  )

  const removed = await library.removeSongsFromLiked(new Set([' s1 ', 's3', 'missing']))
  assert.equal(removed, 2)
  assert.equal(getRemotePutCount(), 2)
  assert.deepEqual(
    library.likedSongs.map((s) => s.id),
    ['s2'],
  )

  const { library: failing } = createLibrary({
    failRemote: true,
    liked: [{ id: 's1', title: 'Title s1', artist: 'Tester', source: 'netease' }],
  })
  await assert.rejects(() => failing.addSongsToLiked([makeSong('s2')]))
  assert.deepEqual(
    failing.likedSongs.map((s) => s.id),
    ['s1'],
  )
  await assert.rejects(() => failing.removeSongsFromLiked(new Set(['s1'])))
  assert.deepEqual(
    failing.likedSongs.map((s) => s.id),
    ['s1'],
  )
})

test('addSongsToPlaylist：单次远端同步、去重回填封面、只读收藏歌单忽略与失败回滚', async () => {
  const { library, getRemotePutCount } = createLibrary({
    playlists: [
      {
        id: 'pl-1',
        name: '自建',
        title: '自建',
        songs: [{ id: 's1', title: 'Title s1', artist: 'Tester', source: 'netease' }],
        isCollected: false,
      },
      { id: 'pl-c', name: '收藏', title: '收藏', songs: [], isCollected: true },
    ],
  })

  const added = await library.addSongsToPlaylist('pl-1', [
    makeSong('s1'),
    makeSong('s2'),
    makeSong('s2'),
    makeSong('s3'),
  ])
  assert.equal(added, 2)
  assert.equal(getRemotePutCount(), 1)
  assert.equal((library.userPlaylists[0]['songs'] as unknown[]).length, 3)
  assert.equal(library.userPlaylists[0]['songCount'], 3)
  assert.equal(library.userPlaylists[0]['coverUrl'], 'https://example.com/s2.jpg')

  assert.equal(await library.addSongsToPlaylist('pl-c', [makeSong('s1')]), 0)
  assert.equal(getRemotePutCount(), 1)

  const { library: failPut } = createLibrary({
    failRemote: true,
    playlists: [{ id: 'pl-1', name: '自建', coverUrl: '', songs: [], isCollected: false }],
  })
  await assert.rejects(() => failPut.addSongsToPlaylist('pl-1', [makeSong('s2')]))
  assert.deepEqual(failPut.userPlaylists[0]['songs'], [])
  assert.equal(failPut.userPlaylists[0]['coverUrl'], '')
})

// ---------------------------------------------------------------------------
// songUtils.dedupeSongsById
// ---------------------------------------------------------------------------

test('dedupeSongsById：按规范化 song.id 去重、丢弃空 id 并保持首次出现顺序', () => {
  const a1 = makeSong(' chksz:qq:mid1 ', { title: 'First' })
  const a2 = makeSong('chksz:qq:mid1', { title: 'Duplicate' })
  const empty = makeSong('   ', { title: 'Empty' })
  const b = makeSong('chksz:kugou:kg1', { title: 'Second' })
  const input = [empty, a1, b, a2]

  const result = dedupeSongsById(input)
  assert.equal(result.length, 2)
  assert.equal(result[0], a1, '保留首次出现的原对象')
  assert.equal(result[1], b)
  assert.equal(input.length, 4, '不修改原数组')
})

// ---------------------------------------------------------------------------
// electron/headers.ts：B站 / 网易云 / QQ音乐 / 酷狗 请求头规则
// ---------------------------------------------------------------------------

test('applySourceRequestHeaders：保留 B 站与网易云规则，补齐 QQ 音乐 Referer 与酷狗 Cookie 剥离', () => {
  assert.ok(SOURCE_URL_PATTERNS.includes('https://*.qq.com/*'))
  assert.ok(SOURCE_URL_PATTERNS.includes('https://*.y.qq.com/*'))
  assert.ok(SOURCE_URL_PATTERNS.includes('https://*.qqmusic.qq.com/*'))
  assert.ok(SOURCE_URL_PATTERNS.includes('https://*.gtimg.cn/*'))
  assert.ok(SOURCE_URL_PATTERNS.includes('https://*.kugou.com/*'))

  const bili = applySourceRequestHeaders('https://upos-sz-mirrorcos.bilivideo.com/a.m4s', {
    Cookie: 'SESSDATA=1',
    Accept: '*/*',
  })
  assert.equal(bili.Cookie, undefined)
  assert.equal(bili.Referer, 'https://www.bilibili.com')
  assert.equal(bili.Accept, '*/*')

  const netease = applySourceRequestHeaders('https://m701.music.126.net/a.mp3', {
    cookie: 'MUSIC_U=1',
  })
  assert.equal(netease.cookie, undefined)
  assert.equal(netease.Referer, 'https://music.163.com')

  const qqAudio = applySourceRequestHeaders('https://ws.stream.qqmusic.qq.com/C400001.m4a', {
    Cookie: 'uin=1',
  })
  assert.equal(qqAudio.Cookie, undefined)
  assert.equal(qqAudio.Referer, 'https://y.qq.com/')

  const qqCover = applySourceRequestHeaders(
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000abc.jpg',
    { Cookie: 'uin=1' },
  )
  assert.equal(qqCover.Cookie, undefined)
  assert.equal(qqCover.Referer, 'https://y.qq.com/')

  const kugou = applySourceRequestHeaders('https://webfs.tx.kugou.com/2026/a.mp3', {
    Cookie: 'kg_mid=1',
    Referer: 'http://localhost:5173/',
  })
  assert.equal(kugou.Cookie, undefined)
  assert.equal(kugou.Referer, undefined)

  // 仿冒域名不得被误注入 QQ Referer
  const fake = applySourceRequestHeaders('https://evilqq.com/a.mp3', { Accept: '*/*' })
  assert.equal(fake.Referer, undefined)
})
