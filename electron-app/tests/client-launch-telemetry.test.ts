import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  CLIENT_TELEMETRY_FILENAME,
  detectInstallType,
  normalizeAppVersion,
  resolveOrCreateInstallId,
} from '../electron/clientIdentity'
import { LEGACY_CHKSZ_KEY_STORAGE } from '../src/services/appSettings'
import {
  CLIENT_LAUNCH_TELEMETRY_KEY,
  ClientLaunchTelemetryService,
  DEFAULT_CLIENT_TELEMETRY_BASE_URL,
  formatBeijingDate,
  normalizeLaunchAppVersion,
  resolveClientLaunchBaseUrl,
  type ClientLaunchTelemetryInfo,
  type ClientLaunchTelemetryPayload,
} from '../src/services/clientLaunchTelemetry'
import { MemoryStorage } from '../src/services/storage'

const STRICT_PAYLOAD_KEYS = [
  'appVersion',
  'arch',
  'clientEventId',
  'installId',
  'installType',
  'isExistingClient',
  'osVersion',
  'platform',
  'trigger',
  'versionCode',
]

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const INSTALL_ID = '11111111-2222-4333-8444-555555555555'

function makeUuidSeq(prefix = 'aaaaaaaa-bbbb-4ccc-8ddd-') {
  let seq = 1
  return () => `${prefix}${String(seq++).padStart(12, '0')}`
}

function makeInfo(overrides: Partial<ClientLaunchTelemetryInfo> = {}): ClientLaunchTelemetryInfo {
  return {
    installId: INSTALL_ID,
    appVersion: '2.3.24',
    osVersion: 'Windows 10.0.22631',
    arch: 'x64',
    installType: 'nsis',
    isPackaged: true,
    ...overrides,
  }
}

function okLaunchResponse(eventType = 'install', duplicate = false): Response {
  return new Response(
    JSON.stringify({
      code: 0,
      data: { accepted: true, duplicate, eventType },
      message: 'ok',
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: ClientLaunchTelemetryPayload
}

function createMockFetch(
  handler: (req: RecordedRequest, index: number) => Response | Promise<Response>,
) {
  const requests: RecordedRequest[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headersObj: Record<string, string> = {}
    if (init?.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headersObj[k.toLowerCase()] = v
      })
    } else if (Array.isArray(init?.headers)) {
      for (const [k, v] of init.headers) {
        headersObj[k.toLowerCase()] = v
      }
    } else if (init?.headers != null) {
      for (const [k, v] of Object.entries(init.headers)) {
        headersObj[k.toLowerCase()] = String(v)
      }
    }
    const rawBody = typeof init?.body === 'string' ? init.body : ''
    const parsed = JSON.parse(rawBody) as ClientLaunchTelemetryPayload
    const recorded: RecordedRequest = { url, method, headers: headersObj, body: parsed }
    requests.push(recorded)
    return handler(recorded, requests.length - 1)
  }
  return { fetchImpl, requests }
}

test('baseUrl 校验与北京时间自然日转换', () => {
  assert.equal(resolveClientLaunchBaseUrl(undefined), DEFAULT_CLIENT_TELEMETRY_BASE_URL)
  assert.equal(resolveClientLaunchBaseUrl(''), DEFAULT_CLIENT_TELEMETRY_BASE_URL)
  assert.equal(
    resolveClientLaunchBaseUrl('https://custom.example.com/api///'),
    'https://custom.example.com/api',
  )
  assert.equal(
    resolveClientLaunchBaseUrl('http://user:pass@evil.example.com/api'),
    DEFAULT_CLIENT_TELEMETRY_BASE_URL,
  )
  assert.equal(
    resolveClientLaunchBaseUrl('ftp://example.com/api'),
    DEFAULT_CLIENT_TELEMETRY_BASE_URL,
  )
  assert.equal(
    resolveClientLaunchBaseUrl('not-a-valid-url'),
    DEFAULT_CLIENT_TELEMETRY_BASE_URL,
  )
  assert.ok(!DEFAULT_CLIENT_TELEMETRY_BASE_URL.includes(':8787'))

  // 北京时间跨日边界：UTC 15:59:59 仍是当天 23:59:59，UTC 16:00:00 进入次日 00:00:00
  assert.equal(formatBeijingDate(Date.parse('2026-12-16T15:59:59.000Z')), '2026-12-16')
  assert.equal(formatBeijingDate(Date.parse('2026-12-16T16:00:00.000Z')), '2026-12-17')
})

test('首次启动（新用户）：严格 10 字段、isExistingClient=false 且未登录可正常上报', async () => {
  const storage = new MemoryStorage()
  const { fetchImpl, requests } = createMockFetch(() => okLaunchResponse('install'))
  const service = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo(),
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 0,
  })

  const ok = await service.reportColdStart()
  assert.equal(ok, true)
  assert.equal(requests.length, 1)

  const req = requests[0]
  assert.equal(req.url, `${DEFAULT_CLIENT_TELEMETRY_BASE_URL}/public/client/launch`)
  assert.equal(req.method, 'POST')
  assert.equal(req.headers['content-type'], 'application/json')
  assert.equal(req.headers['authorization'], undefined)

  assert.deepEqual(Object.keys(req.body).sort(), STRICT_PAYLOAD_KEYS)
  assert.match(req.body.clientEventId, UUID_V4_RE)
  assert.equal(req.body.installId, INSTALL_ID)
  assert.equal(req.body.platform, 'windows')
  assert.equal(req.body.appVersion, '2.3.24')
  assert.equal(req.body.versionCode, 0)
  assert.equal(req.body.osVersion, 'Windows 10.0.22631')
  assert.equal(req.body.arch, 'x64')
  assert.equal(req.body.installType, 'nsis')
  assert.equal(req.body.trigger, 'cold_start')
  assert.equal(req.body.isExistingClient, false)

  const state = service.getPersistedState()
  assert.equal(state.initialized, true)
  assert.equal(state.installId, INSTALL_ID)
  assert.equal(state.lastActiveDate, '2026-12-16')
  assert.equal(state.pendingEvent, null)
})

test('首次启动（存量老用户）：检测到本地旧数据时首条带 isExistingClient=true，后续启动为 false', async () => {
  for (const [key, value] of [
    ['auth_token', 'old-jwt-token'],
    [LEGACY_CHKSZ_KEY_STORAGE, 'legacy-key-123'],
    ['play_history', '[{"id":"2"}]'],
    ['settings_theme_mode', 'dark'],
  ] as const) {
    const storage = new MemoryStorage()
    storage.setString(key, value)
    const { fetchImpl, requests } = createMockFetch(() => okLaunchResponse('legacy_adopt'))

    const service = new ClientLaunchTelemetryService({
      storage,
      fetchImpl,
      telemetryInfoProvider: async () => makeInfo(),
      now: () => Date.parse('2026-12-16T08:00:00.000Z'),
      uuidProvider: makeUuidSeq(),
      retryDelayMs: 0,
    })

    const firstOk = await service.reportColdStart()
    assert.equal(firstOk, true)
    assert.equal(requests[0].body.isExistingClient, true, `expected existing client for ${key}`)

    const secondOk = await service.reportColdStart()
    assert.equal(secondOk, true)
    assert.equal(requests[1].body.isExistingClient, false, `subsequent launch should be false for ${key}`)
    assert.notEqual(requests[1].body.clientEventId, requests[0].body.clientEventId)
  }
})

test('离线失败 / 5xx / 429 保留同一 clientEventId 并在退避后重试成功', async () => {
  const storage = new MemoryStorage()
  let nowMs = Date.parse('2026-12-16T08:00:00.000Z')
  let attempt = 0
  const { fetchImpl, requests } = createMockFetch(() => {
    attempt += 1
    if (attempt === 1) throw new TypeError('network down')
    if (attempt === 2) return new Response('rate limit', { status: 429 })
    if (attempt === 3) return new Response('server error', { status: 503 })
    return okLaunchResponse('install', false)
  })

  const service = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo(),
    now: () => nowMs,
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 30_000,
  })

  // 首次冷启动断网失败
  assert.equal(await service.reportColdStart(), false)
  assert.equal(requests.length, 1)
  const originalEventId = requests[0].body.clientEventId
  assert.equal(service.getPersistedState().pendingEvent?.clientEventId, originalEventId)
  assert.equal(service.getPersistedState().lastActiveDate, '')

  // 退避窗口内触发应防抖跳过
  nowMs += 10_000
  assert.equal(await service.onForegroundOrOnline(), false)
  assert.equal(requests.length, 1)

  // 过第 1 次退避窗口（30s）：命中 429 仍保留 pendingEvent
  nowMs += 25_000
  assert.equal(await service.onForegroundOrOnline(), false)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].body.clientEventId, originalEventId)
  assert.equal(service.getPersistedState().pendingEvent?.clientEventId, originalEventId)

  // 过第 2 次退避窗口（60s）：命中 503 仍保留 pendingEvent
  nowMs += 65_000
  assert.equal(await service.reportDailyActiveIfNeeded(), false)
  assert.equal(requests.length, 3)
  assert.equal(requests[2].body.clientEventId, originalEventId)

  // 过第 3 次退避窗口（120s）：成功，清空 pendingEvent 并写入 lastActiveDate
  nowMs += 125_000
  assert.equal(await service.onForegroundOrOnline(), true)
  assert.equal(requests.length, 4)
  assert.equal(requests[3].body.clientEventId, originalEventId)
  assert.equal(service.getPersistedState().pendingEvent, null)
  assert.equal(service.getPersistedState().lastActiveDate, '2026-12-16')
})

test('HTTP 400 丢弃畸形 pendingEvent 防死循环，且同日不再重复重发', async () => {
  const storage = new MemoryStorage()
  const { fetchImpl, requests } = createMockFetch(
    () => new Response(JSON.stringify({ code: 400, message: 'bad request' }), { status: 400 }),
  )

  const service = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo(),
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 0,
  })

  assert.equal(await service.reportColdStart(), false)
  assert.equal(requests.length, 1)
  assert.equal(service.getPersistedState().pendingEvent, null)
  assert.equal(service.getPersistedState().lastActiveDate, '')

  // 同日再次切前台/联网不死循环重发
  assert.equal(await service.onForegroundOrOnline(), false)
  assert.equal(requests.length, 1)
})

test('同北京时间自然日不重复触发 daily_active，跨自然日触发 daily_active', async () => {
  const storage = new MemoryStorage()
  let nowMs = Date.parse('2026-12-16T15:59:00.000Z') // 北京时间 2026-12-16 23:59:00
  const { fetchImpl, requests } = createMockFetch(() => okLaunchResponse('launch'))

  const service = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo(),
    now: () => nowMs,
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 0,
  })

  assert.equal(await service.reportColdStart(), true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].body.trigger, 'cold_start')

  // 同日 30 秒后（23:59:30）切前台：不重复发送
  nowMs = Date.parse('2026-12-16T15:59:30.000Z')
  assert.equal(await service.onForegroundOrOnline(), false)
  assert.equal(requests.length, 1)

  // 跨过北京时间午夜（00:00:01）：触发 daily_active
  nowMs = Date.parse('2026-12-16T16:00:01.000Z')
  assert.equal(await service.onForegroundOrOnline(), true)
  assert.equal(requests.length, 2)
  assert.equal(requests[1].body.trigger, 'daily_active')
  assert.equal(requests[1].body.isExistingClient, false)
  assert.notEqual(requests[1].body.clientEventId, requests[0].body.clientEventId)
  assert.equal(service.getPersistedState().lastActiveDate, '2026-12-17')

  // 当天再次触发：不重复发送
  nowMs = Date.parse('2026-12-17T02:00:00.000Z')
  assert.equal(await service.reportDailyActiveIfNeeded(), false)
  assert.equal(requests.length, 2)
})

test('未打包开发态（isPackaged=false）默认跳过上报，显式 allowUnpackaged 时允许上报', async () => {
  const storage = new MemoryStorage()
  const { fetchImpl, requests } = createMockFetch(() => okLaunchResponse('launch'))

  const devService = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo({ isPackaged: false }),
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
  })

  assert.equal(await devService.reportColdStart(), false)
  assert.equal(await devService.onForegroundOrOnline(), false)
  assert.equal(requests.length, 0)
  assert.equal(storage.getString(CLIENT_LAUNCH_TELEMETRY_KEY), null)

  const debugService = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo({ isPackaged: false }),
    allowUnpackaged: true,
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
  })

  assert.equal(await debugService.reportColdStart(), true)
  assert.equal(requests.length, 1)
})

test('已登录时可选携带 Authorization: Bearer <token>，未登录时不带该请求头仍正常上报', async () => {
  const storage = new MemoryStorage()
  let currentToken: string | null = 'jwt-token-abc'
  const { fetchImpl, requests } = createMockFetch(() => okLaunchResponse('launch'))

  const service = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    tokenProvider: () => currentToken,
    telemetryInfoProvider: async () => makeInfo(),
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 0,
  })

  assert.equal(await service.reportColdStart(), true)
  assert.equal(requests[0].headers['authorization'], 'Bearer jwt-token-abc')

  currentToken = null
  assert.equal(await service.reportColdStart(), true)
  assert.equal(requests[1].headers['authorization'], undefined)

  // http:// 覆盖地址不得明文附带 Authorization 请求头
  const httpFetch = createMockFetch(() => okLaunchResponse('launch'))
  const httpService = new ClientLaunchTelemetryService({
    storage: new MemoryStorage(),
    baseUrl: 'http://127.0.0.1:8080/api',
    fetchImpl: httpFetch.fetchImpl,
    tokenProvider: () => 'jwt-token-abc',
    telemetryInfoProvider: async () => makeInfo(),
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 0,
  })
  assert.equal(await httpService.reportColdStart(), true)
  assert.equal(httpFetch.requests.length, 1)
  assert.equal(httpFetch.requests[0].headers['authorization'], undefined)
})

test('daily_active 在途时调用 reportColdStart 不会被吞掉，串行补发 cold_start', async () => {
  const storage = new MemoryStorage()
  let releaseDailyFetch: (() => void) | null = null
  const dailyGate = new Promise<void>((resolve) => {
    releaseDailyFetch = resolve
  })

  const { fetchImpl, requests } = createMockFetch(async (_req, index) => {
    if (index === 0) {
      await dailyGate
    }
    return okLaunchResponse('launch')
  })

  const service = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo(),
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 0,
  })

  const dailyPromise = service.onForegroundOrOnline()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(requests.length, 1)
  assert.equal(requests[0].body.trigger, 'daily_active')

  // daily_active 尚未返回时触发冷启动上报，应排队并在其后串行执行
  const coldPromise = service.reportColdStart()
  releaseDailyFetch!()

  const [dailyOk, coldOk] = await Promise.all([dailyPromise, coldPromise])
  assert.equal(dailyOk, true)
  assert.equal(coldOk, true)
  assert.equal(requests.length, 2)
  assert.equal(requests[0].body.trigger, 'daily_active')
  assert.equal(requests[1].body.trigger, 'cold_start')
  assert.notEqual(requests[1].body.clientEventId, requests[0].body.clientEventId)
})

test('非 408/429 的 4xx 丢弃 pendingEvent 且不卡死次日 daily_active；408 保留重试', async () => {
  for (const status of [401, 403, 404, 422]) {
    const storage = new MemoryStorage()
    let nowMs = Date.parse('2026-12-16T08:00:00.000Z')
    let callCount = 0
    const { fetchImpl, requests } = createMockFetch(() => {
      callCount += 1
      if (callCount === 1) return new Response('rejected', { status })
      return okLaunchResponse('launch')
    })

    const service = new ClientLaunchTelemetryService({
      storage,
      fetchImpl,
      telemetryInfoProvider: async () => makeInfo(),
      now: () => nowMs,
      uuidProvider: makeUuidSeq(),
      retryDelayMs: 0,
    })

    assert.equal(await service.reportColdStart(), false)
    assert.equal(service.getPersistedState().pendingEvent, null, `status ${status} should drop pending`)

    // 同日不死循环重发
    assert.equal(await service.onForegroundOrOnline(), false)
    assert.equal(requests.length, 1)

    // 次日可正常发送 daily_active
    nowMs = Date.parse('2026-12-17T08:00:00.000Z')
    assert.equal(await service.onForegroundOrOnline(), true)
    assert.equal(requests.length, 2)
    assert.equal(requests[1].body.trigger, 'daily_active')
  }

  // HTTP 408 属于可重试错误，应保留 pendingEvent
  const storage408 = new MemoryStorage()
  let attempt = 0
  const mock408 = createMockFetch(() => {
    attempt += 1
    if (attempt === 1) return new Response('timeout', { status: 408 })
    return okLaunchResponse('launch')
  })
  const service408 = new ClientLaunchTelemetryService({
    storage: storage408,
    fetchImpl: mock408.fetchImpl,
    telemetryInfoProvider: async () => makeInfo(),
    now: () => Date.parse('2026-12-16T08:00:00.000Z'),
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 0,
  })
  assert.equal(await service408.reportColdStart(), false)
  const pendingId = service408.getPersistedState().pendingEvent?.clientEventId
  assert.ok(pendingId)
  assert.equal(await service408.onForegroundOrOnline(), true)
  assert.equal(mock408.requests[1].body.clientEventId, pendingId)
})

test('离线失败后自动按退避定时器重试送达，不依赖外部事件再次触发', async () => {
  const storage = new MemoryStorage()
  let attempt = 0
  const { fetchImpl, requests } = createMockFetch(() => {
    attempt += 1
    if (attempt === 1) throw new TypeError('offline')
    return okLaunchResponse('install')
  })

  const service = new ClientLaunchTelemetryService({
    storage,
    fetchImpl,
    telemetryInfoProvider: async () => makeInfo(),
    uuidProvider: makeUuidSeq(),
    retryDelayMs: 25,
  })

  try {
    assert.equal(await service.reportColdStart(), false)
    assert.equal(requests.length, 1)
    const eventId = requests[0].body.clientEventId
    assert.equal(service.getPersistedState().pendingEvent?.clientEventId, eventId)

    // 等待退避定时器自动触发重试
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(requests.length, 2)
    assert.equal(requests[1].body.clientEventId, eventId)
    assert.equal(service.getPersistedState().pendingEvent, null)
    assert.ok(service.getPersistedState().lastActiveDate !== '')
  } finally {
    service.dispose()
  }
})

test('主进程 clientIdentity 持久化、损坏恢复、installType 判定与版本号清洗', () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'imusic-client-id-'))
  try {
    const first = resolveOrCreateInstallId(tmpDir)
    assert.match(first, UUID_V4_RE)
    const second = resolveOrCreateInstallId(tmpDir)
    assert.equal(second, first)

    const saved = JSON.parse(
      readFileSync(path.join(tmpDir, CLIENT_TELEMETRY_FILENAME), 'utf8'),
    ) as { installId: string }
    assert.equal(saved.installId, first)

    // 损坏 JSON 时安全降级重建合法 UUID v4
    writeFileSync(path.join(tmpDir, CLIENT_TELEMETRY_FILENAME), '{broken', 'utf8')
    const recovered = resolveOrCreateInstallId(tmpDir)
    assert.match(recovered, UUID_V4_RE)
    assert.notEqual(recovered, first)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }

  assert.equal(normalizeAppVersion('v2.3.24'), '2.3.24')
  assert.equal(normalizeAppVersion('2.3.24+7'), '2.3.24')
  assert.equal(normalizeAppVersion('invalid'), '')
  const overlongVersion = '1234567890.1234567890.12345'
  assert.equal(normalizeAppVersion(overlongVersion), '')
  assert.equal(normalizeLaunchAppVersion(overlongVersion), '')

  assert.equal(
    detectInstallType({
      isPackaged: true,
      platform: 'win32',
      execPath: 'D:\\Apps\\IMusic\\IMusic.exe',
      env: { PORTABLE_EXECUTABLE_DIR: 'D:\\Portable' },
    }),
    'portable',
  )
  assert.equal(
    detectInstallType({
      isPackaged: true,
      platform: 'win32',
      execPath: 'D:\\CustomDir\\IMusic\\IMusic.exe',
      env: {},
      readDirNames: () => ['IMusic.exe', 'Uninstall IMusic.exe'],
    }),
    'nsis',
  )
  assert.equal(
    detectInstallType({
      isPackaged: true,
      platform: 'win32',
      execPath: 'D:\\Tools\\IMusic-2.3.24\\IMusic.exe',
      env: {},
      readDirNames: () => ['IMusic.exe', 'resources'],
    }),
    'portable',
  )
  assert.equal(
    detectInstallType({
      isPackaged: false,
      platform: 'win32',
      execPath: 'D:\\repo\\node_modules\\electron\\dist\\electron.exe',
      env: {},
    }),
    'unknown',
  )
})
