import assert from 'node:assert/strict'
import test from 'node:test'
import { AuthService } from '../src/services/auth'
import { FollowedArtistsStore } from '../src/services/followedArtists'
import { FollowedArtistsSyncService } from '../src/services/followedArtistsSync'
import { ListeningTracker } from '../src/services/listeningTelemetry'
import { songFromJson } from '../src/services/models'
import { MemoryStorage } from '../src/services/storage'
import { TastePreferencesStore } from '../src/services/tastePreferences'
import { TasteSyncService } from '../src/services/tasteSync'

const user = { id: 7, username: 'listener' }
const denied = (status: number) => Response.json({ code: 'SESSION_REVOKED' }, { status })
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

async function signIn(me: () => Response | Promise<Response>) {
  let checks = 0
  const auth = new AuthService({
    storage: new MemoryStorage(),
    fetchImpl: async input => {
      if (String(input).endsWith('/auth/login')) return Response.json({ user, token: 'same' })
      if (String(input).endsWith('/auth/logout')) return new Response(null, { status: 204 })
      checks++
      assert.ok(String(input).endsWith('/me'))
      return me()
    },
  })
  await auth.login(user.username, 'pw')
  return { auth, checks: () => checks }
}

test('口味与关注接口同时拒绝，仅由 /me 复核一次并执行下线', async t => {
  const { auth, checks } = await signIn(() => denied(401))
  const taste = new TasteSyncService({
    auth, preferences: new TastePreferencesStore(new MemoryStorage()), fetchImpl: async () => denied(401),
  })
  const artists = new FollowedArtistsSyncService({
    auth, store: new FollowedArtistsStore(new MemoryStorage()), fetchImpl: async () => denied(403),
  })
  t.after(() => { taste.dispose(); artists.dispose() })
  await settle()
  assert.equal(checks(), 1)
  assert.equal(auth.isLoggedIn, false)
  assert.equal(taste.getSnapshot().status, 'guest')
  assert.equal(artists.getSnapshot().status, 'guest')
})

test('同令牌新会话忽略旧口味请求的 401，主动退出后的响应也不能触发复核', async t => {
  const { auth, checks } = await signIn(() => denied(401))
  const pending: Array<(response: Response) => void> = []
  const sync = new TasteSyncService({
    auth, preferences: new TastePreferencesStore(new MemoryStorage()),
    fetchImpl: () => new Promise(resolve => pending.push(resolve)),
  })
  t.after(() => sync.dispose())
  await settle()
  await auth.login(user.username, 'pw')
  await settle()
  pending[0](denied(401))
  await settle()
  assert.equal(auth.isLoggedIn, true)
  await auth.logout()
  pending[1](denied(403))
  await settle()
  assert.equal(checks(), 0)
})

for (const status of [401, 403]) {
  test(`埋点 HTTP ${status} 只触发一次账号复核，/me 有效时不误踢、不丢上报队列`, async t => {
    const { auth, checks } = await signIn(() => Response.json({ user }))
    let clock = Date.now()
    let posts = 0
    const tracker = new ListeningTracker({
      auth, storage: new MemoryStorage(), now: () => clock, flushIntervalMs: 0,
      baseUrl: 'https://telemetry.example.test/api',
      fetchImpl: async () => {
        posts++
        // 同时覆盖整批拒绝和 400 拆分逐条重试时的拒绝。
        return denied(status === 403 && posts === 1 ? 400 : status)
      },
    })
    t.after(() => tracker.dispose())
    for (const id of ['1', '2']) {
      tracker.onTrackStart(songFromJson({ id, title: id, artist: 'test' }), 180)
      tracker.onPlaybackStateChange(true)
      clock += 12_000
      tracker.onTrackStop()
    }
    await tracker.flush()
    await settle()
    await tracker.flush()
    assert.equal(posts, status === 403 ? 2 : 1)
    assert.equal(checks(), 1)
    assert.equal(auth.isLoggedIn, true)
    assert.equal(tracker.getQueuedEvents().length, 2)
  })
}

function queuedTracker(auth: AuthService, post: () => Promise<Response>) {
  let clock = Date.now()
  const tracker = new ListeningTracker({
    auth, storage: new MemoryStorage(), now: () => clock, flushIntervalMs: 0,
    retryDelayMs: 100, fetchImpl: post,
  })
  tracker.onTrackStart(songFromJson({ id: 'recover', title: 'recover', artist: 'test' }), 180)
  tracker.onPlaybackStateChange(true)
  clock += 12_000
  tracker.onTrackStop()
  return tracker
}

for (const offline of [false, true]) {
  test(`埋点拒绝后复核${offline ? '先断网再恢复' : '成功'}，冷却后恢复上报`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let first = true
    const { auth, checks } = await signIn(() => {
      if (offline && first) {
        first = false
        throw new TypeError('offline')
      }
      return Response.json({ user })
    })
    let posts = 0
    const tracker = queuedTracker(auth, async () => ++posts === 1 ? denied(403) : Response.json({}))
    t.after(() => tracker.dispose())
    await tracker.flush()
    await settle()
    assert.equal(checks(), 1)
    tracker.onAppForeground()
    await tracker.flush()
    assert.equal(posts, 1)
    assert.equal(tracker.getQueuedEvents().length, 1)
    t.mock.timers.tick(100)
    await settle()
    if (offline) {
      assert.equal(checks(), 2)
      assert.equal(posts, 1)
      t.mock.timers.tick(200)
      await settle()
    }
    assert.equal(posts, 2)
    assert.equal(tracker.getQueuedEvents().length, 0)
  })
}

for (const outcome of ['失效', '退出登录', '销毁']) {
  test(`埋点复核期间${outcome}不重发旧队列`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let finish!: (response: Response) => void
    const { auth, checks } = await signIn(() => new Promise(resolve => { finish = resolve }))
    let posts = 0
    const tracker = queuedTracker(auth, async () => { posts++; return denied(401) })
    t.after(() => tracker.dispose())
    await tracker.flush()
    assert.equal(checks(), 1)
    if (outcome === '退出登录') await auth.logout()
    if (outcome === '销毁') tracker.dispose()
    finish(outcome === '失效' ? denied(401) : Response.json({ user }))
    await settle()
    t.mock.timers.tick(1000)
    await settle()
    assert.equal(posts, 1)
    assert.equal(tracker.getQueuedEvents(7).length, 1)
    assert.equal(auth.isLoggedIn, outcome === '销毁')
  })
}
