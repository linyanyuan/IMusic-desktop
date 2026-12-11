// 外部歌单导入弹窗门控 + IPC 桥接（requestId 隔离、错误码透传、取消同步）单测。

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  closeImportPlaylistModal,
  isImportPlaylistModalOpen,
  openImportPlaylistModal,
  resolvePlaylistViaBridge,
} from '../src/state/playlistImportModal'
import { PlaylistImportError, type PlaylistImportProgress } from '../src/services/playlistImport'
import { songFromJson } from '../src/services/models'

test('openImportPlaylistModal 登录门控：未登录拒绝打开，已登录正常打开并可关闭', () => {
  closeImportPlaylistModal()
  assert.equal(isImportPlaylistModalOpen(), false)

  assert.equal(openImportPlaylistModal({ isLoggedIn: false }), false)
  assert.equal(isImportPlaylistModalOpen(), false)

  assert.equal(openImportPlaylistModal({ isLoggedIn: true }), true)
  assert.equal(isImportPlaylistModalOpen(), true)

  closeImportPlaylistModal()
  assert.equal(isImportPlaylistModalOpen(), false)
})

test('resolvePlaylistViaBridge 透传 IPC 进度（按 requestId 过滤）、结构化错误码与取消', async () => {
  const globals = globalThis as unknown as Record<string, unknown>
  const prevWindow = globals.window

  try {
    const progressListeners = new Set<
      (ev: PlaylistImportProgress & { requestId: string }) => void
    >()
    const cancelledIds: string[] = []

    globals.window = {
      imusicAPI: {
        onPlaylistImportProgress: (
          cb: (ev: PlaylistImportProgress & { requestId: string }) => void,
        ) => {
          progressListeners.add(cb)
          return () => progressListeners.delete(cb)
        },
        playlistImportCancel: async (requestId?: string) => {
          if (requestId != null) cancelledIds.push(requestId)
          return { ok: true }
        },
        playlistImportResolve: async (req: { requestId: string; rawInput: string }) => {
          // 推送一条错误 requestId 的脏进度（应被忽略）+ 一条正确进度
          for (const cb of progressListeners) {
            cb({ requestId: 'stale-other', stage: 'fetching_tracks', loaded: 99, total: 100 })
            cb({ requestId: req.requestId, stage: 'fetching_info', platform: 'qq' })
          }
          if (req.rawInput === 'FAIL') {
            return {
              ok: false as const,
              code: 'private_or_not_found' as const,
              message: '歌单未公开',
            }
          }
          return {
            ok: true as const,
            preview: {
              platform: 'qq' as const,
              platformLabel: 'QQ 音乐',
              externalId: '123456',
              name: '测试导入歌单',
              creator: 'Alice',
              coverUrl: '',
              songs: [songFromJson({ id: 'meting:tencent:abc', title: '晴天', artist: '周杰伦' })],
              totalCount: 1,
              dedupedCount: 0,
              truncated: false,
            },
          }
        },
      },
    }

    const receivedProgress: PlaylistImportProgress[] = []
    const preview = await resolvePlaylistViaBridge('https://y.qq.com/n/ryqq/playlist/123456', {
      onProgress: (p) => receivedProgress.push(p),
    })
    assert.equal(preview.name, '测试导入歌单')
    assert.equal(preview.songs.length, 1)
    assert.deepEqual(receivedProgress, [{ stage: 'fetching_info', platform: 'qq', loaded: undefined, total: undefined }])

    // 结构化错误码透传
    await assert.rejects(
      () => resolvePlaylistViaBridge('FAIL'),
      (err: unknown) =>
        err instanceof PlaylistImportError &&
        err.code === 'private_or_not_found' &&
        err.message === '歌单未公开',
    )

    // 已中止信号直接拒掉
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      () => resolvePlaylistViaBridge('https://y.qq.com/n/ryqq/playlist/123456', { signal: aborted.signal }),
      (err: unknown) => err instanceof PlaylistImportError && err.message === '已取消解析',
    )
    assert.equal(cancelledIds.length, 0)
  } finally {
    if (prevWindow === undefined) delete globals.window
    else globals.window = prevWindow
  }
})
