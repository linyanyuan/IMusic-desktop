/**
 * 精选 — 排行榜总览目录（参照网易云榜单广场结构 + Apple Music / OLED 质感）。
 *
 * 两段式纯净目录（不再把 100 首长列表和扩展榜单混在一页）：
 * 1. 官方榜：2 列大卡片（热歌 / 飙升 / 新歌 / 原创），左三层错落叠放封面 + 悬浮一键播，右 Top 3 单曲直点；
 * 2. 分榜矩阵：按「精选特色榜 / 曲风榜 / 全球与地区榜」三分组平铺 6 列方封面卡（已过滤推广/VIP水榜）。
 *
 * 所有榜单（含 4 大聚合主榜 `hot-chart:<key>`、QQ 榜单 `qq-toplist:<topId>`、网易云榜单 `netease-playlist:<id>`）
 * 统一进入 PlaylistDetailView（自动开启前 3 名强调色高亮，支持标题栏与鼠标侧键后退返回目录）。
 */

import { useEffect, useMemo, useState } from 'react'
import { Loader2, Play, RefreshCw } from 'lucide-react'
import { Cover } from '../Cover'
import { usePlayer } from '../../contexts/PlayerContext'
import {
  EXTRA_TOPLIST_GROUPS,
  HOT_CHARTS,
  buildHotChartPlaylistId,
  type ExtraToplistCategory,
  type ExtraToplistEntry,
  type HotChartKey,
  type HotChartMeta,
} from '../../services/hotCharts'
import type { Song } from '../../services/models'
import { getServices } from '../../services/runtime'
import { formatUserError } from '../../state/errorMessage'
import { showNotice } from '../../state/notice'
import { usePlayPlaylist } from '../../state/playPlaylist'
import { DeskRoute, useRoute } from '../../state/route'
import { dedupeSongsById, songCover, toSongs } from '../../state/songUtils'

const CHART_GLOW_CLASS: Record<HotChartKey, string> = {
  hot: 'from-rose-500/[0.11]',
  soar: 'from-orange-500/[0.11]',
  new: 'from-sky-500/[0.11]',
  original: 'from-purple-500/[0.11]',
}

interface OfficialChartPreview {
  songs: Song[]
  updatedAt?: string
  loading: boolean
}

function initialOfficialPreviews(): Record<HotChartKey, OfficialChartPreview> {
  return {
    hot: { songs: [], loading: true },
    soar: { songs: [], loading: true },
    new: { songs: [], loading: true },
    original: { songs: [], loading: true },
  }
}

/** 左侧三层错落叠放封面（静态定位、零外层 transform，还原榜单杂志叠卡层次） */
function StackedChartCovers({
  covers,
  title,
  loading,
  disabled,
  onPlayAll,
}: {
  covers: readonly (string | null)[]
  title: string
  loading: boolean
  disabled: boolean
  onPlayAll: () => void
}) {
  const first = covers[0] ?? null
  const second = covers[1] ?? null
  const third = covers[2] ?? null

  return (
    <div className="relative h-[88px] w-[108px] shrink-0">
      {/* 最底层第 3 张微露右缘 */}
      {third != null && (
        <div className="pointer-events-none absolute right-0 top-2.5 h-[68px] w-[68px] overflow-hidden rounded-lg opacity-45 shadow-sm ring-1 ring-subtle/60">
          <Cover src={third} size={68} radius="rounded-lg" seed={`${title}-3`} />
        </div>
      )}
      {/* 中层第 2 张微露右缘 */}
      {second != null && (
        <div className="pointer-events-none absolute right-2 top-1.5 h-[76px] w-[76px] overflow-hidden rounded-xl opacity-75 shadow-sm ring-1 ring-subtle/70">
          <Cover src={second} size={76} radius="rounded-xl" seed={`${title}-2`} />
        </div>
      )}
      {/* 顶层主封面 + 悬浮一键播放钮 */}
      <div className="relative z-[2] h-[88px] w-[88px] overflow-hidden rounded-xl shadow-[0_6px_18px_rgba(0,0,0,0.12)] ring-1 ring-subtle/60">
        <Cover src={first} size={88} radius="rounded-xl" seed={title} iconSize={26} />
        <button
          type="button"
          aria-label={`播放${title}`}
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation()
            onPlayAll()
          }}
          className="absolute bottom-1.5 right-1.5 z-10 flex h-8 w-8 items-center justify-center rounded-full bg-card/90 text-accent opacity-0 shadow-md backdrop-blur-md transition-all duration-200 hover:scale-105 hover:bg-accent hover:text-white focus-visible:opacity-100 group-hover/official:opacity-100 disabled:opacity-70"
        >
          {loading ? (
            <Loader2 size={14} strokeWidth={2} className="animate-spin" />
          ) : (
            <Play size={13.5} strokeWidth={2.2} fill="currentColor" className="ml-[1px]" />
          )}
        </button>
      </div>
    </div>
  )
}

/** 官方榜 2 列大卡片（左三层叠卡封面，右 Top 3 可直点曲目） */
function OfficialChartCard({
  meta,
  preview,
}: {
  meta: HotChartMeta
  preview: OfficialChartPreview
}) {
  const player = usePlayer()
  const route = useRoute()

  const { songs, updatedAt, loading } = preview
  const top3 = songs.slice(0, 3)
  const covers = top3.map((s) => songCover(s))
  const glowClass = CHART_GLOW_CLASS[meta.key]
  const playlistId = buildHotChartPlaylistId(meta.key)

  const openDetail = () => route.go(DeskRoute.PlaylistDetail, { playlistId })

  const playAt = (index: number) => {
    if (songs.length === 0) return
    const queue = songs.map((s) => s.extra)
    const safeIdx = index >= 0 && index < queue.length ? index : 0
    player.playSong(queue[safeIdx], queue)
  }

  return (
    <div
      data-testid={`official-chart-card-${meta.key}`}
      data-toplist-card={playlistId}
      className="group/official relative overflow-hidden rounded-2xl border border-subtle/75 bg-card/75 p-4.5 backdrop-blur-xl transition-colors hover:bg-card-hover/70"
    >
      {/* 顶部极淡环境光晕 */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 top-0 h-20 bg-gradient-to-b ${glowClass} via-transparent to-transparent`}
      />

      {/* 卡片头部：榜名 + 更新说明（整行可点进完整百强榜） */}
      <button
        type="button"
        aria-label={`查看榜单 ${meta.title}`}
        onClick={openDetail}
        className="relative z-[1] mb-3.5 flex w-full items-baseline justify-between gap-3 text-left focus-visible:outline-none"
      >
        <span className="truncate text-[17px] font-bold tracking-tight text-primary transition-colors group-hover/official:text-accent">
          {meta.title}
        </span>
        <span className="shrink-0 text-[12px] tabular-nums text-secondary">
          {updatedAt ? `更新于 ${updatedAt}` : meta.subtitle}
        </span>
      </button>

      {/* 主体：左三层叠放封面 + 右 Top 3 实时曲目 */}
      <div className="relative z-[1] flex items-center gap-4">
        <div
          onClick={openDetail}
          className="cursor-pointer"
        >
          <StackedChartCovers
            covers={covers}
            title={meta.title}
            loading={loading}
            disabled={loading || songs.length === 0}
            onPlayAll={() => playAt(0)}
          />
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          {loading ? (
            Array.from({ length: 3 }).map((_, idx) => (
              <div key={idx} className="flex items-center gap-2.5 py-1">
                <span className="w-4 text-center text-[12.5px] font-semibold tabular-nums text-secondary/45">
                  {idx + 1}
                </span>
                <div className="h-3.5 w-3/4 animate-pulse rounded bg-fill" />
              </div>
            ))
          ) : top3.length === 0 ? (
            <button
              type="button"
              onClick={openDetail}
              className="w-full py-4 text-left text-[12.5px] text-secondary hover:text-primary"
            >
              点击查看完整榜单
            </button>
          ) : (
            top3.map((song, idx) => (
              <button
                key={song.id}
                type="button"
                data-testid="official-chart-track-row"
                onClick={() => playAt(idx)}
                className="group/row flex w-full items-baseline gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-hover"
              >
                <span
                  className={`w-4 shrink-0 text-center text-[12.5px] tabular-nums ${
                    idx === 0 ? 'font-bold text-accent' : 'font-semibold text-secondary'
                  }`}
                >
                  {idx + 1}
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px]">
                  <span className="font-medium text-primary transition-colors group-hover/row:text-accent">
                    {song.title}
                  </span>
                  <span className="text-secondary"> - {song.artist}</span>
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

/** 分榜矩阵方封面卡（精选特色榜 / 曲风榜 / 全球与地区榜共用） */
function ExtraToplistCard({ item }: { item: ExtraToplistEntry }) {
  const route = useRoute()
  const playlistSong = useMemo<Song>(
    () => ({
      id: item.id,
      title: item.title,
      artist: item.groupName,
      coverUrl: item.coverUrl,
      duration: '',
      resultType: 'playlist',
      songCount: 0,
      source: item.source,
      isFavorite: false,
      isCached: false,
      extra: { id: item.id, title: item.title },
    }),
    [item.id, item.title, item.groupName, item.coverUrl, item.source],
  )
  const { resolving, playAll } = usePlayPlaylist(playlistSong)
  const freq = item.updateFrequency.trim()
  const subtitle = item.previewTracks[0] ? `1. ${item.previewTracks[0].title}` : item.groupName

  const open = () => route.go(DeskRoute.PlaylistDetail, { playlistId: item.id })

  return (
    <div
      data-testid="extra-toplist-card"
      data-toplist-card={item.id}
      className="group relative text-left"
    >
      <div className="relative overflow-hidden rounded-xl shadow-[0_4px_14px_rgba(0,0,0,0.06)] transition-shadow duration-300 group-hover:shadow-[0_8px_22px_rgba(0,0,0,0.12)]">
        <Cover
          src={item.coverUrl || null}
          size={0}
          radius="rounded-xl"
          seed={item.title}
          className="!h-auto aspect-square w-full transition-transform duration-500 group-hover:scale-105"
          iconSize={26}
        />
        {freq !== '' && (
          <span className="pointer-events-none absolute right-2 top-2 inline-flex items-center rounded-full bg-black/50 px-1.5 py-0.5 text-[10.5px] font-medium text-white backdrop-blur-md">
            {freq}
          </span>
        )}
        <button
          type="button"
          aria-label={`播放榜单 ${item.title}`}
          disabled={resolving}
          onClick={(e) => {
            e.stopPropagation()
            void playAll()
          }}
          className="pointer-events-none absolute bottom-2 right-2 z-10 flex h-8 w-8 translate-y-1 items-center justify-center rounded-full bg-card/85 text-accent opacity-0 shadow-md backdrop-blur-md transition-all duration-300 group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 disabled:opacity-100"
        >
          {resolving ? (
            <Loader2 size={14} strokeWidth={2} className="animate-spin" />
          ) : (
            <Play size={14} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
          )}
        </button>
      </div>
      <div className="mt-2 line-clamp-1 text-[13px] font-medium text-primary">{item.title}</div>
      <div title={subtitle} className="mt-0.5 truncate text-[11.5px] text-secondary">
        {subtitle}
      </div>
      <button
        type="button"
        aria-label={`查看榜单 ${item.title}`}
        onClick={open}
        className="absolute inset-0 rounded-xl"
      />
    </div>
  )
}

export function DiscoverChartsSection() {
  const [officialPreviews, setOfficialPreviews] =
    useState<Record<HotChartKey, OfficialChartPreview>>(initialOfficialPreviews)
  const [extraToplists, setExtraToplists] = useState<ExtraToplistEntry[]>([])
  const [extraLoading, setExtraLoading] = useState(true)
  const [extraError, setExtraError] = useState<string | null>(null)
  const [extraRefreshTick, setExtraRefreshTick] = useState(0)

  useEffect(() => {
    let alive = true
    const music = getServices().music

    // 4 大官方聚合榜并发拉取预览（走 20min 缓存，与「精选」总览共享无重复开销）
    for (const meta of HOT_CHARTS) {
      void music
        .getHotChartSongs(meta.key, { limit: 50 })
        .then((res) => {
          if (!alive) return
          const playable = dedupeSongsById(
            toSongs(res.songs).filter((song) => song.resultType === 'song'),
          )
          setOfficialPreviews((prev) => ({
            ...prev,
            [meta.key]: { songs: playable, updatedAt: res.updatedAt, loading: false },
          }))
        })
        .catch(() => {
          if (!alive) return
          setOfficialPreviews((prev) => ({
            ...prev,
            [meta.key]: { songs: [], loading: false },
          }))
        })
    }

    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    let alive = true
    const music = getServices().music
    setExtraLoading(true)
    setExtraError(null)

    // 扩展官方 / 曲风 / 全球榜目录
    void music
      .getExtraToplists(extraRefreshTick > 0 ? { fresh: true } : undefined)
      .then((list) => {
        if (!alive) return
        setExtraToplists(list)
        setExtraError(null)
        setExtraLoading(false)
      })
      .catch((e) => {
        if (!alive) return
        setExtraToplists([])
        setExtraError(formatUserError(e, '请稍后重试'))
        setExtraLoading(false)
        showNotice('扩展榜单加载失败，请稍后重试')
      })

    return () => {
      alive = false
    }
  }, [extraRefreshTick])

  const groupedToplists = useMemo(() => {
    const map: Record<ExtraToplistCategory, ExtraToplistEntry[]> = {
      featured: [],
      genre: [],
      global: [],
    }
    for (const item of extraToplists) {
      map[item.category].push(item)
    }
    return map
  }, [extraToplists])

  return (
    <div className="space-y-8" data-testid="discover-charts-section">
      {/* 1. 官方榜：2 列三层叠卡 + Top 3 直点 */}
      <section data-testid="charts-official-section">
        <div className="mb-3.5 flex items-baseline justify-between gap-3">
          <h2 className="text-[18px] font-bold tracking-tight text-primary">官方榜</h2>
          <span className="text-[12px] text-secondary">QQ 音乐 + 网易云双源聚合</span>
        </div>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {HOT_CHARTS.map((meta) => (
            <OfficialChartCard
              key={meta.key}
              meta={meta}
              preview={officialPreviews[meta.key]}
            />
          ))}
        </div>
      </section>

      {/* 2. 分榜矩阵：精选特色榜 / 曲风榜 / 全球与地区榜 */}
      {extraLoading ? (
        <section data-testid="discover-extra-toplists" className="space-y-4">
          <div className="h-5 w-24 animate-pulse rounded bg-fill" />
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
            {Array.from({ length: 12 }).map((_, idx) => (
              <div key={idx} className="space-y-2">
                <div className="aspect-square w-full animate-pulse rounded-xl bg-fill" />
                <div className="h-3.5 w-3/4 animate-pulse rounded bg-fill" />
                <div className="h-3 w-1/2 animate-pulse rounded bg-fill" />
              </div>
            ))}
          </div>
        </section>
      ) : extraError != null ? (
        <section
          data-testid="discover-extra-toplists-error"
          className="flex flex-col items-center gap-3 rounded-2xl border border-subtle/75 bg-card/75 px-6 py-10 text-center backdrop-blur-xl"
        >
          <p className="text-[13px] text-secondary">扩展榜单加载失败：{extraError}</p>
          <button
            type="button"
            data-testid="discover-extra-toplists-retry"
            onClick={() => setExtraRefreshTick((n) => n + 1)}
            className="inline-flex items-center gap-1.5 rounded-full bg-fill px-4 py-2 text-[12.5px] text-primary transition-colors hover:bg-hover"
          >
            <RefreshCw size={13} strokeWidth={2} />
            重试
          </button>
        </section>
      ) : (
        <div data-testid="discover-extra-toplists" className="space-y-8">
          {EXTRA_TOPLIST_GROUPS.map((group) => {
            const items = groupedToplists[group.key]
            if (items.length === 0) return null
            return (
              <section key={group.key} data-testid={`charts-group-${group.key}`}>
                <div className="mb-3.5 flex items-baseline justify-between gap-3">
                  <h2 className="text-[18px] font-bold tracking-tight text-primary">
                    {group.label}
                  </h2>
                  <span className="text-[12px] tabular-nums text-secondary">
                    {items.length} 个榜单
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                  {items.map((item) => (
                    <ExtraToplistCard key={item.id} item={item} />
                  ))}
                </div>
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
