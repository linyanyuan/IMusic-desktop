/**
 * 歌曲信息弹窗 —— 复用 Modal，展示封面、歌名、歌手、专辑、时长、音源与离线缓存状态。
 */

import { useEffect, useState } from 'react'
import { Copy, Play } from 'lucide-react'
import { sourceLabel, type Song } from '../services/models'
import { formatBytes } from '../state/format'
import { showNotice } from '../state/notice'
import { durationSeconds, formatTime, songCover } from '../state/songUtils'
import { Cover } from './Cover'
import { Modal } from './Modal'

export interface SongInfoModalProps {
  open: boolean
  song: Song | null
  onClose: () => void
  onPlay?: (song: Song) => void
}

type CacheLookupStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'cached'; bytes: number }
  | { state: 'uncached' }

async function copyInfoText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText != null) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 回落到 execCommand
    }
  }
  if (typeof document === 'undefined') return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  document.body.appendChild(textarea)
  textarea.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    document.body.removeChild(textarea)
  }
}

export function SongInfoModal({ open, song, onClose, onPlay }: SongInfoModalProps) {
  const [cacheStatus, setCacheStatus] = useState<CacheLookupStatus>({ state: 'idle' })

  useEffect(() => {
    if (!open || song == null) {
      setCacheStatus({ state: 'idle' })
      return
    }
    const api = typeof window !== 'undefined' ? window.imusicAPI : undefined
    if (api == null) {
      setCacheStatus({ state: 'uncached' })
      return
    }
    let cancelled = false
    setCacheStatus({ state: 'loading' })
    void api
      .cacheLookup(song.id)
      .then((hit) => {
        if (cancelled) return
        if (hit != null) setCacheStatus({ state: 'cached', bytes: hit.bytes })
        else setCacheStatus({ state: 'uncached' })
      })
      .catch(() => {
        if (!cancelled) setCacheStatus({ state: 'uncached' })
      })
    return () => {
      cancelled = true
    }
  }, [open, song?.id])

  if (song == null) return null

  const album = song.extra['album']?.toString().trim() ?? ''
  const seconds = durationSeconds(song)
  const source = sourceLabel(song).trim() || song.source.trim()

  let offlineText: string
  if (cacheStatus.state === 'loading') {
    offlineText = '检测中…'
  } else if (cacheStatus.state === 'cached') {
    offlineText =
      cacheStatus.bytes > 0
        ? `已缓存到本地 · ${formatBytes(cacheStatus.bytes)} · 断网可播`
        : '已缓存到本地 · 断网可播'
  } else {
    offlineText = '未缓存（需联网播放）'
  }

  const rows: Array<{ label: string; value: string }> = [
    { label: '歌名', value: song.title || '未知歌曲' },
    { label: '歌手', value: song.artist || '未知艺人' },
    ...(album !== '' ? [{ label: '专辑', value: album }] : []),
    ...(seconds > 0 ? [{ label: '时长', value: formatTime(seconds) }] : []),
    ...(source !== '' ? [{ label: '音源', value: source }] : []),
    { label: '离线缓存', value: offlineText },
  ]

  const handleCopyInfo = () => {
    const content = rows.map((row) => `${row.label}：${row.value}`).join('\n')
    void copyInfoText(content).then((ok) => {
      showNotice(ok ? '已复制歌曲信息' : '复制失败')
    })
  }

  return (
    <Modal open={open} title="歌曲信息" onClose={onClose} width={440}>
      <div data-testid="song-info-modal">
        {/* 头部：56px 封面 + 歌名 + 歌手 */}
        <div className="mb-4 flex items-center gap-3.5 rounded-xl bg-fill p-3">
          <Cover
            src={songCover(song)}
            size={56}
            radius="rounded-xl"
            iconSize={20}
            seed={song.title}
          />
          <div className="min-w-0 flex-1">
            <div
              className="line-clamp-2 text-[15px] font-semibold leading-snug text-primary"
              title={song.title}
            >
              {song.title || '未知歌曲'}
            </div>
            <div className="mt-0.5 truncate text-[13px] text-secondary" title={song.artist}>
              {song.artist || '未知艺人'}
            </div>
          </div>
        </div>

        {/* 元数据明细行 */}
        <div className="divide-y divide-subtle border-y border-subtle">
          {rows.map((row) => (
            <div key={row.label} className="flex items-start gap-3 py-2.5 text-[13px]">
              <span className="w-[68px] shrink-0 text-secondary">{row.label}</span>
              <span className="min-w-0 flex-1 select-text break-words text-primary">
                {row.value}
              </span>
            </div>
          ))}
        </div>

        {/* 底部动作栏 */}
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            type="button"
            data-testid="song-info-copy"
            onClick={handleCopyInfo}
            className="flex items-center gap-1.5 rounded-lg bg-fill px-3.5 py-2 text-[13px] font-medium text-primary transition-colors hover:bg-hover"
          >
            <Copy size={14} strokeWidth={1.85} />
            复制信息
          </button>
          {onPlay != null && (
            <button
              type="button"
              data-testid="song-info-play"
              onClick={() => {
                onClose()
                onPlay(song)
              }}
              className="flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover"
            >
              <Play size={14} strokeWidth={2} fill="currentColor" />
              立即播放
            </button>
          )}
          <button
            type="button"
            data-testid="song-info-close"
            onClick={onClose}
            className="rounded-lg px-3.5 py-2 text-[13px] font-medium text-secondary transition-colors hover:bg-hover"
          >
            关闭
          </button>
        </div>
      </div>
    </Modal>
  )
}
