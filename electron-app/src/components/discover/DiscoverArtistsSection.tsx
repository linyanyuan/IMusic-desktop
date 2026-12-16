/**
 * 精选 — 歌手子页（地区 × 类型 × 首字母三维筛选 + 圆形头像画廊 + 自动触底分页）。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Info, Loader2, RefreshCw, Users } from 'lucide-react'
import { Cover } from '../Cover'
import {
  HOT_ARTIST_AREAS,
  HOT_ARTIST_INITIALS,
  HOT_ARTIST_SEXES,
  type HotArtist,
  type HotArtistArea,
  type HotArtistInitial,
  type HotArtistSex,
} from '../../services/hotCharts'
import { getServices } from '../../services/runtime'
import { setDiscoverState, useDiscoverState } from '../../state/discoverState'
import { useFollowedArtists } from '../../state/hooks'
import { formatUserError } from '../../state/errorMessage'
import { showNotice } from '../../state/notice'
import { useRoute } from '../../state/route'

/** 40 可整除 QQ 单页 80，减少跨页拼接请求 */
const PAGE_SIZE = 40

function dedupeAppendArtists(prev: readonly HotArtist[], incoming: readonly HotArtist[]): HotArtist[] {
  const seen = new Set(prev.map((item) => item.id))
  const next = [...prev]
  for (const item of incoming) {
    const id = item.id.trim()
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    next.push(item)
  }
  return next
}

export function DiscoverArtistsSection() {
  const { artistArea, artistSex, artistInitial } = useDiscoverState()
  const followedArtists = useFollowedArtists()
  const route = useRoute()

  const [artists, setArtists] = useState<HotArtist[]>([])
  const [page, setPage] = useState(1)
  const [hasMore, setHasMore] = useState(false)
  const [sexFilterApplied, setSexFilterApplied] = useState(true)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const reqSerialRef = useRef(0)
  const loadingMoreRef = useRef(false)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const initialBarRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const el = initialBarRef.current
    if (el == null) return
    const handleWheel = (e: WheelEvent) => {
      if (
        el.scrollWidth > el.clientWidth + 2 &&
        Math.abs(e.deltaY) > Math.abs(e.deltaX) &&
        e.deltaY !== 0
      ) {
        e.preventDefault()
        el.scrollLeft += e.deltaY
      }
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', handleWheel)
    }
  }, [])

  const loadPage = useCallback(
    async (
      area: HotArtistArea,
      sex: HotArtistSex,
      initial: HotArtistInitial,
      targetPage: number,
      append: boolean,
    ) => {
      if (append) {
        if (loadingMoreRef.current) return
        loadingMoreRef.current = true
        setLoadingMore(true)
      } else {
        loadingMoreRef.current = false
        setLoading(true)
        setArtists([])
        setHasMore(false)
      }
      setError(null)
      const serial = ++reqSerialRef.current

      try {
        const res = await getServices().music.getHotArtists({
          area,
          sex,
          initial,
          page: targetPage,
          limit: PAGE_SIZE,
        })
        if (serial !== reqSerialRef.current) return
        setSexFilterApplied(res.filtersApplied.sex)
        setArtists((prev) => (append ? dedupeAppendArtists(prev, res.items) : dedupeAppendArtists([], res.items)))
        setPage(targetPage)
        setHasMore(res.hasMore)
      } catch (e) {
        if (serial !== reqSerialRef.current) return
        setError(formatUserError(e, '请稍后重试'))
        if (append) {
          showNotice('加载更多歌手失败，请点击重试')
        } else {
          setArtists([])
          setHasMore(false)
        }
      } finally {
        if (serial === reqSerialRef.current) {
          setLoading(false)
          setLoadingMore(false)
          loadingMoreRef.current = false
        }
      }
    },
    [],
  )

  useEffect(() => {
    void loadPage(artistArea, artistSex, artistInitial, 1, false)
    return () => {
      reqSerialRef.current += 1
      loadingMoreRef.current = false
    }
  }, [artistArea, artistSex, artistInitial, loadPage])

  const loadMore = useCallback(() => {
    if (loading || loadingMore || !hasMore || loadingMoreRef.current) return
    void loadPage(artistArea, artistSex, artistInitial, page + 1, true)
  }, [artistArea, artistSex, artistInitial, hasMore, loadPage, loading, loadingMore, page])

  useEffect(() => {
    const node = sentinelRef.current
    if (node == null || !hasMore || loading || loadingMore || error != null) return
    if (typeof IntersectionObserver === 'undefined') return

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMore()
        }
      },
      { rootMargin: '220px 0px' },
    )
    observer.observe(node)
    return () => {
      observer.disconnect()
    }
  }, [hasMore, loading, loadingMore, error, loadMore])

  const showFallbackNotice =
    !loading && !sexFilterApplied && (artistSex !== 'all' || artistInitial !== 'hot')

  return (
    <div className="space-y-5" data-testid="discover-artists-section">
      {/* 3 行 Apple 风格轻量筛选面板 */}
      <div className="space-y-2.5 rounded-2xl border border-subtle/70 bg-card/60 px-4 py-3.5">
        {/* 行 1：地区 */}
        <div className="flex items-center gap-3">
          <span className="w-8 shrink-0 text-[12px] font-medium text-secondary">地区</span>
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {HOT_ARTIST_AREAS.map((entry) => {
              const active = entry.key === artistArea
              return (
                <button
                  key={entry.key}
                  type="button"
                  data-testid={`artist-area-${entry.key}`}
                  data-active={active ? 'true' : 'false'}
                  onClick={() => setDiscoverState({ artistArea: entry.key })}
                  className={`shrink-0 rounded-full px-3 py-1 text-[12.5px] transition-colors ${
                    active
                      ? 'bg-accent/10 font-medium text-accent'
                      : 'text-secondary hover:bg-hover hover:text-primary'
                  }`}
                >
                  {entry.label}
                </button>
              )
            })}
          </div>
        </div>

        {/* 行 2：类型 */}
        <div className="flex items-center gap-3">
          <span className="w-8 shrink-0 text-[12px] font-medium text-secondary">类型</span>
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {HOT_ARTIST_SEXES.map((entry) => {
              const active = entry.key === artistSex
              return (
                <button
                  key={entry.key}
                  type="button"
                  data-testid={`artist-sex-${entry.key}`}
                  data-active={active ? 'true' : 'false'}
                  onClick={() => setDiscoverState({ artistSex: entry.key })}
                  className={`shrink-0 rounded-full px-3 py-1 text-[12.5px] transition-colors ${
                    active
                      ? 'bg-accent/10 font-medium text-accent'
                      : 'text-secondary hover:bg-hover hover:text-primary'
                  }`}
                >
                  {entry.label}
                </button>
              )
            })}
          </div>
        </div>

        {/* 行 3：索引（窄窗下支持鼠标滚轮横滑） */}
        <div className="flex items-center gap-3">
          <span className="w-8 shrink-0 text-[12px] font-medium text-secondary">索引</span>
          <div
            ref={initialBarRef}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {HOT_ARTIST_INITIALS.map((entry, idx) => {
              const active = entry.key === artistInitial
              return (
                <div key={entry.key} className="flex shrink-0 items-center gap-1">
                  {idx === 1 && (
                    <span
                      aria-hidden="true"
                      className="mx-1 h-3 w-px shrink-0 bg-subtle"
                    />
                  )}
                  <button
                    type="button"
                    data-testid={`artist-initial-${entry.key}`}
                    data-active={active ? 'true' : 'false'}
                    onClick={() => setDiscoverState({ artistInitial: entry.key })}
                    className={`shrink-0 rounded-full px-2.5 py-1 text-[12.5px] tabular-nums transition-colors ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-secondary hover:bg-hover hover:text-primary'
                    }`}
                  >
                    {entry.label}
                  </button>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {/* 回退提示条 */}
      {showFallbackNotice && (
        <div
          data-testid="artist-fallback-notice"
          className="flex items-center gap-2 rounded-xl border border-subtle/60 bg-fill/70 px-3.5 py-2 text-[12px] text-secondary"
        >
          <Info size={13.5} strokeWidth={1.8} className="shrink-0" />
          <span>当前已自动切换至网易云歌手榜，仅地区筛选生效</span>
        </div>
      )}

      {/* 歌手圆形画廊 */}
      {error != null && artists.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-16 text-center">
          <p className="text-[13px] text-secondary">歌手列表加载失败：{error}</p>
          <button
            type="button"
            onClick={() => void loadPage(artistArea, artistSex, artistInitial, 1, false)}
            className="inline-flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[12.5px] text-primary transition-colors hover:bg-hover"
          >
            <RefreshCw size={13} strokeWidth={2} />
            重试
          </button>
        </div>
      ) : loading && artists.length === 0 ? (
        <div className="grid grid-cols-3 gap-x-5 gap-y-6 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7">
          {Array.from({ length: 14 }).map((_, idx) => (
            <div key={idx} className="flex flex-col items-center">
              <div className="aspect-square w-full max-w-[112px] animate-pulse rounded-full bg-fill" />
              <div className="mt-2.5 h-3.5 w-16 animate-pulse rounded bg-fill" />
            </div>
          ))}
        </div>
      ) : artists.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-20 text-[13px] text-secondary">
          <Users size={16} strokeWidth={1.75} />
          暂无符合条件的歌手
        </div>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-x-5 gap-y-6 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7">
            {artists.map((item) => {
              const followed = followedArtists.isFollowed({ id: item.id, name: item.name })
              return (
                <button
                  key={item.id}
                  type="button"
                  data-artist-card={item.id}
                  onClick={() => route.openArtist(item.id)}
                  className="group flex flex-col items-center text-center focus-visible:outline-none"
                >
                  <div className="relative mx-auto w-full max-w-[112px]">
                    <div className="overflow-hidden rounded-full shadow-[0_6px_18px_rgba(0,0,0,0.08)] transition-shadow duration-300 group-hover:shadow-[0_10px_24px_rgba(0,0,0,0.14)]">
                      <Cover
                        src={item.avatarUrl || null}
                        size={0}
                        radius="rounded-full"
                        seed={item.name}
                        className="!h-auto aspect-square w-full transition-transform duration-500 group-hover:scale-105"
                      />
                    </div>
                    {followed && (
                      <span
                        title="已关注"
                        aria-label="已关注"
                        className="absolute bottom-1 right-1 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-white shadow-sm ring-2 ring-card"
                      >
                        <Check size={11} strokeWidth={3} />
                      </span>
                    )}
                  </div>
                  <span className="mt-2.5 w-full truncate text-[13.5px] font-medium text-primary transition-colors group-hover:text-accent">
                    {item.name}
                  </span>
                </button>
              )
            })}
          </div>

          {/* 触底自动分页哨兵 + 手动加载更多兜底 */}
          {hasMore && (
            <div ref={sentinelRef} className="flex flex-col items-center gap-2 pt-2">
              <button
                type="button"
                disabled={loadingMore}
                onClick={loadMore}
                className="inline-flex items-center gap-1.5 rounded-full bg-fill px-5 py-2 text-[13px] text-primary transition-colors hover:bg-hover disabled:opacity-50"
              >
                {loadingMore && <Loader2 size={14} className="animate-spin" />}
                {loadingMore ? '加载中…' : '加载更多'}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
