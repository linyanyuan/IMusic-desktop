/**
 * 首页「随便听听」苹果风漫游单卡 —— 支持三种自适应形态：
 * - `full`：未播放时首屏横铺，3 封面层叠 + 口味说明 + 主强调色「立即开听」+ 7 氛围频道胶囊
 * - `standby`：正在播放其他歌曲时的轻量待机态，去掉实心红播放钮与伪激活高亮，改为中性「切换漫游」胶囊与中性频道条，不与底栏播控抢焦点
 * - `active`：处于随便听听漫游中，原地展开为漫游播放态（封面 + 实时歌词 + 收藏/播停/切歌/沉浸歌词 + 换台胶囊 + 2px 进度条）
 *
 * 约束遵守：
 * - 全量走 `styles/tokens.css` 语义 token，不写 hex；
 * - 外层卡片不加 `transform`，避免破坏后代 `position: fixed`；
 * - 进度条与歌词行单独订阅 `usePlayerTime()`，避免 HomeView 每 250ms 重渲染。
 */

import { useMemo } from 'react'
import {
  ChevronRight,
  Heart,
  Loader2,
  Pause,
  Play,
  Radio,
  SkipForward,
} from 'lucide-react'
import { Cover } from './Cover'
import { PlayingIndicator } from './PlayingIndicator'
import { usePlayer, usePlayerTime } from '../contexts/PlayerContext'
import { useAuth, useLibrary } from '../state/hooks'
import { toggleLikeGuarded } from '../state/likeAction'
import { DeskRoute, useRoute } from '../state/route'
import { genreLabel } from '../state/genres'
import { activeLyricIndex, parseLyrics, plainLyricLines } from '../state/lyrics'
import { songCover, type RawSong } from '../state/songUtils'
import {
  CASUAL_CHANNELS,
  casualListen,
  describeChannelSubtitle,
  getCasualChannel,
  useCasualListen,
  type CasualChannelId,
} from '../state/casualListen'
import type { Song } from '../services/models'

export interface CasualListenCardProps {
  variant: 'full' | 'standby' | 'active'
  selectedGenres: readonly string[]
  seedRecommended: readonly RawSong[]
  currentSong?: Song | null
  onOpenTasteModal?: () => void
}

/** 漫游态实时歌词行 —— 独立订阅播放进度，不引起外层重渲染 */
function CasualLyricPeek({ lyrics }: { lyrics: string }) {
  const time = usePlayerTime()
  const lines = useMemo(() => parseLyrics(lyrics), [lyrics])
  const text = useMemo(() => {
    if (lines.length === 0) return plainLyricLines(lyrics)[0] ?? ''
    const active = activeLyricIndex(lines, time.currentTime)
    return active >= 0 ? lines[active].text : (lines[0]?.text ?? '')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, lyrics, time.currentTime])

  if (text === '') return null
  return (
    <div data-home-lyric className="mt-0.5 truncate text-[12px] leading-snug text-secondary">
      {text}
    </div>
  )
}

/** 漫游态底部 2px 极细进度条 —— 独立订阅播放进度 */
function CasualProgressBar() {
  const time = usePlayerTime()
  const ratio =
    time.duration > 0 ? Math.min(1, Math.max(0, time.currentTime / time.duration)) : 0
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] bg-fill/60"
    >
      <div
        className="h-full bg-accent transition-[width] duration-200 ease-linear"
        style={{ width: `${(ratio * 100).toFixed(2)}%` }}
      />
    </div>
  )
}

/** 左侧错落层叠封面（静态定位、零外层 transform，呈现 Apple Music 专辑叠卡质感） */
function StackedCovers({
  covers,
  size,
}: {
  covers: readonly string[]
  size: 44 | 56
}) {
  const isLarge = size === 56
  if (covers.length === 0) {
    return (
      <div
        className={`flex shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent ${
          isLarge ? 'h-14 w-14' : 'h-11 w-11'
        }`}
      >
        <Radio size={isLarge ? 22 : 18} strokeWidth={1.9} />
      </div>
    )
  }

  const backSize = isLarge ? 44 : 34
  const midSize = isLarge ? 50 : 39

  return (
    <div
      aria-hidden="true"
      className={`relative shrink-0 ${isLarge ? 'h-14 w-[72px]' : 'h-11 w-[56px]'}`}
    >
      {covers[2] != null && (
        <div
          className={`absolute right-0 overflow-hidden rounded-lg opacity-50 shadow-sm ring-1 ring-subtle/60 ${
            isLarge ? 'top-1.5' : 'top-[5px]'
          }`}
        >
          <Cover src={covers[2]} size={backSize} radius="rounded-lg" iconSize={14} seed="casual-2" />
        </div>
      )}
      {covers[1] != null && (
        <div
          className={`absolute overflow-hidden rounded-xl opacity-80 shadow-sm ring-1 ring-subtle/70 ${
            isLarge ? 'right-2 top-[3px]' : 'right-1.5 top-[2.5px]'
          }`}
        >
          <Cover src={covers[1]} size={midSize} radius="rounded-xl" iconSize={16} seed="casual-1" />
        </div>
      )}
      <div className="absolute left-0 top-0 z-10 overflow-hidden rounded-xl shadow-[0_6px_16px_rgba(0,0,0,0.14)] ring-1 ring-subtle/80">
        <Cover src={covers[0]} size={size} radius="rounded-xl" iconSize={20} seed="casual-0" />
      </div>
    </div>
  )
}

/** 氛围 / 口味频道单行胶囊（横向可滑、不换行，点任一频道即开听/换台） */
function ChannelPills({
  selectedId,
  starting,
  highlightSelected = true,
  onSelect,
}: {
  selectedId: CasualChannelId
  starting: boolean
  /** 待机态（播其他歌时）不高亮默认频道，避免伪激活感 */
  highlightSelected?: boolean
  onSelect: (id: CasualChannelId) => void
}) {
  return (
    <div
      role="group"
      aria-label="随便听听频道"
      className="flex items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {CASUAL_CHANNELS.map((ch) => {
        const isSelected = ch.id === selectedId
        const isHighlighted = highlightSelected && isSelected
        const isLoadingThis = starting && isSelected
        return (
          <button
            key={ch.id}
            type="button"
            data-testid={`casual-channel-${ch.id}`}
            aria-pressed={isHighlighted}
            disabled={isLoadingThis}
            onClick={() => onSelect(ch.id)}
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-3 py-1 text-[12px] transition-colors ${
              isHighlighted
                ? 'bg-accent/12 font-medium text-accent ring-1 ring-inset ring-accent/25'
                : isLoadingThis
                  ? 'bg-hover font-medium text-primary'
                  : 'bg-fill/85 text-secondary hover:bg-hover hover:text-primary'
            } disabled:opacity-70`}
          >
            {isLoadingThis && <Loader2 size={11} strokeWidth={2.2} className="animate-spin" />}
            <span>{ch.label}</span>
          </button>
        )
      })}
    </div>
  )
}

export function CasualListenCard({
  variant,
  selectedGenres,
  seedRecommended,
  currentSong,
  onOpenTasteModal,
}: CasualListenCardProps) {
  const player = usePlayer()
  const auth = useAuth()
  const library = useLibrary()
  const route = useRoute()
  const casual = useCasualListen()

  const activeChannel = getCasualChannel(casual.channelId)
  const subtitle = useMemo(
    () => describeChannelSubtitle(casual.channelId, selectedGenres),
    [casual.channelId, selectedGenres],
  )
  const tasteTagsText = useMemo(
    () => selectedGenres.map(genreLabel).join(' · '),
    [selectedGenres],
  )

  const startChannel = (channelId: CasualChannelId) => {
    void casualListen.start(channelId, player, { seedRecommended })
  }

  // ---- 状态 3：正在随便听听漫游中（与继续播放合二为一） ----
  if (variant === 'active' && currentSong != null) {
    const liked = library.isLiked(currentSong)
    return (
      <div
        data-testid="casual-listen-card"
        data-casual-state="active"
        className="relative flex flex-col justify-between overflow-hidden rounded-2xl border border-subtle/75 bg-card/75 px-5 py-3.5 backdrop-blur-xl"
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-r from-accent/[0.05] via-transparent to-transparent"
        />

        <div className="relative z-10 flex items-center gap-4">
          <div className="relative shrink-0">
            <Cover
              src={songCover(currentSong)}
              size={56}
              radius="rounded-xl"
              iconSize={20}
              seed={currentSong.title}
            />
            {player.isPlaying && (
              <div className="pointer-events-none absolute bottom-1 right-1 flex h-5 w-5 items-center justify-center rounded-md bg-black/55 backdrop-blur-sm">
                <PlayingIndicator size={10} className="[&>span]:bg-white" />
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-accent">
                <Radio size={11} strokeWidth={2.2} />
                正在漫游 · {activeChannel.label}
              </span>
              {casual.refilling ? (
                <span className="shrink-0 text-[11px] text-secondary">正在续播…</span>
              ) : casual.channelId === 'taste' && tasteTagsText !== '' ? (
                <span
                  title={`按 ${tasteTagsText} 口味推送`}
                  className="hidden min-w-0 truncate text-[11px] text-secondary sm:inline"
                >
                  · {tasteTagsText}
                </span>
              ) : null}
              {casual.channelId === 'taste' && onOpenTasteModal != null && (
                <button
                  type="button"
                  onClick={onOpenTasteModal}
                  className="shrink-0 text-[11px] font-medium text-secondary transition-colors hover:text-accent"
                >
                  调整口味
                </button>
              )}
            </div>

            <div className="mt-0.5 flex min-w-0 items-baseline gap-1.5">
              <span
                data-testid="casual-current-title"
                className="truncate text-[15px] font-semibold text-primary"
              >
                {currentSong.title}
              </span>
              {currentSong.artist !== '' && (
                <span className="min-w-0 shrink truncate text-[12.5px] text-secondary">
                  · {currentSong.artist}
                </span>
              )}
            </div>

            <CasualLyricPeek lyrics={player.lyrics} />
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              data-testid="casual-like-btn"
              aria-label={liked ? '取消喜欢' : '喜欢'}
              title={liked ? '取消喜欢' : '喜欢'}
              onClick={() => toggleLikeGuarded(auth, library, currentSong)}
              className={`flex h-8 w-8 items-center justify-center rounded-full transition-all hover:bg-hover active:scale-90 ${
                liked ? 'text-accent' : 'text-secondary hover:text-accent'
              }`}
            >
              <Heart size={16} strokeWidth={1.8} fill={liked ? 'currentColor' : 'none'} />
            </button>

            <button
              type="button"
              data-testid="casual-play-btn"
              aria-label={player.isPlaying ? '暂停' : '继续播放'}
              onClick={() => player.togglePlay()}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-accent text-white shadow-[0_4px_14px_color-mix(in_srgb,var(--color-accent)_30%,transparent)] transition-transform hover:scale-105 active:scale-95"
            >
              {player.isPlaying ? (
                <Pause size={15} strokeWidth={2} fill="currentColor" />
              ) : (
                <Play size={15} strokeWidth={2} fill="currentColor" className="ml-[1.5px]" />
              )}
            </button>

            <button
              type="button"
              data-testid="casual-next-btn"
              aria-label="切下一首"
              title="切下一首"
              onClick={() => player.next()}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-fill/90 text-primary transition-colors hover:bg-hover active:scale-95"
            >
              <SkipForward size={15} strokeWidth={2} />
            </button>

            <button
              type="button"
              aria-label="打开歌词"
              onClick={() => route.go(DeskRoute.Focus)}
              className="flex items-center gap-1 rounded-full bg-fill/90 px-3.5 py-1.5 text-[12px] font-medium text-primary transition-colors hover:bg-hover"
            >
              沉浸歌词
              <ChevronRight size={13} strokeWidth={2} />
            </button>
          </div>
        </div>

        <div className="relative z-10 mt-3">
          <ChannelPills
            selectedId={casual.channelId}
            starting={casual.starting}
            onSelect={startChannel}
          />
        </div>

        <CasualProgressBar />
      </div>
    )
  }

  // ---- 状态 2：正在播放其他歌曲（轻量待机单卡：无红底三角形播放键、无伪激活高亮） ----
  if (variant === 'standby') {
    return (
      <div
        data-testid="casual-listen-card"
        data-casual-state="standby"
        className="relative flex flex-col justify-between overflow-hidden rounded-2xl border border-subtle/75 bg-card/75 px-5 py-3.5 backdrop-blur-xl"
      >
        <div className="relative z-10 flex items-center gap-4">
          <StackedCovers covers={casual.previewCovers} size={44} />

          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-secondary">
                <Radio size={11} strokeWidth={2.1} />
                随便听听
              </span>
              {casual.channelId === 'taste' && onOpenTasteModal != null && (
                <button
                  type="button"
                  data-testid="casual-adjust-taste"
                  onClick={onOpenTasteModal}
                  className="text-[11px] font-medium text-secondary transition-colors hover:text-accent"
                >
                  · 调整口味
                </button>
              )}
            </div>
            <div className="mt-0.5 flex min-w-0 items-baseline gap-2">
              <span className="shrink-0 text-[15px] font-semibold tracking-tight text-primary">
                {activeChannel.label}
              </span>
              <span title={subtitle} className="min-w-0 truncate text-[12px] text-secondary">
                · {subtitle}
              </span>
            </div>
          </div>

          <button
            type="button"
            data-testid="casual-play-btn"
            aria-label={`切换到随便听听 · ${activeChannel.label}`}
            disabled={casual.starting}
            onClick={() => startChannel(casual.channelId)}
            className="flex shrink-0 items-center gap-1.5 rounded-full bg-fill/90 px-3.5 py-2 text-[12.5px] font-medium text-primary transition-colors hover:bg-hover active:scale-95 disabled:opacity-60"
          >
            {casual.starting ? (
              <Loader2 size={14} strokeWidth={2.2} className="animate-spin text-accent" />
            ) : (
              <Radio size={14} strokeWidth={2} className="text-secondary" />
            )}
            <span>{casual.starting ? '切换中…' : '切换漫游'}</span>
          </button>
        </div>

        <div className="relative z-10 mt-3">
          <ChannelPills
            selectedId={casual.channelId}
            starting={casual.starting}
            highlightSelected={false}
            onSelect={startChannel}
          />
        </div>
      </div>
    )
  }

  // ---- 状态 1：未播放 / 冷启动（首屏横铺主卡） ----
  return (
    <div
      data-testid="casual-listen-card"
      data-casual-state="full"
      className="relative flex flex-col justify-between overflow-hidden rounded-2xl border border-subtle/75 bg-card/75 px-5 py-4 backdrop-blur-xl"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-r from-accent/[0.05] via-transparent to-transparent"
      />

      <div className="relative z-10 flex items-center gap-4">
        <StackedCovers covers={casual.previewCovers} size={56} />

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wider text-accent">
              <Radio size={12} strokeWidth={2.2} />
              随便听听
            </span>
            {casual.channelId === 'taste' && onOpenTasteModal != null && (
              <button
                type="button"
                data-testid="casual-adjust-taste"
                onClick={onOpenTasteModal}
                className="text-[11.5px] font-medium text-secondary transition-colors hover:text-accent"
              >
                · 调整口味
              </button>
            )}
          </div>
          <div className="mt-0.5 truncate text-[16px] font-semibold tracking-tight text-primary">
            {activeChannel.label}
          </div>
          <div title={subtitle} className="mt-0.5 truncate text-[12.5px] text-secondary">
            {subtitle}
          </div>
        </div>

        <button
          type="button"
          data-testid="casual-play-btn"
          disabled={casual.starting}
          onClick={() => startChannel(casual.channelId)}
          className="flex shrink-0 items-center gap-2 rounded-full bg-accent px-4 py-2 text-[13px] font-medium text-white shadow-[0_4px_14px_color-mix(in_srgb,var(--color-accent)_30%,transparent)] transition-all hover:bg-accent-hover active:scale-95 disabled:opacity-60"
        >
          {casual.starting ? (
            <Loader2 size={14} strokeWidth={2.2} className="animate-spin" />
          ) : (
            <Play size={14} strokeWidth={2} fill="currentColor" className="ml-[1px]" />
          )}
          <span>{casual.starting ? '准备中…' : '立即开听'}</span>
        </button>
      </div>

      <div className="relative z-10 mt-3.5">
        <ChannelPills
          selectedId={casual.channelId}
          starting={casual.starting}
          onSelect={startChannel}
        />
      </div>
    </div>
  )
}
