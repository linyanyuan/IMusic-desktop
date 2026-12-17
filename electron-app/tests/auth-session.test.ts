import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import type * as TS from 'typescript'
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

test('register 与 registerRequest 带 inviteCode 时在请求体中透传并裁剪空白', async () => {
  const requests: Request[] = []
  const auth = new AuthService({
    storage: new MemoryStorage(),
    fetchImpl: async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({ token: 'tok-invite', user }, { status: 201 })
    },
  })

  await auth.register('listener', 'pw', '昵称', '  AB12-CD34-EF56  ')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'POST')
  assert.ok(requests[0].url.endsWith('/auth/register'))
  assert.deepEqual(await requests[0].json(), {
    username: 'listener',
    password: 'pw',
    nickname: '昵称',
    inviteCode: 'AB12-CD34-EF56',
  })

  const rawResult = await auth.registerRequest('listener2', 'pw2', undefined, ' ZX98-YW76-VU54 ')
  assert.equal(rawResult.token, 'tok-invite')
  assert.equal(requests.length, 2)
  const rawBody = (await requests[1].json()) as Record<string, unknown>
  assert.deepEqual(rawBody, {
    username: 'listener2',
    password: 'pw2',
    inviteCode: 'ZX98-YW76-VU54',
  })
  assert.equal(Object.hasOwn(rawBody, 'nickname'), false)
})

test('register 与 registerRequest 的 inviteCode 为空或纯空白时，请求体不传 inviteCode 字段', async () => {
  for (const inviteCode of [undefined, '', '   ']) {
    const requests: Request[] = []
    const auth = new AuthService({
      storage: new MemoryStorage(),
      fetchImpl: async (input, init) => {
        requests.push(new Request(input, init))
        return Response.json({ token: 'tok-empty', user }, { status: 201 })
      },
    })

    await auth.register('listener', 'pw', undefined, inviteCode)
    await auth.registerRequest('listener', 'pw', '昵称', inviteCode)

    assert.equal(requests.length, 2)
    const registerBody = (await requests[0].json()) as Record<string, unknown>
    const requestBody = (await requests[1].json()) as Record<string, unknown>
    assert.deepEqual(registerBody, { username: 'listener', password: 'pw' })
    assert.deepEqual(requestBody, { username: 'listener', password: 'pw', nickname: '昵称' })
    assert.equal(Object.hasOwn(registerBody, 'inviteCode'), false)
    assert.equal(Object.hasOwn(requestBody, 'inviteCode'), false)
  }
})

for (const [status, code] of [
  [400, 'INVITE_CODE_REQUIRED'],
  [403, 'INVALID_INVITE_CODE'],
  [429, 'RATE_LIMITED'],
] as const) {
  test(`register 返回 ${status} ${code} 时正确解析 ApiError.code，且不进入登录态或误触失效`, async () => {
    const storage = new MemoryStorage()
    const auth = new AuthService({
      storage,
      fetchImpl: async () => Response.json({ code, error: 'invite rejected' }, { status }),
    })

    await assert.rejects(
      auth.register('listener', 'pw', undefined, 'BAD-CODE'),
      (error) => error instanceof ApiError && error.status === status && error.code === code,
    )
    assert.equal(auth.isLoggedIn, false)
    assert.equal(auth.getSnapshot().invalidated, undefined)
    assert.equal(auth.sessionVersion, 0)
    assert.equal(storage.getString(AUTH_TOKEN_KEY), null)
  })
}

test('存在预置离线 AUTH_TOKEN_KEY 时，注册返回 403 INVALID_INVITE_CODE 不带 Authorization 头、不清除 storage、不触发 onAccountLibraryCleared', async () => {
  const storage = new MemoryStorage()
  storage.setString(AUTH_TOKEN_KEY, 'offline-token')
  let cleared = 0
  const requests: Request[] = []
  const auth = new AuthService({
    storage,
    onAccountLibraryCleared: () => { cleared++ },
    fetchImpl: async (input, init) => {
      requests.push(new Request(input, init))
      if (String(input).endsWith('/me')) {
        throw new TypeError('offline')
      }
      return Response.json({ code: 'INVALID_INVITE_CODE', error: 'invite rejected' }, { status: 403 })
    },
  })

  assert.equal(await auth.restoreStoredAuth(), false)
  assert.equal(storage.getString(AUTH_TOKEN_KEY), 'offline-token')

  await assert.rejects(
    auth.register('listener', 'pw', undefined, 'BAD-CODE'),
    (error) => error instanceof ApiError && error.status === 403 && error.code === 'INVALID_INVITE_CODE',
  )

  const registerRequest = requests.find((req) => req.url.endsWith('/auth/register'))
  assert.ok(registerRequest != null)
  assert.equal(registerRequest.method, 'POST')
  assert.equal(registerRequest.headers.get('Authorization'), null)
  assert.equal(storage.getString(AUTH_TOKEN_KEY), 'offline-token')
  assert.equal(cleared, 0)
  assert.equal(auth.isLoggedIn, false)
  assert.equal(auth.getSnapshot().invalidated, undefined)
})

const PACKAGE_ROOT = existsSync(path.resolve(process.cwd(), 'src/views/SettingsView.tsx'))
  ? process.cwd()
  : path.resolve(process.cwd(), 'electron-app')
const SETTINGS_VIEW_FILE = path.resolve(PACKAGE_ROOT, 'src/views/SettingsView.tsx')
const ts = createRequire(path.resolve(PACKAGE_ROOT, 'package.json'))(
  'typescript',
) as typeof import('typescript')

interface ElementLike {
  type: unknown
  props: Record<string, unknown>
}

function collectElements(node: unknown, out: ElementLike[] = []): ElementLike[] {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out)
    return out
  }
  const el = node as ElementLike
  if (el.type !== undefined) {
    out.push(el)
    collectElements(el.props?.['children'], out)
  }
  return out
}

function loadSettingsViewModule() {
  const values: unknown[] = []
  const deps: Array<readonly unknown[] | undefined> = []
  let slot = 0

  const sameDeps = (
    prev: readonly unknown[] | undefined,
    next: readonly unknown[] | undefined,
  ): boolean => {
    if (prev == null || next == null) return false
    if (prev.length !== next.length) return false
    return prev.every((value, index) => Object.is(value, next[index]))
  }

  const reactStub = {
    Fragment: Symbol.for('react.fragment'),
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
      const merged: Record<string, unknown> = { ...(props ?? {}) }
      if (children.length === 1) merged['children'] = children[0]
      else if (children.length > 1) merged['children'] = children
      return { type, props: merged }
    },
    useState<T>(initial: T) {
      const index = slot++
      if (!(index in values)) values[index] = initial
      const set = (next: T | ((prev: T) => T)) => {
        values[index] =
          typeof next === 'function' ? (next as (prev: T) => T)(values[index] as T) : next
      }
      return [values[index] as T, set] as const
    },
    useRef<T>(initial: T) {
      const index = slot++
      if (!(index in values)) values[index] = { current: initial }
      return values[index] as { current: T }
    },
    useCallback<T>(fn: T, nextDeps?: readonly unknown[]) {
      const index = slot++
      if (!sameDeps(deps[index], nextDeps)) {
        values[index] = fn
        deps[index] = nextDeps
      }
      return values[index] as T
    },
    useEffect() {
      slot++
    },
  }

  const iconStub = () => null
  const lucideStub = new Proxy({}, { get: () => iconStub })
  const loginCalls: Array<{
    username: string
    password: string
  }> = []
  let nextLoginImpl: (
    username: string,
    password: string,
  ) => Promise<void> = async (username, password) => {
    loginCalls.push({ username, password })
  }
  const registerCalls: Array<{
    username: string
    password: string
    nickname?: string
    inviteCode?: string
  }> = []
  let nextRegisterImpl: (
    username: string,
    password: string,
    nickname?: string,
    inviteCode?: string,
  ) => Promise<void> = async (username, password, nickname, inviteCode) => {
    registerCalls.push({ username, password, nickname, inviteCode })
  }
  const logoutCalls: number[] = []
  let nextLogoutImpl: () => Promise<void> = async () => {
    logoutCalls.push(Date.now())
    authStub.user = null
    authStub.isLoggedIn = false
    authStub.sessionVersion += 1
  }

  const authStub = {
    user: null as { id: number; username: string; nickname: string } | null,
    isLoggedIn: false,
    sessionVersion: 0,
    getSnapshot: () => ({ user: authStub.user, token: null, isLoading: false }),
    login: async (username: string, password: string) => {
      await nextLoginImpl(username, password)
    },
    register: async (
      username: string,
      password: string,
      nickname?: string,
      inviteCode?: string,
    ) => {
      await nextRegisterImpl(username, password, nickname, inviteCode)
    },
    logout: async () => {
      await nextLogoutImpl()
    },
    uploadAvatar: async () => ({}),
  }

  const source = readFileSync(SETTINGS_VIEW_FILE, 'utf8')
  const sf = ts.createSourceFile(
    SETTINGS_VIEW_FILE,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  )
  let accountErrorFnText: string | null = null
  const visit = (node: TS.Node): void => {
    if (
      accountErrorFnText == null &&
      ts.isFunctionDeclaration(node) &&
      node.name?.text === 'accountErrorMessage' &&
      node.body != null
    ) {
      accountErrorFnText = `function accountErrorMessage(${node.parameters.map((p) => p.getText(sf)).join(', ')}): ${node.type?.getText(sf) ?? 'string'} ${node.body.getText(sf)}`
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  assert.ok(accountErrorFnText != null, 'SettingsView.tsx 必须定义 accountErrorMessage')

  const accountErrorCode = ts.transpileModule(`${accountErrorFnText}\nreturn accountErrorMessage;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const accountErrorMessage = (
    new Function('ApiError', accountErrorCode) as (
      apiErrorCtor: typeof ApiError,
    ) => (error: unknown, mode: 'login' | 'register') => string
  )(ApiError)

  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.React,
    },
    fileName: SETTINGS_VIEW_FILE,
  }).outputText

  const moduleObj: { exports: { SettingsView?: () => unknown } } = { exports: {} }
  const customRequire = (specifier: string): unknown => {
    if (specifier === 'react') return reactStub
    if (specifier === 'lucide-react') return lucideStub
    if (specifier.endsWith('/UserAvatar')) return { UserAvatar: () => null }
    if (specifier.endsWith('/TasteGenreChips')) return { TasteGenreChips: () => null }
    if (specifier.endsWith('/SettingsShortcuts')) return { SettingsShortcuts: () => null }
    if (specifier.endsWith('/hooks')) {
      return {
        useAuth: () => authStub,
        useLibrary: () => ({
          likedSongs: [],
          playlists: [],
          loadLibrary: async () => {},
        }),
        useSettings: () => ({
          getSnapshot: () => ({
            cacheDirectory: '',
            cacheAutoCleanupEnabled: false,
            cacheRetentionDays: 7,
            lyricsFontSize: 16,
            lyricsColorValue: 0xff1ed760,
            chkszApiKeys: [],
            themeMode: 'dark',
            downloadQuality: 'lossless',
          }),
          getChkszApiKeys: () => [],
          setChkszApiKeys: () => {},
          setThemeMode: () => {},
          setDownloadQuality: () => {},
          setCacheDirectory: () => {},
          setLyricsFontSize: () => {},
          setLyricsColorValue: () => {},
        }),
        useTastePreferences: () => ({
          get: () => ({ genres: [] }),
          set: () => {},
          clear: () => {},
        }),
        useTasteSync: () => ({
          getSnapshot: () => ({ status: 'guest', error: null, pending: false }),
          retry: async () => {},
        }),
      }
    }
    if (specifier.endsWith('/genres')) return { MAX_TASTE_GENRES: 5 }
    if (specifier.endsWith('/chksz')) return { verifyChkszKey: async () => ({ ok: true, message: '' }) }
    if (specifier.endsWith('/auth')) return { ApiError }
    if (specifier.endsWith('/appSettings')) return { BUILD_TIME_CHKSZ_API_KEY: '' }
    if (specifier.endsWith('/chkszKeyPool')) {
      return { CHKSZ_DAILY_QUOTA_PER_KEY: 100, CHKSZ_KEY_COOLDOWN_MS: 60000 }
    }
    if (specifier.endsWith('/format')) return { formatBytes: () => '0 B' }
    if (specifier.endsWith('/errorMessage')) return { formatUserError: () => '' }
    if (specifier.endsWith('/offlineCache')) return { formatCacheDirectorySwitchMessage: () => '' }
    if (specifier.endsWith('/downloadManager')) return { refreshCompletedDownloads: async () => {} }
    if (specifier.endsWith('/route')) {
      return { DeskRoute: { Downloads: 'downloads' }, useOptionalRoute: () => null }
    }
    if (specifier.endsWith('/color')) return { argbToCss: () => '#1ed760' }
    if (specifier.endsWith('/update')) {
      return {
        checkForUpdate: async () => {},
        clampProgressRatio: () => null,
        installAndQuit: async () => {},
        reopenUpdateDialog: () => {},
        useAppVersion: () => '2.3.26',
        useUpdateState: () => ({ kind: 'idle' }),
      }
    }
    return {}
  }

  vm.runInNewContext(
    `(function(require, module, exports, React) {\n${transpiled}\n})`,
    { window: undefined },
  )(customRequire, moduleObj, moduleObj.exports, reactStub)

  const SettingsView = moduleObj.exports.SettingsView
  assert.ok(typeof SettingsView === 'function', '必须能加载 SettingsView 组件')

  return {
    accountErrorMessage,
    authStub,
    loginCalls,
    registerCalls,
    logoutCalls,
    setNextLoginImpl(fn: typeof nextLoginImpl) {
      nextLoginImpl = fn
    },
    setNextRegisterImpl(fn: typeof nextRegisterImpl) {
      nextRegisterImpl = fn
    },
    setNextLogoutImpl(fn: typeof nextLogoutImpl) {
      nextLogoutImpl = fn
    },
    render() {
      slot = 0
      return SettingsView()
    },
  }
}

test('SettingsView accountErrorMessage 正确映射邀请码与限流错误码并保留既有映射', () => {
  const { accountErrorMessage } = loadSettingsViewModule()
  assert.equal(
    accountErrorMessage(new ApiError(400, JSON.stringify({ code: 'INVITE_CODE_REQUIRED' })), 'register'),
    '请填写邀请码',
  )
  assert.equal(
    accountErrorMessage(new ApiError(403, JSON.stringify({ code: 'INVALID_INVITE_CODE' })), 'register'),
    '邀请码无效、名额已满或已过期',
  )
  assert.equal(
    accountErrorMessage(new ApiError(429, JSON.stringify({ code: 'RATE_LIMITED' })), 'register'),
    '操作太频繁，请稍后再试',
  )
  assert.equal(
    accountErrorMessage(new ApiError(400, JSON.stringify({ error: 'bad username' })), 'register'),
    '账号需为 2–32 位字母、数字、下划线或短横线，密码需为 6–128 位',
  )
  assert.equal(
    accountErrorMessage(new ApiError(409, '{}'), 'register'),
    '该账号已注册，请直接登录',
  )
  assert.equal(
    accountErrorMessage(new ApiError(401, JSON.stringify({ code: 'ACCOUNT_DISABLED' })), 'login'),
    '账号已被禁用，请联系管理员解封',
  )
  // 无 code 的 403 不误报邀请码错误
  assert.equal(accountErrorMessage(new ApiError(403, '{}'), 'register'), '注册失败，请重试')
  assert.equal(accountErrorMessage(new ApiError(403, 'Forbidden'), 'register'), '注册失败，请重试')
  assert.equal(accountErrorMessage(new ApiError(403, '{}'), 'login'), '登录失败，请重试')
  // 401、5xx 与网络异常
  assert.equal(
    accountErrorMessage(new ApiError(401, '{}'), 'login'),
    '账号或密码不正确，请重新输入',
  )
  assert.equal(
    accountErrorMessage(new ApiError(401, JSON.stringify({ error: 'unauthorized' })), 'register'),
    '账号或密码不正确，请重新输入',
  )
  assert.equal(
    accountErrorMessage(new ApiError(500, '{}'), 'login'),
    '服务器暂时不可用，请稍后再试',
  )
  assert.equal(
    accountErrorMessage(new ApiError(503, 'Service Unavailable'), 'register'),
    '服务器暂时不可用，请稍后再试',
  )
  assert.equal(
    accountErrorMessage(new TypeError('Failed to fetch'), 'login'),
    '无法连接服务器，请检查网络后重试',
  )
  const abortError = new Error('The operation was aborted')
  abortError.name = 'AbortError'
  assert.equal(
    accountErrorMessage(abortError, 'register'),
    '无法连接服务器，请检查网络后重试',
  )
  // code 优先于 HTTP 状态码的交叉用例
  assert.equal(
    accountErrorMessage(new ApiError(400, JSON.stringify({ code: 'INVITE_CODE_REQUIRED' })), 'register'),
    '请填写邀请码',
  )
  assert.equal(
    accountErrorMessage(new ApiError(403, JSON.stringify({ code: 'ACCOUNT_DISABLED' })), 'login'),
    '账号已被禁用，请联系管理员解封',
  )
  assert.equal(
    accountErrorMessage(new ApiError(409, JSON.stringify({ code: 'INVALID_INVITE_CODE' })), 'register'),
    '邀请码无效、名额已满或已过期',
  )
  assert.equal(
    accountErrorMessage(new ApiError(500, JSON.stringify({ code: 'INVALID_INVITE_CODE' })), 'register'),
    '邀请码无效、名额已满或已过期',
  )
  assert.equal(
    accountErrorMessage(new ApiError(429, JSON.stringify({ code: 'INVITE_CODE_REQUIRED' })), 'register'),
    '请填写邀请码',
  )
  assert.equal(
    accountErrorMessage(new ApiError(401, JSON.stringify({ code: 'INVALID_INVITE_CODE' })), 'register'),
    '邀请码无效、名额已满或已过期',
  )
})

test('SettingsView 注册表单仅在 register 模式展示邀请码输入，校验空邀请码并在成功后清空', async () => {
  const view = loadSettingsViewModule()

  const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  let elements = collectElements(view.render())
  assert.equal(
    elements.some((el) => el.props['ariaLabel'] === '邀请码'),
    false,
    'login 模式不应展示邀请码输入框',
  )

  const registerTab = elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')
  assert.ok(registerTab != null, '必须存在注册模式切换按钮')
  ;(registerTab.props['onClick'] as () => void)()

  elements = collectElements(view.render())
  const inviteInput = elements.find((el) => el.props['ariaLabel'] === '邀请码')
  assert.ok(inviteInput != null, 'register 模式必须展示邀请码输入框')
  assert.equal(inviteInput.props['placeholder'], '邀请码（XXXX-XXXX-XXXX）')

  const usernameInput = elements.find((el) => el.props['ariaLabel'] === '账号')
  const passwordInput = elements.find((el) => el.props['ariaLabel'] === '密码')
  assert.ok(usernameInput != null && passwordInput != null)
  ;(usernameInput.props['onChange'] as (v: string) => void)('  alice  ')
  ;(passwordInput.props['onChange'] as (v: string) => void)('secret123')
  ;(inviteInput.props['onChange'] as (v: string) => void)('   ')

  elements = collectElements(view.render())
  let form = elements.find((el) => el.type === 'form')
  assert.ok(form != null)
  ;(form.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()
  assert.equal(view.registerCalls.length, 0, '空邀请码不得触发 auth.register')

  elements = collectElements(view.render())
  let alertEl = elements.find((el) => el.props['role'] === 'alert')
  assert.equal(alertEl?.props['children'], '请填写邀请码')

  const inviteInput2 = elements.find((el) => el.props['ariaLabel'] === '邀请码')
  assert.ok(inviteInput2 != null)
  ;(inviteInput2.props['onChange'] as (v: string) => void)('  BAD-INVITE-CODE  ')

  // 服务端返回 403 INVALID_INVITE_CODE：展示对应中文错误且保留已输入的邀请码方便修改
  view.setNextRegisterImpl(async () => {
    throw new ApiError(403, JSON.stringify({ code: 'INVALID_INVITE_CODE' }))
  })
  elements = collectElements(view.render())
  form = elements.find((el) => el.type === 'form')
  assert.ok(form != null)
  ;(form.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()

  elements = collectElements(view.render())
  alertEl = elements.find((el) => el.props['role'] === 'alert')
  assert.equal(alertEl?.props['children'], '邀请码无效、名额已满或已过期')
  assert.equal(
    elements.find((el) => el.props['ariaLabel'] === '邀请码')?.props['value'],
    '  BAD-INVITE-CODE  ',
  )

  // 修正邀请码并成功注册：透传 trimmed inviteCode 并清空 inviteCode
  view.setNextRegisterImpl(async (username, password, nickname, inviteCode) => {
    view.registerCalls.push({ username, password, nickname, inviteCode })
  })
  const inviteInput3 = elements.find((el) => el.props['ariaLabel'] === '邀请码')
  assert.ok(inviteInput3 != null)
  ;(inviteInput3.props['onChange'] as (v: string) => void)('  AB12-CD34-EF56  ')

  elements = collectElements(view.render())
  form = elements.find((el) => el.type === 'form')
  assert.ok(form != null)
  ;(form.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()

  assert.deepEqual(view.registerCalls, [
    {
      username: 'alice',
      password: 'secret123',
      nickname: undefined,
      inviteCode: 'AB12-CD34-EF56',
    },
  ])

  elements = collectElements(view.render())
  const inviteInputAfterSuccess = elements.find((el) => el.props['ariaLabel'] === '邀请码')
  assert.equal(inviteInputAfterSuccess?.props['value'], '', '注册成功后必须清空 inviteCode')
})

test('SettingsView 注册态采用对称 2 列网格排布并独立换行放置提交按钮，登录态保持紧凑单行', () => {
  const view = loadSettingsViewModule()

  let elements = collectElements(view.render())
  const loginRow = elements.find(
    (el) => el.type === 'div' && typeof el.props['className'] === 'string' && el.props['className'].includes('flex flex-wrap gap-2'),
  )
  assert.ok(loginRow != null, 'login 模式应保持 flex flex-wrap gap-2')
  const loginChildren = collectElements(loginRow)
  assert.ok(loginChildren.some((el) => el.props['ariaLabel'] === '账号'))
  assert.ok(loginChildren.some((el) => el.props['ariaLabel'] === '密码'))
  assert.ok(loginChildren.some((el) => el.props['ariaLabel'] === '提交账号表单'))

  const registerTab = elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')
  assert.ok(registerTab != null)
  ;(registerTab.props['onClick'] as () => void)()

  elements = collectElements(view.render())
  const registerGrid = elements.find(
    (el) => el.type === 'div' && el.props['className'] === 'grid grid-cols-2 gap-2',
  )
  assert.ok(registerGrid != null, 'register 模式应使用 grid grid-cols-2 gap-2 对称 2 列网格')
  const gridChildren = collectElements(registerGrid)
  assert.equal(gridChildren.some((el) => el.props['ariaLabel'] === '提交账号表单'), false, '提交按钮不得混入 2 列网格')
  for (const label of ['账号', '密码', '昵称', '邀请码']) {
    const input = gridChildren.find((el) => el.props['ariaLabel'] === label)
    assert.ok(input != null, `网格内必须包含 ${label}`)
    assert.ok(String(input.props['className']).includes('w-full'))
  }
  const submitRow = elements.find(
    (el) =>
      el.type === 'div' &&
      el.props['className'] === 'flex justify-end' &&
      collectElements(el).some((child) => child.props['ariaLabel'] === '提交账号表单'),
  )
  assert.ok(submitRow != null, '提交按钮应在网格下方独立一行放置')
})

test('SettingsView register → login 切回隐藏邀请码与昵称框、清空注册错误、正常触发 auth.login，并清理残留状态', async () => {
  const view = loadSettingsViewModule()
  const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  view.setNextLoginImpl(async (username, password) => {
    view.loginCalls.push({ username, password })
    view.authStub.isLoggedIn = true
    view.authStub.user = { id: 1, username, nickname: username }
    view.authStub.sessionVersion += 1
  })

  // 切到注册态并制造错误、输入邀请码
  let elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')!.props['onClick'] as () => void)()

  elements = collectElements(view.render())
  ;(elements.find((el) => el.props['ariaLabel'] === '账号')!.props['onChange'] as (v: string) => void)('  alice  ')
  ;(elements.find((el) => el.props['ariaLabel'] === '密码')!.props['onChange'] as (v: string) => void)('secret123')
  ;(elements.find((el) => el.props['ariaLabel'] === '邀请码')!.props['onChange'] as (v: string) => void)('   ')

  elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'form')!.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()

  elements = collectElements(view.render())
  assert.equal(elements.find((el) => el.props['role'] === 'alert')?.props['children'], '请填写邀请码')
  ;(elements.find((el) => el.props['ariaLabel'] === '邀请码')!.props['onChange'] as (v: string) => void)('TEMP-CODE-1234')

  // 切回 login 模式：隐藏昵称与邀请码框、清空注册错误
  elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'button' && el.props['aria-label'] === '登录')!.props['onClick'] as () => void)()

  elements = collectElements(view.render())
  assert.equal(elements.some((el) => el.props['ariaLabel'] === '邀请码'), false)
  assert.equal(elements.some((el) => el.props['ariaLabel'] === '昵称'), false)
  assert.equal(elements.some((el) => el.props['role'] === 'alert'), false)

  // 触发 auth.login
  ;(elements.find((el) => el.type === 'form')!.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()

  assert.deepEqual(view.loginCalls, [{ username: 'alice', password: 'secret123' }])
  assert.equal(view.registerCalls.length, 0)

  // 登出后切回注册：login 成功已清空 inviteCode
  elements = collectElements(view.render())
  const logoutBtn = elements.find((el) => el.props['ariaLabel'] === '退出登录')
  assert.ok(logoutBtn != null)
  ;(logoutBtn.props['onClick'] as () => void)()
  await flushAsync()

  elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')!.props['onClick'] as () => void)()
  elements = collectElements(view.render())
  assert.equal(elements.find((el) => el.props['ariaLabel'] === '邀请码')?.props['value'], '')

  // 验证 logout() 直接清空残留 inviteCode，且校验早退前先清除旧「已退出登录」消息
  ;(elements.find((el) => el.props['ariaLabel'] === '邀请码')!.props['onChange'] as (v: string) => void)('STALE-INVITE')
  view.authStub.isLoggedIn = true
  view.authStub.user = { id: 1, username: 'alice', nickname: 'alice' }
  view.authStub.sessionVersion += 1

  elements = collectElements(view.render())
  ;(elements.find((el) => el.props['ariaLabel'] === '退出登录')!.props['onClick'] as () => void)()
  await flushAsync()

  elements = collectElements(view.render())
  assert.ok(elements.some((el) => el.type === 'p' && el.props['children'] === '已退出登录'))
  ;(elements.find((el) => el.props['ariaLabel'] === '账号')!.props['onChange'] as (v: string) => void)('')

  elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'form')!.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()

  elements = collectElements(view.render())
  assert.equal(elements.find((el) => el.props['role'] === 'alert')?.props['children'], '请填写账号与密码')
  assert.equal(
    elements.some((el) => el.type === 'p' && el.props['children'] === '已退出登录'),
    false,
    '校验早退时不得同时残留旧成功提示',
  )
  ;(elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')!.props['onClick'] as () => void)()
  elements = collectElements(view.render())
  assert.equal(elements.find((el) => el.props['ariaLabel'] === '邀请码')?.props['value'], '')
})

test('SettingsView nickname + inviteCode 联合提交（含 trim）以及注册成功后清空前次错误提示与 password、显示成功提示', async () => {
  const view = loadSettingsViewModule()
  const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  let elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')!.props['onClick'] as () => void)()

  elements = collectElements(view.render())
  ;(elements.find((el) => el.props['ariaLabel'] === '账号')!.props['onChange'] as (v: string) => void)('  bob  ')
  ;(elements.find((el) => el.props['ariaLabel'] === '密码')!.props['onChange'] as (v: string) => void)('pw-123456')
  ;(elements.find((el) => el.props['ariaLabel'] === '昵称')!.props['onChange'] as (v: string) => void)('  阿波  ')
  ;(elements.find((el) => el.props['ariaLabel'] === '邀请码')!.props['onChange'] as (v: string) => void)('  INV1-2345-6789  ')

  // 先产生一次服务端错误
  view.setNextRegisterImpl(async () => {
    throw new ApiError(403, JSON.stringify({ code: 'INVALID_INVITE_CODE' }))
  })
  elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'form')!.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()

  elements = collectElements(view.render())
  assert.equal(
    elements.find((el) => el.props['role'] === 'alert')?.props['children'],
    '邀请码无效、名额已满或已过期',
  )

  // 随后注册成功
  view.setNextRegisterImpl(async (username, password, nickname, inviteCode) => {
    view.registerCalls.push({ username, password, nickname, inviteCode })
    view.authStub.isLoggedIn = true
    view.authStub.user = { id: 2, username, nickname: nickname ?? username }
    view.authStub.sessionVersion += 1
  })
  elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'form')!.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  await flushAsync()

  assert.deepEqual(view.registerCalls, [
    {
      username: 'bob',
      password: 'pw-123456',
      nickname: '阿波',
      inviteCode: 'INV1-2345-6789',
    },
  ])

  elements = collectElements(view.render())
  assert.equal(elements.some((el) => el.props['role'] === 'alert'), false, '注册成功后必须清空前次错误提示')
  assert.ok(
    elements.some(
      (el) =>
        el.type === 'p' &&
        el.props['children'] === '注册成功，已自动登录，已同步 0 首收藏 / 0 个歌单',
    ),
    '注册成功后必须显示成功提示',
  )

  // 退出登录本身不清空 password；重新显示表单后 password 为空，证明注册成功时已清空
  const logoutBtn = elements.find((el) => el.props['ariaLabel'] === '退出登录')
  assert.ok(logoutBtn != null)
  ;(logoutBtn.props['onClick'] as () => void)()
  await flushAsync()

  elements = collectElements(view.render())
  assert.equal(elements.find((el) => el.props['ariaLabel'] === '密码')?.props['value'], '')
  ;(elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')!.props['onClick'] as () => void)()
  elements = collectElements(view.render())
  assert.equal(elements.find((el) => el.props['ariaLabel'] === '邀请码')?.props['value'], '')
})

test('SettingsView authBusy === true 时模式切换按钮处于禁用态且防止切换与重入提交', async () => {
  const view = loadSettingsViewModule()
  const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

  let releaseRegister!: () => void
  const registerPending = new Promise<void>((done) => {
    releaseRegister = done
  })
  let registerInvocations = 0
  view.setNextRegisterImpl(async () => {
    registerInvocations++
    await registerPending
  })

  let elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')!.props['onClick'] as () => void)()

  elements = collectElements(view.render())
  ;(elements.find((el) => el.props['ariaLabel'] === '账号')!.props['onChange'] as (v: string) => void)('alice')
  ;(elements.find((el) => el.props['ariaLabel'] === '密码')!.props['onChange'] as (v: string) => void)('secret123')
  ;(elements.find((el) => el.props['ariaLabel'] === '邀请码')!.props['onChange'] as (v: string) => void)('AB12-CD34-EF56')

  elements = collectElements(view.render())
  ;(elements.find((el) => el.type === 'form')!.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })

  // 请求飞行中：authBusy === true
  elements = collectElements(view.render())
  const loginTabBusy = elements.find((el) => el.type === 'button' && el.props['aria-label'] === '登录')
  const registerTabBusy = elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')
  const submitBtnBusy = elements.find((el) => el.props['ariaLabel'] === '提交账号表单')
  assert.equal(loginTabBusy?.props['disabled'], true)
  assert.equal(registerTabBusy?.props['disabled'], true)
  assert.equal(submitBtnBusy?.props['disabled'], true)
  assert.equal(submitBtnBusy?.props['children'], '处理中…')

  // 即使直接调用 onClick 或重复 submit，也不会切换模式或重入提交
  ;(loginTabBusy?.props['onClick'] as () => void)()
  ;(elements.find((el) => el.type === 'form')!.props['onSubmit'] as (e: { preventDefault: () => void }) => void)({
    preventDefault: () => {},
  })
  elements = collectElements(view.render())
  assert.ok(elements.some((el) => el.props['ariaLabel'] === '邀请码'), '飞行中不得切回 login 模式')
  assert.equal(registerInvocations, 1, '飞行中不得重复触发注册请求')

  releaseRegister()
  await flushAsync()

  elements = collectElements(view.render())
  assert.equal(
    elements.find((el) => el.type === 'button' && el.props['aria-label'] === '登录')?.props['disabled'],
    false,
  )
  assert.equal(
    elements.find((el) => el.type === 'button' && el.props['aria-label'] === '注册')?.props['disabled'],
    false,
  )
})
