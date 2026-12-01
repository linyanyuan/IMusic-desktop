// 口味同步服务 —— 移植自移动端 packages/core/tests/taste-sync.test.ts 的全套用例，
// 并补桌面侧接线（真实 AuthService + 真实 TasteSyncService）与 base url 行为。
//
// 协议锚点（后端 server.mjs）：GET/PUT /api/me/taste-preferences，Bearer 鉴权，
// 响应 { preferences: null | { genres, skipped, updatedAt } }；
// 清除是上传 { genres: [], skipped: false, updatedAt: '' } 的空值墓碑。

import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryStorage } from '../src/services/storage'
import { TASTE_ACCOUNTS_KEY, TastePreferencesStore } from '../src/services/tastePreferences'
import { TasteSyncService, type TasteSyncState } from '../src/services/tasteSync'
import { AUTH_BASE_URL, AuthService } from '../src/services/auth'
import type { TastePreferences } from '../src/services/tastePreferences'

type AuthSnapshot = { user: { id: number; username: string; nickname: string; avatarText: string; avatarUrl: string } | null; token: string | null; isLoading: boolean }

class FakeAuth {
  snapshot: AuthSnapshot = { user: null, token: null, isLoading: false }
  sessionVersion = 0
  private listeners = new Set<(state: AuthSnapshot) => void>()
  getSnapshot = (): AuthSnapshot => ({ ...this.snapshot })
  subscribe = (listener: (state: AuthSnapshot) => void): (() => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  login(userId: number, token: string) {
    this.sessionVersion += 1
    this.snapshot = { user: { id: userId, username: 'u', nickname: 'u', avatarText: 'u', avatarUrl: '' }, token, isLoading: false }
    for (const listener of this.listeners) listener(this.snapshot)
  }
  logout() {
    this.sessionVersion += 1
    this.snapshot = { user: null, token: null, isLoading: false }
    for (const listener of this.listeners) listener(this.snapshot)
  }
  /** 同账号同 token 的新会话（重新登录）：代次必须递增 */
  reissue(userId: number, token: string) {
    this.sessionVersion += 1
    this.snapshot = { user: { id: userId, username: 'u', nickname: 'u', avatarText: 'u', avatarUrl: '' }, token, isLoading: false }
    for (const listener of this.listeners) listener(this.snapshot)
  }
}

function jsonResponse(preferences: unknown, status = 200): Response {
  return new Response(JSON.stringify({ preferences }), { status, headers: { 'content-type': 'application/json' } })
}
function prefs(genres: string[]) {
  return { genres, skipped: false, updatedAt: '2026-11-03T12:00:00.000Z' }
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

function setup(fetchImpl: typeof fetch, legacyPreferences?: ReturnType<typeof prefs>) {
  const storage = new MemoryStorage()
  if (legacyPreferences !== undefined) {
    storage.setString('imusic:tastePreferences', JSON.stringify(legacyPreferences))
  }
  const store = new TastePreferencesStore(storage)
  const auth = new FakeAuth()
  const sync = new TasteSyncService({ auth, preferences: store, baseUrl: 'https://api.example.test/api', fetchImpl, retryDelayMs: 60_000 })
  return { storage, store, auth, sync }
}

test('restore signed-in preferences from cloud and persist them for account restart', async () => {
  const seen: Array<{ url: string; method: string; authorization: string }> = []
  const server = setup((async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), method: init?.method ?? 'GET', authorization: String((init?.headers as Record<string, string>)?.Authorization) })
    return jsonResponse(prefs(['jazz']))
  }) as typeof fetch)
  server.auth.login(8, 'token-eight')
  await waitFor(() => server.sync.getSnapshot().status === 'synced')
  assert.deepEqual(server.store.get().genres, ['jazz'])
  assert.equal(seen[0].url, 'https://api.example.test/api/me/taste-preferences')
  assert.equal(seen[0].method, 'GET')
  assert.equal(seen[0].authorization, 'Bearer token-eight')
  server.sync.dispose()

  const restarted = new TastePreferencesStore(server.storage)
  restarted.activateAccount(8)
  assert.deepEqual(restarted.get().genres, ['jazz'])
  restarted.activateAccount(9)
  assert.deepEqual(restarted.get().genres, [], 'local account cache must not cross accounts')
})

test('guest taste remains local and is never uploaded', async () => {
  let requests = 0
  const { store, auth, sync } = setup((async () => {
    requests += 1
    return jsonResponse(null)
  }) as typeof fetch)
  store.activateAccount(null)
  store.set({ genres: ['jazz'] })
  auth.login(2, 'token-two')
  await waitFor(() => sync.getSnapshot().status === 'synced')
  assert.deepEqual(store.get().genres, [])
  assert.equal(requests, 1)
  sync.dispose()
})

test('cloud wins over a legacy global selection', async () => {
  const { store, auth, sync } = setup((async () => jsonResponse(prefs(['rock']))) as typeof fetch, prefs(['pop']))
  auth.login(10, 'token-ten')
  await waitFor(() => sync.getSnapshot().status === 'synced')
  assert.deepEqual(store.get().genres, ['rock'])
  assert.equal(store.getAccountCache()?.pending, false)
  sync.dispose()
})

test('legacy taste migrates once only when cloud has no preference', async () => {
  const methods: string[] = []
  const { store, auth, sync } = setup((async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    methods.push(method)
    return method === 'PUT'
      ? jsonResponse(JSON.parse(String(init?.body)))
      : jsonResponse(null)
  }) as typeof fetch, prefs(['pop']))
  store.activateAccount(null)
  auth.login(12, 'token-twelve')
  await waitFor(() => sync.getSnapshot().status === 'synced')
  assert.deepEqual(store.get().genres, ['pop'])
  assert.deepEqual(methods, ['GET', 'PUT'], 'legacy preference should be uploaded once after cloud check')
  auth.login(13, 'token-thirteen')
  await waitFor(() => sync.getSnapshot().status === 'synced')
  assert.deepEqual(store.get().genres, [], 'legacy value must not migrate to a second account')
  assert.deepEqual(methods.slice(2), ['GET'])
  sync.dispose()
})

test('offline keeps pending choice; retry uploads and a subsequent clear syncs a tombstone', async () => {
  let online = false
  const methods: string[] = []
  const { store, auth, sync } = setup((async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    methods.push(method)
    if (!online) throw new Error('offline')
    if (method === 'PUT') return jsonResponse(JSON.parse(String(init?.body)))
    return jsonResponse(null)
  }) as typeof fetch)
  auth.login(3, 'token-three')
  await waitFor(() => sync.getSnapshot().status === 'error')
  store.set({ genres: ['focus'] })
  await waitFor(() => sync.getSnapshot().status === 'error' && sync.getSnapshot().pending)
  assert.deepEqual(store.get().genres, ['focus'])
  online = true
  await sync.retry()
  assert.equal(sync.getSnapshot().status, 'synced')
  assert.deepEqual(methods.slice(-2), ['GET', 'PUT'])

  store.clear()
  await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
  assert.deepEqual(store.get(), { genres: [], skipped: false, updatedAt: '' })
  assert.equal(methods.at(-1), 'PUT', 'clear must upload an empty value rather than deleting its local marker')
  sync.dispose()
})

test('late response from an old account cannot overwrite the next account', async () => {
  let releaseFirst!: (response: Response) => void
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const token = String((init?.headers as Record<string, string>)?.Authorization)
    if (token === 'Bearer token-one') return new Promise<Response>((resolve) => { releaseFirst = resolve })
    return jsonResponse(prefs(['folk']))
  }) as typeof fetch
  const { store, auth, sync } = setup(fetchImpl)
  auth.login(1, 'token-one')
  await waitFor(() => releaseFirst !== undefined)
  auth.login(2, 'token-two')
  await waitFor(() => sync.getSnapshot().status === 'synced')
  releaseFirst(jsonResponse(prefs(['pop'])))
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(store.get().genres, ['folk'])
  assert.equal(sync.getSnapshot().status, 'synced')
  sync.dispose()
})

test('same token in a new auth session cannot accept a late prior-session response', async () => {
  let releaseFirst!: (response: Response) => void
  let calls = 0
  const fetchImpl = (async () => {
    calls += 1
    if (calls === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve })
    return jsonResponse(prefs(['jazz']))
  }) as typeof fetch
  const { store, auth, sync } = setup(fetchImpl)
  auth.login(5, 'same-token')
  await waitFor(() => releaseFirst !== undefined)
  auth.reissue(5, 'same-token')
  await waitFor(() => sync.getSnapshot().status === 'synced')
  releaseFirst(jsonResponse(prefs(['pop'])))
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.deepEqual(store.get().genres, ['jazz'])
  sync.dispose()
})

test('a selection made during GET is uploaded after the cloud check', async () => {
  let releaseGet!: (response: Response) => void
  const methods: string[] = []
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    methods.push(method)
    if (method === 'GET') return new Promise<Response>((resolve) => { releaseGet = resolve })
    return jsonResponse(JSON.parse(String(init?.body)))
  }) as typeof fetch
  const { store, auth, sync } = setup(fetchImpl)
  auth.login(20, 'token-twenty')
  await waitFor(() => releaseGet !== undefined)
  store.set({ genres: ['electronic'] })
  releaseGet(jsonResponse(prefs(['rock'])))
  await waitFor(() => sync.getSnapshot().status === 'synced')
  assert.deepEqual(store.get().genres, ['electronic'])
  assert.deepEqual(methods, ['GET', 'PUT'])
  sync.dispose()
})

test('late PUT responses cannot skip the latest selection or clear tombstone', async () => {
  let releaseGet!: (response: Response) => void
  let releaseFirstPut!: (response: Response) => void
  let releaseSecondPut!: (response: Response) => void
  const bodies: unknown[] = []
  let puts = 0
  const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') return new Promise<Response>((resolve) => { releaseGet = resolve })
    bodies.push(JSON.parse(String(init?.body)))
    puts += 1
    if (puts === 1) return new Promise<Response>((resolve) => { releaseFirstPut = resolve })
    if (puts === 2) return new Promise<Response>((resolve) => { releaseSecondPut = resolve })
    return jsonResponse(JSON.parse(String(init?.body)))
  }) as typeof fetch
  const { store, auth, sync } = setup(fetchImpl)
  auth.login(21, 'token-twenty-one')
  await waitFor(() => releaseGet !== undefined)
  store.set({ genres: ['rock'] })
  releaseGet(jsonResponse(null))
  await waitFor(() => releaseFirstPut !== undefined)
  store.set({ genres: ['focus'] })
  releaseFirstPut(jsonResponse(prefs(['rock'])))
  await waitFor(() => releaseSecondPut !== undefined)
  store.clear()
  releaseSecondPut(jsonResponse(prefs(['focus'])))
  await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
  assert.deepEqual(bodies.map((body) => (body as { genres: string[] }).genres), [['rock'], ['focus'], []])
  assert.deepEqual(store.get().genres, [])
  sync.dispose()
})

test('old server 404 remains an error with pending local data and can retry later', async () => {
  let supported = false
  const calls: string[] = []
  const { store, auth, sync } = setup((async (_input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    calls.push(method)
    if (!supported) return new Response('', { status: 404 })
    return method === 'PUT' ? jsonResponse(JSON.parse(String(init?.body))) : jsonResponse(null)
  }) as typeof fetch)
  auth.login(22, 'token-twenty-two')
  await waitFor(() => sync.getSnapshot().status === 'error')
  assert.equal(sync.getSnapshot().pending, false)
  assert.match(sync.getSnapshot().error ?? '', /暂不支持/)
  assert.notEqual(sync.getSnapshot().status, 'synced')
  store.set({ genres: ['jazz'] })
  await waitFor(() => sync.getSnapshot().status === 'error' && sync.getSnapshot().pending)
  supported = true
  await sync.retry()
  assert.equal(sync.getSnapshot().status, 'synced')
  assert.deepEqual(calls.slice(-2), ['GET', 'PUT'])
  sync.dispose()
})

test('sync state subscription exposes pending and retry outcomes', async () => {
  const states: TasteSyncState[] = []
  const { store, auth, sync } = setup((async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT') return jsonResponse(JSON.parse(String(init.body)))
    return jsonResponse(null)
  }) as typeof fetch)
  const unsubscribe = sync.subscribe((state) => states.push(state))
  auth.login(4, 'token-four')
  await waitFor(() => sync.getSnapshot().status === 'synced')
  store.set({ genres: ['classical'] })
  await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
  unsubscribe()
  assert.ok(states.some((state) => state.status === 'syncing'))
  assert.ok(states.some((state) => state.pending))
  sync.dispose()
})

for (const status of [400, 401, 403, 404]) {
  test(`HTTP ${status} 不永久自动轮询，保留手动重试`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let requests = 0
    const { auth, sync } = setup((async () => {
      requests += 1
      return new Response('', { status })
    }) as typeof fetch)
    try {
      auth.login(30, 'token-thirty')
      await sync.retry()
      assert.equal(sync.getSnapshot().status, 'error')
      t.mock.timers.tick(600_000)
      for (let step = 0; step < 20; step++) await Promise.resolve()
      assert.equal(requests, 1, '永久错误不能触发自动重试')
      await sync.retry()
      assert.equal(requests, 2, '用户仍可手动重试')
    } finally { sync.dispose() }
  })
}

for (const payload of ['not json', '{}', '{"preferences":{"genres":"pop","skipped":false,"updatedAt":""}}']) {
  test(`无效响应不伪装网络问题或反复自动请求：${payload}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let requests = 0
    const { auth, sync } = setup((async () => {
      requests += 1
      return new Response(payload, { headers: { 'content-type': 'application/json' } })
    }) as typeof fetch)
    try {
      auth.login(31, 'token-thirty-one')
      await sync.retry()
      assert.equal(sync.getSnapshot().status, 'error')
      assert.match(sync.getSnapshot().error ?? '', /数据格式异常/)
      t.mock.timers.tick(600_000)
      for (let step = 0; step < 20; step++) await Promise.resolve()
      assert.equal(requests, 1)
    } finally { sync.dispose() }
  })
}

for (const failure of ['network', '429', '503']) {
  test(`临时 ${failure} 错误退避重试，成功后复位`, async (t) => {
    t.mock.method(Math, 'random', () => 0.5)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let requests = 0
    let online = false
    const { auth, sync } = setup((async () => {
      requests += 1
      if (online) return jsonResponse(prefs(['jazz']))
      if (failure === 'network') throw new TypeError('offline')
      return new Response('', { status: Number(failure) })
    }) as typeof fetch)
    try {
      auth.login(32, 'token-thirty-two')
      await sync.retry()
      t.mock.timers.tick(60_000)
      await sync.retry()
      assert.equal(requests, 2)
      t.mock.timers.tick(60_000)
      for (let step = 0; step < 20; step++) await Promise.resolve()
      assert.equal(requests, 2, '第二次失败后延迟应翻倍')
      online = true
      t.mock.timers.tick(60_000)
      await sync.retry()
      assert.equal(requests, 3)
      assert.equal(sync.getSnapshot().status, 'synced')
      online = false
      await sync.retry()
      assert.equal(requests, 4)
      t.mock.timers.tick(60_000)
      await sync.retry()
      assert.equal(requests, 5, '成功后应恢复初始退避时间')
    } finally { sync.dispose() }
  })
}

for (const updatedAt of ['2026-11-03T12:00:00Z', '2026-11-03T20:00:00+08:00']) {
  test(`云端口味的等价时间格式可读取：${updatedAt}`, async () => {
    const { auth, store, sync } = setup((async () => jsonResponse({ ...prefs(['jazz']), updatedAt })) as typeof fetch)
    try {
      auth.login(33, 'token-thirty-three')
      await sync.retry()
      assert.equal(sync.getSnapshot().status, 'synced')
      assert.deepEqual(store.get(), prefs(['jazz']))
    } finally { sync.dispose() }
  })
}

test('读取新旧分类表差异时规范化未知、重复和超额分类，不使账号永久同步失败', async () => {
  const { auth, store, sync } = setup((async () => jsonResponse(prefs(['future-genre', ' jazz ', 'jazz', 'rock', 'pop', 'focus', 'folk', 'rap']))) as typeof fetch)
  try {
    auth.login(34, 'token-thirty-four')
    await sync.retry()
    assert.equal(sync.getSnapshot().status, 'synced')
    assert.deepEqual(store.get().genres, ['jazz', 'rock', 'pop', 'focus', 'folk'])
  } finally { sync.dispose() }
})

test('释放同步服务只拆订阅，不改变仍被界面使用的账号偏好', async () => {
  const { auth, store, storage, sync } = setup((async () => jsonResponse(prefs(['jazz']))) as typeof fetch)
  auth.login(35, 'token-thirty-five')
  await sync.retry()
  let notifications = 0
  const unsubscribe = store.subscribe(() => { notifications += 1 })
  const before = storage.getString(TASTE_ACCOUNTS_KEY)
  sync.dispose()
  assert.deepEqual(store.get().genres, ['jazz'])
  assert.equal(storage.getString(TASTE_ACCOUNTS_KEY), before)
  assert.equal(notifications, 0)
  unsubscribe()
})

// ---- 桌面接线：真实 AuthService + 真实 TasteSyncService（不只用 FakeAuth） ----

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getString: (k: string) => map.get(k) ?? null,
    setString: (k: string, v: string) => void map.set(k, v),
    remove: (k: string) => void map.delete(k),
    getStringList: () => [] as string[],
    setStringList: () => {},
    dump: () => Object.fromEntries(map),
  }
}

interface RecordedCall { url: string; method: string; authorization: string; body: string }

/**
 * 假后端：/auth/login 签发 token，/me/taste-preferences 按账号（token）保存口味。
 * 每个请求都记下来，供断言「带 Bearer」「默认打 AUTH_BASE_URL」。
 */
function fakeBackend() {
  const calls: RecordedCall[] = []
  const cloud = new Map<string, TastePreferences | null>()
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = (init?.headers ?? {}) as Record<string, string>
    const authorization = String(headers.Authorization ?? '')
    const body = typeof init?.body === 'string' ? init.body : ''
    calls.push({ url, method, authorization, body })
    if (url === `${AUTH_BASE_URL}/auth/login`) {
      const payload = JSON.parse(body) as { username: string }
      return new Response(JSON.stringify({
        token: `token-${payload.username}`,
        user: { id: payload.username === 'alice' ? 101 : 202, username: payload.username },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url === `${AUTH_BASE_URL}/me/taste-preferences`) {
      const token = authorization.replace('Bearer ', '')
      if (method === 'PUT') {
        const saved = JSON.parse(body) as TastePreferences
        cloud.set(token, saved)
        return jsonResponse(saved)
      }
      return jsonResponse(cloud.get(token) ?? null)
    }
    if (url === `${AUTH_BASE_URL}/auth/logout`) {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('{"error":"not found"}', { status: 404 })
  }) as unknown as typeof fetch
  return { calls, cloud, fetchImpl }
}

test('桌面接线：真实 AuthService 登录后代次递增，口味同步用 Bearer 打默认 AUTH_BASE_URL', async () => {
  const backend = fakeBackend()
  backend.cloud.set('token-alice', prefs(['jazz']))
  const storage = memoryStorage()
  const auth = new AuthService({ storage, fetchImpl: backend.fetchImpl })
  const store = new TastePreferencesStore(new MemoryStorage())
  const sync = new TasteSyncService({ auth, preferences: store, fetchImpl: backend.fetchImpl, retryDelayMs: 60_000 })
  try {
    assert.equal(auth.sessionVersion, 0, '未登录时为 0')
    assert.equal(sync.getSnapshot().status, 'guest')
    await auth.login('alice', 'pw')
    assert.equal(auth.sessionVersion, 1, '成功登录必须递增会话代次')
    await waitFor(() => sync.getSnapshot().status === 'synced')
    assert.deepEqual(store.get().genres, ['jazz'], '登录后先 GET 云端口味')
    const tasteCalls = backend.calls.filter((call) => call.url.includes('/me/taste-preferences'))
    assert.ok(tasteCalls.length >= 1)
    assert.equal(tasteCalls[0].url, `${AUTH_BASE_URL}/me/taste-preferences`, '默认复用 auth.ts 的 AUTH_BASE_URL')
    assert.equal(tasteCalls[0].authorization, 'Bearer token-alice')

    store.set({ genres: ['rock'] })
    await waitFor(() => sync.getSnapshot().status === 'synced' && !sync.getSnapshot().pending)
    assert.deepEqual(backend.cloud.get('token-alice')?.genres, ['rock'], '修改后自动上传')

    await auth.logout()
    assert.equal(auth.sessionVersion, 2, '登出必须递增会话代次')
    assert.equal(sync.getSnapshot().status, 'guest', '登出后回到 guest，不上传游客口味')
  } finally {
    sync.dispose()
  }
})

test('桌面接线：真实 AuthService 同 token 新会话丢弃旧会话的迟到响应', async () => {
  const backend = fakeBackend()
  let releaseOld!: (response: Response) => void
  let tasteGets = 0
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === `${AUTH_BASE_URL}/me/taste-preferences` && (init?.method ?? 'GET') === 'GET') {
      tasteGets += 1
      if (tasteGets === 1) return new Promise<Response>((resolve) => { releaseOld = resolve })
      return jsonResponse(prefs(['jazz']))
    }
    return backend.fetchImpl(input as string, init)
  }) as unknown as typeof fetch
  const auth = new AuthService({ storage: memoryStorage(), fetchImpl })
  const store = new TastePreferencesStore(new MemoryStorage())
  const sync = new TasteSyncService({ auth, preferences: store, fetchImpl, retryDelayMs: 60_000 })
  try {
    await auth.login('bob', 'pw')
    const firstSession = auth.sessionVersion
    await waitFor(() => releaseOld !== undefined)
    // 同一账号、同一 token 的第二次登录（新会话）：旧 GET 的响应必须被丢弃
    await auth.login('bob', 'pw')
    assert.equal(auth.sessionVersion, firstSession + 1, '新会话代次必须递增')
    await waitFor(() => sync.getSnapshot().status === 'synced')
    releaseOld(jsonResponse(prefs(['pop'])))
    await new Promise((resolve) => setTimeout(resolve, 5))
    assert.deepEqual(store.get().genres, ['jazz'])
    assert.equal(sync.getSnapshot().status, 'synced')
  } finally {
    sync.dispose()
  }
})

test('baseUrl 覆盖：去掉尾随斜杠；非 http(s) 或带凭据的地址回退内置后端', async () => {
  const urls: string[] = []
  const fetchImpl = (async (input: string | URL | Request) => {
    urls.push(String(input))
    return jsonResponse(null)
  }) as unknown as typeof fetch
  const auth = new FakeAuth()
  const cases: Array<{ baseUrl?: string; expected: string }> = [
    { baseUrl: 'https://api.example.test/api/', expected: 'https://api.example.test/api/me/taste-preferences' },
    { baseUrl: 'https://api.example.test/api///', expected: 'https://api.example.test/api/me/taste-preferences' },
    { baseUrl: 'file:///etc/passwd', expected: `${AUTH_BASE_URL}/me/taste-preferences` },
    { baseUrl: 'https://user:pw@api.example.test/api', expected: `${AUTH_BASE_URL}/me/taste-preferences` },
    { expected: `${AUTH_BASE_URL}/me/taste-preferences` },
  ]
  for (const item of cases) {
    const sync = new TasteSyncService({
      auth,
      preferences: new TastePreferencesStore(new MemoryStorage()),
      fetchImpl,
      retryDelayMs: 60_000,
      ...(item.baseUrl === undefined ? {} : { baseUrl: item.baseUrl }),
    })
    auth.login(60, 'token-sixty')
    await sync.retry()
    assert.equal(urls.at(-1), item.expected)
    sync.dispose()
  }
})
