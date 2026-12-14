import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError, AUTH_TOKEN_KEY, AuthService } from '../src/services/auth'
import { LibraryService } from '../src/services/library'
import { MemoryStorage } from '../src/services/storage'

const user = { id: 1, username: 'listener' }
const loginResponse = () => Response.json({ token: 'token', user })
const denied = (status = 401) => new Response('Unauthorized', { status })

function pendingResponse() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((done) => { resolve = done })
  return { promise, resolve }
}

for (const status of [401, 403]) {
  test(`/me 返回 ${status} 后仅下线一次，清除曲库，不再请求远端登出`, async () => {
    const storage = new MemoryStorage()
    let cleared = 0
    let invalidations = 0
    const requests: Request[] = []
    const auth = new AuthService({
      storage,
      onAccountLibraryCleared: () => { cleared++ },
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init))
        return String(input).endsWith('/auth/login') ? loginResponse() : denied(status)
      },
    })
    auth.subscribe((state) => { if (state.invalidated) invalidations++ })
    await auth.login('listener', 'pw')
    await Promise.all([auth.restoreStoredAuth(), auth.restoreStoredAuth()])
    await auth.restoreStoredAuth()
    assert.equal(requests.length, 2)
    assert.equal(requests[1].cache, 'no-store')
    assert.equal(requests[1].headers.get('Authorization'), 'Bearer token')
    assert.equal(auth.isLoggedIn, false)
    assert.equal(auth.getSnapshot().invalidated, 'expired')
    assert.equal(auth.getToken(), '')
    assert.equal(storage.getString(AUTH_TOKEN_KEY), null)
    assert.equal(auth.sessionVersion, 2)
    assert.equal(cleared, 1)
    assert.equal(invalidations, 1)
  })
}

test('离线启动保留凭据，联网可以恢复，5xx 不误踢，主动登出不提示被踢', async () => {
  const storage = new MemoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'token')
  let calls = 0
  const auth = new AuthService({
    storage,
    fetchImpl: async () => {
      calls++
      if (calls === 1) throw new TypeError('offline')
      if (calls === 2) return Response.json({ user })
      return new Response(null, { status: 503 })
    },
  })
  assert.equal(await auth.restoreStoredAuth(), false)
  assert.equal(auth.isLoggedIn, false)
  assert.equal(storage.getString(AUTH_TOKEN_KEY), 'token')
  assert.equal(await auth.restoreStoredAuth(), true)
  assert.equal(auth.isLoggedIn, true)
  assert.equal(await auth.restoreStoredAuth(), false)
  assert.equal(auth.isLoggedIn, true)
  await auth.logout()
  assert.equal(auth.getSnapshot().invalidated, undefined)
})

test('同 token 重新登录后，旧曲库的 401 不误踢，当前曲库的 403 正常下线', async () => {
  const stale = pendingResponse()
  let first = true
  const auth = new AuthService({
    storage: new MemoryStorage(),
    fetchImpl: async () => loginResponse(),
    onAccountLibraryCleared: () => library.clearAccountLibrary(),
  })
  const library = new LibraryService({
    storage: new MemoryStorage(),
    tokenProvider: () => auth.getToken(),
    sessionVersionProvider: () => auth.sessionVersion,
    onAuthExpired: (token, generation, code, status) =>
      auth.handleAuthRejection(token, generation, code, status),
    fetchImpl: async () => {
      if (!first) return Response.json({ code: 'ACCOUNT_DISABLED' }, { status: 403 })
      first = false
      return stale.promise
    },
  })
  await auth.login('listener', 'pw')
  const oldRequest = library.loadLibrary()
  await auth.login('listener', 'pw')
  stale.resolve(denied())
  await assert.rejects(oldRequest)
  assert.equal(auth.isLoggedIn, true)
  await library.loadLibrary()
  assert.equal(auth.getSnapshot().invalidated, 'disabled')
  assert.equal(library.isLoading, false)
})

for (const [code, reason] of [['SESSION_REVOKED', 'revoked'], ['ACCOUNT_DISABLED', 'disabled']] as const) {
  test(`/me 原因 ${code} 触发对应提示，注册新账号后不残留提示`, async () => {
    const storage = new MemoryStorage()
    storage.setString(AUTH_TOKEN_KEY, 'old')
    const requests: Request[] = []
    const auth = new AuthService({
      storage,
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init))
        return String(input).endsWith('/me')
          ? Response.json({ code }, { status: 401 })
          : Response.json({ token: 'new', user }, { status: 201 })
      },
    })
    await auth.restoreStoredAuth()
    assert.equal(auth.getSnapshot().invalidated, reason)
    assert.equal(storage.getString(AUTH_TOKEN_KEY), null)
    const prompts: string[] = []
    auth.subscribe(state => { if (state.invalidated) prompts.push(state.invalidated) })
    await auth.register('listener', 'pw', '昵称')
    assert.equal(requests.length, 2)
    assert.equal(requests[1].method, 'POST')
    assert.ok(requests[1].url.endsWith('/auth/register'))
    assert.equal(requests[1].headers.get('Authorization'), null)
    assert.deepEqual(await requests[1].json(), { username: 'listener', password: 'pw', nickname: '昵称' })
    assert.deepEqual(prompts, [])
    assert.equal(auth.getSnapshot().invalidated, undefined)
    assert.equal(auth.user?.id, user.id)
    assert.equal(storage.getString(AUTH_TOKEN_KEY), 'new')
  })
}

test('禁用账号登录只反馈表单错误，不再触发停播或会话下线提示', async () => {
  let cleared = 0
  const auth = new AuthService({
    storage: new MemoryStorage(),
    onAccountLibraryCleared: () => { cleared++ },
    fetchImpl: async () => Response.json({ code: 'ACCOUNT_DISABLED' }, { status: 401 }),
  })
  await assert.rejects(auth.login('listener', 'pw'),
    error => error instanceof ApiError && error.code === 'ACCOUNT_DISABLED')
  assert.equal(auth.getSnapshot().invalidated, undefined)
  assert.equal(cleared, 0)
  assert.equal(auth.sessionVersion, 0)
})

test('401 正文不可读时仍会清理会话', async () => {
  const storage = new MemoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'token')
  const response = denied()
  await response.text() // 模拟正文已被消耗，再读时会拒绝
  const auth = new AuthService({ storage, fetchImpl: async () => response })
  await auth.restoreStoredAuth()
  assert.equal(auth.getSnapshot().invalidated, 'expired')
  assert.equal(storage.getString(AUTH_TOKEN_KEY), null)
})

test('格式异常的 /me 不能恢复登录或吊销凭据，正常响应后可以恢复', async () => {
  const storage = new MemoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'token')
  const responses = [{}, { user: { id: 0, username: 'x' } }, { user: { id: 1 } },
    { user: { id: '1', username: 'listener' } }]
  const auth = new AuthService({ storage, fetchImpl: async () => Response.json(responses.shift()) })
  for (let i = 0; i < 3; i++) {
    await auth.restoreStoredAuth()
    assert.equal(auth.isLoggedIn, false)
    assert.equal(auth.getSnapshot().invalidated, undefined)
    assert.equal(storage.getString(AUTH_TOKEN_KEY), 'token')
  }
  await auth.restoreStoredAuth()
  assert.equal(auth.user?.id, 1)
})

test('会话失效后迟到的头像上传响应不能重新登录', async () => {
  const avatar = pendingResponse()
  const auth = new AuthService({
    storage: new MemoryStorage(),
    fetchImpl: async (input) => {
      if (String(input).endsWith('/auth/login')) return loginResponse()
      if (String(input).endsWith('/me/avatar')) return avatar.promise
      return denied()
    },
  })
  await auth.login('listener', 'pw')
  const upload = auth.uploadAvatar('aGVsbG8=', 'image/jpeg')
  await auth.restoreStoredAuth()
  avatar.resolve(Response.json({ user }))
  await assert.rejects(upload)
  assert.equal(auth.isLoggedIn, false)
})

test('/me 拒绝小数、负数、脏字符、零和不安全 id，且不清除凭据', async () => {
  const invalidIds: unknown[] = [0, -1, 1.5, '0', '-1', '1.5', '1a', ' 1', '', 2 ** 53,
    '9007199254740992']
  for (const id of invalidIds) {
    const storage = new MemoryStorage()
    storage.setString(AUTH_TOKEN_KEY, 'token')
    const auth = new AuthService({
      storage,
      fetchImpl: async () => Response.json({ user: { id, username: 'listener' } }),
    })
    assert.equal(await auth.restoreStoredAuth(), false, `id=${String(id)}`)
    assert.equal(auth.isLoggedIn, false)
    assert.equal(auth.getSnapshot().invalidated, undefined)
    assert.equal(storage.getString(AUTH_TOKEN_KEY), 'token')
  }
})

for (const status of [200, 401, 503]) {
  test(`头像和曲库普通 403 合并复核，/me 返回 ${status} 时仅明确失效才下线`, async () => {
    const me = pendingResponse()
    let checks = 0
    const auth = new AuthService({
      storage: new MemoryStorage(),
      fetchImpl: async input => {
        if (String(input).endsWith('/auth/login')) return loginResponse()
        if (String(input).endsWith('/me/avatar')) return denied(403)
        checks++
        return me.promise
      },
    })
    const library = new LibraryService({
      storage: new MemoryStorage(),
      tokenProvider: () => auth.getToken(),
      sessionVersionProvider: () => auth.sessionVersion,
      onAuthExpired: (...args) => auth.handleAuthRejection(...args),
      fetchImpl: async () => denied(403),
    })
    await auth.login('listener', 'pw')
    await assert.rejects(library.loadLibrary())
    assert.equal(checks, 1)
    await assert.rejects(auth.uploadAvatar('aGVsbG8=', 'image/jpeg'))
    assert.equal(checks, 1)
    assert.equal(auth.isLoggedIn, true)
    me.resolve(status === 200 ? Response.json({ user }) : denied(status))
    assert.equal(await auth.restoreStoredAuth(), status === 200)
    assert.equal(auth.isLoggedIn, status !== 401)
    assert.equal(auth.getSnapshot().invalidated, status === 401 ? 'expired' : undefined)
  })
}

test('登录响应的曲库数组缺失或含非对象元素时不冒充空库', async () => {
  const invalidLibraries: unknown[] = [
    {},
    { likedSongs: [] },
    { userPlaylists: [] },
    { likedSongs: [1], userPlaylists: [] },
    { likedSongs: [], userPlaylists: [null] },
  ]
  for (const library of invalidLibraries) {
    let called = false
    const auth = new AuthService({
      storage: new MemoryStorage(),
      onLibraryFromLogin: () => { called = true },
      fetchImpl: async () => Response.json({ token: 'token', user, library }),
    })
    await auth.login('listener', 'pw')
    assert.equal(called, false, JSON.stringify(library))
  }
})
