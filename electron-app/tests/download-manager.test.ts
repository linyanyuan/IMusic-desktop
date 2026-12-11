// 全局下载队列状态机 + 下载音质设置单测。
// 覆盖：音质规范化与标签、AppSettings 持久化、单曲/批量入队去重、2 并发限制、
// 进度回写（downloading/verifying）、完成刷新、失败重试、取消清理与已完成条目管理。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  APP_SETTINGS_KEYS,
  AppSettings,
  normalizeDownloadQuality,
} from '../src/services/appSettings'
import { MemoryStorage } from '../src/services/storage'
import { playbackUrl, type DownloadQuality, type PlaybackUrl, type Song } from '../src/services/models'
import {
  __resetDownloadManagerForTests,
  __setDownloadManagerDepsForTests,
  cancelAllActiveDownloads,
  cancelDownloadTask,
  clearAllCompletedDownloads,
  clearFailedDownloads,
  downloadQualityLabel,
  downloadQualityShortLabel,
  downloadStageLabel,
  enqueueDownloadBatch,
  enqueueDownloadSong,
  getDownloadManagerState,
  isRunningStage,
  refreshCompletedDownloads,
  removeCompletedDownload,
  retryAllFailedDownloads,
  retryDownloadTask,
  subscribeDownloadManager,
} from '../src/state/downloadManager'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeSong(id: string, patch: Partial<Song> = {}): Song {
  return {
    id,
    title: `歌曲-${id}`,
    artist: '测试歌手',
    source: 'netease',
    coverUrl: `https://example.com/${id}.jpg`,
    duration: '3:30',
    resultType: 'song',
    songCount: 0,
    isFavorite: false,
    isCached: false,
    extra: {},
    ...patch,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
  }
}

test('normalizeDownloadQuality 与 AppSettings.downloadQuality 默认及持久化', () => {
  assert.equal(normalizeDownloadQuality('lossless'), 'lossless')
  assert.equal(normalizeDownloadQuality('high'), 'high')
  assert.equal(normalizeDownloadQuality('standard'), 'standard')
  for (const bad of ['', 'flac', null, undefined, 320, {}]) {
    assert.equal(normalizeDownloadQuality(bad), 'high')
  }

  const storage = new MemoryStorage()
  const settings = new AppSettings(storage)
  assert.equal(settings.downloadQuality, 'high')
  assert.equal(settings.getSnapshot().downloadQuality, 'high')

  settings.setDownloadQuality('lossless')
  assert.equal(settings.downloadQuality, 'lossless')
  assert.equal(storage.getString(APP_SETTINGS_KEYS.downloadQuality), 'lossless')

  // 重启恢复
  const reloaded = new AppSettings(storage)
  assert.equal(reloaded.downloadQuality, 'lossless')

  // 脏存储回落 high
  storage.setString(APP_SETTINGS_KEYS.downloadQuality, 'ultra-999k')
  const dirty = new AppSettings(storage)
  assert.equal(dirty.downloadQuality, 'high')
})

test('标签与阶段辅助函数返回值符合契约', () => {
  assert.equal(downloadQualityLabel('lossless'), '无损 FLAC')
  assert.equal(downloadQualityLabel('high'), '极高 320k')
  assert.equal(downloadQualityLabel('standard'), '标准 128k')

  assert.equal(downloadQualityShortLabel('lossless'), 'FLAC')
  assert.equal(downloadQualityShortLabel('high'), '320K')
  assert.equal(downloadQualityShortLabel('standard'), '128K')

  assert.equal(downloadStageLabel('queued'), '排队中')
  assert.equal(downloadStageLabel('resolving'), '解析直链…')
  assert.equal(downloadStageLabel('downloading'), '下载中')
  assert.equal(downloadStageLabel('verifying'), '校验入库…')
  assert.equal(downloadStageLabel('failed'), '下载失败')
  assert.equal(downloadStageLabel('cancelled'), '已取消')

  assert.equal(isRunningStage('resolving'), true)
  assert.equal(isRunningStage('downloading'), true)
  assert.equal(isRunningStage('verifying'), true)
  assert.equal(isRunningStage('queued'), false)
  assert.equal(isRunningStage('failed'), false)
  assert.equal(isRunningStage('cancelled'), false)
})

test('单曲/批量入队去重 + 实时读取默认音质 + 严格 2 并发调度', async () => {
  __resetDownloadManagerForTests()

  let defaultQuality: DownloadQuality = 'high'
  const resolveGates = new Map<string, Deferred<PlaybackUrl>>()
  const downloadGates = new Map<string, Deferred<{ url: string; bytes: number; format?: string }>>()
  const resolvedCalls: Array<{ id: string; quality: DownloadQuality }> = []
  const downloadMetas: Array<{ id: string; quality?: DownloadQuality; coverUrl?: string }> = []
  const notices: string[] = []
  let completedList: CachedTrack[] = []

  const fakeApi = {
    cacheList: async () => [...completedList],
    cacheDownload: async (
      meta: {
        id: string
        title: string
        artist: string
        source: string
        coverUrl?: string
        quality?: DownloadQuality
      },
    ) => {
      downloadMetas.push({ id: meta.id, quality: meta.quality, coverUrl: meta.coverUrl })
      const gate = createDeferred<{ url: string; bytes: number; format?: string }>()
      downloadGates.set(meta.id, gate)
      return gate.promise
    },
    onCacheProgress: () => () => undefined,
  } as unknown as Window['imusicAPI']

  __setDownloadManagerDepsForTests({
    getApi: () => fakeApi,
    getDefaultQuality: () => defaultQuality,
    resolveDownloadUrl: async (song, quality) => {
      resolvedCalls.push({ id: song.id, quality })
      const gate = createDeferred<PlaybackUrl>()
      resolveGates.set(song.id, gate)
      return gate.promise
    },
    notify: (msg) => notices.push(msg),
    now: () => 1_700_000_000_000,
  })

  const s1 = makeSong('s1')
  const s2 = makeSong('s2')
  const s3 = makeSong('s3')
  const s4 = makeSong('s4')

  enqueueDownloadSong(s1)
  // 重复入队正在运行的 s1 应跳过
  enqueueDownloadSong(s1, 'standard')

  // 切换默认音质后再批量入队（含重复 s1 / s2）
  defaultQuality = 'lossless'
  const added = enqueueDownloadBatch([s1, s2, s3, s2, s4])
  assert.equal(added, 3, 's1 已在运行中，重复 s2 去重，仅新增 s2/s3/s4')

  let state = getDownloadManagerState()
  assert.equal(state.tasks.length, 4)
  assert.equal(state.activeCount, 4)
  assert.equal(state.tasks[0].stage, 'resolving')
  assert.equal(state.tasks[0].quality, 'high')
  assert.equal(state.tasks[1].stage, 'resolving')
  assert.equal(state.tasks[1].quality, 'lossless')
  assert.equal(state.tasks[2].stage, 'queued', '超过 2 并发的任务保持 queued')
  assert.equal(state.tasks[3].stage, 'queued')
  assert.equal(resolvedCalls.length, 2)

  // 让 s1 完成解析进入 downloading，此时仍为 2 并发
  resolveGates.get('s1')!.resolve(playbackUrl('https://cdn.example.com/s1.mp3'))
  await flushMicrotasks()
  state = getDownloadManagerState()
  assert.equal(state.tasks.find((t) => t.id === 's1')?.stage, 'downloading')
  assert.equal(state.tasks.find((t) => t.id === 's3')?.stage, 'queued')
  assert.deepEqual(downloadMetas[0], {
    id: 's1',
    quality: 'high',
    coverUrl: 'https://example.com/s1.jpg',
  })

  // s1 下载完成 → 从 tasks 移除、发提示、刷新 completed、自动拉起 s3
  completedList = [
    {
      id: 's1',
      title: s1.title,
      artist: s1.artist,
      source: s1.source,
      bytes: 4_000_000,
      cachedAt: 1_700_000_000_100,
      quality: 'high',
      format: 'MP3',
    },
  ]
  downloadGates.get('s1')!.resolve({ url: 'imusic-audio://local/s1', bytes: 4_000_000, format: 'MP3' })
  await flushMicrotasks()

  state = getDownloadManagerState()
  assert.equal(state.tasks.find((t) => t.id === 's1'), undefined, '已完成任务从队列移除')
  assert.equal(state.tasks.find((t) => t.id === 's3')?.stage, 'resolving', 's3 补位启动')
  assert.equal(state.tasks.find((t) => t.id === 's4')?.stage, 'queued', 's4 仍在等待')
  assert.equal(state.completed.length, 1)
  assert.equal(state.totalCompletedBytes, 4_000_000)
  assert.equal(notices.length, 1)
  assert.ok(notices[0].includes(s1.title))

  // 批量入队已完成的 s1 应跳过
  assert.equal(enqueueDownloadBatch([s1]), 0)

  __resetDownloadManagerForTests()
})

test('onCacheProgress 实时回写下载与校验进度，且忽略非运行态任务', async () => {
  __resetDownloadManagerForTests()

  const progressHolder: { cb: ((p: CacheDownloadProgress) => void) | null } = { cb: null }
  const downloadGate = createDeferred<{ url: string; bytes: number }>()
  let notifyCount = 0
  const unsub = subscribeDownloadManager(() => {
    notifyCount += 1
  })

  const fakeApi = {
    cacheList: async () => [],
    cacheDownload: () => downloadGate.promise,
    onCacheProgress: (cb: (p: CacheDownloadProgress) => void) => {
      progressHolder.cb = cb
      return () => {
        progressHolder.cb = null
      }
    },
  } as unknown as Window['imusicAPI']

  __setDownloadManagerDepsForTests({
    getApi: () => fakeApi,
    getDefaultQuality: () => 'high',
    resolveDownloadUrl: async () => playbackUrl('https://cdn.example.com/a.mp3'),
    notify: () => undefined,
  })

  enqueueDownloadSong(makeSong('p1'))
  await flushMicrotasks()
  assert.ok(progressHolder.cb != null, '首次入队应惰性订阅进度事件')
  const emitProgress = progressHolder.cb

  const beforeProgress = notifyCount
  emitProgress({ id: 'p1', received: 512_000, total: 2_048_000, stage: 'downloading' })
  let task = getDownloadManagerState().tasks.find((t) => t.id === 'p1')
  assert.equal(task?.stage, 'downloading')
  assert.equal(task?.received, 512_000)
  assert.equal(task?.total, 2_048_000)
  assert.equal(notifyCount, beforeProgress + 1)

  // 相同进度不重复触发通知
  emitProgress({ id: 'p1', received: 512_000, total: 2_048_000, stage: 'downloading' })
  assert.equal(notifyCount, beforeProgress + 1)

  // 切到 verifying
  emitProgress({ id: 'p1', received: 2_048_000, total: 2_048_000, stage: 'verifying' })
  task = getDownloadManagerState().tasks.find((t) => t.id === 'p1')
  assert.equal(task?.stage, 'verifying')
  assert.equal(task?.received, 2_048_000)

  // 未知任务 id 不应报错或触发发布
  const afterVerify = notifyCount
  emitProgress({ id: 'non-existent', received: 100, total: 200, stage: 'downloading' })
  assert.equal(notifyCount, afterVerify)

  unsub()
  __resetDownloadManagerForTests()
})

test('失败记录、单条/全部重试、清理失败项', async () => {
  __resetDownloadManagerForTests()

  const attempts = new Map<string, number>()
  const fakeApi = {
    cacheList: async () => [],
    cacheDownload: async (meta: { id: string }) => {
      const count = (attempts.get(meta.id) ?? 0) + 1
      attempts.set(meta.id, count)
      if (count === 1) throw new Error('网络超时')
      return { url: `imusic-audio://local/${meta.id}`, bytes: 1024 }
    },
    onCacheProgress: () => () => undefined,
  } as unknown as Window['imusicAPI']

  __setDownloadManagerDepsForTests({
    getApi: () => fakeApi,
    getDefaultQuality: () => 'standard',
    resolveDownloadUrl: async (song) => playbackUrl(`https://cdn.example.com/${song.id}.mp3`),
    notify: () => undefined,
  })

  enqueueDownloadBatch([makeSong('f1'), makeSong('f2')])
  await flushMicrotasks()

  let state = getDownloadManagerState()
  assert.equal(state.failedCount, 2)
  assert.equal(state.activeCount, 0)
  assert.equal(state.tasks.find((t) => t.id === 'f1')?.error, '网络超时')

  // 单条重试 f1 成功移除，f2 仍失败
  retryDownloadTask('f1')
  await flushMicrotasks()
  state = getDownloadManagerState()
  assert.equal(state.tasks.find((t) => t.id === 'f1'), undefined)
  assert.equal(state.failedCount, 1)

  // 再次入队 f3 并让其首次失败，测试 retryAllFailedDownloads
  enqueueDownloadSong(makeSong('f3'))
  await flushMicrotasks()
  assert.equal(getDownloadManagerState().failedCount, 2)

  retryAllFailedDownloads()
  await flushMicrotasks()
  assert.equal(getDownloadManagerState().tasks.length, 0)
  assert.equal(getDownloadManagerState().failedCount, 0)

  // 造一条永远失败的任务测试 clearFailedDownloads
  attempts.set('f4', 0)
  __setDownloadManagerDepsForTests({
    getApi: () =>
      ({
        cacheList: async () => [],
        cacheDownload: async () => {
          throw new Error('403 Forbidden')
        },
        onCacheProgress: () => () => undefined,
      }) as unknown as Window['imusicAPI'],
    getDefaultQuality: () => 'high',
    resolveDownloadUrl: async () => playbackUrl('https://cdn.example.com/f4.mp3'),
    notify: () => undefined,
  })
  enqueueDownloadSong(makeSong('f4'))
  await flushMicrotasks()
  assert.equal(getDownloadManagerState().failedCount, 1)
  clearFailedDownloads()
  assert.equal(getDownloadManagerState().tasks.length, 0)

  __resetDownloadManagerForTests()
})

test('取消排队中/下载中任务、防晚到错误覆盖、批量取消与已完成缓存删除', async () => {
  __resetDownloadManagerForTests()

  const cancelledIpcIds: string[] = []
  const downloadGates = new Map<string, Deferred<{ url: string; bytes: number }>>()
  let storedCompleted: CachedTrack[] = [
    { id: 'done-1', title: '曲1', artist: '歌手', source: 'netease', bytes: 1000, cachedAt: 1 },
    { id: 'done-2', title: '曲2', artist: '歌手', source: 'netease', bytes: 2000, cachedAt: 2 },
  ]

  const fakeApi = {
    cacheList: async () => [...storedCompleted],
    cacheDownload: (meta: { id: string }) => {
      const gate = createDeferred<{ url: string; bytes: number }>()
      downloadGates.set(meta.id, gate)
      return gate.promise
    },
    cacheCancelDownload: async (id: string) => {
      cancelledIpcIds.push(id)
      return true
    },
    cacheRemove: async (id: string) => {
      const before = storedCompleted.length
      storedCompleted = storedCompleted.filter((x) => x.id !== id)
      return storedCompleted.length !== before
    },
    cacheClear: async () => {
      const removed = storedCompleted.length
      const freedBytes = storedCompleted.reduce((s, x) => s + x.bytes, 0)
      storedCompleted = []
      return { removed, freedBytes }
    },
    onCacheProgress: () => () => undefined,
  } as unknown as Window['imusicAPI']

  __setDownloadManagerDepsForTests({
    getApi: () => fakeApi,
    getDefaultQuality: () => 'high',
    resolveDownloadUrl: async (song) => playbackUrl(`https://cdn.example.com/${song.id}.mp3`),
    notify: () => undefined,
  })

  enqueueDownloadBatch([makeSong('c1'), makeSong('c2'), makeSong('c3'), makeSong('c4')])
  await flushMicrotasks()

  // 取消 queued 的 c4 → 直接移出
  cancelDownloadTask('c4')
  assert.equal(getDownloadManagerState().tasks.find((t) => t.id === 'c4'), undefined)

  // 取消 downloading 的 c1 → 标记 cancelled、调用 IPC、释放并发槽拉起 c3
  cancelDownloadTask('c1')
  await flushMicrotasks()
  assert.deepEqual(cancelledIpcIds, ['c1'])
  assert.equal(getDownloadManagerState().tasks.find((t) => t.id === 'c1')?.stage, 'cancelled')
  assert.equal(getDownloadManagerState().tasks.find((t) => t.id === 'c3')?.stage, 'downloading')

  // 被取消任务晚到的 AbortError 不得把它改成 failed
  downloadGates.get('c1')!.reject(new Error('AbortError'))
  await flushMicrotasks()
  assert.equal(getDownloadManagerState().tasks.find((t) => t.id === 'c1')?.stage, 'cancelled')

  // 再次对已取消记录调 cancelDownloadTask → 移除记录
  cancelDownloadTask('c1')
  assert.equal(getDownloadManagerState().tasks.find((t) => t.id === 'c1'), undefined)

  // cancelAllActiveDownloads 取消剩余所有活跃任务
  cancelAllActiveDownloads()
  await flushMicrotasks()
  assert.deepEqual(cancelledIpcIds, ['c1', 'c2', 'c3'])
  assert.equal(getDownloadManagerState().activeCount, 0)

  // 已完成缓存刷新、单删、清空
  await refreshCompletedDownloads()
  assert.equal(getDownloadManagerState().completed.length, 2)
  assert.equal(getDownloadManagerState().totalCompletedBytes, 3000)

  assert.equal(await removeCompletedDownload('done-1'), true)
  assert.equal(getDownloadManagerState().completed.length, 1)
  assert.equal(getDownloadManagerState().totalCompletedBytes, 2000)

  const cleared = await clearAllCompletedDownloads()
  assert.deepEqual(cleared, { removed: 1, freedBytes: 2000 })
  assert.equal(getDownloadManagerState().completed.length, 0)
  assert.equal(getDownloadManagerState().totalCompletedBytes, 0)

  __resetDownloadManagerForTests()
})

test('取消后重试：resolving 阶段忽略旧进度，且新 attempt 首帧 0 字节可解除旧晚到进度锁死', async () => {
  __resetDownloadManagerForTests()

  const progressHolder: { cb: ((p: CacheDownloadProgress) => void) | null } = { cb: null }
  const resolveGates: Array<Deferred<PlaybackUrl>> = []
  const downloadGates: Array<Deferred<{ url: string; bytes: number }>> = []
  let now = 1_700_000_000_000

  const fakeApi = {
    cacheList: async () => [],
    cacheDownload: () => {
      const gate = createDeferred<{ url: string; bytes: number }>()
      downloadGates.push(gate)
      return gate.promise
    },
    cacheCancelDownload: async () => true,
    onCacheProgress: (cb: (p: CacheDownloadProgress) => void) => {
      progressHolder.cb = cb
      return () => {
        progressHolder.cb = null
      }
    },
  } as unknown as Window['imusicAPI']

  __setDownloadManagerDepsForTests({
    getApi: () => fakeApi,
    getDefaultQuality: () => 'high',
    resolveDownloadUrl: () => {
      const gate = createDeferred<PlaybackUrl>()
      resolveGates.push(gate)
      return gate.promise
    },
    notify: () => undefined,
    now: () => now,
  })

  enqueueDownloadSong(makeSong('r1'))
  assert.equal(resolveGates.length, 1)
  resolveGates[0].resolve(playbackUrl('https://cdn.example.com/r1-v1.mp3'))
  await flushMicrotasks()

  const emit = progressHolder.cb!
  now += 200
  emit({ id: 'r1', received: 1_500_000, total: 2_000_000, stage: 'downloading' })
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 75)

  // 取消并立刻重试：新任务进入 resolving
  cancelDownloadTask('r1')
  retryDownloadTask('r1')
  assert.equal(resolveGates.length, 2)
  assert.equal(getDownloadManagerState().tasks[0]?.stage, 'resolving')
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 0)

  // resolving 阶段收到旧任务的晚到进度（甚至 verifying 100%）必须直接丢弃
  now += 200
  emit({ id: 'r1', received: 2_000_000, total: 2_000_000, stage: 'verifying' })
  assert.equal(getDownloadManagerState().tasks[0]?.stage, 'resolving')
  assert.equal(getDownloadManagerState().tasks[0]?.received, 0)
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 0)

  // 新任务解析完成进入 downloading
  resolveGates[1].resolve(playbackUrl('https://cdn.example.com/r1-v2.mp3'))
  await flushMicrotasks()
  assert.equal(getDownloadManagerState().tasks[0]?.stage, 'downloading')

  // 极端竞态：刚进 downloading 就被旧任务最后一帧高进度污染
  now += 200
  emit({ id: 'r1', received: 1_800_000, total: 2_000_000, stage: 'downloading' })
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 90)

  // 主进程新 attempt 首帧（received=0, stage='downloading'）到达：回零解锁并采用新 total
  now += 200
  emit({ id: 'r1', received: 0, total: 4_000_000, stage: 'downloading' })
  let task = getDownloadManagerState().tasks[0]
  assert.equal(task?.stage, 'downloading')
  assert.equal(task?.received, 0)
  assert.equal(task?.total, 4_000_000)
  assert.equal(task?.percent, 0)
  assert.equal(task?.speedBps, 0)

  // 新 attempt 后续正常推进，且同一 attempt 内乱序低字节仍不回跳
  now += 200
  emit({ id: 'r1', received: 400_000, total: 4_000_000, stage: 'downloading' })
  task = getDownloadManagerState().tasks[0]
  assert.equal(task?.percent, 10)
  assert.ok((task?.speedBps ?? 0) > 0)

  now += 200
  emit({ id: 'r1', received: 200_000, total: 4_000_000, stage: 'downloading' })
  assert.equal(getDownloadManagerState().tasks[0]?.percent, 10)

  downloadGates[1].resolve({ url: 'imusic-audio://local/r1', bytes: 4_000_000 })
  await flushMicrotasks()
  __resetDownloadManagerForTests()
})
