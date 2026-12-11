import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createImportHttpFetch } from '../electron/playlistImportIpc'

function createFakeClientRequest() {
  const emitter = new EventEmitter()
  const headers: Record<string, string> = {}
  let aborted = false
  let ended = false
  const req = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value
    },
    on(event: string, listener: (...args: any[]) => void) {
      emitter.on(event, listener)
      return req
    },
    abort() {
      aborted = true
    },
    end() {
      ended = true
      emitter.emit('__ended')
    },
  }
  return {
    req,
    emitter,
    headers,
    isAborted: () => aborted,
    isEnded: () => ended,
  }
}

test('createImportHttpFetch: redirect=manual 通过 net.request 捕获 302 Location 并忽略后续 Redirect was cancelled', async () => {
  const fake = createFakeClientRequest()
  let netFetchCalled = false

  const httpFetch = createImportHttpFetch({
    netFetch: async () => {
      netFetchCalled = true
      throw new Error('Redirect was cancelled')
    },
    netRequest: () => fake.req,
  })

  const promise = httpFetch('https://c6.y.qq.com/base/fcgi-bin/u?__=abc123', {
    method: 'GET',
    redirect: 'manual',
    headers: { 'User-Agent': 'TestMobileUA' },
  })

  assert.equal(fake.isEnded(), true)
  assert.equal(fake.headers['user-agent'], 'TestMobileUA')

  fake.emitter.emit(
    'redirect',
    302,
    'GET',
    'https://i.y.qq.com/n2/m/share/details/taoge.html?id=9876543210',
    { location: ['https://i.y.qq.com/n2/m/share/details/taoge.html?id=9876543210'] },
  )
  // 模拟 Electron 在未调用 followRedirect() 后触发的 cancel error，不应导致未处理异常或覆盖结果
  fake.emitter.emit('error', new Error('Redirect was cancelled'))

  const res = await promise
  assert.equal(netFetchCalled, false)
  assert.equal(res.status, 302)
  assert.equal(
    res.headers.get('location'),
    'https://i.y.qq.com/n2/m/share/details/taoge.html?id=9876543210',
  )
  assert.equal(fake.isAborted(), true)
})

test('createImportHttpFetch: redirect=manual 收到 200 HTML 页面时完整返回正文', async () => {
  const fake = createFakeClientRequest()
  const httpFetch = createImportHttpFetch({
    netFetch: async () => {
      throw new Error('should not call netFetch')
    },
    netRequest: () => fake.req,
  })

  const promise = httpFetch('https://y.qq.com/share/test', {
    method: 'GET',
    redirect: 'manual',
  })

  const incoming = new EventEmitter() as EventEmitter & {
    statusCode: number
    statusMessage: string
    headers: Record<string, string[]>
  }
  incoming.statusCode = 200
  incoming.statusMessage = 'OK'
  incoming.headers = { 'content-type': ['text/html; charset=utf-8'] }

  fake.emitter.emit('response', incoming)
  incoming.emit('data', Buffer.from('<html><script>var disstid="123456789";</script></html>'))
  incoming.emit('end')

  const res = await promise
  assert.equal(res.status, 200)
  assert.equal(res.ok, true)
  assert.equal(res.url, 'https://y.qq.com/share/test')
  assert.match(await res.text(), /disstid="123456789"/)
})

test('createImportHttpFetch: redirect=manual 支持 AbortSignal 中止请求', async () => {
  const fake = createFakeClientRequest()
  const controller = new AbortController()
  const httpFetch = createImportHttpFetch({
    netRequest: () => fake.req,
  })

  const promise = httpFetch('https://c6.y.qq.com/base/fcgi-bin/u?__=abort', {
    method: 'GET',
    redirect: 'manual',
    signal: controller.signal,
  })

  controller.abort()

  await assert.rejects(promise, (err: unknown) => {
    return err instanceof Error && err.name === 'AbortError'
  })
  assert.equal(fake.isAborted(), true)
})

test('createImportHttpFetch: 普通请求（非 manual）继续走 netFetch', async () => {
  let receivedUrl = ''
  const httpFetch = createImportHttpFetch({
    netFetch: async (input) => {
      receivedUrl = String(input)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    netRequest: () => {
      throw new Error('should not use netRequest for normal fetch')
    },
  })

  const res = await httpFetch('https://u.y.qq.com/cgi-bin/musicu.fcg', { method: 'POST' })
  assert.equal(receivedUrl, 'https://u.y.qq.com/cgi-bin/musicu.fcg')
  assert.equal(res.status, 200)
})

test('createImportHttpFetch: redirect=manual 遇到非法 Location 时走 reject 并中止请求（不挂起）', async () => {
  const fake = createFakeClientRequest()
  const httpFetch = createImportHttpFetch({
    netRequest: () => fake.req,
  })

  const promise = httpFetch('https://c6.y.qq.com/base/fcgi-bin/u?__=badloc', {
    method: 'GET',
    redirect: 'manual',
  })

  fake.emitter.emit('redirect', 302, 'GET', 'https://example.com/歌单\r\nX-Injected: 1', {})

  await assert.rejects(promise, (err: unknown) => err instanceof Error)
  assert.equal(fake.isAborted(), true)
})

test('createImportHttpFetch: redirect=manual 遇到非法 statusMessage 时安全清洗并正常返回（不抛未捕获异常或挂起）', async () => {
  const fake = createFakeClientRequest()
  const httpFetch = createImportHttpFetch({
    netRequest: () => fake.req,
  })

  const promise = httpFetch('https://y.qq.com/share/bad-status-msg', {
    method: 'GET',
    redirect: 'manual',
  })

  const incoming = new EventEmitter() as EventEmitter & {
    statusCode: number
    statusMessage: string
    headers: Record<string, string[]>
  }
  incoming.statusCode = 200
  incoming.statusMessage = '成功\r\nOK\u0000'
  incoming.headers = { 'content-type': ['text/plain; charset=utf-8'] }

  fake.emitter.emit('response', incoming)
  incoming.emit('data', Buffer.from('payload-ok'))
  incoming.emit('end')

  const res = await promise
  assert.equal(res.status, 200)
  assert.equal(res.statusText, 'OK')
  assert.equal(await res.text(), 'payload-ok')
})
