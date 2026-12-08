// 更新检查「跳过此版本」状态机单测。
// 覆盖：后台检查间隔常量、localStorage 持久化与无 DOM 降级、
// 自动检查跳过同版本、新版本重新弹窗、手动检查始终忽略跳过记录。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BACKGROUND_UPDATE_CHECK_INTERVAL_MS,
  checkForUpdate,
  clearSkippedUpdateVersion,
  currentUpdateState,
  dismissUpdate,
  downloadUpdate,
  getSkippedUpdateVersion,
  skipCurrentUpdate,
} from '../src/state/update'

interface FakeStorage {
  map: Map<string, string>
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

function installFakeLocalStorage(): FakeStorage {
  const map = new Map<string, string>()
  const storage: FakeStorage = {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
  const globals = globalThis as unknown as Record<string, unknown>
  globals.localStorage = storage
  return storage
}

function uninstallFakeLocalStorage(): void {
  const globals = globalThis as unknown as Record<string, unknown>
  delete globals.localStorage
}

function makeManifest(version: string): UpdateManifest {
  return {
    version,
    downloadUrl: `https://example.com/imusic-${version}.exe`,
    sha256: 'a'.repeat(64),
    changelog: `Release ${version}`,
  }
}

function installFakeUpdateApi(opts: {
  getManifest: () => UpdateManifest | null
  onDownload?: (manifest: UpdateManifest) => Promise<{ filePath: string }>
}): void {
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = {
    imusicAPI: {
      updateCheck: async () => {
        const remote = opts.getManifest()
        return {
          currentVersion: '2.3.10',
          remote,
          available: remote != null,
          error: null,
        }
      },
      updateDownload: async (manifest: UpdateManifest) => {
        if (opts.onDownload != null) return opts.onDownload(manifest)
        return { filePath: `C:/tmp/imusic-${manifest.version}.exe` }
      },
      updateCancel: async () => ({ ok: true }),
      onUpdateProgress: () => () => undefined,
    },
  }
}

test('BACKGROUND_UPDATE_CHECK_INTERVAL_MS 为 6 小时', () => {
  assert.equal(BACKGROUND_UPDATE_CHECK_INTERVAL_MS, 6 * 60 * 60 * 1000)
})

test('无 localStorage（纯 Node 环境）安全降级内存保存与清除', async () => {
  uninstallFakeLocalStorage()
  clearSkippedUpdateVersion()
  dismissUpdate()

  let remote: UpdateManifest | null = makeManifest('2.4.0')
  installFakeUpdateApi({ getManifest: () => remote })

  await checkForUpdate(false)
  assert.equal(currentUpdateState().kind, 'available')

  skipCurrentUpdate()
  assert.equal(currentUpdateState().kind, 'idle')
  assert.equal(getSkippedUpdateVersion(), '2.4.0')

  await checkForUpdate(false)
  assert.equal(currentUpdateState().kind, 'idle', '无 DOM 环境下内存跳过同样生效')

  clearSkippedUpdateVersion()
  assert.equal(getSkippedUpdateVersion(), null)
  remote = null
  dismissUpdate()
})

test('skipCurrentUpdate 持久化到 localStorage 且自动检查静默跳过同一版本', async () => {
  const storage = installFakeLocalStorage()
  clearSkippedUpdateVersion()
  dismissUpdate()

  let remote: UpdateManifest = makeManifest('2.4.0')
  installFakeUpdateApi({ getManifest: () => remote })

  // 首次自动检查发现 2.4.0 → 弹出 available
  await checkForUpdate(false)
  const first = currentUpdateState()
  assert.equal(first.kind, 'available')
  if (first.kind === 'available') {
    assert.equal(first.manifest.version, '2.4.0')
  }

  // 用户点「跳过此版本」→ 写入 update_skipped_version 并回到 idle
  skipCurrentUpdate()
  assert.equal(currentUpdateState().kind, 'idle')
  assert.equal(storage.getItem('update_skipped_version'), '2.4.0')
  assert.equal(getSkippedUpdateVersion(), '2.4.0')

  // 再次自动检查仍是 2.4.0 → 静默返回 idle 不弹窗
  await checkForUpdate(false)
  assert.equal(currentUpdateState().kind, 'idle')

  // 发布新版本 2.4.1 → 自动检查重新提示
  remote = makeManifest('2.4.1')
  await checkForUpdate(false)
  const next = currentUpdateState()
  assert.equal(next.kind, 'available')
  if (next.kind === 'available') {
    assert.equal(next.manifest.version, '2.4.1')
  }

  dismissUpdate()
  clearSkippedUpdateVersion()
  uninstallFakeLocalStorage()
})

test('手动检查更新（manual=true）始终忽略跳过记录并弹出更新', async () => {
  installFakeLocalStorage()
  clearSkippedUpdateVersion()
  dismissUpdate()

  const remote = makeManifest('2.5.0')
  installFakeUpdateApi({ getManifest: () => remote })

  // 先跳过 2.5.0
  await checkForUpdate(false)
  skipCurrentUpdate()
  assert.equal(getSkippedUpdateVersion(), '2.5.0')

  // 自动检查静默忽略
  await checkForUpdate(false)
  assert.equal(currentUpdateState().kind, 'idle')

  // 用户手动点「检查更新」→ 必须忽略跳过，正常进入 available
  await checkForUpdate(true)
  const manualState = currentUpdateState()
  assert.equal(manualState.kind, 'available')
  if (manualState.kind === 'available') {
    assert.equal(manualState.manifest.version, '2.5.0')
  }

  // 用户决定立即下载该版本 → 清除该版本的跳过记录
  await downloadUpdate()
  assert.equal(currentUpdateState().kind, 'downloaded')
  assert.equal(getSkippedUpdateVersion(), null)

  dismissUpdate()
  clearSkippedUpdateVersion()
  uninstallFakeLocalStorage()
})
