// 关注歌手存储与云端同步测试：覆盖跨源去重、占位名拒绝、访客/账号槽隔离、
// 空墓碑、GET-before-PUT、revision 竞态、sessionVersion 隔离、退避策略与真实 AuthService 接线。

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AUTH_BASE_URL, AuthService, type AuthListener, type AuthState } from '../src/services/auth'
import {
  FOLLOWED_ARTISTS_ACCOUNTS_KEY,
  FollowedArtistsStore,
  MAX_FOLLOWED_ARTISTS,
  emptyFollowedArtistsSnapshot,
  normalizeFollowedArtistName,
  type FollowedArtist,
  type FollowedArtistsSnapshot,
} from '../src/services/followedArtists'
import {
  FollowedArtistsSyncService,
  type FollowedArtistsSyncState,
} from '../src/services/followedArtistsSync'
import { MemoryStorage } from '../src/services/storage'

function createFakeAuth(initial: { userId: number; token: string } | null = null) {
  let state: AuthState = initial === null
    ? { user: null, token: null, isLoading: false }
    : {
        user: {
          id: initial.userId,
          username: `user-${initial.userId}`,
          nickname: `User ${initial.userId}`,
          avatarText: 'U',
          avatarUrl: '',
        },
        token: initial.token,
        isLoading: false,
      }
  let sessionVersion = 1
  const listeners = new Set<AuthListener>()

  return {
    get sessionVersion() {
      return sessionVersion
    },
    getSnapshot: () => ({ ...state }),
    subscribe(listener: AuthListener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setSession(next: { userId: number; token: string } | null, bumpVersion = true) {
      if (bumpVersion) sessionVersion += 1
      state = next === null
        ? { user: null, token: null, isLoading: false }
        : {
            user: {
              id: next.userId,
              username: `user-${next.userId}`,
              nickname: `User ${next.userId}`,
              avatarText: 'U',
              avatarUrl: '',
            },
            token: next.token,
            isLoading: false,
          }
      for (const listener of listeners) listener(state)
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function artist(id: string, name: string, avatarUrl = ''): FollowedArtist {
  return {
    id,
    name,
    avatarUrl,
    followedAt: '2026-12-10T10:00:00.000Z',
  }
}

function snapshotOf(...artists: FollowedArtist[]): FollowedArtistsSnapshot {
  if (artists.length === 0) return emptyFollowedArtistsSnapshot()
  return {
    artists,
    updatedAt: artists[0].followedAt,
  }
}

function waitFor(predicate: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const poll = () => {
      if (predicate()) resolve()
      else if (Date.now() - start > 1_000) reject(new Error('Timed out waiting for sync'))
      else setTimeout(poll, 2)
    }
    poll()
  })
}

test('FollowedArtistsStore caches default fallback storage and reflects external storage mutations', () => {
  let fallbackCalls = 0
  const store = new FollowedArtistsStore(undefined, () => {
    fallbackCalls += 1
    return new MemoryStorage()
  })
  store.follow({ id: 'qq-artist:jay', name: '周杰伦', avatarUrl: 'https://example.com/jay.jpg' })
  assert.equal(store.count(), 1)
  assert.equal(store.isFollowed({ name: '周杰伦' }), true)
  assert.equal(fallbackCalls, 1)

  const shared = new MemoryStorage()
  const store2 = new FollowedArtistsStore(shared)
  assert.equal(store2.count(), 0)
  const externalStore = new FollowedArtistsStore(shared)
  externalStore.follow({ id: 'qq-artist:jj', name: '林俊杰' })
  assert.equal(store2.count(), 1)
  assert.equal(store2.isFollowed({ name: '林俊杰' }), true)
})

async function flushMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

test('本地关注：跨源去重、头像合并、占位名拒绝、置顶与取关空墓碑', () => {
  const storage = new MemoryStorage()
  const store = new FollowedArtistsStore(storage)

  assert.equal(normalizeFollowedArtistName('歌手'), '')
  assert.equal(normalizeFollowedArtistName('未知歌手'), '')
  assert.equal(normalizeFollowedArtistName('未知艺人'), '')
  assert.equal(normalizeFollowedArtistName('Unknown Artist'), '')
  assert.equal(normalizeFollowedArtistName('  Taylor   Swift '), 'taylor swift')
  assert.equal(normalizeFollowedArtistName('ＴＡＹＬＯＲ  swift'), 'taylor swift')

  // 占位名与空 ID 必须被拒绝
  assert.equal(store.follow({ id: 'qq-artist:1', name: '歌手' }), null)
  assert.equal(store.follow({ id: 'netease-artist:2', name: '未知艺人' }), null)
  assert.equal(store.follow({ id: 'meting-artist:kugou:3', name: 'unknown' }), null)
  assert.equal(store.follow({ id: '   ', name: '周杰伦' }), null)

  // 关注周杰伦（QQ 源）与林俊杰（网易云源），后关注的排在前面
  const jay = store.follow({
    id: 'qq-artist:0025NhlN2yWrP4',
    name: '周杰伦',
    avatarUrl: 'https://y.gtimg.cn/jay.jpg',
  })
  const jj = store.follow({
    id: 'netease-artist:3684',
    name: '林俊杰',
    avatarUrl: 'javascript:alert(1)', // 非法协议应被清空
  })
  assert.ok(jay)
  assert.ok(jj)
  assert.equal(jj.avatarUrl, '')
  assert.deepEqual(store.list().map((a) => a.name), ['林俊杰', '周杰伦'])

  // 跨源按归一化歌手名命中（QQ / 网易云 / Meting）
  assert.equal(store.isFollowed({ id: 'meting-artist:kugou:999', name: '周杰伦' }), true)
  assert.equal(store.isFollowed({ id: 'netease-artist:6452', name: '  周杰伦  ' }), true)
  assert.equal(store.isFollowed({ id: 'meting-artist:kugou:999', name: '歌手' }), false)

  // 用 Meting 源再次关注周杰伦（不带头像）：合并去重、保留原有效头像并置顶
  store.follow({ id: 'meting-artist:kugou:999', name: '周杰伦', avatarUrl: '' })
  assert.equal(store.count(), 2)
  assert.equal(store.list()[0].name, '周杰伦')
  assert.equal(store.list()[0].id, 'meting-artist:kugou:999')
  assert.equal(store.list()[0].avatarUrl, 'https://y.gtimg.cn/jay.jpg')

  // 用新有效头像覆盖旧头像
  store.follow({ id: 'netease-artist:6452', name: '周杰伦', avatarUrl: 'https://p1.music.126.net/jay-new.jpg' })
  assert.equal(store.count(), 2)
  assert.equal(store.list()[0].id, 'netease-artist:6452')
  assert.equal(store.list()[0].avatarUrl, 'https://p1.music.126.net/jay-new.jpg')

  // 用 QQ 源 ID + 名称取关周杰伦，跨源彻底移除
  assert.equal(store.unfollow({ id: 'qq-artist:0025NhlN2yWrP4', name: '周杰伦' }), true)
  assert.equal(store.count(), 1)
  assert.equal(store.isFollowed({ name: '周杰伦' }), false)

  // toggle 对最后一个歌手取关后写空墓碑（updatedAt === ''）
  const toggled = store.toggle({ id: 'netease-artist:3684', name: '林俊杰' })
  assert.equal(toggled.followed, false)
  assert.equal(toggled.action, 'unfollowed')
  assert.deepEqual(store.get(), { artists: [], updatedAt: '' })
})

test('达关注上限时拒绝新增并保留原列表，允许更新已有歌手，toggle 返回明确动作', () => {
  const storage = new MemoryStorage()
  storage.setString(FOLLOWED_ARTISTS_ACCOUNTS_KEY, '{broken json')
  const store = new FollowedArtistsStore(storage)
  assert.deepEqual(store.get(), { artists: [], updatedAt: '' })

  for (let i = 0; i < MAX_FOLLOWED_ARTISTS; i += 1) {
    assert.ok(store.follow({ id: `qq-artist:${i}`, name: `歌手-${i}` }))
  }
  assert.equal(store.count(), MAX_FOLLOWED_ARTISTS)

  const before = store.get()
  let emitCount = 0
  const unsub = store.subscribe(() => {
    emitCount += 1
  })
  try {
    // 达上限后新增被拒绝，原列表（含最早关注的 歌手-0）完整保留，不触发写盘通知
    assert.equal(store.follow({ id: 'qq-artist:overflow', name: '超限歌手' }), null)
    assert.equal(store.count(), MAX_FOLLOWED_ARTISTS)
    assert.deepEqual(store.get(), before)
    assert.equal(emitCount, 0)

    // toggle 新增返回 limit_reached；非法输入返回 invalid
    const limitRes = store.toggle({ id: 'qq-artist:overflow', name: '超限歌手' })
    assert.deepEqual(limitRes, { followed: false, artist: null, action: 'limit_reached' })
    const invalidRes = store.toggle({ id: 'qq-artist:placeholder', name: '歌手' })
    assert.deepEqual(invalidRes, { followed: false, artist: null, action: 'invalid' })
    assert.equal(emitCount, 0)

    // 达上限时更新已有歌手（合并头像并置顶）仍正常放行
    const updated = store.follow({
      id: 'netease-artist:0',
      name: '歌手-0',
      avatarUrl: 'https://p1.music.126.net/a0.jpg',
    })
    assert.ok(updated)
    assert.equal(store.count(), MAX_FOLLOWED_ARTISTS)
    assert.equal(store.list()[0].name, '歌手-0')
    assert.equal(store.list()[0].avatarUrl, 'https://p1.music.126.net/a0.jpg')
    assert.equal(emitCount, 1)

    // 取关腾出名额后，toggle 可重新关注并返回 followed
    const unfollowedRes = store.toggle({ id: 'netease-artist:0', name: '歌手-0' })
    assert.deepEqual(unfollowedRes, { followed: false, artist: null, action: 'unfollowed' })
    const followedRes = store.toggle({ id: 'qq-artist:new', name: '新关注歌手' })
    assert.equal(followedRes.followed, true)
    assert.equal(followedRes.action, 'followed')
    assert.equal(followedRes.artist?.name, '新关注歌手')
  } finally {
    unsub()
  }
})

test('首次登录迁移非空游客关注，多账号槽隔离，清空/最后一项取关写空墓碑且 pending=true', () => {
  const storage = new MemoryStorage()
  const store = new FollowedArtistsStore(storage)

  // 访客槽
  store.activateAccount(null)
  store.follow({ id: 'qq-artist:guest', name: '访客歌手' })
  assert.equal(store.getAccountCache(), null)
  assert.deepEqual(store.list().map((a) => a.name), ['访客歌手'])

  // 首次激活账号 10：迁移非空游客关注，pending=true 且保留 revision=0
  store.activateAccount(10)
  assert.deepEqual(store.list().map((a) => a.name), ['访客歌手'])
  assert.equal(store.getAccountCache()?.pending, true)
  assert.equal(store.getAccountCache()?.revision, 0)

  store.follow({ id: 'qq-artist:10', name: '账号十歌手' })
  assert.equal(store.getAccountCache()?.pending, true)
  const revAfterFollow = store.getAccountCache()?.revision ?? 0
  assert.ok(revAfterFollow > 0)

  // clear 写入空墓碑且递增 revision、标记 pending: true
  store.clear()
  const afterClear = store.getAccountCache()
  assert.deepEqual(afterClear?.snapshot, { artists: [], updatedAt: '' })
  assert.equal(afterClear?.pending, true)
  assert.equal(afterClear?.revision, revAfterFollow + 1)

  // 再关注后取关最后一位歌手，同样写空墓碑 + pending: true
  store.follow({ id: 'netease-artist:10', name: '陈奕迅' })
  assert.equal(store.unfollow({ name: '陈奕迅' }), true)
  const afterLastUnfollow = store.getAccountCache()
  assert.deepEqual(afterLastUnfollow?.snapshot, { artists: [], updatedAt: '' })
  assert.equal(afterLastUnfollow?.pending, true)

  // 账号 20 完全隔离（游客关注已迁移给账号 10，不再重复注入账号 20）
  store.activateAccount(20)
  assert.deepEqual(store.list(), [])
  assert.equal(store.getAccountCache()?.pending, false)
  assert.equal(store.getAccountCache()?.revision, 0)

  // 切回访客新增关注，不影响已有账号槽 10/20
  store.activateAccount(null)
  assert.deepEqual(store.list(), [])
  store.follow({ id: 'qq-artist:guest-2', name: '新访客歌手' })
  assert.deepEqual(store.list().map((a) => a.name), ['新访客歌手'])
  store.activateAccount(20)
  assert.deepEqual(store.list(), [])

  // 重建 store 实例后持久化数据保持一致
  const reloaded = new FollowedArtistsStore(storage)
  reloaded.activateAccount(null)
  assert.deepEqual(reloaded.list().map((a) => a.name), ['新访客歌手'])
  reloaded.activateAccount(10)
  assert.equal(reloaded.getAccountCache()?.pending, true)
})

test('acceptRemote 在 revision 不一致时拒绝过期远端覆盖', () => {
  const storage = new MemoryStorage()
  const store = new FollowedArtistsStore(storage)
  store.activateAccount(5)
  const initialRev = store.getAccountCache()!.revision

  store.follow({ id: 'qq-artist:local', name: '本地新增' })
  const nextRev = store.getAccountCache()!.revision
  assert.equal(nextRev, initialRev + 1)

  const acceptedStale = store.acceptRemote(snapshotOf(artist('qq-artist:remote', '旧远端')), initialRev)
  assert.equal(acceptedStale, false)
  assert.deepEqual(store.list().map((a) => a.name), ['本地新增'])
  assert.equal(store.getAccountCache()?.pending, true)

  const acceptedFresh = store.acceptRemote(snapshotOf(artist('qq-artist:remote', '新远端')), nextRev)
  assert.equal(acceptedFresh, true)
  assert.deepEqual(store.list().map((a) => a.name), ['新远端'])
  assert.equal(store.getAccountCache()?.pending, false)
})

test('云端同步：首次登录先 GET 不拿空缓存覆盖云端，访客数据不上传，本地修改触发 PUT 与清空墓碑', async () => {
  const storage = new MemoryStorage()
  const store = new FollowedArtistsStore(storage)
  const auth = createFakeAuth()
  const requests: Array<{ method: string; url: string; authHeader: string | null; body: unknown }> = []
  let remote: FollowedArtistsSnapshot | null = snapshotOf(
    artist('qq-artist:0025NhlN2yWrP4', '周杰伦', 'https://y.gtimg.cn/jay.jpg'),
  )

  const sync = new FollowedArtistsSyncService({
    auth,
    store,
    baseUrl: 'http://api.test/api',
    retryDelayMs: 50,
    fetchImpl: async (input, init) => {
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null
      const headers = new Headers(init?.headers)
      requests.push({
        method,
        url: String(input),
        authHeader: headers.get('authorization'),
        body,
      })
      if (method === 'GET') {
        return jsonResponse({ followedArtists: remote })
      }
      remote = body as FollowedArtistsSnapshot
      return jsonResponse({ followedArtists: remote })
    },
  })

  try {
    assert.equal(sync.getSnapshot().status, 'guest')
    // 访客本地关注不上传
    store.follow({ id: 'qq-artist:guest', name: '访客歌手' })
    await flushMicrotasks()
    assert.equal(requests.length, 0)
    // 清空访客列表后再登录账号 7：空访客不迁移，只发 GET，拉回云端周杰伦，不发 PUT
    store.unfollow({ name: '访客歌手' })

    // 登录账号 7：只发 GET，拉回云端周杰伦，不发 PUT
    auth.setSession({ userId: 7, token: 'tok-7' })
    await sync.retry()
    assert.equal(sync.getSnapshot().status, 'synced')
    assert.deepEqual(requests.map((r) => r.method), ['GET'])
    assert.equal(requests[0].url, 'http://api.test/api/me/followed-artists')
    assert.equal(requests[0].authHeader, 'Bearer tok-7')
    assert.deepEqual(store.list().map((a) => a.name), ['周杰伦'])

    // 新增关注林俊杰 → 触发同步并 PUT 到服务端
    store.follow({ id: 'netease-artist:3684', name: '林俊杰' })
    await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
    assert.deepEqual(remote?.artists.map((a) => a.name), ['林俊杰', '周杰伦'])

    // 全部取关 → 上传空墓碑
    store.unfollow({ name: '林俊杰' })
    store.unfollow({ name: '周杰伦' })
    await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
    assert.deepEqual(remote, { artists: [], updatedAt: '' })
    assert.deepEqual(store.get(), { artists: [], updatedAt: '' })
  } finally {
    sync.dispose()
  }
})

test('云端同步：GET/PUT 飞行中再次修改不丢失最新状态，过期响应不覆盖本地', async () => {
  const storage = new MemoryStorage()
  const store = new FollowedArtistsStore(storage)
  const auth = createFakeAuth()

  let releaseGet!: (response: Response) => void
  let releasePut1!: (response: Response) => void
  let putCalls = 0
  const putBodies: FollowedArtistsSnapshot[] = []

  const sync = new FollowedArtistsSyncService({
    auth,
    store,
    baseUrl: 'http://api.test/api',
    retryDelayMs: 50,
    fetchImpl: async (_input, init) => {
      const method = init?.method ?? 'GET'
      if (method === 'GET') {
        return new Promise<Response>((resolve) => {
          releaseGet = resolve
        })
      }
      putCalls += 1
      const body = JSON.parse(String(init?.body)) as FollowedArtistsSnapshot
      putBodies.push(body)
      if (putCalls === 1) {
        return new Promise<Response>((resolve) => {
          releasePut1 = resolve
        })
      }
      return jsonResponse({ followedArtists: body })
    },
  })

  try {
    auth.setSession({ userId: 21, token: 'tok-21' })
    await waitFor(() => releaseGet !== undefined)

    // GET 飞行中用户本地关注了周杰伦 → GET 返回旧远端不能覆盖本地，且应继续 PUT 周杰伦
    store.follow({ id: 'qq-artist:1', name: '周杰伦' })
    releaseGet(jsonResponse({ followedArtists: snapshotOf(artist('qq-artist:old', '旧云端')) }))
    await waitFor(() => releasePut1 !== undefined)

    // PUT #1 飞行中用户又追加关注了邓紫棋 → PUT #1 返回旧列表后必须继续 PUT #2 上传完整最新列表
    store.follow({ id: 'qq-artist:2', name: '邓紫棋' })
    releasePut1(jsonResponse({ followedArtists: putBodies[0] }))
    await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)

    assert.equal(putBodies.length, 2)
    assert.deepEqual(putBodies[0].artists.map((a) => a.name), ['周杰伦'])
    assert.deepEqual(putBodies[1].artists.map((a) => a.name), ['邓紫棋', '周杰伦'])
    assert.deepEqual(store.list().map((a) => a.name), ['邓紫棋', '周杰伦'])
  } finally {
    sync.dispose()
  }
})

test('云端同步：切换账号或同 token 新会话中止在飞请求并丢弃迟到响应', async () => {
  const storage = new MemoryStorage()
  const store = new FollowedArtistsStore(storage)
  const auth = createFakeAuth()

  let abortedCount = 0
  let releaseOld!: (response: Response) => void
  let calls = 0

  const sync = new FollowedArtistsSyncService({
    auth,
    store,
    baseUrl: 'http://api.test/api',
    retryDelayMs: 50,
    fetchImpl: async (_input, init) => {
      calls += 1
      init?.signal?.addEventListener('abort', () => {
        abortedCount += 1
      })
      if (calls === 1) {
        return new Promise<Response>((resolve) => {
          releaseOld = resolve
        })
      }
      return jsonResponse({
        followedArtists: snapshotOf(artist('qq-artist:eason', '陈奕迅')),
      })
    },
  })

  try {
    auth.setSession({ userId: 1, token: 'same-token' })
    await waitFor(() => releaseOld !== undefined)

    // 同账号同 token 新会话（sessionVersion 递增）：旧在飞请求被 abort，且迟到响应被丢弃
    auth.setSession({ userId: 1, token: 'same-token' }, true)
    await waitFor(() => sync.getSnapshot().status === 'synced')
    assert.equal(abortedCount, 1)

    releaseOld(jsonResponse({
      followedArtists: snapshotOf(artist('qq-artist:stale', '过期旧会话')),
    }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(store.list().map((a) => a.name), ['陈奕迅'])
  } finally {
    sync.dispose()
  }
})

for (const status of [400, 401, 403, 404]) {
  test(`HTTP ${status} 不自动重试，保留手动 retry 入口`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const storage = new MemoryStorage()
    const store = new FollowedArtistsStore(storage)
    const auth = createFakeAuth({ userId: 30, token: 'tok-30' })
    let requests = 0

    const sync = new FollowedArtistsSyncService({
      auth,
      store,
      baseUrl: 'http://api.test/api',
      retryDelayMs: 1_000,
      fetchImpl: async () => {
        requests += 1
        return new Response('', { status })
      },
    })

    try {
      await sync.retry()
      const snapshot = sync.getSnapshot()
      assert.equal(snapshot.status, 'error')
      if (status === 404) assert.match(snapshot.error ?? '', /暂不支持关注歌手同步/)
      if (status === 401) assert.match(snapshot.error ?? '', /登录已失效/)
      t.mock.timers.tick(600_000)
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
      assert.equal(requests, 1, '非临时错误不能自动重试')
      await sync.retry()
      assert.equal(requests, 2, '手动 retry 仍可再次发起请求')
    } finally {
      sync.dispose()
    }
  })
}

for (const payload of ['not json', '{}', '{"followedArtists":{"artists":"bad","updatedAt":""}}']) {
  test(`无效响应协议错误不自动轮询：${payload}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const storage = new MemoryStorage()
    const store = new FollowedArtistsStore(storage)
    const auth = createFakeAuth({ userId: 31, token: 'tok-31' })
    let requests = 0

    const sync = new FollowedArtistsSyncService({
      auth,
      store,
      baseUrl: 'http://api.test/api',
      retryDelayMs: 1_000,
      fetchImpl: async () => {
        requests += 1
        return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })

    try {
      await sync.retry()
      assert.equal(sync.getSnapshot().status, 'error')
      assert.match(sync.getSnapshot().error ?? '', /数据格式异常/)
      t.mock.timers.tick(600_000)
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
      assert.equal(requests, 1)
    } finally {
      sync.dispose()
    }
  })
}

for (const failure of ['network', '408', '429', '500']) {
  test(`临时 ${failure} 错误指数退避自动重试，成功后复位`, async (t) => {
    t.mock.method(Math, 'random', () => 0.5)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const storage = new MemoryStorage()
    const store = new FollowedArtistsStore(storage)
    const auth = createFakeAuth({ userId: 32, token: 'tok-32' })
    let requests = 0
    let online = false

    const sync = new FollowedArtistsSyncService({
      auth,
      store,
      baseUrl: 'http://api.test/api',
      retryDelayMs: 60_000,
      fetchImpl: async () => {
        requests += 1
        if (online) {
          return jsonResponse({
            followedArtists: snapshotOf(artist('qq-artist:ok', '孙燕姿')),
          })
        }
        if (failure === 'network') throw new TypeError('offline')
        return new Response('', { status: Number(failure) })
      },
    })

    try {
      await sync.retry()
      assert.equal(requests, 1)
      assert.equal(sync.getSnapshot().status, 'error')

      // 第一次退避：60_000ms
      t.mock.timers.tick(60_000)
      await sync.retry()
      assert.equal(requests, 2)

      // 第二次退避翻倍为 120_000ms：只过 60_000ms 还不触发
      t.mock.timers.tick(60_000)
      for (let i = 0; i < 20; i += 1) await Promise.resolve()
      assert.equal(requests, 2, '第二次失败后退避延迟应翻倍')

      online = true
      t.mock.timers.tick(60_000)
      await sync.retry()
      assert.equal(requests, 3)
      assert.equal(sync.getSnapshot().status, 'synced')

      // 成功后退避计数复位：再次失败后 60_000ms 内即可自动重试
      online = false
      await sync.retry()
      assert.equal(requests, 4)
      t.mock.timers.tick(60_000)
      await sync.retry()
      assert.equal(requests, 5, '成功后应恢复初始退避时间')
    } finally {
      sync.dispose()
    }
  })
}

test('baseUrl 覆盖：去掉尾随斜杠；非 http(s) 或带凭据的地址回退内置 AUTH_BASE_URL', async () => {
  const urls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input))
    return jsonResponse({ followedArtists: null })
  }) as typeof fetch
  const auth = createFakeAuth()
  const cases: Array<{ baseUrl?: string; expected: string }> = [
    { baseUrl: 'https://api.example.test/api/', expected: 'https://api.example.test/api/me/followed-artists' },
    { baseUrl: 'https://api.example.test/api///', expected: 'https://api.example.test/api/me/followed-artists' },
    { baseUrl: 'file:///etc/passwd', expected: `${AUTH_BASE_URL}/me/followed-artists` },
    { baseUrl: 'https://user:pw@api.example.test/api', expected: `${AUTH_BASE_URL}/me/followed-artists` },
    { expected: `${AUTH_BASE_URL}/me/followed-artists` },
  ]
  for (const item of cases) {
    const sync = new FollowedArtistsSyncService({
      auth,
      store: new FollowedArtistsStore(new MemoryStorage()),
      fetchImpl,
      retryDelayMs: 60_000,
      ...(item.baseUrl === undefined ? {} : { baseUrl: item.baseUrl }),
    })
    auth.setSession({ userId: 60, token: 'tok-60' })
    await sync.retry()
    assert.equal(urls.at(-1), item.expected)
    sync.dispose()
  }
})

test('桌面接线：真实 AuthService 登录/修改/登出与 dispose 保留本地数据', async () => {
  const calls: Array<{ url: string; method: string; authorization: string }> = []
  const cloud = new Map<string, FollowedArtistsSnapshot | null>([
    ['token-alice', snapshotOf(artist('qq-artist:jay', '周杰伦', 'https://y.gtimg.cn/jay.jpg'))],
  ])
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = new Headers(init?.headers)
    const authorization = headers.get('authorization') ?? ''
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, method, authorization })

    if (url === `${AUTH_BASE_URL}/auth/login`) {
      const payload = JSON.parse(body) as { username: string }
      return jsonResponse({
        token: `token-${payload.username}`,
        user: { id: 101, username: payload.username },
      })
    }
    if (url === `${AUTH_BASE_URL}/me/followed-artists`) {
      const token = authorization.replace(/^Bearer\s+/i, '')
      if (method === 'PUT') {
        const saved = JSON.parse(body) as FollowedArtistsSnapshot
        cloud.set(token, saved)
        return jsonResponse({ followedArtists: saved })
      }
      return jsonResponse({ followedArtists: cloud.get(token) ?? null })
    }
    if (url === `${AUTH_BASE_URL}/auth/logout`) {
      return jsonResponse({})
    }
    return jsonResponse({ error: 'not found' }, 404)
  }) as unknown as typeof fetch

  const states: FollowedArtistsSyncState[] = []
  const auth = new AuthService({ storage: new MemoryStorage(), fetchImpl })
  const store = new FollowedArtistsStore(new MemoryStorage())
  const sync = new FollowedArtistsSyncService({
    auth,
    store,
    fetchImpl,
    retryDelayMs: 60_000,
  })
  const unsub = sync.subscribe((s) => states.push(s))

  try {
    assert.equal(sync.getSnapshot().status, 'guest')
    await auth.login('alice', 'pw')
    await waitFor(() => sync.getSnapshot().status === 'synced')
    assert.deepEqual(store.list().map((a) => a.name), ['周杰伦'])

    const followCalls = calls.filter((c) => c.url.includes('/me/followed-artists'))
    assert.equal(followCalls[0].url, `${AUTH_BASE_URL}/me/followed-artists`)
    assert.equal(followCalls[0].authorization, 'Bearer token-alice')

    store.follow({ id: 'netease-artist:3684', name: '林俊杰' })
    await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
    assert.deepEqual(cloud.get('token-alice')?.artists.map((a) => a.name), ['林俊杰', '周杰伦'])
    assert.ok(states.some((s) => s.status === 'syncing'))
    assert.ok(states.some((s) => s.pending))

    await auth.logout()
    assert.equal(sync.getSnapshot().status, 'guest')
  } finally {
    unsub()
    sync.dispose()
  }

  // dispose 后本地缓存（账号 101）仍完整保留
  store.activateAccount(101)
  assert.deepEqual(store.list().map((a) => a.name), ['林俊杰', '周杰伦'])
})

test('云端同步：非空游客关注在首次登录激活账号时迁移并上传，不静默丢失', async () => {
  const storage = new MemoryStorage()
  const store = new FollowedArtistsStore(storage)
  const auth = createFakeAuth()
  const methods: string[] = []
  const cloud: { remote: FollowedArtistsSnapshot | null } = { remote: null }

  const sync = new FollowedArtistsSyncService({
    auth,
    store,
    baseUrl: 'http://api.test/api',
    retryDelayMs: 50,
    fetchImpl: async (_input, init) => {
      const method = init?.method ?? 'GET'
      methods.push(method)
      if (method === 'GET') {
        return jsonResponse({ followedArtists: cloud.remote })
      }
      cloud.remote = JSON.parse(String(init?.body)) as FollowedArtistsSnapshot
      return jsonResponse({ followedArtists: cloud.remote })
    },
  })

  try {
    store.follow({ id: 'qq-artist:guest-1', name: '游客歌手甲' })
    await flushMicrotasks()
    assert.deepEqual(methods, [])

    auth.setSession({ userId: 88, token: 'tok-88' })
    await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
    assert.deepEqual(methods, ['GET', 'PUT'])
    assert.deepEqual(cloud.remote?.artists.map((a) => a.name), ['游客歌手甲'])
    assert.deepEqual(store.list().map((a) => a.name), ['游客歌手甲'])
  } finally {
    sync.dispose()
  }
})
