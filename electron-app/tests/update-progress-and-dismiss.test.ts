// 更新弹窗暂缓红点、进度条钳制与多阶段状态机单测。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkForUpdate,
  clampProgressRatio,
  clearSkippedUpdateVersion,
  currentUpdateState,
  dismissUpdate,
  downloadUpdate,
  hasPendingUpdateBadge,
  isUpdateDialogVisible,
  reopenUpdateDialog,
  skipCurrentUpdate,
} from '../src/state/update'
import { UpdateService } from '../electron/update'

function makeManifest(version: string, size: number | null = 10_000_000): UpdateManifest {
  return {
    version,
    downloadUrl: `https://github.com/linyanyuan/IMusic-desktop/releases/download/v${version}/IMusic-Setup-${version}-x64.exe`,
    sha256: 'a'.repeat(64),
    changelog: `Release ${version}`,
    size,
  }
}

test('clampProgressRatio 严格钳制在 [0, 1]，未知/非法 total 返回 null', () => {
  assert.equal(clampProgressRatio(0, null), null)
  assert.equal(clampProgressRatio(100, 0), null)
  assert.equal(clampProgressRatio(100, -10), null)
  assert.equal(clampProgressRatio(100, Number.NaN), null)
  assert.equal(clampProgressRatio(-50, 100), 0)
  assert.equal(clampProgressRatio(0, 100), 0)
  assert.equal(clampProgressRatio(50, 100), 0.5)
  assert.equal(clampProgressRatio(120, 100), 1, 'received > total 时必须钳制为 100%')
  assert.equal(clampProgressRatio(Number.NaN, 100), 0)
})

test('点「稍后」保留待更新红点且不反复打扰同版本，点重开可立即恢复弹窗', async () => {
  clearSkippedUpdateVersion()
  let remote = makeManifest('2.6.0')
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = {
    imusicAPI: {
      updateCheck: async () => ({
        currentVersion: '2.3.21',
        remote,
        available: true,
        error: null,
      }),
      updateDownload: async () => ({ filePath: 'C:/tmp/setup.exe' }),
      updateCancel: async () => ({ ok: true }),
      onUpdateProgress: () => () => undefined,
    },
  }

  await checkForUpdate(false)
  assert.equal(isUpdateDialogVisible(currentUpdateState()), true)
  assert.equal(hasPendingUpdateBadge(currentUpdateState()), true)

  // 点「稍后」→ 弹窗收起但红点仍在
  dismissUpdate()
  const afterDismiss = currentUpdateState()
  assert.equal(afterDismiss.kind, 'available')
  assert.equal(isUpdateDialogVisible(afterDismiss), false)
  assert.equal(hasPendingUpdateBadge(afterDismiss), true)

  // 后台静默轮询发现仍是同一版本 2.6.0 → 保持收起不打扰
  await checkForUpdate(false)
  assert.equal(isUpdateDialogVisible(currentUpdateState()), false)
  assert.equal(hasPendingUpdateBadge(currentUpdateState()), true)

  // 用户在设置页点击「有新版本」→ 立即重新打开弹窗
  reopenUpdateDialog()
  assert.equal(isUpdateDialogVisible(currentUpdateState()), true)

  // 再收起后发布新版本 2.6.1 → 静默检查自动弹出新版本提示
  dismissUpdate()
  remote = makeManifest('2.6.1')
  await checkForUpdate(false)
  assert.equal(isUpdateDialogVisible(currentUpdateState()), true)

  // 清理状态
  skipCurrentUpdate()
  clearSkippedUpdateVersion()
})

test('downloadUpdate 初始进入 preparing，实时消费 diff/full/verifying 进度并正确切入 downloaded', async () => {
  clearSkippedUpdateVersion()
  const holder: { progressCb: ((p: UpdateProgress) => void) | null } = { progressCb: null }
  let releaseDownload!: () => void

  const manifest = makeManifest('2.7.0', 20_000_000)
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = {
    imusicAPI: {
      updateCheck: async () => ({
        currentVersion: '2.3.21',
        remote: manifest,
        available: true,
        error: null,
      }),
      updateDownload: async () => {
        await new Promise<void>((resolve) => {
          releaseDownload = resolve
        })
        return { filePath: 'C:/tmp/IMusic-Setup-2.7.0-x64.exe' }
      },
      updateCancel: async () => ({ ok: true }),
      onUpdateProgress: (cb: (p: UpdateProgress) => void) => {
        holder.progressCb = cb
        return () => undefined
      },
    },
  }

  await checkForUpdate(true)
  const dlPromise = downloadUpdate()

  // 刚点击下载：进入 preparing，且带入 manifest.size 兜底
  const s0 = currentUpdateState()
  assert.equal(s0.kind, 'downloading')
  if (s0.kind === 'downloading') {
    assert.equal(s0.phase, 'preparing')
    assert.equal(s0.total, 20_000_000)
  }

  // 主进程发差量下载进度（只报真实需下载 1MB）
  holder.progressCb?.({
    received: 512 * 1024,
    total: 1024 * 1024,
    phase: 'downloading',
    mode: 'diff',
    speedBytesPerSec: 1_500_000,
  })
  const s1 = currentUpdateState()
  assert.equal(s1.kind, 'downloading')
  if (s1.kind === 'downloading') {
    assert.equal(s1.phase, 'downloading')
    assert.equal(s1.mode, 'diff')
    assert.equal(s1.received, 512 * 1024)
    assert.equal(s1.total, 1024 * 1024)
    assert.equal(s1.speedBytesPerSec, 1_500_000)
  }

  // 主进程进入校验阶段
  holder.progressCb?.({
    received: 1024 * 1024,
    total: 1024 * 1024,
    phase: 'verifying',
    mode: 'diff',
    speedBytesPerSec: null,
  })
  const s2 = currentUpdateState()
  assert.equal(s2.kind, 'downloading')
  if (s2.kind === 'downloading') {
    assert.equal(s2.phase, 'verifying')
  }

  releaseDownload()
  await dlPromise

  const s3 = currentUpdateState()
  assert.equal(s3.kind, 'downloaded')
  assert.equal(isUpdateDialogVisible(s3), true)

  // 下载完成后点「稍后更新」：保留 downloaded + 红点，重开可恢复
  dismissUpdate()
  assert.equal(currentUpdateState().kind, 'downloaded')
  assert.equal(isUpdateDialogVisible(currentUpdateState()), false)
  assert.equal(hasPendingUpdateBadge(currentUpdateState()), true)
  reopenUpdateDialog()
  assert.equal(isUpdateDialogVisible(currentUpdateState()), true)
})

test('后台静默检查绝不覆盖 downloaded 状态或丢弃已暂缓的 available 红点', async () => {
  clearSkippedUpdateVersion()
  const manifest = makeManifest('2.9.0')
  let shouldFail = false
  let checkAvailable = true
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = {
    imusicAPI: {
      updateCheck: async () => {
        if (shouldFail) throw new Error('network blip')
        return {
          currentVersion: '2.3.21',
          remote: checkAvailable ? manifest : null,
          available: checkAvailable,
          error: null,
        }
      },
      updateDownload: async () => ({ filePath: 'C:/tmp/IMusic-Setup-2.9.0-x64.exe' }),
      updateCancel: async () => ({ ok: true }),
      onUpdateProgress: () => () => undefined,
    },
  }

  // 1) available 暂缓态：静默检查遇网络抖动或无结果时必须保留 available 与红点
  await checkForUpdate(true)
  dismissUpdate()
  shouldFail = true
  await checkForUpdate(false)
  assert.equal(currentUpdateState().kind, 'available')
  assert.equal(hasPendingUpdateBadge(currentUpdateState()), true)

  shouldFail = false
  checkAvailable = false
  await checkForUpdate(false)
  assert.equal(currentUpdateState().kind, 'available')

  // 2) downloaded 态：静默检查直接跳过，绝不丢失 filePath
  reopenUpdateDialog()
  await downloadUpdate()
  dismissUpdate()
  assert.equal(currentUpdateState().kind, 'downloaded')

  await checkForUpdate(false)
  const afterSilent = currentUpdateState()
  assert.equal(afterSilent.kind, 'downloaded')
  if (afterSilent.kind === 'downloaded') {
    assert.equal(afterSilent.filePath, 'C:/tmp/IMusic-Setup-2.9.0-x64.exe')
  }
})

test('静默检查在飞期间用户重开弹窗或启动下载，迟到响应绝不覆盖新状态', async () => {
  clearSkippedUpdateVersion()
  const manifest = makeManifest('3.0.0')
  let resolveCheck!: (val: {
    currentVersion: string
    remote: UpdateManifest | null
    available: boolean
    error: string | null
  }) => void
  let releaseDownload!: () => void

  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = {
    imusicAPI: {
      updateCheck: () =>
        new Promise((resolve) => {
          resolveCheck = resolve
        }),
      updateDownload: async () => {
        await new Promise<void>((resolve) => {
          releaseDownload = resolve
        })
        return { filePath: 'C:/tmp/IMusic-Setup-3.0.0-x64.exe' }
      },
      updateCancel: async () => ({ ok: true }),
      onUpdateProgress: () => () => undefined,
    },
  }

  // 先建立 available + dismissed
  const initCheck = checkForUpdate(true)
  resolveCheck({ currentVersion: '2.3.21', remote: manifest, available: true, error: null })
  await initCheck
  dismissUpdate()
  assert.equal(isUpdateDialogVisible(currentUpdateState()), false)

  // 发起后台静默检查（悬停在 await）
  const silentInFlight = checkForUpdate(false)
  // 期间用户手动重开弹窗并点下载
  reopenUpdateDialog()
  assert.equal(isUpdateDialogVisible(currentUpdateState()), true)
  const dlPromise = downloadUpdate()
  assert.equal(currentUpdateState().kind, 'downloading')

  // 静默检查迟到返回：绝不能把 downloading 覆盖回 available
  resolveCheck({ currentVersion: '2.3.21', remote: manifest, available: true, error: null })
  await silentInFlight
  assert.equal(currentUpdateState().kind, 'downloading')

  releaseDownload()
  await dlPromise
  assert.equal(currentUpdateState().kind, 'downloaded')
})

test('UpdateService 冷启动立即检查（不受磁盘旧时间戳阻断），进程内短时间重复自动检查才节流', async () => {
  const originalFetch = globalThis.fetch
  let fetchCount = 0
  try {
    globalThis.fetch = (async () => {
      fetchCount += 1
      return Response.json(makeManifest('2.8.0'))
    }) as unknown as typeof fetch

    const svcA = new UpdateService('https://github.com/linyanyuan/IMusic-desktop')
    const first = await svcA.fetchManifest({ manual: false })
    assert.equal(first?.version, '2.8.0')
    assert.equal(fetchCount, 1)

    // 同进程内立刻再次自动检查：命中进程内节流
    const throttled = await svcA.fetchManifest({ manual: false })
    assert.equal(throttled, null)
    assert.equal(fetchCount, 1)

    // 手动检查绕过节流
    const manual = await svcA.fetchManifest({ manual: true })
    assert.equal(manual?.version, '2.8.0')
    assert.equal(fetchCount, 2)

    // 模拟重启（新 UpdateService 实例）：冷启动必须立刻检查，不被上次记录卡住
    const svcB = new UpdateService('https://github.com/linyanyuan/IMusic-desktop')
    const coldStart = await svcB.fetchManifest({ manual: false })
    assert.equal(coldStart?.version, '2.8.0')
    assert.equal(fetchCount, 3)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('verifying 阶段用户取消下载后，即使 updateDownload 随后 resolve 也不得拉起 downloaded 弹窗', async () => {
  clearSkippedUpdateVersion()
  const holder: { progressCb: ((p: UpdateProgress) => void) | null } = { progressCb: null }
  let releaseDownload!: () => void
  let cancelCount = 0

  const manifest = makeManifest('3.1.0', 12_000_000)
  const globals = globalThis as unknown as Record<string, unknown>
  globals.window = {
    imusicAPI: {
      updateCheck: async () => ({
        currentVersion: '2.3.21',
        remote: manifest,
        available: true,
        error: null,
      }),
      updateDownload: async () => {
        await new Promise<void>((resolve) => {
          releaseDownload = resolve
        })
        return { filePath: 'C:/tmp/IMusic-Setup-3.1.0-x64.exe' }
      },
      updateCancel: async () => {
        cancelCount += 1
        return { ok: true }
      },
      onUpdateProgress: (cb: (p: UpdateProgress) => void) => {
        holder.progressCb = cb
        return () => undefined
      },
    },
  }

  await checkForUpdate(true)
  const dlPromise = downloadUpdate()
  assert.equal(currentUpdateState().kind, 'downloading')

  // 进入 verifying 阶段后用户点取消
  holder.progressCb?.({
    received: 12_000_000,
    total: 12_000_000,
    phase: 'verifying',
    mode: 'full',
    speedBytesPerSec: null,
  })
  dismissUpdate()
  assert.equal(cancelCount, 1)
  assert.equal(currentUpdateState().kind, 'idle')
  assert.equal(isUpdateDialogVisible(currentUpdateState()), false)

  // 主进程恰好在取消前完成并 resolve：绝不能重新把弹窗拉起成 downloaded
  releaseDownload()
  await dlPromise
  assert.equal(currentUpdateState().kind, 'idle')
  assert.equal(isUpdateDialogVisible(currentUpdateState()), false)
})
