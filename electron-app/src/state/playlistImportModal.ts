/**
 * 外部歌单导入弹窗的全局开关 + 渲染层桥接（优先走主进程 net.fetch IPC，降级纯 fetch）。
 *
 * 与 notice.ts / update.ts 同一套最小 useSyncExternalStore 发布订阅：
 * 侧边栏「+」、我的音乐「我的歌单」、我的主页三个入口共用一个 Shell 级弹窗。
 */

import { useSyncExternalStore } from 'react'
import {
  PLAYLIST_IMPORT_MAX_SONGS,
  PlaylistImportError,
  resolveExternalPlaylist,
  type ImportPlatform,
  type ImportedPlaylistPreview,
  type PlaylistImportProgress,
} from '../services/playlistImport'
import { showNotice } from './notice'

let modalOpen = false
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isImportPlaylistModalOpen(): boolean {
  return modalOpen
}

export function useImportPlaylistModalOpen(): boolean {
  return useSyncExternalStore(subscribe, isImportPlaylistModalOpen, isImportPlaylistModalOpen)
}

/**
 * 打开导入歌单弹窗（带登录门控：未登录时先提示请先登录，避免解析完无法落库）。
 */
export function openImportPlaylistModal(auth: { isLoggedIn: boolean }): boolean {
  if (!auth.isLoggedIn) {
    showNotice('请先登录后再导入歌单')
    return false
  }
  if (!modalOpen) {
    modalOpen = true
    emit()
  }
  return true
}

export function closeImportPlaylistModal(): void {
  if (!modalOpen) return
  modalOpen = false
  emit()
}

let requestSeq = 0

/**
 * 通过主进程 net.fetch IPC 解析外部歌单；无 Electron bridge 时（如纯单测/浏览器）回落直连。
 */
export async function resolvePlaylistViaBridge(
  rawInput: string,
  options: {
    preferredPlatform?: ImportPlatform
    maxSongs?: number
    signal?: AbortSignal
    onProgress?: (progress: PlaylistImportProgress) => void
  } = {},
): Promise<ImportedPlaylistPreview> {
  const api = typeof window === 'undefined' ? undefined : window.imusicAPI
  if (api?.playlistImportResolve == null) {
    return resolveExternalPlaylist(rawInput, {
      preferredPlatform: options.preferredPlatform,
      maxSongs: options.maxSongs ?? PLAYLIST_IMPORT_MAX_SONGS,
      signal: options.signal,
      onProgress: options.onProgress,
    })
  }

  const requestId = `imp-${Date.now()}-${++requestSeq}`
  const unsubscribe = api.onPlaylistImportProgress?.((event) => {
    if (event.requestId !== requestId) return
    options.onProgress?.({
      stage: event.stage,
      platform: event.platform,
      loaded: event.loaded,
      total: event.total,
    })
  })

  const onAbort = () => {
    void api.playlistImportCancel?.(requestId)
  }
  if (options.signal?.aborted) {
    unsubscribe?.()
    throw new PlaylistImportError('network_error', '已取消解析')
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const response = await api.playlistImportResolve({
      requestId,
      rawInput,
      preferredPlatform: options.preferredPlatform,
      maxSongs: options.maxSongs ?? PLAYLIST_IMPORT_MAX_SONGS,
    })
    if (response.ok) return response.preview
    if (response.aborted === true || options.signal?.aborted) {
      throw new PlaylistImportError('network_error', '已取消解析')
    }
    throw new PlaylistImportError(response.code, response.message)
  } finally {
    unsubscribe?.()
    options.signal?.removeEventListener('abort', onAbort)
  }
}
