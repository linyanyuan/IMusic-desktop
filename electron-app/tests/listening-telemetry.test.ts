import assert from 'node:assert/strict'
import test from 'node:test'

import { AUTH_BASE_URL, AuthService, type AuthListener, type AuthState } from '../src/services/auth'
import {
  ListeningTracker,
  LISTENING_MAX_QUEUE_PER_ACCOUNT,
  buildListeningTelemetryEvent,
  generateTelemetryUuid,
  maxAllowedListenedMs,
  normalizeTelemetrySource,
  type ListeningTelemetryEvent,
} from '../src/services/listeningTelemetry'
import { songFromJson } from '../src/services/models'
import { MemoryStorage } from '../src/services/storage'

const STRICT_EVENT_KEYS = [
  'album',
  'appVersion',
  'artist',
  'clientEventId',
  'clientPlatform',
  'completed',
  'durationMs',
  'listenedMs',
  'playedAt',
  'songId',
  'source',
  'title',
]

function makeSong(overrides: Record<string, unknown> = {}) {
  return songFromJson({
    id: 'gdstudio:netease:186016',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    source: 'GDStudio',
    gdstudioSource: 'netease',
    duration: '4:29',
    resultType: 'song',
    ...overrides,
  })
}

class FakeAuth {
  private state: AuthState = { user: null, token: null, isLoading: false }
  private version = 0
  private readonly listeners = new Set<AuthListener>()

  get sessionVersion(): number {
    return this.version
  }

  getSnapshot(): AuthState {
    return { ...this.state }
  }

  subscribe(listener: AuthListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  signIn(userId: number, token: string): void {
    this.version += 1
    this.state = {
      user: {
        id: userId,
        username: `desk_${userId}`,
        nickname: `桌面用户${userId}`,
        avatarText: '桌',
        avatarUrl: '',
      },
      token,
      isLoading: false,
    }
    this.emit()
  }

  signOut(): void {
    this.version += 1
    this.state = { user: null, token: null, isLoading: false }
    this.emit()
  }

  private emit(): void {
    const snap = this.getSnapshot()
    for (const listener of this.listeners) listener(snap)
  }
}

function makeUuidSeq() {
  let seq = 1
  return () => {
    const tail = String(seq++).padStart(12, '0')
    return `aaaaaaaa-bbbb-4ccc-8ddd-${tail}`
  }
}

function okResponse(accepted: number, duplicates = 0): Response {
  return new Response(
    JSON.stringify({ code: 0, data: { accepted, duplicates }, message: 'ok' }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

test('UUID、音源归一化、上限钳制与严格 12 字段输出', () => {
  const id = generateTelemetryUuid()
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(normalizeTelemetrySource(makeSong({ id: 'qq:1', source: 'QQ音乐', gdstudioSource: undefined })), 'tencent')
  assert.equal(maxAllowedListenedMs(20_000), 30_000)
  assert.equal(maxAllowedListenedMs(0), 1_800_000)

  const event = buildListeningTelemetryEvent({
    song: makeSong(),
    durationMs: 20_000,
    rawListenedMs: 50_000,
    completed: false,
    clientPlatform: 'desktop',
    appVersion: '2.3.22',
    playedAtMs: Date.parse('2026-12-12T08:00:00.000Z'),
    clientEventId: id,
  })
  assert.ok(event != null)
  assert.equal(event.clientPlatform, 'desktop')
  assert.equal(event.appVersion, '2.3.22')
  assert.equal(event.listenedMs, 30_000)
  assert.deepEqual(Object.keys(event).sort(), STRICT_EVENT_KEYS)
})

test('非法 baseUrl 安全回退到 AUTH_BASE_URL，合法 HTTPS 覆盖正常生效', async () => {
  for (const [override, expected] of [
    ['file:///etc/passwd', `${AUTH_BASE_URL}/telemetry/listening`],
    ['https://user:pass@example.com/api', `${AUTH_BASE_URL}/telemetry/listening`],
    ['https://api.moyanlin.cn/api/', 'https://api.moyanlin.cn/api/telemetry/listening'],
  ] as const) {
    const auth = new FakeAuth()
    auth.signIn(1, 'tok-1')
    let clock = Date.parse('2026-12-12T08:00:00.000Z')
    let calledUrl = ''
    const tracker = new ListeningTracker({
      auth,
      storage: new MemoryStorage(),
      baseUrl: override,
      now: () => clock,
      uuidProvider: makeUuidSeq(),
      flushIntervalMs: 0,
      fetchImpl: async (input) => {
        calledUrl = String(input)
        return okResponse(1)
      },
    })
    try {
      tracker.onTrackStart(makeSong(), 200)
      tracker.onPlaybackStateChange(true)
      clock += 15_000
      tracker.onTrackStop()
      await tracker.flush()
      assert.equal(calledUrl, expected)
    } finally {
      tracker.dispose()
    }
  }
})

test('桌面端版本动态注入、窗口关闭 keepalive 上报、单曲循环与失败重试幂等', async () => {
  const auth = new FakeAuth()
  auth.signIn(11, 'tok-11')
  const storage = new MemoryStorage()
  let clock = Date.parse('2026-12-12T09:00:00.000Z')
  const requests: Array<{ keepalive: boolean; events: ListeningTelemetryEvent[] }> = []
  let failOnce = true

  const tracker = new ListeningTracker({
    auth,
    storage,
    baseUrl: 'https://api.moyanlin.cn/api',
    now: () => clock,
    uuidProvider: makeUuidSeq(),
    flushIntervalMs: 0,
    batchTriggerSize: 10,
    retryDelayMs: 60_000,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { events: ListeningTelemetryEvent[] }
      requests.push({ keepalive: init?.keepalive === true, events: body.events })
      if (failOnce) {
        failOnce = false
        return new Response('unavailable', { status: 503 })
      }
      return okResponse(body.events.length)
    },
  })

  try {
    tracker.setAppVersion('2.3.22')

    // 播放 12s -> 缓冲 20s（不计入）-> 播 13s -> 播完并单曲循环
    tracker.onTrackStart(makeSong(), 240)
    tracker.onPlaybackStateChange(true)
    clock += 12_000
    tracker.onPlaybackStateChange(false, { buffering: true })
    clock += 20_000
    tracker.onPlaybackStateChange(true, { buffering: false })
    clock += 13_000
    tracker.onTrackComplete({ keepTrackForLoop: true, durationSec: 240 })

    // 单曲循环第二轮播放 30s 后触发窗口关闭 keepalive（首次 503 失败保留队列）
    tracker.onPlaybackStateChange(true)
    clock += 30_000
    tracker.onAppBackground({ keepalive: true })
    await tracker.flush()
    assert.equal(requests.length, 1)
    assert.equal(tracker.getQueuedEvents().length, 2)

    // 再次 flush 重试：复用完全相同的 clientEventId 并成功清空队列
    await tracker.flush()

    assert.equal(requests.length, 2)
    assert.equal(requests[0].keepalive, true)
    assert.equal(requests[0].events.length, 2)
    assert.equal(requests[0].events[0].listenedMs, 25_000)
    assert.equal(requests[0].events[0].appVersion, '2.3.22')
    assert.equal(requests[0].events[0].clientPlatform, 'desktop')
    assert.equal(requests[0].events[1].listenedMs, 30_000)
    assert.notEqual(requests[0].events[0].clientEventId, requests[0].events[1].clientEventId)
    assert.deepEqual(
      requests[0].events.map((e) => e.clientEventId),
      requests[1].events.map((e) => e.clientEventId),
    )
    assert.equal(tracker.getQueuedEvents().length, 0)
  } finally {
    tracker.dispose()
  }
})

test('100 条队列上限、跨账号隔离、401/400 处理与登出前 flushBeforeLogout', async () => {
  const storage = new MemoryStorage()
  const auth = new FakeAuth()
  auth.signIn(1, 'tok-a')
  let clock = Date.parse('2026-12-12T10:00:00.000Z')
  let status = 500
  let calls = 0

  const tracker = new ListeningTracker({
    auth,
    storage,
    baseUrl: 'https://api.moyanlin.cn/api',
    now: () => clock,
    uuidProvider: makeUuidSeq(),
    flushIntervalMs: 0,
    batchTriggerSize: 999,
    fetchImpl: async () => {
      calls += 1
      if (status === 200) return okResponse(1)
      return new Response('err', { status })
    },
  })

  try {
    for (let i = 1; i <= 103; i += 1) {
      tracker.onTrackStart(makeSong({ id: `gdstudio:netease:${i}`, title: `T${i}` }), 180)
      tracker.onPlaybackStateChange(true)
      clock += 12_000
      tracker.onTrackStop()
    }
    assert.equal(tracker.getQueuedEvents(1).length, LISTENING_MAX_QUEUE_PER_ACCOUNT)
    assert.equal(tracker.getQueuedEvents(1)[0].songId, 'gdstudio:netease:4')

    status = 401
    await tracker.flush()
    assert.equal(calls, 1)
    await tracker.flush()
    assert.equal(calls, 1)

    status = 200
    auth.signIn(2, 'tok-b')
    await tracker.flush()
    assert.equal(calls, 1)
    assert.equal(tracker.getQueuedEvents(1).length, 100)

    tracker.onTrackStart(makeSong({ id: 'gdstudio:netease:b1' }), 180)
    tracker.onPlaybackStateChange(true)
    clock += 15_000
    await tracker.flushBeforeLogout()
    assert.equal(calls, 2)
    assert.equal(tracker.getQueuedEvents(2).length, 0)
  } finally {
    tracker.dispose()
  }
})

test('暂停超时封存片段但保留会话，恢复播放与自然播完不丢事件', async () => {
  const auth = new FakeAuth()
  auth.signIn(3, 'tok-3')
  let clock = Date.parse('2026-12-12T11:00:00.000Z')
  const tracker = new ListeningTracker({
    auth,
    storage: new MemoryStorage(),
    now: () => clock,
    uuidProvider: makeUuidSeq(),
    flushIntervalMs: 0,
    pauseSettleMs: 25,
    batchTriggerSize: 99,
  })

  try {
    tracker.onTrackStart(makeSong({ id: 'gdstudio:netease:pause1' }), 200)
    tracker.onPlaybackStateChange(true)
    clock += 15_000
    tracker.onPlaybackStateChange(false, { buffering: false })

    // 等待 pauseSettleMs 触发暂停片段封存
    await new Promise((r) => setTimeout(r, 60))
    const afterPause = tracker.getQueuedEvents()
    assert.equal(afterPause.length, 1)
    assert.equal(afterPause[0].listenedMs, 15_000)
    assert.equal(afterPause[0].completed, false)

    // 恢复播放并自然播完，仍能继续累计并生成 completed=true 事件
    tracker.onPlaybackStateChange(true, { buffering: false })
    clock += 12_000
    tracker.onTrackComplete({ durationSec: 200 })

    const events = tracker.getQueuedEvents()
    assert.equal(events.length, 2)
    assert.equal(events[1].listenedMs, 12_000)
    assert.equal(events[1].completed, true)
    assert.notEqual(events[0].clientEventId, events[1].clientEventId)
  } finally {
    tracker.dispose()
  }
})

test('普通切后台不拆段、keepalive 不被普通 inFlight 阻塞、卡顿恢复与 durationUpdate 正确隔离缓冲', async () => {
  const auth = new FakeAuth()
  auth.signIn(4, 'tok-4')
  let clock = Date.parse('2026-12-12T12:00:00.000Z')
  let normalGateUsed = false
  let releaseNormalFetch: () => void = () => {}
  const sentBatches: Array<{ keepalive: boolean; songIds: string[] }> = []

  const tracker = new ListeningTracker({
    auth,
    storage: new MemoryStorage(),
    now: () => clock,
    uuidProvider: makeUuidSeq(),
    flushIntervalMs: 0,
    batchTriggerSize: 99,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { events: ListeningTelemetryEvent[] }
      const keepalive = init?.keepalive === true
      sentBatches.push({ keepalive, songIds: body.events.map((e) => e.songId) })
      if (!keepalive && !normalGateUsed) {
        normalGateUsed = true
        await new Promise<void>((resolve) => {
          releaseNormalFetch = resolve
        })
      }
      return okResponse(body.events.length)
    },
  })

  try {
    // 1. 先攒 1 条待发并卡在普通 flush 中
    tracker.onTrackStart(makeSong({ id: 'gdstudio:netease:s1' }), 100)
    tracker.onPlaybackStateChange(true)
    clock += 11_000
    tracker.onTrackStop()
    const normalFlush = tracker.flush()
    await Promise.resolve()
    assert.equal(sentBatches.length, 1)
    assert.equal(sentBatches[0].keepalive, false)

    // 2. 播放第 2 首歌，普通隐藏切后台（不拆段）+ 缓冲期间 durationchange（不解除缓冲）+ onTrackResume（不拆新事件）
    const s2 = makeSong({ id: 'gdstudio:netease:s2' })
    tracker.onTrackStart(s2, 200)
    tracker.onPlaybackStateChange(true)
    clock += 12_000
    tracker.onAppBackground()
    assert.equal(tracker.getQueuedEvents().length, 1) // 仍只有 s1，s2 未被切后台拆掉

    tracker.onPlaybackStateChange(false, { buffering: true })
    clock += 20_000
    tracker.onDurationUpdate(210)
    clock += 10_000 // 缓冲中 durationUpdate 不应恢复累计
    tracker.onTrackResume(s2, 210)
    tracker.onPlaybackStateChange(true, { buffering: false })
    clock += 13_000

    // 3. 窗口卸载触发 keepalive：即使 normalFlush 未返回，仍立即走 keepalive 发送 s2
    tracker.onAppBackground({ keepalive: true })
    await tracker.flush({ keepalive: true })
    const keepaliveCall = sentBatches.find((b) => b.keepalive)
    assert.ok(keepaliveCall != null)
    assert.ok(keepaliveCall.songIds.includes('gdstudio:netease:s2'))
    const remainingAfterKeepalive = tracker.getQueuedEvents()
    assert.equal(remainingAfterKeepalive.length, 0)

    releaseNormalFetch()
    await normalFlush
  } finally {
    tracker.dispose()
  }
})

test('HTTP 400 逐条拆解只丢弃坏事件，localStorage 满时不阻断播放器回调', async () => {
  const auth = new FakeAuth()
  auth.signIn(5, 'tok-5')
  let clock = Date.parse('2026-12-12T13:00:00.000Z')
  const inner = new MemoryStorage()
  const throwingStorage = {
    getString: (k: string) => inner.getString(k),
    setString: () => {
      throw new Error('QuotaExceededError')
    },
    getStringList: (k: string) => inner.getStringList(k),
    setStringList: (k: string, value: string[]) => inner.setStringList(k, value),
    remove: (k: string) => inner.remove(k),
  }

  const acceptedIds: string[] = []
  const tracker = new ListeningTracker({
    auth,
    storage: throwingStorage,
    now: () => clock,
    uuidProvider: makeUuidSeq(),
    flushIntervalMs: 0,
    batchTriggerSize: 99,
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { events: ListeningTelemetryEvent[] }
      if (body.events.some((e) => e.songId === 'gdstudio:netease:bad')) {
        return new Response('bad event', { status: 400 })
      }
      for (const e of body.events) acceptedIds.push(e.songId)
      return okResponse(body.events.length)
    },
  })

  try {
    tracker.onTrackStart(makeSong({ id: 'gdstudio:netease:bad' }), 180)
    tracker.onPlaybackStateChange(true)
    clock += 12_000
    tracker.onTrackStop()

    tracker.onTrackStart(makeSong({ id: 'gdstudio:netease:good' }), 180)
    tracker.onPlaybackStateChange(true)
    clock += 12_000
    tracker.onTrackComplete({ durationSec: 180 })

    // storage 抛错未外泄，内存保留 2 条；flush 遇 400 仅删 bad、保留并成功上报 good
    assert.equal(tracker.getQueuedEvents().length, 2)
    await tracker.flush()
    assert.deepEqual(acceptedIds, ['gdstudio:netease:good'])
    assert.equal(tracker.getQueuedEvents().length, 0)
  } finally {
    tracker.dispose()
  }
})

test('AuthService.logout 并发重入复用同一 in-flight 任务，不重复调用 onBeforeLogout 与接口', async () => {
  const storage = new MemoryStorage()
  storage.setString('auth_token', 'tok-real')
  let hookCalls = 0
  let logoutPosts = 0
  let releaseBefore: () => void = () => {}
  const auth = new AuthService({
    storage,
    baseUrl: 'https://api.example.com/api',
    onBeforeLogout: () => {
      hookCalls += 1
      return new Promise<void>((resolve) => {
        releaseBefore = resolve
      })
    },
    fetchImpl: async (input) => {
      const url = String(input)
      if (url.endsWith('/auth/me')) {
        return new Response(
          JSON.stringify({ user: { id: 9, username: 'u9', nickname: 'U9' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/auth/logout')) {
        logoutPosts += 1
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })

  await auth.restoreStoredAuth()
  const p1 = auth.logout()
  const p2 = auth.logout()
  await Promise.resolve()
  releaseBefore()
  await Promise.all([p1, p2])

  assert.equal(hookCalls, 1)
  assert.equal(logoutPosts, 1)
  assert.equal(auth.getToken(), '')
  assert.equal(auth.getSnapshot().token, null)
})
