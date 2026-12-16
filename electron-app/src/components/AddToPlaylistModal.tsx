/** 加入自建歌单 / 我喜欢的音乐弹窗 —— 支持单首与批量模式 */

import { useEffect, useState } from 'react'
import { Heart, ListMusic, Plus } from 'lucide-react'
import type { Song } from '../services/models'
import { useAuth, useLibrary } from '../state/hooks'
import { formatUserError } from '../state/errorMessage'
import { showNotice } from '../state/notice'
import { songCover } from '../state/songUtils'
import { Cover } from './Cover'
import { Modal } from './Modal'

export interface AddToPlaylistModalProps {
  song?: Song | null
  songs?: Song[]
  open: boolean
  onClose: () => void
  onCompleted?: () => void
}

function formatSuccessMessage(targetName: string, added: number, total: number): string {
  if (added === 0) {
    return total > 1 ? `所选歌曲已在「${targetName}」中` : `已在「${targetName}」中`
  }
  return total > 1 ? `已添加 ${added} 首到「${targetName}」` : `已添加到「${targetName}」`
}

export function AddToPlaylistModal({
  song = null,
  songs,
  open,
  onClose,
  onCompleted,
}: AddToPlaylistModalProps) {
  const library = useLibrary()
  const auth = useAuth()
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [done, setDone] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const targets: Song[] =
    songs != null && songs.length > 0 ? songs : song != null ? [song] : []
  const isBatch = targets.length > 1
  const previewSong = targets[0] ?? null
  const ownPlaylists = library.userPlaylists.filter((pl) => pl['isCollected'] !== true)

  useEffect(() => {
    if (!open) {
      setDone(null)
      setCreating(false)
      setName('')
      setError(null)
    }
  }, [open])

  const close = () => {
    setDone(null)
    setCreating(false)
    setName('')
    setError(null)
    onClose()
  }

  const requireLogin = (): boolean => {
    if (auth.isLoggedIn) return true
    showNotice('请先登录')
    setError('请先登录后再操作')
    return false
  }

  const addToLiked = async () => {
    if (targets.length === 0 || busy) return
    if (!requireLogin()) return
    setBusy(true)
    setError(null)
    try {
      const added = await library.addSongsToLiked(targets)
      const message = formatSuccessMessage('我喜欢的音乐', added, targets.length)
      setDone(message)
      showNotice(message)
      onCompleted?.()
    } catch (e) {
      setError(formatUserError(e, '请稍后重试'))
    } finally {
      setBusy(false)
    }
  }

  const addTo = async (playlistId: string, playlistName: string) => {
    if (targets.length === 0 || busy) return
    if (!requireLogin()) return
    setBusy(true)
    setError(null)
    try {
      const added = await library.addSongsToPlaylist(playlistId, targets)
      const message = formatSuccessMessage(playlistName, added, targets.length)
      setDone(message)
      showNotice(message)
      onCompleted?.()
    } catch (e) {
      setError(formatUserError(e, '请稍后重试'))
    } finally {
      setBusy(false)
    }
  }

  const createAndAdd = async () => {
    const trimmed = name.trim()
    if (trimmed === '' || targets.length === 0 || busy) return
    if (!requireLogin()) return
    setBusy(true)
    setError(null)
    try {
      // 用 createPlaylist 的返回值拿新建歌单的 id，而不是回读（异步 state 尚未更新时的）userPlaylists
      const created = await library.createPlaylist(trimmed)
      const id = created['id']?.toString() ?? ''
      let added = 0
      if (id !== '') {
        added = await library.addSongsToPlaylist(id, targets)
      }
      const message = formatSuccessMessage(trimmed, added, targets.length)
      setDone(message)
      showNotice(message)
      setCreating(false)
      setName('')
      onCompleted?.()
    } catch (e) {
      setError(formatUserError(e, '请稍后重试'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} title={isBatch ? '批量添加到歌单' : '添加到歌单'} onClose={close}>
      {previewSong != null && (
        <div className="mb-4 flex items-center gap-3 rounded-xl bg-fill p-2.5">
          <Cover
            src={songCover(previewSong)}
            size={36}
            radius="rounded-lg"
            iconSize={14}
            seed={previewSong.title}
          />
          <div className="min-w-0">
            {isBatch ? (
              <>
                <div className="truncate text-[13px] font-medium text-primary">
                  已选 {targets.length} 首歌曲
                </div>
                <div className="truncate text-[12px] text-secondary">
                  {previewSong.title} 等
                </div>
              </>
            ) : (
              <>
                <div className="truncate text-[13px] font-medium text-primary">
                  {previewSong.title}
                </div>
                <div className="truncate text-[12px] text-secondary">
                  {previewSong.artist}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {done != null && (
        <div
          data-testid="add-playlist-done"
          className="mb-3 rounded-lg bg-accent/[0.07] px-3 py-2 text-[12.5px] text-accent"
        >
          {done}
        </div>
      )}

      {error != null && (
        <div
          data-testid="add-playlist-error"
          className="mb-3 rounded-lg bg-accent/[0.07] px-3 py-2 text-[12.5px] text-accent"
        >
          操作失败：{error}
        </div>
      )}

      {creating ? (
        <div>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void createAndAdd()
            }}
            placeholder="新歌单名称"
            className="w-full rounded-lg border border-subtle bg-card px-3 py-2 text-[13.5px] text-primary outline-none focus:border-accent/40"
          />
          <div className="mt-3 flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="rounded-lg px-3 py-1.5 text-[13px] text-secondary hover:bg-hover"
            >
              返回
            </button>
            <button
              type="button"
              disabled={name.trim() === '' || busy}
              onClick={() => void createAndAdd()}
              className="rounded-lg bg-accent px-3 py-1.5 text-[13px] font-medium text-white hover:bg-accent-hover disabled:opacity-40"
            >
              {busy ? '处理中…' : '创建并添加'}
            </button>
          </div>
        </div>
      ) : (
        <div className="max-h-[280px] space-y-0.5 overflow-y-auto">
          <button
            type="button"
            data-testid="add-playlist-create"
            disabled={busy}
            onClick={() => setCreating(true)}
            className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13.5px] text-accent transition-colors hover:bg-accent/[0.07] disabled:opacity-50"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent/10">
              <Plus size={14} strokeWidth={2} />
            </span>
            新建歌单
          </button>

          <button
            type="button"
            data-testid="add-playlist-liked"
            disabled={busy}
            onClick={() => void addToLiked()}
            className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13.5px] text-primary transition-colors hover:bg-hover disabled:opacity-50"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
              <Heart size={14} strokeWidth={1.85} fill="currentColor" />
            </span>
            <span className="truncate">我喜欢的音乐</span>
          </button>

          {ownPlaylists.length === 0 && (
            <p className="px-3 py-2 text-[12.5px] text-secondary">还没有自建歌单</p>
          )}
          {ownPlaylists.map((pl, index) => {
            const id = pl['id']?.toString() ?? ''
            const playlistName = pl['name']?.toString() ?? '未命名歌单'
            return (
              <button
                key={id !== '' ? id : `${playlistName}-${index}`}
                type="button"
                disabled={busy}
                onClick={() => void addTo(id, playlistName)}
                className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13.5px] text-primary transition-colors hover:bg-hover disabled:opacity-50"
              >
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-hover text-secondary">
                  <ListMusic size={14} strokeWidth={1.75} />
                </span>
                <span className="truncate">{playlistName}</span>
              </button>
            )
          })}
        </div>
      )}
    </Modal>
  )
}
