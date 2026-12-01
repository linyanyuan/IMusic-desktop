// 音乐口味同步 UI（设置页状态行 + 重试按钮 + hooks 接线）回归锚点。
//
// 为什么要这么测：设置页读的是服务快照 `Services.tasteSync`，而 `services/runtime`
// 是手写 DI（`getServices()` 单例，无法注入）。所以这里用 esbuild 把真实的
// SettingsView 打成一个测试 bundle（内存产物，不落盘），把 `src/services/runtime`
// 与无关的 SettingsShortcuts 换成桩，再用 react-dom/server 渲染真实组件 ——
// 断言的是「组件在给定快照下真的渲染出什么」，不是复述实现。
//
// 另外两处纯接线用 TypeScript 自己的解析器从源码取出函数体，放进受控 vm 执行
// （与 player-previous.test.ts 同一套路）：
//   - hooks.ts 的 useTasteSync → 取 getServices().tasteSync，并订阅/退订
//   - SettingsView.tsx 的 retryTasteSync → 点「重试」真的调 service.retry()
// 源码都是本地受信任文件，不接外部输入。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import type * as TS from 'typescript'

// 测试先被 esbuild 打成 tests/dist/*.test.cjs，import.meta.url 不可用，按包根（npm test 的 cwd）定位
const PACKAGE_ROOT = process.cwd()
const pkgRequire = createRequire(path.resolve(PACKAGE_ROOT, 'package.json'))
// 不静态 import，避免把 typescript / esbuild 一起打进测试 bundle
const ts = pkgRequire('typescript') as typeof import('typescript')
const esbuild = pkgRequire('esbuild') as typeof import('esbuild')

const HOOKS_FILE = path.resolve(PACKAGE_ROOT, 'src/state/hooks.ts')
const SETTINGS_VIEW_FILE = path.resolve(PACKAGE_ROOT, 'src/views/SettingsView.tsx')

// ---------------------------------------------------------------- 渲染用 bundle

/** 组件里会渲染/读取的服务桩（runtime 单例换成读 globalThis，便于逐个用例换快照） */
const HARNESS_SOURCE = `
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SettingsView } from './src/views/SettingsView'
import { tastePreferences } from './src/services/tastePreferences'

export function renderSettings(services) {
  globalThis.__tasteUiServices = services
  return renderToStaticMarkup(createElement(SettingsView))
}

export function setTasteGenres(genres) {
  tastePreferences.set({ genres })
}

export function clearTasteGenres() {
  tastePreferences.clear()
}
`

/** 被替换掉的模块：runtime（DI 单例）与快捷键区（与本次改动无关、依赖主进程状态） */
const STUB_MODULES: Array<{ match: RegExp; path: string; contents: string }> = [
  {
    match: /src[\\/]services[\\/]runtime(\.ts)?$/,
    path: 'stub:runtime',
    contents: `export function getServices() {\n  return globalThis.__tasteUiServices\n}\n`,
  },
  {
    match: /src[\\/]components[\\/]SettingsShortcuts(\.tsx)?$/,
    path: 'stub:settings-shortcuts',
    contents: `import { createElement } from 'react'\nexport function SettingsShortcuts() {\n  return createElement('div', { 'data-testid': 'settings-shortcuts-stub' })\n}\n`,
  },
]

const stubPlugin: import('esbuild').Plugin = {
  name: 'taste-sync-ui-stubs',
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === 'entry-point') return null
      const resolved = path.resolve(args.resolveDir === '' ? PACKAGE_ROOT : args.resolveDir, args.path)
      const stub = STUB_MODULES.find((item) => item.match.test(resolved))
      return stub == null ? null : { path: stub.path, namespace: 'stub' }
    })
    build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
      const stub = STUB_MODULES.find((item) => item.path === args.path)
      assert.ok(stub != null, `未定义的桩模块：${args.path}`)
      return { contents: stub.contents, loader: 'js', resolveDir: PACKAGE_ROOT }
    })
  },
}

interface Harness {
  renderSettings(services: unknown): string
  setTasteGenres(genres: string[]): void
  clearTasteGenres(): void
}

let harnessPromise: Promise<Harness> | null = null

async function loadHarness(): Promise<Harness> {
  if (harnessPromise != null) return harnessPromise
  harnessPromise = (async () => {
    const result = await esbuild.build({
      stdin: {
        contents: HARNESS_SOURCE,
        resolveDir: PACKAGE_ROOT,
        sourcefile: 'taste-sync-ui-harness.tsx',
        loader: 'tsx',
      },
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'node',
      target: 'node20',
      jsx: 'automatic',
      // import.meta 在 CJS 产物里为空对象 → BUILD_TIME_CHKSZ_API_KEY 退化成 ''（与构建期未注入一致）
      logLevel: 'silent',
      plugins: [stubPlugin],
    })
    const code = result.outputFiles[0].text
    const moduleObject: { exports: unknown } = { exports: {} }
    const run = new Function('module', 'exports', 'require', code) as (
      module: unknown,
      exports: unknown,
      require: unknown,
    ) => void
    run(moduleObject, moduleObject.exports, pkgRequire)
    return moduleObject.exports as Harness
  })()
  return harnessPromise
}

// ---------------------------------------------------------------- 服务桩 / 断言工具

type SyncStatus = 'guest' | 'syncing' | 'synced' | 'error'

interface SyncOptions {
  status: SyncStatus
  error?: string | null
  pending?: boolean
}

function makeServices(options: SyncOptions): unknown {
  const snapshot = {
    cacheDirectory: '',
    cacheAutoCleanupEnabled: false,
    cacheRetentionDays: 7,
    lyricsFontSize: 16,
    lyricsColorValue: 0xff1ed760,
    chkszApiKeys: [] as string[],
    themeMode: 'dark',
    shortcutSettings: null,
  }
  return {
    settings: {
      getSnapshot: () => snapshot,
      getChkszApiKeys: () => [],
      setChkszApiKeys: () => {},
      subscribe: () => () => {},
    },
    auth: {
      user: null,
      getSnapshot: () => ({ user: null, token: null, sessionVersion: 1 }),
      subscribe: () => () => {},
    },
    library: {
      likedSongs: [],
      playlists: [],
      loadLibrary: async () => {},
      subscribe: () => () => {},
    },
    music: {},
    tasteSync: {
      getSnapshot: () => ({
        status: options.status,
        error: options.error ?? null,
        pending: options.pending === true,
      }),
      subscribe: () => () => {},
      retry: () => Promise.resolve(),
    },
  }
}

async function renderSettings(options: SyncOptions): Promise<string> {
  const instance = await loadHarness()
  return instance.renderSettings(makeServices(options))
}

/** 取出状态行（`data-testid="taste-sync-status"`）的属性和文本 */
function readStatusRow(markup: string): {
  status: string | null
  pending: string | null
  className: string | null
  text: string
} {
  const match = /data-testid="taste-sync-status"([^>]*)>([^<]*)<\/span>/.exec(markup)
  assert.ok(match != null, '设置页必须渲染音乐口味同步状态行（data-testid="taste-sync-status"）')
  const attrs = match[1]
  return {
    status: /data-status="([^"]*)"/.exec(attrs)?.[1] ?? null,
    pending: /data-pending="([^"]*)"/.exec(attrs)?.[1] ?? null,
    className: /class="([^"]*)"/.exec(attrs)?.[1] ?? null,
    text: match[2],
  }
}

/** 重试按钮：稳定选择器（data-testid）与无障碍标签都要有 */
function assertRetryButton(markup: string): void {
  assert.ok(markup.includes('data-testid="taste-sync-retry"'), '同步失败时必须给出重试按钮')
  assert.ok(
    markup.includes('aria-label="重试同步音乐口味"'),
    '重试按钮必须有稳定的无障碍标签「重试同步音乐口味」',
  )
  assert.ok(
    /data-testid="taste-sync-retry"[\s\S]*?重试/.test(markup),
    '重试按钮文案应为「重试」',
  )
}

// ---------------------------------------------------------------- 状态行渲染

test('游客：提示登录后同步，不显示重试', async () => {
  const markup = await renderSettings({ status: 'guest' })
  const row = readStatusRow(markup)
  assert.equal(row.status, 'guest')
  assert.equal(row.text, '登录后同步到账号')
  assert.equal(markup.includes('data-testid="taste-sync-retry"'), false, '非失败状态不该出现重试按钮')
})

test('同步中：显示「正在同步到账号…」，不显示重试', async () => {
  const row = readStatusRow(await renderSettings({ status: 'syncing' }))
  assert.equal(row.status, 'syncing')
  assert.equal(row.text, '正在同步到账号…')
})

test('已同步：显示「已同步到账号」，不显示重试', async () => {
  const markup = await renderSettings({ status: 'synced', pending: false })
  const row = readStatusRow(markup)
  assert.equal(row.status, 'synced')
  assert.equal(row.pending, 'false')
  assert.equal(row.text, '已同步到账号')
  assert.equal(markup.includes('data-testid="taste-sync-retry"'), false)
})

test('未传完（pending）：不能显示成「已同步」', async () => {
  const markup = await renderSettings({ status: 'synced', pending: true })
  const row = readStatusRow(markup)
  assert.equal(row.pending, 'true')
  assert.notEqual(row.text, '已同步到账号', '本地还有未上传的修改时不能误报已同步')
  assert.ok(row.text.includes('待同步'), `应说明「待同步」，实际：${row.text}`)
})

test('失败：显示服务给的错误文案 + 重试按钮（token 色）', async () => {
  const message = '口味同步失败，请检查网络后重试'
  const markup = await renderSettings({ status: 'error', error: message })
  const row = readStatusRow(markup)
  assert.equal(row.status, 'error')
  assert.equal(row.text, message)
  assert.ok(row.className?.includes('text-accent'), '失败文案用 accent token 着色')
  assertRetryButton(markup)
})

test('失败且服务没给文案：兜底「同步失败」', async () => {
  const row = readStatusRow(await renderSettings({ status: 'error', error: null }))
  assert.equal(row.text, '同步失败')
})

test('失败且本地待同步：错误文案里点明「已保存到本地」，且不说已同步', async () => {
  const markup = await renderSettings({
    status: 'error',
    error: '口味同步失败，请检查网络后重试',
    pending: true,
  })
  const row = readStatusRow(markup)
  assert.equal(row.pending, 'true')
  assert.ok(row.text.includes('口味同步失败'), '保留服务给的错误原因')
  assert.ok(row.text.includes('待同步'), `应说明本地已保存/待同步，实际：${row.text}`)
  assert.equal(row.text.includes('已同步到账号'), false)
  assertRetryButton(markup)
})

// ---------------------------------------------------------------- 既有交互不回归

test('既有交互不变：分类 chips / 已选摘要 / 清除按钮仍在', async () => {
  const instance = await loadHarness()
  try {
    instance.setTasteGenres(['pop', 'rock'])
    const markup = instance.renderSettings(makeServices({ status: 'error', error: 'x' }))
    assert.ok(markup.includes('data-testid="taste-genre-chips"'), '分类 chips 仍在')
    assert.ok(/data-testid="taste-summary"[^>]*>已选 2\/5 个分类/.test(markup), '已选摘要仍在')
    assert.ok(markup.includes('aria-label="清除音乐口味"'), '清除按钮仍在')
    assert.ok(markup.includes('data-testid="taste-sync-status"'), '同步状态行与选择区共存')
  } finally {
    instance.clearTasteGenres()
  }
})

// ---------------------------------------------------------------- 接线（源码级）

/** 从 TS/TSX 源码里取出给名字的函数/声明源码 */
function sourceOf(file: string, picker: (sf: TS.SourceFile) => string | null): string {
  const source = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const text = picker(sf)
  assert.ok(text != null, `没能从 ${path.basename(file)} 里取到目标声明`)
  return text
}

/** 擦掉 TS 语法（未来加类型标注也不至于让测试报语法错） */
function transpile(source: string): string {
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
}

function pickFunctionDeclaration(name: string) {
  return (sf: TS.SourceFile): string | null => {
    let found: string | null = null
    const visit = (node: TS.Node): void => {
      if (found == null && ts.isFunctionDeclaration(node) && node.name?.text === name && node.body != null) {
        // 不用 node.getText()：它含 `export` 修饰符，转成 CJS 后会变成 exports 赋值，塞不进 Function 体
        const head = [
          'function',
          node.name.getText(sf),
          node.typeParameters == null
            ? ''
            : `<${node.typeParameters.map((parameter) => parameter.getText(sf)).join(', ')}>`,
          `(${node.parameters.map((parameter) => parameter.getText(sf)).join(', ')})`,
          node.type == null ? '' : `: ${node.type.getText(sf)}`,
        ].filter((part) => part !== '')
        found = `${head.join(' ')} ${node.body.getText(sf)}`
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    return found
  }
}

test('useTasteSync：指向 getServices().tasteSync，并订阅/退订', () => {
  const source = sourceOf(HOOKS_FILE, (sf) => {
    const subscription = pickFunctionDeclaration('useSubscription')(sf)
    const hook = pickFunctionDeclaration('useTasteSync')(sf)
    if (subscription == null || hook == null) return null
    return `${subscription}\n${hook}\nreturn useTasteSync;`
  })

  const cleanups: Array<() => void> = []
  let listenCount = 0
  let unsubscribeCount = 0
  const service = {
    getSnapshot: () => ({ status: 'guest', error: null, pending: false }),
    subscribe: (listener: () => void) => {
      listenCount += 1
      void listener
      return () => {
        unsubscribeCount += 1
      }
    },
  }
  const getServices = () => ({ tasteSync: service })

  // 极简 React 桩：effect 立即执行并记下 cleanup，useReducer 只返回版本号
  const run = new Function('useEffect', 'useReducer', 'getServices', transpile(source)) as (
    useEffect: (effect: () => undefined | (() => void)) => void,
    useReducer: (reducer: unknown, initial: number) => [number, () => void],
    getServices: () => unknown,
  ) => unknown
  const useTasteSync = run(
    (effect) => {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    (_reducer, initial) => [initial, () => {}],
    getServices,
  ) as () => unknown

  assert.equal(useTasteSync(), service, 'useTasteSync 必须返回 services.tasteSync（同一引用）')
  assert.equal(listenCount, 1, 'hook 必须订阅服务快照')
  for (const cleanup of cleanups) cleanup()
  assert.equal(unsubscribeCount, 1, '卸载时必须退订')
})

test('retryTasteSync：点「重试」真的调用 service.retry()，且不向 UI 抛错', () => {
  const source = sourceOf(SETTINGS_VIEW_FILE, (sf) => {
    let found: string | null = null
    const visit = (node: TS.Node): void => {
      if (found != null) return
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'retryTasteSync') {
        const initializer = node.initializer
        assert.ok(initializer != null, 'retryTasteSync 必须有初始化')
        assert.ok(ts.isCallExpression(initializer), 'retryTasteSync 应由 useCallback 包装')
        const callback = initializer.arguments[0]
        assert.ok(callback != null, 'useCallback 缺少回调参数')
        found = callback.getText(sf)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    return found
  })

  let retryCalls = 0
  const tasteSync = {
    getSnapshot: () => ({ status: 'error', error: null, pending: false }),
    subscribe: () => () => {},
    retry: () => {
      retryCalls += 1
      return Promise.resolve()
    },
  }

  const handler = vm.runInNewContext(`(${transpile(source).trim().replace(/;$/, '')})`, {
    tasteSync,
  }) as () => void
  assert.equal(typeof handler, 'function', '必须能从源码取出重试回调')
  assert.doesNotThrow(() => handler())
  assert.equal(retryCalls, 1, '重试按钮的回调应调用 service.retry()')
})
