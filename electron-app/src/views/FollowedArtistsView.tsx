/**
 * 关注的歌手管理页 —— 展示当前账号（或本地访客）关注的歌手列表、云端同步状态与一键取消关注。
 */

import { Check, Loader2, RefreshCw, Users } from 'lucide-react'
import { Cover } from '../components/Cover'
import { setDiscoverState } from '../state/discoverState'
import { useAuth, useFollowedArtists, useFollowedArtistsSync } from '../state/hooks'
import { showNotice } from '../state/notice'
import { DeskRoute, useRoute } from '../state/route'

function formatFollowedDate(iso: string): string {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const date = new Date(ts)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function FollowedArtistsView() {
  const followedArtists = useFollowedArtists()
  const sync = useFollowedArtistsSync()
  const auth = useAuth()
  const route = useRoute()

  const artists = followedArtists.list()
  const syncState = sync.getSnapshot()

  const handleExploreArtists = () => {
    setDiscoverState({ tab: 'artists' })
    route.go(DeskRoute.Discover)
  }

  return (
    <div data-testid="followed-artists-view" className="mx-auto max-w-[1360px] space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[28px] font-bold tracking-tight text-primary">关注的歌手</h1>
          <span className="text-[14px] tabular-nums text-secondary">{artists.length} 位</span>
        </div>

        <div className="flex items-center gap-2 text-[12.5px] text-secondary">
          {syncState.status === 'syncing' && (
            <span className="inline-flex items-center gap-1.5 text-secondary">
              <Loader2 size={14} strokeWidth={1.9} className="animate-spin" />
              同步中…
            </span>
          )}
          {syncState.status === 'error' && (
            <button
              type="button"
              onClick={() => void sync.retry()}
              className="inline-flex items-center gap-1.5 rounded-full bg-fill px-3 py-1 text-[12px] font-medium text-accent transition-colors hover:bg-hover"
            >
              <RefreshCw size={12.5} strokeWidth={2} />
              重试同步
            </button>
          )}
          {!auth.isLoggedIn && (
            <span className="text-[12.5px] text-secondary">
              当前仅保存在本地，登录后可同步账号关注列表
            </span>
          )}
        </div>
      </div>

      {syncState.status === 'error' && syncState.error != null && (
        <div
          role="alert"
          className="flex items-center justify-between gap-4 rounded-xl border border-subtle bg-accent/[0.08] px-4 py-2.5 text-[13px] text-primary"
        >
          <span className="min-w-0 truncate">{syncState.error}</span>
          <button
            type="button"
            onClick={() => void sync.retry()}
            className="shrink-0 rounded-full bg-accent/15 px-3 py-1 text-[12px] font-medium text-accent transition-colors hover:bg-accent hover:text-white"
          >
            重试
          </button>
        </div>
      )}

      {artists.length === 0 && syncState.status === 'syncing' ? (
        <div className="flex flex-col items-center justify-center rounded-3xl border border-subtle/60 bg-card/50 px-6 py-20 text-center">
          <Loader2 size={28} strokeWidth={1.75} className="animate-spin text-secondary" />
          <p className="mt-3 text-[13.5px] text-secondary">正在同步关注的歌手…</p>
        </div>
      ) : artists.length === 0 && syncState.status === 'error' ? (
        <div className="flex flex-col items-center justify-center rounded-3xl border border-subtle/60 bg-card/50 px-6 py-20 text-center">
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-fill text-secondary">
            <Users size={28} strokeWidth={1.5} />
          </span>
          <h2 className="mt-4 text-[16px] font-semibold text-primary">关注列表暂未同步成功</h2>
          <p className="mt-1.5 text-[13px] text-secondary">
            请检查网络或登录状态后重新同步
          </p>
          <button
            type="button"
            onClick={() => void sync.retry()}
            className="mt-5 inline-flex items-center gap-1.5 rounded-full bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover"
          >
            <RefreshCw size={13.5} strokeWidth={2} />
            重新同步
          </button>
        </div>
      ) : artists.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-3xl border border-subtle/60 bg-card/50 px-6 py-20 text-center">
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-fill text-secondary">
            <Users size={28} strokeWidth={1.5} />
          </span>
          <h2 className="mt-4 text-[16px] font-semibold text-primary">还没有关注的歌手</h2>
          <p className="mt-1.5 text-[13px] text-secondary">
            在歌手主页点击「关注」，常听歌手随时直达
          </p>
          <button
            type="button"
            data-testid="followed-explore-artists"
            onClick={handleExploreArtists}
            className="mt-5 rounded-full bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover"
          >
            逛逛热门歌手
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {artists.map((artist) => {
            const followedDate = formatFollowedDate(artist.followedAt)
            return (
              <div
                key={artist.id}
                data-testid="followed-artist-card"
                className="flex items-center gap-3 rounded-2xl border border-subtle/75 bg-card/75 p-4 backdrop-blur-xl transition-colors hover:bg-card-hover/80"
              >
                <button
                  type="button"
                  onClick={() => route.openArtist(artist.id)}
                  className="flex min-w-0 flex-1 items-center gap-4 text-left focus-visible:outline-none"
                >
                  <Cover
                    src={artist.avatarUrl || null}
                    size={56}
                    radius="rounded-full"
                    iconSize={20}
                    seed={artist.name || artist.id}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14.5px] font-semibold text-primary">
                      {artist.name}
                    </div>
                    {followedDate !== '' && (
                      <div className="mt-0.5 text-[12px] tabular-nums text-secondary">
                        关注于 {followedDate}
                      </div>
                    )}
                  </div>
                </button>
                <button
                  type="button"
                  data-testid="followed-unfollow-btn"
                  aria-label={`取消关注 ${artist.name}`}
                  onClick={() => {
                    if (followedArtists.unfollow({ id: artist.id, name: artist.name })) {
                      showNotice(`已取消关注 ${artist.name}`)
                    }
                  }}
                  className="group/unfollow shrink-0 rounded-full bg-accent/10 px-3.5 py-1.5 text-[12px] font-medium text-accent transition-colors hover:bg-accent hover:text-white"
                >
                  <span className="inline-flex items-center gap-1 group-hover/unfollow:hidden">
                    <Check size={12} strokeWidth={2.25} />
                    已关注
                  </span>
                  <span className="hidden group-hover/unfollow:inline">取消关注</span>
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
