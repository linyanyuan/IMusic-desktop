import test from 'node:test'
import assert from 'node:assert/strict'
import { BROWSE_CATEGORIES } from '../src/state/genres'
import { PlayMode } from '../src/services/models'
import {
  CASUAL_CHANNELS,
  casualSongKeys,
  describeChannelSubtitle,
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

test('mixCasualBatch taste 频道优先约 85% 口味歌 + 少量红心熟歌，去重/排除/过滤不可播', () => {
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
  assert.ok(likedCount >= 2 && likedCount <= 3, `expected 2-3 liked anchors, got ${likedCount}`)
  assert.equal(primaryCount + likedCount, 18)

  // primary 不足时用 liked 补足
  const toppedUp = mixCasualBatch({
    channelId: 'taste',
    primarySongs: primary.slice(0, 3),
    likedSongs: liked,
    limit: 10,
    random: makeSeededRandom(11),
  })
  assert.equal(toppedUp.length, 10)
  assert.equal(toppedUp.filter((s) => String(s['id']).startsWith('p')).length, 3)
  assert.equal(toppedUp.filter((s) => String(s['id']).startsWith('l')).length, 7)
})

test('mixCasualBatch favorites 优先红心并由发现池补足；场景频道 100% 走主池', () => {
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
  assert.ok(favLikedCount >= 13 && favLikedCount <= 15, `expected ~80% liked, got ${favLikedCount}`)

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

test('pickInstantSeedSongs 支持 taste/favorites（含历史排除与少于 4 首回退），场景频道返回空', () => {
  const cached = Array.from({ length: 12 }, (_, i) =>
    makeSong(`c${i}`, `Cached ${i}`, `Artist ${i}`),
  )
  const liked = Array.from({ length: 6 }, (_, i) =>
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
  assert.equal(favSeed.length, 12)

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
