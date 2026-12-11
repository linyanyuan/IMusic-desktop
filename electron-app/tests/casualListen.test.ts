import test from 'node:test'
import assert from 'node:assert/strict'
import { BROWSE_CATEGORIES } from '../src/state/genres'
import { PlayMode } from '../src/services/models'
import {
  CASUAL_CHANNELS,
  casualSongKeys,
  describeChannelSubtitle,
  extractFavoriteTasteSeeds,
  getCasualChannel,
  mixCasualBatch,
  pickInstantSeedSongs,
  resolveChannelCategories,
  shuffleWithRandom,
  spreadByArtist,
  timeOfDayCategories,
} from '../src/state/casualListenMixer'
import {
  CASUAL_BATCH_SIZE,
  CASUAL_MAX_CONSECUTIVE_SKIP,
  CASUAL_REFILL_THRESHOLD,
  CasualListenController,
  type CasualListenMusicPort,
  type CasualListenPlayerPort,
} from '../src/state/casualListen'
import type { RawSong } from '../src/state/songUtils'

function makeSong(id: string, title = `Song ${id}`, artist = `Artist ${id}`): RawSong {
  return {
    id,
    title,
    artist,
    source: 'GDStudio',
    duration: '3:30',
    resultType: 'song',
  }
}

function makeSeededRandom(seed = 42): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function createMockPlayer() {
  const queue: RawSong[] = []
  const playCalls: Array<{
    song: RawSong
    queue?: RawSong[]
    options?: { queueTag?: 'default' | 'casual' }
  }> = []
  const enqueueCalls: RawSong[][] = []
  const playModes: PlayMode[] = []

  const port: CasualListenPlayerPort = {
    get queue() {
      return queue
    },
    currentIndex: 0,
    playSong(song, nextQueue, options) {
      playCalls.push({ song, queue: nextQueue, options })
      queue.length = 0
      if (nextQueue != null) queue.push(...nextQueue)
      else queue.push(song)
      port.currentIndex = 0
    },
    enqueueBatch(songs) {
      enqueueCalls.push([...songs])
      queue.push(...songs)
    },
    setPlayMode(mode) {
      playModes.push(mode)
    },
  }

  return { port, queue, playCalls, enqueueCalls, playModes }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test('所有 CASUAL_CHANNELS 与 timeOfDayCategories 分类名均真实存在于 BROWSE_CATEGORIES.neteaseCat', () => {
  const validCats = new Set(BROWSE_CATEGORIES.map((c) => c.neteaseCat))
  assert.equal(CASUAL_CHANNELS.length, 7)

  for (const channel of CASUAL_CHANNELS) {
    for (const cat of channel.categories) {
      assert.ok(
        validCats.has(cat),
        `频道 ${channel.id} 的分类 "${cat}" 不存在于 BROWSE_CATEGORIES.neteaseCat`,
      )
    }
  }

  for (const hour of [2, 8, 14, 20, 23]) {
    const ts = new Date(2026, 9, 16, hour, 0, 0).getTime()
    const cats = timeOfDayCategories(ts)
    assert.ok(cats.length > 0)
    for (const cat of cats) {
      assert.ok(
        validCats.has(cat),
        `时段 ${hour}h 的分类 "${cat}" 不存在于 BROWSE_CATEGORIES.neteaseCat`,
      )
    }
  }
})

test('resolveChannelCategories 与 describeChannelSubtitle 严格遵循用户口味与回退语义', () => {
  const morningTs = new Date(2026, 9, 16, 9, 0, 0).getTime()
  const nightTs = new Date(2026, 9, 16, 23, 30, 0).getTime()

  // taste 频道有口味时严格返回用户口味对应的网易云分类（含 focus -> 轻音乐、过滤未知 key）
  assert.deepEqual(
    resolveChannelCategories('taste', ['rock', 'focus', 'unknown-key'], morningTs),
    ['摇滚', '轻音乐'],
  )
  // 无口味时回退到时段分类
  assert.deepEqual(resolveChannelCategories('taste', [], morningTs), ['流行', '华语', '民谣'])
  assert.deepEqual(resolveChannelCategories('taste', [], nightTs), ['夜晚', '安静', '轻音乐'])

  // favorites 同理复用口味作补充发现池
  assert.deepEqual(resolveChannelCategories('favorites', ['jazz'], nightTs), ['爵士'])
  assert.deepEqual(resolveChannelCategories('favorites', [], nightTs), ['夜晚', '安静', '轻音乐'])

  // 场景频道固定返回预设分类，不受口味影响
  assert.deepEqual(resolveChannelCategories('focus', ['rap', 'rock'], morningTs), [
    '轻音乐',
    '学习',
    '钢琴',
  ])

  assert.equal(
    describeChannelSubtitle('taste', ['rock', 'jazz'], morningTs),
    '按你的 摇滚 · 爵士 口味推送 · 无限续播',
  )
  assert.ok(describeChannelSubtitle('taste', [], morningTs).includes('选个口味更懂你'))
  assert.equal(
    describeChannelSubtitle('night', ['rock'], nightTs),
    getCasualChannel('night').description,
  )
})

test('shuffleWithRandom 对 NaN/越界随机数安全，spreadByArtist 隔开近期重复歌手', () => {
  const items = [1, 2, 3, 4, 5]
  assert.equal(shuffleWithRandom(items, () => Number.NaN).length, 5)
  assert.equal(shuffleWithRandom(items, () => 999).length, 5)
  assert.equal(shuffleWithRandom(items, () => -5).length, 5)

  const input = [
    makeSong('1', 'T1', '周杰伦 / 费玉清'),
    makeSong('2', 'T2', '周杰伦'),
    makeSong('3', 'T3', '周杰伦、温岚'),
    makeSong('4', 'T4', '林俊杰'),
    makeSong('5', 'T5', '陈奕迅'),
    makeSong('6', 'T6', '邓紫棋'),
  ]
  const spread = spreadByArtist(input, 2)
  assert.equal(spread.length, 6)
  // 前 4 首里周杰伦不能相邻
  for (let i = 1; i < spread.length; i++) {
    const prev = String(spread[i - 1]['artist']).split(/[/、,]/)[0].trim()
    const curr = String(spread[i]['artist']).split(/[/、,]/)[0].trim()
    assert.notEqual(prev, curr, `索引 ${i - 1} 与 ${i} 出现相邻同歌手 ${curr}`)
  }
})

test('mixCasualBatch taste 频道 100% 纯口味歌（不混入红心），去重/排除/过滤不可播', () => {
  const primary = Array.from({ length: 24 }, (_, i) =>
    makeSong(`p${i}`, `Taste ${i}`, `TasteArtist ${i}`),
  )
  // 混入不可播项与重复项（按 id 和 title|artist 去重）
  primary.push(
    makeSong('', 'Empty Id', 'Nobody'),
    makeSong('bilibili:', 'Empty Payload', 'Nobody'),
    { ...makeSong('pl1', 'Some Playlist', 'Creator'), resultType: 'playlist' },
    makeSong('p0', 'Taste 0 Dup ID', 'TasteArtist 0'),
    makeSong('p_dup_ta', 'taste 1', 'tasteartist 1'),
  )
  const liked = Array.from({ length: 12 }, (_, i) =>
    makeSong(`l${i}`, `Liked ${i}`, `LikedArtist ${i}`),
  )

  const batch = mixCasualBatch({
    channelId: 'taste',
    primarySongs: primary,
    likedSongs: liked,
    excludeSongs: [makeSong('p2', 'Taste 2', 'TasteArtist 2')],
    excludeKeys: ['id:l0', 'ta:taste 3|tasteartist 3'],
    limit: 18,
    random: makeSeededRandom(7),
  })

  assert.equal(batch.length, 18)
  const ids = batch.map((s) => String(s['id']))
  assert.equal(new Set(ids).size, 18)
  assert.ok(!ids.includes(''))
  assert.ok(!ids.includes('bilibili:'))
  assert.ok(!ids.includes('pl1'))
  assert.ok(!ids.includes('p2'))
  assert.ok(!ids.includes('p3'))
  assert.ok(!ids.includes('l0'))
  assert.ok(!ids.includes('p_dup_ta'))

  const likedCount = ids.filter((id) => id.startsWith('l')).length
  const primaryCount = ids.filter((id) => id.startsWith('p')).length
  assert.equal(likedCount, 0, '私人漫游不得混入红心熟歌')
  assert.equal(primaryCount, 18)

  // primary 不足时也绝不拿红心歌曲冒充口味推荐
  const shortPrimary = mixCasualBatch({
    channelId: 'taste',
    primarySongs: primary.slice(0, 3),
    likedSongs: liked,
    limit: 10,
    random: makeSeededRandom(11),
  })
  assert.equal(shortPrimary.length, 3)
  assert.ok(shortPrimary.every((s) => String(s['id']).startsWith('p')))
})

test('mixCasualBatch favorites 按 55% 红心 + 45% 红心口味新歌混播；场景频道 100% 走主池', () => {
  const likedShort = Array.from({ length: 5 }, (_, i) =>
    makeSong(`l${i}`, `Liked ${i}`, `LikedArtist ${i}`),
  )
  const discovery = Array.from({ length: 20 }, (_, i) =>
    makeSong(`d${i}`, `Discovery ${i}`, `DiscArtist ${i}`),
  )

  const favBatch = mixCasualBatch({
    channelId: 'favorites',
    primarySongs: discovery,
    likedSongs: likedShort,
    limit: 12,
    random: makeSeededRandom(3),
  })
  assert.equal(favBatch.length, 12)
  assert.equal(favBatch.filter((s) => String(s['id']).startsWith('l')).length, 5)
  assert.equal(favBatch.filter((s) => String(s['id']).startsWith('d')).length, 7)

  const likedMany = Array.from({ length: 20 }, (_, i) =>
    makeSong(`l${i}`, `Liked ${i}`, `LikedArtist ${i}`),
  )
  const favRich = mixCasualBatch({
    channelId: 'favorites',
    primarySongs: discovery,
    likedSongs: likedMany,
    limit: 18,
    random: makeSeededRandom(5),
  })
  const favLikedCount = favRich.filter((s) => String(s['id']).startsWith('l')).length
  const favDiscoveryCount = favRich.filter((s) => String(s['id']).startsWith('d')).length
  assert.equal(favLikedCount, 10, `expected 55% (10/18) liked, got ${favLikedCount}`)
  assert.equal(favDiscoveryCount, 8, `expected 45% (8/18) discovery, got ${favDiscoveryCount}`)

  const sceneBatch = mixCasualBatch({
    channelId: 'focus',
    primarySongs: discovery.slice(0, 6),
    likedSongs: likedMany,
    limit: 12,
    random: makeSeededRandom(9),
  })
  assert.equal(sceneBatch.length, 6)
  assert.ok(sceneBatch.every((s) => String(s['id']).startsWith('d')))
})

test('pickInstantSeedSongs 支持 taste（纯口味）/favorites（纯红心 6 首，少于 3 首返回空），场景频道返回空', () => {
  const cached = Array.from({ length: 16 }, (_, i) =>
    makeSong(`c${i}`, `Cached ${i}`, `Artist ${i}`),
  )
  const liked = Array.from({ length: 8 }, (_, i) =>
    makeSong(`l${i}`, `Liked ${i}`, `LikedArtist ${i}`),
  )
  const recent = cached.slice(0, 5)

  const tasteSeed = pickInstantSeedSongs({
    channelId: 'taste',
    cachedRecommended: cached,
    likedSongs: liked,
    recentHistory: recent,
    random: makeSeededRandom(1),
  })
  assert.equal(tasteSeed.length, 10)
  assert.ok(
    tasteSeed.every((s) => String(s['id']).startsWith('c')),
    '私人漫游秒播种子不得混入红心歌曲',
  )
  for (const r of recent) {
    assert.ok(!tasteSeed.some((s) => s['id'] === r['id']))
  }

  // 排除历史后不足 4 首时自动回退不过滤历史，保障秒播
  const tinyCached = cached.slice(0, 4)
  const fallbackSeed = pickInstantSeedSongs({
    channelId: 'taste',
    cachedRecommended: tinyCached,
    likedSongs: [],
    recentHistory: tinyCached.slice(0, 3),
    random: makeSeededRandom(2),
  })
  assert.equal(fallbackSeed.length, 4)

  const favSeed = pickInstantSeedSongs({
    channelId: 'favorites',
    cachedRecommended: cached,
    likedSongs: liked,
    random: makeSeededRandom(4),
  })
  assert.equal(favSeed.length, 6)
  assert.ok(favSeed.every((s) => String(s['id']).startsWith('l')))

  // 红心少于 3 首时不拿首页缓存冒充红心秒播
  assert.deepEqual(
    pickInstantSeedSongs({
      channelId: 'favorites',
      cachedRecommended: cached,
      likedSongs: liked.slice(0, 2),
      random: makeSeededRandom(4),
    }),
    [],
  )

  for (const scene of ['focus', 'relax', 'night', 'energy', 'nostalgia'] as const) {
    assert.deepEqual(
      pickInstantSeedSongs({
        channelId: scene,
        cachedRecommended: cached,
        likedSongs: liked,
      }),
      [],
    )
  }
})

test('extractFavoriteTasteSeeds 统计红心高频歌手、过滤未知艺人并输出变化签名', () => {
  const liked = [
    makeSong('1', '晴天', '周杰伦'),
    makeSong('2', '七里香', '周杰伦 / 梁心颐'),
    makeSong('3', '富士山下', '陈奕迅'),
    makeSong('4', '无名歌', '未知艺人'),
    makeSong('5', '夜曲', '周杰伦'),
  ]
  const seeds = extractFavoriteTasteSeeds(liked)
  assert.deepEqual(seeds.artists, ['周杰伦', '陈奕迅'])
  assert.equal(seeds.queries[0], '周杰伦')
  assert.equal(seeds.queries[1], '陈奕迅')
  assert.ok(seeds.queries.some((q) => q.includes('晴天')))
  assert.ok(seeds.signature.startsWith('5:1:5:'))

  const seedsMore = extractFavoriteTasteSeeds([...liked, makeSong('6', '江南', '林俊杰')])
  assert.notEqual(seedsMore.signature, seeds.signature)
})

test('CasualListenController: favorites 按红心歌曲口味调 getRelatedSongsByQuery 推荐；无红心时优雅降级提示', async () => {
  const player = createMockPlayer()
  const notices: string[] = []
  const relatedQueries: Array<{ query: string; page?: number }> = []
  const catCalls: string[] = []

  const liked = [
    makeSong('lk1', '晴天', '周杰伦'),
    makeSong('lk2', '夜曲', '周杰伦'),
    makeSong('lk3', '十年', '陈奕迅'),
    makeSong('lk4', '江南', '林俊杰'),
  ]

  const music: CasualListenMusicPort = {
    async getCategorySongs(cat) {
      catCalls.push(cat)
      return Array.from({ length: 6 }, (_, i) =>
        makeSong(`cat_${cat}_${i}`, `Cat ${i}`, `CatArtist ${i}`),
      )
    },
    async getPersonalizedSongs() {
      return []
    },
    async getRecommendedSongs() {
      return []
    },
    async getRelatedSongsByQuery(query, page) {
      relatedQueries.push({ query, page })
      return Array.from({ length: 8 }, (_, i) =>
        makeSong(`rel_${query}_${i}`, `Related ${query} ${i}`, `RelArtist ${query} ${i}`),
      )
    },
  }

  const controller = new CasualListenController({
    music,
    getTasteGenres: () => ['electronic'], // 故意设成完全不同的口味，验证红心熟歌走的是红心口味而非手动电子口味
    getLikedSongs: () => liked,
    getRecentHistory: () => [],
    notify: (msg) => notices.push(msg),
    random: makeSeededRandom(8),
  })

  const ok = await controller.start('favorites', player.port)
  assert.equal(ok, true)
  await flushMicrotasks()

  assert.ok(relatedQueries.length > 0, '红心熟歌应基于红心歌手/曲目调用 getRelatedSongsByQuery')
  assert.ok(
    relatedQueries.some((c) => c.query === '周杰伦'),
    `查询种子应包含高频红心歌手周杰伦，实际：${JSON.stringify(relatedQueries)}`,
  )
  assert.equal(catCalls.length, 0, '有红心且关联推荐成功时不应回落到手动口味分类')
  assert.ok(
    player.queue.some((s) => String(s['id']).startsWith('rel_')),
    '队列中应混入按红心口味推荐的新歌',
  )

  // 空红心兜底：提示友好文案且仍能起播
  const emptyPlayer = createMockPlayer()
  const emptyNotices: string[] = []
  const emptyCtrl = new CasualListenController({
    music,
    getTasteGenres: () => ['pop'],
    getLikedSongs: () => [],
    getRecentHistory: () => [],
    notify: (msg) => emptyNotices.push(msg),
    random: makeSeededRandom(9),
  })
  const emptyOk = await emptyCtrl.start('favorites', emptyPlayer.port)
  assert.equal(emptyOk, true)
  assert.equal(emptyNotices.at(-1), '还没有红心收藏，先为你播放精选推荐')

  // 关联检索返回空时回落到分类池：必须使用独立游标，不能跳掉分类池第 1 页或提前 fresh=true
  const fallbackPlayer = createMockPlayer()
  const fallbackCatCalls: Array<{ cat: string; page?: number; fresh?: boolean }> = []
  const fallbackCtrl = new CasualListenController({
    music: {
      async getCategorySongs(cat, page, opts) {
        fallbackCatCalls.push({ cat, page, fresh: opts?.fresh })
        return Array.from({ length: 8 }, (_, i) =>
          makeSong(`fb_${cat}_${i}`, `FB ${i}`, `FBArtist ${i}`),
        )
      },
      async getPersonalizedSongs() {
        return []
      },
      async getRecommendedSongs() {
        return []
      },
      async getRelatedSongsByQuery() {
        return []
      },
    },
    getTasteGenres: () => ['rock'],
    getLikedSongs: () => liked.slice(0, 2), // <3 首触发直接网络拉取
    getRecentHistory: () => [],
    random: makeSeededRandom(14),
  })
  const fbOk = await fallbackCtrl.start('favorites', fallbackPlayer.port, { silentNotice: true })
  assert.equal(fbOk, true)
  assert.deepEqual(fallbackCatCalls, [{ cat: '摇滚', page: 1, fresh: false }])
})

test('CasualListenController: taste 秒播立即起播并后台拉新追加', async () => {
  const player = createMockPlayer()
  const notices: string[] = []
  const catCalls: Array<{ cat: string; page?: number; fresh?: boolean }> = []

  const music: CasualListenMusicPort = {
    async getCategorySongs(cat, page, opts) {
      catCalls.push({ cat, page, fresh: opts?.fresh })
      return Array.from({ length: 10 }, (_, i) =>
        makeSong(`net_${cat}_${page}_${i}`, `Net ${cat} ${i}`, `NetArtist ${cat} ${i}`),
      )
    },
    async getPersonalizedSongs() {
      return []
    },
    async getRecommendedSongs() {
      return []
    },
  }

  const controller = new CasualListenController({
    music,
    getTasteGenres: () => ['rock', 'jazz'],
    getLikedSongs: () => [makeSong('lk1', 'Fav 1', 'FavA 1'), makeSong('lk2', 'Fav 2', 'FavA 2')],
    getRecentHistory: () => [],
    notify: (msg) => notices.push(msg),
    random: makeSeededRandom(10),
  })

  const seedRecommended = Array.from({ length: 8 }, (_, i) =>
    makeSong(`seed_${i}`, `Seed ${i}`, `SeedArtist ${i}`),
  )

  const ok = await controller.start('taste', player.port, { seedRecommended })
  assert.equal(ok, true)
  assert.deepEqual(player.playModes, [PlayMode.List])
  assert.equal(player.playCalls.length, 1)
  assert.equal(player.playCalls[0].options?.queueTag, 'casual')
  assert.equal(controller.getSnapshot().active, true)
  assert.equal(controller.getSnapshot().starting, false)
  assert.equal(controller.getSnapshot().channelId, 'taste')
  assert.equal(notices.length, 1)

  // 等待后台追加完成
  await flushMicrotasks()
  assert.equal(catCalls.length, 2)
  assert.deepEqual(
    catCalls.map((c) => c.cat),
    ['摇滚', '爵士'],
  )
  assert.equal(catCalls[0].page, 1)
  assert.equal(catCalls[0].fresh, false)
  assert.equal(player.enqueueCalls.length, 1)
  assert.equal(player.enqueueCalls[0].length, CASUAL_BATCH_SIZE)
  assert.equal(controller.getSnapshot().refilling, false)
})

test('CasualListenController: 场景频道实时拉取分类曲目，失败时兜底并处理空态', async () => {
  const player = createMockPlayer()
  const notices: string[] = []
  const requestedCats: string[] = []

  const music: CasualListenMusicPort = {
    async getCategorySongs(cat, page) {
      requestedCats.push(`${cat}@${page}`)
      return Array.from({ length: 8 }, (_, i) =>
        makeSong(`${cat}_${i}`, `${cat} Track ${i}`, `${cat} Artist ${i}`),
      )
    },
    async getPersonalizedSongs() {
      return []
    },
    async getRecommendedSongs() {
      return []
    },
  }

  const controller = new CasualListenController({
    music,
    getTasteGenres: () => ['rap'],
    getLikedSongs: () => [],
    getRecentHistory: () => [],
    notify: (msg) => notices.push(msg),
    random: makeSeededRandom(12),
  })

  const ok = await controller.start('focus', player.port, {
    seedRecommended: [makeSong('ignored1'), makeSong('ignored2'), makeSong('ignored3')],
    silentNotice: true,
  })
  assert.equal(ok, true)
  assert.deepEqual(requestedCats, ['轻音乐@1', '学习@1', '钢琴@1'])
  assert.deepEqual(player.playModes, [PlayMode.List])
  assert.equal(player.playCalls[0].options?.queueTag, 'casual')
  assert.equal(notices.length, 0)

  // 全部空返回时提示错误并返回 false
  const emptyController = new CasualListenController({
    music: {
      async getCategorySongs() {
        return []
      },
      async getPersonalizedSongs() {
        return []
      },
      async getRecommendedSongs() {
        return []
      },
    },
    getTasteGenres: () => [],
    getLikedSongs: () => [],
    getRecentHistory: () => [],
    notify: (msg) => notices.push(msg),
  })
  const emptyOk = await emptyController.start('relax', player.port)
  assert.equal(emptyOk, false)
  assert.equal(emptyController.getSnapshot().active, false)
  assert.equal(emptyController.getSnapshot().starting, false)
  assert.equal(notices.at(-1), '暂无可播放歌曲，请稍后再试')
})

test('CasualListenController: 快速切换频道时 sessionToken 丢弃过期响应', async () => {
  const player = createMockPlayer()
  let resolveFocus!: (songs: RawSong[]) => void
  let resolveNight!: (songs: RawSong[]) => void

  const music: CasualListenMusicPort = {
    getCategorySongs(cat) {
      if (cat === '轻音乐' || cat === '学习' || cat === '钢琴') {
        if (cat === '轻音乐') {
          return new Promise<RawSong[]>((resolve) => {
            resolveFocus = resolve
          })
        }
        return Promise.resolve([])
      }
      if (cat === '夜晚') {
        return new Promise<RawSong[]>((resolve) => {
          resolveNight = resolve
        })
      }
      return Promise.resolve([])
    },
    async getPersonalizedSongs() {
      return []
    },
    async getRecommendedSongs() {
      return []
    },
  }

  const controller = new CasualListenController({
    music,
    getTasteGenres: () => [],
    getLikedSongs: () => [],
    getRecentHistory: () => [],
    random: makeSeededRandom(15),
  })

  const focusPromise = controller.start('focus', player.port)
  const nightPromise = controller.start('night', player.port)

  resolveNight([
    makeSong('night_1', 'Night 1', 'NightA 1'),
    makeSong('night_2', 'Night 2', 'NightA 2'),
    makeSong('night_3', 'Night 3', 'NightA 3'),
  ])
  const nightOk = await nightPromise
  assert.equal(nightOk, true)

  resolveFocus([
    makeSong('focus_1', 'Focus 1', 'FocusA 1'),
    makeSong('focus_2', 'Focus 2', 'FocusA 2'),
  ])
  const focusOk = await focusPromise
  assert.equal(focusOk, false)

  assert.equal(player.playCalls.length, 1)
  assert.ok(String(player.playCalls[0].song['id']).startsWith('night_'))
  assert.equal(controller.getSnapshot().channelId, 'night')
})

test('CasualListenController: refillIfNeeded 阈值判断、游标递进、防并发与枯竭减半重试', async () => {
  const player = createMockPlayer()
  const fetchLog: Array<{ cat: string; page?: number; fresh?: boolean }> = []
  const pendingRefill: { release: (() => void) | null } = { release: null }

  const music: CasualListenMusicPort = {
    async getCategorySongs(cat, page = 1, opts) {
      fetchLog.push({ cat, page, fresh: opts?.fresh })
      if (page === 2 && pendingRefill.release == null) {
        await new Promise<void>((resolve) => {
          pendingRefill.release = resolve
        })
      }
      // 模拟 page 3 开始返回与 page 1 相同的歌曲（触发 playedKeys 枯竭减半）
      const batchIndex = page >= 3 ? 1 : page
      return Array.from({ length: 6 }, (_, i) =>
        makeSong(`${cat}_b${batchIndex}_${i}`, `${cat} B${batchIndex} ${i}`, `Art ${cat} ${i}`),
      )
    },
    async getPersonalizedSongs() {
      return []
    },
    async getRecommendedSongs() {
      return []
    },
  }

  const controller = new CasualListenController({
    music,
    getTasteGenres: () => [],
    getLikedSongs: () => [],
    getRecentHistory: () => [],
    random: makeSeededRandom(21),
  })

  await controller.start('focus', player.port)
  assert.equal(player.queue.length, 18)

  // 剩余 17 > 3，不触发续播
  player.port.currentIndex = 0
  assert.equal(await controller.refillIfNeeded(player.port), 0)

  // 剩余恰好等于阈值 3，触发续播；期间再次调用应被防重入挡住
  player.port.currentIndex = player.queue.length - 1 - CASUAL_REFILL_THRESHOLD
  const refillA = controller.refillIfNeeded(player.port)
  const refillB = controller.refillIfNeeded(player.port)
  assert.equal(await refillB, 0)

  await flushMicrotasks()
  pendingRefill.release?.()
  const added = await refillA
  assert.ok(added > 0)
  // 第 2 次拉取必须 page=2 且 fresh=true
  const page2Calls = fetchLog.filter((c) => c.page === 2)
  assert.equal(page2Calls.length, 3)
  assert.ok(page2Calls.every((c) => c.fresh === true))

  // 清空当前队列只留 1 首并模拟上游重复返回 page 1 曲目：枯竭时应裁剪一半已播键后成功续播
  player.queue.splice(0, player.queue.length - 1)
  player.port.currentIndex = 0
  const recovered = await controller.refillIfNeeded(player.port)
  assert.ok(recovered > 0, 'playedKeys 枯竭后应减半重试并成功续播')
})

test('CasualListenController: syncTasteGenres 重置 taste 游标、错误跳过上限与 exit 清理', async () => {
  const player = createMockPlayer()
  const notices: string[] = []
  let currentTaste = ['pop']
  const calls: Array<{ cat: string; page?: number }> = []

  const music: CasualListenMusicPort = {
    async getCategorySongs(cat, page = 1) {
      calls.push({ cat, page })
      return Array.from({ length: 10 }, (_, i) =>
        makeSong(`${cat}_${page}_${i}`, `${cat} ${page} ${i}`, `Artist ${i}`),
      )
    },
    async getPersonalizedSongs() {
      return []
    },
    async getRecommendedSongs() {
      return []
    },
  }

  const controller = new CasualListenController({
    music,
    getTasteGenres: () => currentTaste,
    getLikedSongs: () => [],
    getRecentHistory: () => [],
    notify: (msg) => notices.push(msg),
    random: makeSeededRandom(33),
  })

  await controller.start('taste', player.port)
  assert.deepEqual(calls, [{ cat: '流行', page: 1 }])

  // 同口味同步不触发快照变化
  const snapBefore = controller.getSnapshot()
  controller.syncTasteGenres(['pop'])
  assert.equal(controller.getSnapshot(), snapBefore)

  // 切换口味后游标重置回 page 1
  currentTaste = ['jazz']
  controller.syncTasteGenres(['jazz'])
  assert.equal(controller.getSnapshot().tasteKey, 'jazz')
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.deepEqual(calls.at(-1), { cat: '爵士', page: 1 })

  // 连续错误跳过上限（最多 3 次返回 true，第 4 次返回 false 并提示）
  for (let i = 1; i <= CASUAL_MAX_CONSECUTIVE_SKIP; i++) {
    assert.equal(controller.handlePlaybackError(), true)
    assert.equal(controller.getSnapshot().consecutiveFailures, i)
  }
  assert.equal(controller.handlePlaybackError(), false)
  assert.equal(notices.at(-1), '连续多首歌曲加载失败，已暂停自动跳过')

  // recordPlayed 重置失败计数并记录已播键
  controller.recordPlayed(makeSong('played_x', 'Played X', 'Artist X'))
  assert.equal(controller.getSnapshot().consecutiveFailures, 0)
  assert.deepEqual(casualSongKeys(makeSong('played_x', 'Played X', 'Artist X')), [
    'id:played_x',
    'ta:played x|artist x',
  ])

  // setPreviewCovers 去重截断 3 张且无变化不换引用
  controller.setPreviewCovers([' https://a ', '', 'https://b', 'https://a', 'https://c', 'https://d'])
  assert.deepEqual(controller.getSnapshot().previewCovers, ['https://a', 'https://b', 'https://c'])
  const snapCovers = controller.getSnapshot()
  controller.setPreviewCovers(['https://a', 'https://b', 'https://c'])
  assert.equal(controller.getSnapshot(), snapCovers)

  // exit 重置状态，之后 handlePlaybackError 返回 false
  controller.exit()
  assert.equal(controller.getSnapshot().active, false)
  assert.equal(controller.getSnapshot().starting, false)
  assert.equal(controller.getSnapshot().refilling, false)
  assert.equal(controller.getSnapshot().consecutiveFailures, 0)
  assert.equal(controller.handlePlaybackError(), false)
})

test('CasualListenController: exit 会使在途 start 请求作废', async () => {
  const player = createMockPlayer()
  const pending: { resolve: ((songs: RawSong[]) => void) | null } = { resolve: null }

  const controller = new CasualListenController({
    music: {
      getCategorySongs(cat) {
        if (cat === '轻音乐') {
          return new Promise<RawSong[]>((resolve) => {
            pending.resolve = resolve
          })
        }
        return Promise.resolve([])
      },
      async getPersonalizedSongs() {
        return []
      },
      async getRecommendedSongs() {
        return []
      },
    },
    getTasteGenres: () => [],
    getLikedSongs: () => [],
    getRecentHistory: () => [],
  })

  const startPromise = controller.start('focus', player.port)
  assert.equal(controller.getSnapshot().starting, true)

  controller.exit()
  assert.equal(controller.getSnapshot().starting, false)
  assert.equal(controller.getSnapshot().active, false)

  pending.resolve?.([makeSong('late_1'), makeSong('late_2'), makeSong('late_3')])
  assert.equal(await startPromise, false)
  assert.equal(player.playCalls.length, 0)
  assert.equal(controller.getSnapshot().active, false)
})

test('CasualListenController: 红心关联检索按种子独立维护页号（后排种子首查 page=1），单种子高页枯竭独立回 1', async () => {
  const player = createMockPlayer()
  const relatedCalls: Array<{ query: string; page?: number }> = []
  // 6 位不同歌手，产出 6 个种子（每轮取 3 个）
  const liked = [
    makeSong('lk1', '晴天', '周杰伦'),
    makeSong('lk2', '十年', '陈奕迅'),
    makeSong('lk3', '江南', '林俊杰'),
    makeSong('lk4', '泡沫', '邓紫棋'),
    makeSong('lk5', '宿敌', '许嵩'),
    makeSong('lk6', '体面', '于文文'),
  ]
  const expectedSeeds = extractFavoriteTasteSeeds(liked).queries
  assert.equal(expectedSeeds.length, 6)

  const controller = new CasualListenController({
    music: {
      async getCategorySongs() {
        return []
      },
      async getPersonalizedSongs() {
        return []
      },
      async getRecommendedSongs() {
        return []
      },
      async getRelatedSongsByQuery(query, page = 1) {
        relatedCalls.push({ query, page })
        // 模拟第 2 个种子在第 2 页枯竭返回空，其余种子正常返回新歌
        if (query === expectedSeeds[1] && page === 2) return []
        return Array.from({ length: 6 }, (_, i) =>
          makeSong(`rel_${query}_p${page}_${i}`, `Rel ${query} P${page} ${i}`, `RelArt ${query} ${i}`),
        )
      },
    },
    getTasteGenres: () => ['pop'],
    getLikedSongs: () => liked,
    getRecentHistory: () => [],
    random: makeSeededRandom(41),
  })

  await controller.start('favorites', player.port, { silentNotice: true })
  await flushMicrotasks()

  // 第 1 批：前 3 个种子全部 page=1
  assert.deepEqual(relatedCalls.slice(0, 3), [
    { query: expectedSeeds[0], page: 1 },
    { query: expectedSeeds[1], page: 1 },
    { query: expectedSeeds[2], page: 1 },
  ])

  // 第 2 批：后 3 个种子首次被查也必须是 page=1（不能被前 3 个拖到 page=2）
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.deepEqual(relatedCalls.slice(3, 6), [
    { query: expectedSeeds[3], page: 1 },
    { query: expectedSeeds[4], page: 1 },
    { query: expectedSeeds[5], page: 1 },
  ])

  // 第 3 批：回到前 3 个种子，均推进到 page=2（其中 expectedSeeds[1] 在 page=2 返回空，应被重置回 1）
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.deepEqual(relatedCalls.slice(6, 9), [
    { query: expectedSeeds[0], page: 2 },
    { query: expectedSeeds[1], page: 2 },
    { query: expectedSeeds[2], page: 2 },
  ])

  // 第 4 批：后 3 个种子推进到 page=2
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.deepEqual(relatedCalls.slice(9, 12), [
    { query: expectedSeeds[3], page: 2 },
    { query: expectedSeeds[4], page: 2 },
    { query: expectedSeeds[5], page: 2 },
  ])

  // 第 5 批：前 3 个种子中 0 和 2 推进到 page=3，而枯竭的 1 重置回 page=1
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.deepEqual(relatedCalls.slice(12, 15), [
    { query: expectedSeeds[0], page: 3 },
    { query: expectedSeeds[1], page: 1 },
    { query: expectedSeeds[2], page: 3 },
  ])
})

test('CasualListenController: 红心关联检索失败会轮换种子而非死循环重试，全轮失败后短暂冷却走分类池', async () => {
  const player = createMockPlayer()
  const relatedCalls: Array<{ query: string; page?: number }> = []
  const catCalls: string[] = []
  const liked = [
    makeSong('f1', '歌1', '歌手一'),
    makeSong('f2', '歌2', '歌手二'),
    makeSong('f3', '歌3', '歌手三'),
    makeSong('f4', '歌4', '歌手四'),
    makeSong('f5', '歌5', '歌手五'),
    makeSong('f6', '歌6', '歌手六'),
  ]
  const seeds = extractFavoriteTasteSeeds(liked).queries
  let failAll = false
  let batchIdx = 0

  const controller = new CasualListenController({
    music: {
      async getCategorySongs(cat, page = 1) {
        catCalls.push(`${cat}@${page}`)
        batchIdx += 1
        return Array.from({ length: 8 }, (_, i) =>
          makeSong(`cat_${batchIdx}_${i}`, `Cat ${batchIdx} ${i}`, `CatArt ${batchIdx} ${i}`),
        )
      },
      async getPersonalizedSongs() {
        return []
      },
      async getRecommendedSongs() {
        return []
      },
      async getRelatedSongsByQuery(query, page = 1) {
        relatedCalls.push({ query, page })
        if (failAll) throw new Error('upstream down')
        // 前 3 个种子全部失败，后 3 个种子正常返回
        if (seeds.slice(0, 3).includes(query)) return []
        return Array.from({ length: 6 }, (_, i) =>
          makeSong(`ok_${query}_${page}_${i}`, `OK ${query} ${i}`, `OKArt ${query} ${i}`),
        )
      },
    },
    getTasteGenres: () => ['rock'],
    getLikedSongs: () => liked,
    getRecentHistory: () => [],
    random: makeSeededRandom(42),
  })

  // 第 1 次（后台追加）：前 3 个种子全部返回空，本轮降级到分类池，但游标必须轮换到后 3 个
  await controller.start('favorites', player.port, { silentNotice: true })
  await flushMicrotasks()
  assert.deepEqual(
    relatedCalls.map((c) => c.query),
    seeds.slice(0, 3),
  )
  assert.equal(catCalls.length, 1)

  // 第 2 次：轮换到后 3 个种子且从 page=1 起查，直接命中不再走分类池
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.deepEqual(
    relatedCalls.slice(3, 6),
    seeds.slice(3, 6).map((query) => ({ query, page: 1 })),
  )
  assert.equal(catCalls.length, 1)

  // 现在所有种子都抛错：连续 2 批（覆盖完整一轮 6 个种子）后进入冷却，跳过关联检索直接走分类池
  failAll = true
  const countBeforeAllFail = relatedCalls.length
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.equal(relatedCalls.length, countBeforeAllFail + 3)

  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.equal(relatedCalls.length, countBeforeAllFail + 6)

  // 冷却期内不应再调用 getRelatedSongsByQuery，直接走分类池
  const catBeforeCooldown = catCalls.length
  player.port.currentIndex = player.queue.length - 1
  await controller.refillIfNeeded(player.port)
  assert.equal(relatedCalls.length, countBeforeAllFail + 6, '冷却期内应跳过关联检索')
  assert.equal(catCalls.length, catBeforeCooldown + 1)
})
