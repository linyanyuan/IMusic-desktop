// 主进程下载引擎（FLAC 嗅探、索引新字段向后兼容、downloadQueue 进度与取消）
// 及更新冷却窗口（4h）单元测试。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  cacheIndexPathIn,
  cacheKeyFor,
  downloadToCache,
  formatLabelForKind,
  readCacheIndex,
  setCacheDirectory,
  sniffContainerKind,
  verifyCachedFile,
  writeCacheIndex,
  type CachedTrack,
} from '../electron/audioCache'
import { enqueueDownload } from '../electron/downloadQueue'
import { AUTO_CHECK_THROTTLE_MS } from '../electron/update'

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'imusic-flac-queue-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

async function startTestServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// ---------------- 1. 容器头嗅探与格式标签 ----------------

test('sniffContainerKind 识别 FLAC / MP3 / MP4 及非法文件', async () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const flacPath = join(dir, 'sample.flac')
    writeFileSync(flacPath, Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(32, 1)]))
    assert.equal(await sniffContainerKind(flacPath), 'flac')
    assert.equal(formatLabelForKind('flac'), 'FLAC')

    const mp3Id3Path = join(dir, 'sample-id3.mp3')
    writeFileSync(mp3Id3Path, Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.alloc(16, 0)]))
    assert.equal(await sniffContainerKind(mp3Id3Path), 'mp3')
    assert.equal(formatLabelForKind('mp3'), 'MP3')

    const mp3SyncPath = join(dir, 'sample-sync.mp3')
    writeFileSync(mp3SyncPath, Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00]))
    assert.equal(await sniffContainerKind(mp3SyncPath), 'mp3')

    const mp4Path = join(dir, 'sample.m4a')
    writeFileSync(
      mp4Path,
      Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypM4A ', 'ascii')]),
    )
    assert.equal(await sniffContainerKind(mp4Path), 'mp4')
    assert.equal(formatLabelForKind('mp4'), 'M4A')

    const textPath = join(dir, 'bad.txt')
    writeFileSync(textPath, '<html>not audio</html>', 'utf8')
    assert.equal(await sniffContainerKind(textPath), 'unknown')
    assert.equal(formatLabelForKind('unknown'), '')

    const tinyPath = join(dir, 'tiny.bin')
    writeFileSync(tinyPath, Buffer.from([0x66, 0x4c]))
    assert.equal(await sniffContainerKind(tinyPath), 'unknown')

    assert.equal(await sniffContainerKind(join(dir, 'missing.flac')), 'unknown')

    // verifyCachedFile 同步支持 FLAC 并自动补写 receipt
    const report = await verifyCachedFile(flacPath)
    assert.equal(report.ok, true)
    assert.equal(report.kind, 'flac')
    assert.ok(typeof report.sha256 === 'string' && report.sha256.length === 64)
  } finally {
    cleanup()
  }
})

// ---------------- 2. 缓存索引新字段读写与旧索引向后兼容 ----------------

test('readCacheIndex / writeCacheIndex 支持 format/quality/coverUrl 并完全兼容旧索引', () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const legacyKey = cacheKeyFor('netease:legacy-1')
    const richKey = cacheKeyFor('netease:flac-2')

    const legacyEntry = {
      id: 'netease:legacy-1',
      title: '旧版曲目',
      artist: '旧版歌手',
      source: 'netease',
      bytes: 2048,
      cachedAt: 1_700_000_000_000,
    }
    const richEntry: CachedTrack = {
      id: 'netease:flac-2',
      title: '无损曲目',
      artist: '歌手',
      source: 'chksz',
      bytes: 32_768_000,
      cachedAt: 1_700_000_010_000,
      format: 'FLAC',
      quality: 'lossless',
      coverUrl: 'https://example.com/cover.jpg',
    }

    // 模拟旧索引与新索引共存，且混入一条可选字段非法的脏条目
    writeFileSync(
      cacheIndexPathIn(dir),
      JSON.stringify({
        [legacyKey]: legacyEntry,
        [richKey]: richEntry,
        badQuality: { ...legacyEntry, id: 'bad-q', quality: 'ultra-hd' },
        badFormat: { ...legacyEntry, id: 'bad-f', format: 123 },
        badCover: { ...legacyEntry, id: 'bad-c', coverUrl: { url: 'x' } },
      }),
      'utf8',
    )

    const loaded = readCacheIndex(dir)
    assert.deepEqual(Object.keys(loaded).sort(), [legacyKey, richKey].sort())
    assert.deepEqual(loaded[legacyKey], legacyEntry)
    assert.deepEqual(loaded[richKey], richEntry)

    // 写回再读回，所有字段保持一致
    writeCacheIndex(dir, { [legacyKey]: legacyEntry, [richKey]: richEntry })
    const reloaded = readCacheIndex(dir)
    assert.deepEqual(reloaded[legacyKey], legacyEntry)
    assert.deepEqual(reloaded[richKey], richEntry)
  } finally {
    cleanup()
  }
})

// ---------------- 3. downloadQueue 进度上报与 AbortSignal 取消 ----------------

test('enqueueDownload 触发节流 onProgress 并在结束时补报最终字节数', async () => {
  const { dir, cleanup } = makeTempDir()
  const chunkSize = 40 * 1024
  const chunkCount = 5
  const totalBytes = chunkSize * chunkCount

  const server = await startTestServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'audio/flac',
      'Content-Length': String(totalBytes),
    })
    let sent = 0
    const sendNext = () => {
      if (sent >= chunkCount) {
        res.end()
        return
      }
      sent += 1
      res.write(Buffer.alloc(chunkSize, sent))
      setTimeout(sendNext, 10)
    }
    sendNext()
  })

  try {
    const destPath = join(dir, 'progress.part')
    const events: Array<{ received: number; total: number | null }> = []
    const result = await enqueueDownload({
      url: `${server.url}/track.flac`,
      destPath,
      onProgress: (received, total) => {
        events.push({ received, total })
      },
    })

    assert.equal(result.bytes, totalBytes)
    assert.equal(statSync(destPath).size, totalBytes)
    assert.ok(events.length >= 2, `至少应有初始和结束进度事件，实际 ${events.length}`)
    assert.equal(events[0].received, 0)
    assert.equal(events[0].total, totalBytes)
    const last = events[events.length - 1]
    assert.equal(last.received, totalBytes)
    assert.equal(last.total, totalBytes)
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i].received >= events[i - 1].received, '进度字节数必须单调不减')
    }
  } finally {
    await server.close()
    cleanup()
  }
})

test('enqueueDownload 支持排队前与排队中通过 AbortSignal 取消（不占用并发槽）', async () => {
  const { dir, cleanup } = makeTempDir()
  const requestedPaths: string[] = []
  const pendingReleases: Array<() => void> = []

  const server = await startTestServer((req, res) => {
    requestedPaths.push(req.url ?? '')
    if (req.url?.startsWith('/hold')) {
      res.writeHead(200, { 'Content-Length': '8' })
      res.write(Buffer.from('1234'))
      pendingReleases.push(() => {
        if (!res.writableEnded) res.end(Buffer.from('5678'))
      })
      return
    }
    res.writeHead(200, { 'Content-Length': '4' })
    res.end(Buffer.from('done'))
  })

  try {
    // 1. 排队前已中止
    const preAborted = new AbortController()
    preAborted.abort('cancelled before enqueue')
    await assert.rejects(
      enqueueDownload({
        url: `${server.url}/never-called`,
        destPath: join(dir, 'pre.part'),
        signal: preAborted.signal,
      }),
      { name: 'AbortError' },
    )
    assert.equal(requestedPaths.includes('/never-called'), false)

    // 2. 占满 2 个并发槽，第 3 个排队任务在等待时取消
    const slot1 = enqueueDownload({
      url: `${server.url}/hold-1`,
      destPath: join(dir, 'hold1.part'),
    })
    const slot2 = enqueueDownload({
      url: `${server.url}/hold-2`,
      destPath: join(dir, 'hold2.part'),
    })

    // 等前 2 个请求真正到达服务端
    const waitStart = Date.now()
    while (pendingReleases.length < 2 && Date.now() - waitStart < 3000) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(pendingReleases.length, 2, '前两个任务应已占满 2 个并发槽')

    const queuedController = new AbortController()
    const queuedTask = enqueueDownload({
      url: `${server.url}/queued-cancelled`,
      destPath: join(dir, 'queued.part'),
      signal: queuedController.signal,
    })

    queuedController.abort()
    await assert.rejects(queuedTask, { name: 'AbortError' })

    // 释放前 2 个槽位，确认被取消的第 3 个任务从未发起网络请求
    for (const release of pendingReleases) release()
    await Promise.all([slot1, slot2])
    assert.equal(requestedPaths.includes('/queued-cancelled'), false)
  } finally {
    await server.close()
    cleanup()
  }
})

test('enqueueDownload 支持下载中途通过 AbortSignal 取消并释放并发槽', async () => {
  const { dir, cleanup } = makeTempDir()
  const server = await startTestServer((req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Length': String(512 * 1024) })
      res.write(Buffer.alloc(70 * 1024, 9))
      // 故意保持连接不结束，等待客户端中止
      return
    }
    res.writeHead(200, { 'Content-Length': '8' })
    res.end(Buffer.from('fLaC1234', 'ascii'))
  })

  try {
    const controller = new AbortController()
    const slowPromise = enqueueDownload({
      url: `${server.url}/slow`,
      destPath: join(dir, 'slow.part'),
      signal: controller.signal,
      onProgress: (received) => {
        if (received > 0 && !controller.signal.aborted) {
          controller.abort()
        }
      },
    })

    await assert.rejects(slowPromise, { name: 'AbortError' })

    // 中止后并发槽应立即释放，后续下载正常完成
    const followUp = await enqueueDownload({
      url: `${server.url}/fast`,
      destPath: join(dir, 'fast.part'),
    })
    assert.equal(followUp.bytes, 8)
  } finally {
    await server.close()
    cleanup()
  }
})

// ---------------- 4. 更新检查自动冷却时间 ----------------

test('AUTO_CHECK_THROTTLE_MS 为 4 小时', () => {
  assert.equal(AUTO_CHECK_THROTTLE_MS, 4 * 60 * 60 * 1000)
})

// ---------------- 5. 无损降级音源不无限重下，旧/低音质缓存仍正常升级 ----------------

test('downloadToCache: 已以 lossless 落盘的降级 M4A 再次请求 lossless 直接命中不重下，旧缓存/低音质缓存仍升级', async () => {
  const { dir, cleanup } = makeTempDir()
  const fakeM4a = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypM4A ', 'ascii'),
    Buffer.alloc(64, 5),
  ])
  const fakeFlac = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(64, 6)])
  let downgradeHits = 0
  let upgradeHits = 0
  const server = await startTestServer((req, res) => {
    if (req.url === '/downgraded-m4a') {
      downgradeHits += 1
      res.writeHead(200, { 'Content-Length': String(fakeM4a.length) })
      res.end(fakeM4a)
      return
    }
    upgradeHits += 1
    res.writeHead(200, { 'Content-Length': String(fakeFlac.length) })
    res.end(fakeFlac)
  })

  try {
    setCacheDirectory(dir)
    const downgradedId = 'bili:downgraded-1'
    const first = await downloadToCache(
      {
        id: downgradedId,
        title: '无损降级曲',
        artist: 'UP主',
        source: 'bilibili',
        quality: 'lossless',
      },
      `${server.url}/downgraded-m4a`,
      {},
    )
    assert.equal(first.format, 'M4A')
    assert.equal(downgradeHits, 1)

    // 第二次同样请求 lossless：上游只有 M4A 且已以 lossless 入库，应直接命中缓存不再重下
    const second = await downloadToCache(
      {
        id: downgradedId,
        title: '无损降级曲',
        artist: 'UP主',
        source: 'bilibili',
        quality: 'lossless',
      },
      `${server.url}/downgraded-m4a`,
      {},
    )
    assert.equal(second.format, 'M4A')
    assert.equal(downgradeHits, 1, '已按 lossless 入库的降级缓存不应反复重下')

    // 旧缓存（索引中无 quality 字段）请求 lossless 时，仍应触发升级为 FLAC
    const legacyId = 'netease:legacy-upgrade-1'
    const legacyKey = cacheKeyFor(legacyId)
    const legacyFile = '旧缓存曲 - 歌手.m4a'
    writeFileSync(join(dir, legacyFile), fakeM4a)
    writeCacheIndex(dir, {
      ...readCacheIndex(dir),
      [legacyKey]: {
        id: legacyId,
        title: '旧缓存曲',
        artist: '歌手',
        source: 'netease',
        bytes: fakeM4a.length,
        cachedAt: Date.now() - 10_000,
        fileName: legacyFile,
      },
    })
    const upgraded = await downloadToCache(
      {
        id: legacyId,
        title: '旧缓存曲',
        artist: '歌手',
        source: 'netease',
        quality: 'lossless',
      },
      `${server.url}/upgraded-flac`,
      {},
    )
    assert.equal(upgraded.format, 'FLAC')
    assert.equal(upgradeHits, 1, '无 quality 的旧 M4A 缓存请求 lossless 应触发升级')
  } finally {
    await server.close()
    cleanup()
  }
})
