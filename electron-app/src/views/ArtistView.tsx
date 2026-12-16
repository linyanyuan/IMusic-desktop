/**
 * 歌手详情页 —— 点击搜索结果里的歌手卡片进入。
 *
 * 数据来源：`getServices().music.getPlaylist(artistId, 100)`，
 * 返回歌手标题、头像及歌曲列表；前端按 id 去重并过滤非单曲条目。
 */

import { useEffect, useMemo, useState } from 'react'
import { Check, Loader2, Mic2, Play, Plus, RotateCw, Shuffle } from 'lucide-react'
import { AddToPlaylistModal } from '../components/AddToPlaylistModal'
import { Cover } from '../components/Cover'
import { CollectionStickyHeader, SongTable } from '../components/SongTable'
import { usePlayer } from '../contexts/PlayerContext'
import { MAX_FOLLOWED_ARTISTS, normalizeFollowedArtistName } from '../services/followedArtists'
import type { Song } from '../services/models'
import { getServices } from '../services/runtime'
import { useFollowedArtists } from '../state/hooks'
import { formatUserError } from '../state/errorMessage'
import { showNotice } from '../state/notice'
import { useRoute } from '../state/route'
import {
  dedupeSongsById,
  durationSeconds,
  formatTotalDuration,
  toSongs,
} from '../state/songUtils'

interface ResolvedArtist {
  id: string
  name: string
  coverUrl: string | null
  songs: Song[]
}

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed !== '' ? trimmed : null
}

export function ArtistView() {
  const route = useRoute()
  const player = usePlayer()
  const followedArtists = useFollowedArtists()

  const artistId = (route.artistId ?? '').trim()

  const [artist, setArtist] = useState<ResolvedArtist | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [addTarget, setAddTarget] = useState<Song | null>(null)

  useEffect(() => {
    if (artistId === '') {
      setArtist(null)
      setError(null)
      setLoading(false)
      return
    }

    let alive = true
    setLoading(true)
    setError(null)
    setArtist(null)

    void (async () => {
      try {
        const resolved = await getServices().music.getPlaylist(artistId, 100)
        if (!alive) return
        const rawSongs = resolved['songs']
        const songs = Array.isArray(rawSongs)
          ? dedupeSongsById(
              toSongs(rawSongs as Record<string, unknown>[]).filter(
                (song) => song.resultType !== 'artist' && song.resultType !== 'playlist',
              ),
            )
          : []
        setArtist({
          id: artistId,
          name: nonEmptyText(resolved['title']) ?? nonEmptyText(resolved['artist']) ?? '歌手',
          coverUrl: nonEmptyText(resolved['coverUrl']),
          songs,
        })
        setLoading(false)
      } catch (e) {
        if (!alive) return
        setArtist(null)
        setError(formatUserError(e, '请稍后重试'))
        setLoading(false)
      }
    })()

    return () => {
      alive = false
    }
  }, [artistId, reloadToken])

  const songs = artist?.songs ?? []
  const canFollow =
    artist != null &&
    artist.id !== '' &&
    normalizeFollowedArtistName(artist.name) !== ''
  const followed = canFollow
    ? followedArtists.isFollowed({ id: artist.id, name: artist.name })
    : false
  const totalSeconds = useMemo(
    () => songs.reduce((sum, song) => sum + durationSeconds(song), 0),
    [songs],
  )

  const playAll = (shuffle: boolean) => {
    if (songs.length === 0) return
    const queue = songs.map((s) => s.extra)
    const index = shuffle ? Math.floor(Math.random() * songs.length) : 0
    player.playSong(queue[index], queue)
  }

  if (artistId === '') {
    return (
      <div
        data-testid="artist-view"
        className="flex flex-col items-center justify-center py-24 text-center"
      >
        <Mic2 size={40} strokeWidth={1.25} className="text-secondary" />
        <p className="mt-3 text-[14px] text-secondary">未指定歌手 ID，无法载入歌手信息</p>
      </div>
    )
  }

  if (loading && artist == null) {
    return (
      <div
        data-testid="artist-view"
        className="flex flex-col items-center justify-center py-24 text-center"
      >
        <Loader2 size={28} strokeWidth={1.5} className="animate-spin text-secondary" />
        <p className="mt-3 text-[14px] text-secondary">正在载入歌手信息…</p>
      </div>
    )
  }

  if (error != null || artist == null) {
    return (
      <div
        data-testid="artist-view"
        className="flex flex-col items-center justify-center py-24 text-center"
      >
        <Mic2 size={40} strokeWidth={1.25} className="text-secondary" />
        <p className="mt-3 text-[14px] text-secondary">
          {error != null ? `歌手信息载入失败：${error}` : '歌手信息不存在'}
        </p>
        <button
          type="button"
          onClick={() => setReloadToken((n) => n + 1)}
          className="mt-4 flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[13px] font-medium text-primary transition-colors hover:bg-hover"
        >
          <RotateCw size={14} strokeWidth={2} />
          重新加载
        </button>
      </div>
    )
  }

  const handleToggleFollow = () => {
    if (!canFollow) return
    const res = followedArtists.toggle({
      id: artist.id,
      name: artist.name,
      avatarUrl: artist.coverUrl ?? '',
    })
    if (res.action === 'followed' || (res.action === undefined && res.followed)) {
      showNotice(`已关注 ${artist.name}`)
    } else if (res.action === 'unfollowed') {
      showNotice(`已取消关注 ${artist.name}`)
    } else if (res.action === 'limit_reached') {
      showNotice(`最多关注 ${MAX_FOLLOWED_ARTISTS} 位歌手`)
    } else {
      showNotice('暂时无法关注该歌手')
    }
  }

  return (
    <div data-testid="artist-view" className="space-y-7">
      <div className="flex items-end gap-7">
        <Cover
          src={artist.coverUrl}
          size={160}
          radius="rounded-full"
          iconSize={48}
          seed={artist.name || artist.id}
          className="shadow-[0_12px_36px_rgba(0,0,0,0.16)]"
        />
        <div className="min-w-0 pb-2">
          <div className="text-[12px] font-semibold tracking-wide text-secondary">歌手</div>
          <h1
            data-artist-name
            className="mt-1 max-w-[620px] truncate text-[40px] font-bold leading-tight tracking-tight text-primary"
          >
            {artist.name}
          </h1>
          <div className="mt-2 text-[13px] text-secondary">
            {songs.length} 首歌曲
            {totalSeconds > 0 ? ` · ${formatTotalDuration(totalSeconds)}` : ''}
          </div>
          <div className="mt-5 flex gap-3">
            <button
              type="button"
              disabled={songs.length === 0}
              onClick={() => playAll(false)}
              className="flex items-center gap-2 rounded-full bg-accent px-5 py-2 text-[13.5px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
            >
              <Play size={15} strokeWidth={2} fill="currentColor" />
              播放全部
            </button>
            <button
              type="button"
              disabled={songs.length === 0}
              onClick={() => playAll(true)}
              className="flex items-center gap-2 rounded-full bg-fill px-5 py-2 text-[13.5px] font-medium text-accent transition-colors hover:bg-hover disabled:opacity-40"
            >
              <Shuffle size={15} strokeWidth={2} />
              随机播放
            </button>
            <button
              type="button"
              data-testid="artist-follow-btn"
              disabled={!canFollow}
              onClick={handleToggleFollow}
              className={
                followed
                  ? 'group/follow flex items-center gap-1.5 rounded-full bg-accent/10 px-5 py-2 text-[13.5px] font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-40'
                  : 'flex items-center gap-1.5 rounded-full border border-subtle bg-card/75 px-5 py-2 text-[13.5px] font-medium text-primary transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40'
              }
            >
              {followed ? (
                <>
                  <span className="inline-flex items-center gap-1.5 group-hover/follow:hidden">
                    <Check size={15} strokeWidth={2} />
                    已关注
                  </span>
                  <span className="hidden group-hover/follow:inline">取消关注</span>
                </>
              ) : (
                <>
                  <Plus size={15} strokeWidth={2} />
                  关注
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      <SongTable
        songs={songs}
        selectionScopeKey={`artist:${artistId}`}
        stickyHeader={
          <CollectionStickyHeader
            artwork={
              artist.coverUrl != null ? (
                <Cover
                  src={artist.coverUrl}
                  size={32}
                  radius="rounded-full"
                  className="shadow-sm"
                  iconSize={15}
                  seed={artist.name}
                />
              ) : (
                <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-fill text-secondary">
                  <Mic2 size={15} strokeWidth={1.6} />
                </div>
              )
            }
            title={artist.name}
            songCount={songs.length}
            totalSeconds={totalSeconds}
            onPlayAll={() => playAll(false)}
            onShuffle={() => playAll(true)}
            extraActions={
              <button
                type="button"
                disabled={!canFollow}
                onClick={handleToggleFollow}
                className={
                  followed
                    ? 'flex items-center gap-1 rounded-full bg-accent/10 px-3 py-1.5 text-[12px] font-medium text-accent transition-colors hover:bg-accent/15 disabled:opacity-40'
                    : 'flex items-center gap-1 rounded-full border border-subtle bg-bg-main/80 px-3 py-1.5 text-[12px] font-medium text-primary transition-colors hover:border-accent/40 hover:text-accent disabled:opacity-40'
                }
              >
                {followed ? (
                  <>
                    <Check size={12} strokeWidth={2} />
                    已关注
                  </>
                ) : (
                  <>
                    <Plus size={12} strokeWidth={2} />
                    关注
                  </>
                )}
              </button>
            }
          />
        }
        onPlay={(song, index) => {
          const queue = songs.map((s) => s.extra)
          player.playSong(queue[index] ?? song.extra, queue)
        }}
        onAddToPlaylist={(song) => setAddTarget(song)}
        emptyText="暂无该歌手的歌曲"
      />

      <AddToPlaylistModal
        song={addTarget}
        open={addTarget != null}
        onClose={() => setAddTarget(null)}
      />
    </div>
  )
}
