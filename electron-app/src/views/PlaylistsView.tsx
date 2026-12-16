/**
 * 全部歌单 —— 集中以卡片网格浏览自建与收藏歌单，支持按类型筛选、新建与一键导入外部歌单。
 */

import { useMemo, useState } from 'react'
import { ChevronRight, CloudDownload, ListPlus } from 'lucide-react'
import { Cover } from '../components/Cover'
import { Modal } from '../components/Modal'
import { useAuth, useLibrary } from '../state/hooks'
import { formatUserError } from '../state/errorMessage'
import { showNotice } from '../state/notice'
import { openImportPlaylistModal } from '../state/playlistImportModal'
import { DeskRoute, useRoute } from '../state/route'
import { playlistCover } from '../state/songUtils'

type PlaylistFilter = 'all' | 'created' | 'collected'

export function PlaylistsView() {
  const auth = useAuth()
  const library = useLibrary()
  const route = useRoute()
  const [filter, setFilter] = useState<PlaylistFilter>('all')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)

  const playlists = library.userPlaylists
  const created = useMemo(
    () => playlists.filter((pl) => pl['isCollected'] !== true),
    [playlists],
  )
  const collected = useMemo(
    () => playlists.filter((pl) => pl['isCollected'] === true),
    [playlists],
  )
  const visiblePlaylists = useMemo(() => {
    if (filter === 'created') return created
    if (filter === 'collected') return collected
    return playlists
  }, [filter, playlists, created, collected])

  const closeCreateModal = () => {
    setNewName('')
    setCreating(false)
  }

  const handleOpenCreate = () => {
    if (!auth.isLoggedIn) {
      showNotice('请先登录后再新建歌单')
      return
    }
    setCreating(true)
  }

  const submitCreate = async () => {
    const name = newName.trim()
    if (name === '' || busy) return
    setBusy(true)
    try {
      await library.createPlaylist(name)
      closeCreateModal()
      setFilter((prev) => (prev === 'collected' ? 'created' : prev))
    } catch (err) {
      showNotice(formatUserError(err, '新建歌单失败，请稍后重试'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div data-testid="playlists-view" className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <div className="text-[11px] font-semibold tracking-wider text-secondary">
            我的
          </div>
          <h1 className="mt-1 text-[32px] font-bold leading-tight tracking-tight text-primary">
            全部歌单
          </h1>
          <p className="mt-1 text-[13px] text-secondary">
            {created.length} 个自建 · {collected.length} 个收藏
            {library.isLoading ? ' · 同步中…' : ''}
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            data-testid="playlists-create"
            onClick={handleOpenCreate}
            className="flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[13px] font-medium text-primary transition-colors hover:bg-hover"
          >
            <ListPlus size={14} strokeWidth={1.85} className="text-secondary" />
            新建歌单
          </button>
          <button
            type="button"
            data-testid="library-import-playlist"
            onClick={() => openImportPlaylistModal(auth)}
            className="flex items-center gap-1.5 rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover"
          >
            <CloudDownload size={14} strokeWidth={1.9} />
            导入外部歌单
          </button>
        </div>
      </div>

      {/* 筛选胶囊 */}
      <div className="inline-flex items-center gap-1 rounded-full bg-fill p-1">
        {(
          [
            { id: 'all', label: `全部 (${playlists.length})` },
            { id: 'created', label: `自建歌单 (${created.length})` },
            { id: 'collected', label: `收藏歌单 (${collected.length})` },
          ] as const
        ).map((item) => (
          <button
            key={item.id}
            type="button"
            data-testid={`playlists-filter-${item.id}`}
            onClick={() => setFilter(item.id)}
            className={`rounded-full px-4 py-1.5 text-[13px] transition-colors ${
              filter === item.id
                ? 'bg-card font-medium text-primary shadow-sm'
                : 'text-secondary hover:text-primary'
            }`}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div data-testid="library-playlists">
        {visiblePlaylists.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-16 text-center text-[13px] text-secondary">
            <p>
              {filter === 'collected'
                ? '还没有收藏歌单 —— 在首页或搜索里打开喜欢的歌单即可收藏'
                : '还没有歌单 —— 点击右上角新建，或一键导入网易云 / QQ / 酷狗歌单'}
            </p>
            {filter !== 'collected' && (
              <button
                type="button"
                onClick={() => openImportPlaylistModal(auth)}
                className="inline-flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover"
              >
                <CloudDownload size={14} strokeWidth={1.85} className="text-accent" />
                导入外部歌单
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-4 xl:grid-cols-3 2xl:grid-cols-4">
            {visiblePlaylists.map((pl) => {
              const id = pl['id']?.toString() ?? ''
              const name = pl['name']?.toString() ?? pl['title']?.toString() ?? '未命名歌单'
              const cover = playlistCover(pl)
              const songs = Array.isArray(pl['songs']) ? (pl['songs'] as unknown[]).length : 0
              const isCollected = pl['isCollected'] === true
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => route.go(DeskRoute.PlaylistDetail, { playlistId: id })}
                  className="group flex items-center gap-4 rounded-2xl border border-subtle bg-card/70 p-4 text-left transition-all hover:-translate-y-0.5 hover:shadow-[0_10px_28px_rgba(0,0,0,0.08)]"
                >
                  <Cover
                    src={cover}
                    size={56}
                    radius="rounded-xl"
                    iconSize={18}
                    seed={id !== '' ? id : name}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-semibold text-primary">{name}</div>
                    <div className="mt-1 text-[12px] text-secondary">
                      {isCollected ? '收藏歌单' : '自建歌单'} · {songs} 首
                    </div>
                  </div>
                  <ChevronRight
                    size={18}
                    strokeWidth={1.75}
                    className="shrink-0 text-secondary/70 transition-colors group-hover:text-secondary"
                  />
                </button>
              )
            })}
          </div>
        )}
      </div>

      <Modal open={creating} title="新建歌单" onClose={closeCreateModal}>
        <input
          autoFocus
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitCreate()
          }}
          placeholder="歌单名称"
          className="w-full rounded-lg border border-subtle px-3 py-2 text-[13.5px] outline-none focus:border-accent/40"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={closeCreateModal}
            className="rounded-lg px-3.5 py-1.5 text-[13px] text-secondary hover:bg-hover"
          >
            取消
          </button>
          <button
            type="button"
            disabled={newName.trim() === '' || busy}
            onClick={() => void submitCreate()}
            className="rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
          >
            创建
          </button>
        </div>
      </Modal>
    </div>
  )
}
