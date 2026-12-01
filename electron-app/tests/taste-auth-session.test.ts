// AuthService 会话代次 + 启动恢复的迟到响应 guard —— 回归锚点。
//
// 为什么需要：
// 1. `TasteSyncService` 用 `auth.sessionVersion` 隔离「同账号同 token 的新会话」，
//    没有代次时，重新登录前发出的旧 GET/PUT 响应会覆盖新选择。
// 2. `AuthService` 构造时和 App Bootstrap（src/App.tsx）都会调 `restoreStoredAuth()`，
//    其中 /me 可能在用户手动登录/登出之后才返回 —— 不设 guard 就会把旧会话「复活」
//    到新账号上，甚至把刚写入的新 token 删掉。
//
// 这里刻意用**真实 AuthService**（不是 FakeAuth），因为待验证的正是 AuthService 本身。

import assert from 'node:assert/strict'
import test from 'node:test'
import { AUTH_BASE_URL, AUTH_TOKEN_KEY, AuthService } from '../src/services/auth'
import type { KeyValueStorage } from '../src/services/storage'

function memoryStorage(): KeyValueStorage & { dump: () => Record<string, string> } {
  const map = new Map<string, string>()
  return {
    getString: (k) => map.get(k) ?? null,
    setString: (k, v) => void map.set(k, v),
    remove: (k) => void map.delete(k),
    getStringList: () => [],
    setStringList: () => {},
    dump: () => Object.fromEntries(map),
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, status })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))

test('sessionVersion：成功登录/注册/登出各递增一次，失败登录不递增', async () => {
  const calls: string[] = []
  const auth = new AuthService({
    storage: memoryStorage(),
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === `${AUTH_BASE_URL}/auth/login`) {
        const body = JSON.parse(String(init?.body)) as { username: string }
        if (body.username === 'bad') return jsonResponse({ error: 'Unauthorized' }, 401)
        return jsonResponse({ token: 'tok-1', user: { id: 1, username: 'u' } })
      }
      if (url === `${AUTH_BASE_URL}/auth/register`) {
        return jsonResponse({ token: 'tok-2', user: { id: 2, username: 'r' } })
      }
      if (url === `${AUTH_BASE_URL}/auth/logout`) return jsonResponse({})
      return jsonResponse({ error: 'not found' }, 404)
    }) as unknown as typeof fetch,
  })
  assert.equal(auth.sessionVersion, 0)

  await auth.login('u', 'pw')
  assert.equal(auth.sessionVersion, 1)
  await auth.register('r', 'pw')
  assert.equal(auth.sessionVersion, 2)
  await auth.logout()
  assert.equal(auth.sessionVersion, 3)

  await assert.rejects(auth.login('bad', 'pw'))
  assert.equal(auth.sessionVersion, 3, '失败登录不改会话，也不递增代次')
})

test('restoreStoredAuth：/me 迟到时不能在手动登录后复活旧会话', async () => {
  const storage = memoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'stale-token')
  const releaseMe = deferred<Response>()
  const auth = new AuthService({
    storage,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url === `${AUTH_BASE_URL}/me`) {
        // 构造时的 restoreStoredAuth 会打这里；响应延迟到最后再给
        assert.equal(String((init?.headers as Record<string, string>)?.Authorization), 'Bearer stale-token')
        return releaseMe.promise
      }
      if (url === `${AUTH_BASE_URL}/auth/login`) {
        return jsonResponse({ token: 'fresh-token', user: { id: 202, username: 'new' } })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }) as unknown as typeof fetch,
  })
  assert.equal(auth.isLoggedIn, false, '初始（未完成 restore）为未登录')

  await auth.login('new', 'pw')
  assert.equal(auth.user?.id, 202)
  const sessionAfterLogin = auth.sessionVersion

  // 旧 token 的 /me 此刻才返回（旧账号 101）
  releaseMe.resolve(jsonResponse({ user: { id: 101, username: 'old' } }))
  await tick()

  assert.equal(auth.user?.id, 202, '旧会话的 /me 不能覆盖新登录账号')
  assert.equal(storage.dump()[AUTH_TOKEN_KEY], 'fresh-token', 'token 不能被旧会话换回')
  assert.equal(auth.sessionVersion, sessionAfterLogin, '被丢弃的旧响应不得改动会话代次')
})

test('restoreStoredAuth：迟到失败不能删掉新登录写入的 token', async () => {
  const storage = memoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'stale-token')
  const releaseMe = deferred<Response>()
  const auth = new AuthService({
    storage,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input)
      if (url === `${AUTH_BASE_URL}/me`) return releaseMe.promise
      if (url === `${AUTH_BASE_URL}/auth/login`) {
        return jsonResponse({ token: 'fresh-token', user: { id: 303, username: 'fresh' } })
      }
      return jsonResponse({ error: 'not found' }, 404)
    }) as unknown as typeof fetch,
  })

  await auth.login('fresh', 'pw')
  releaseMe.resolve(jsonResponse({ error: 'Unauthorized' }, 401))
  await tick()

  assert.equal(auth.isLoggedIn, true, '新登录会话必须保留')
  assert.equal(storage.dump()[AUTH_TOKEN_KEY], 'fresh-token')
})

test('restoreStoredAuth 可重复调用（构造 + Bootstrap），有效 token 幂等进入登录态', async () => {
  const storage = memoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'good-token')
  const auth = new AuthService({
    storage,
    fetchImpl: (async () => jsonResponse({ user: { id: 404, username: 'me', nickname: '我' } })) as unknown as typeof fetch,
  })
  await auth.restoreStoredAuth()
  await auth.restoreStoredAuth()
  assert.equal(auth.isLoggedIn, true)
  assert.equal(auth.user?.id, 404)
  assert.equal(auth.sessionVersion, 0, '恢复不是新会话，不递增代次')
})

test('restoreStoredAuth：无效 token 仍清除 token（guard 不放宽原有语义）', async () => {
  const storage = memoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'broken')
  const auth = new AuthService({
    storage,
    fetchImpl: (async () => jsonResponse({ error: 'Unauthorized' }, 401)) as unknown as typeof fetch,
  })
  await auth.restoreStoredAuth()
  assert.equal(auth.isLoggedIn, false)
  assert.equal(storage.dump()[AUTH_TOKEN_KEY], undefined)
})
