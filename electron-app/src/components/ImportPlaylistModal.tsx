/**
 * 多平台外部歌单一键导入弹窗 —— Apple Music / iOS 18 OLED 两步自适应毛玻璃弹窗。
 *
 * - Step 1（540px）：粘贴分享链接 / 分享文案 / 酷狗码 → 自动唯一识别来源平台（纯数字才开放手选）→ 实时进度解析；
 * - Step 2（820px 左控右表双栏）：左栏编辑歌单名 + 选择新建或追加到已有自建歌单；右栏实时筛选并勾选曲目 → 原子落库并跳转详情。
 *
 * 视觉与性能约束：
 * - 全量使用 styles/tokens.css 语义色，不写 hex；
 * - 外层弹窗容器不加 transform，避免影响 fixed 包含块。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  ClipboardPaste,
  CloudDownload,
  Info,
  ListMusic,
  Loader2,
  Search,
  Sparkles,
  X,
} from 'lucide-react'
import { Cover } from './Cover'
import {
  IMPORT_PLATFORM_LABELS,
  PLAYLIST_IMPORT_MAX_SONGS,
  PlaylistImportError,
  parsePlaylistImportInput,
  type ImportPlatform,
  type ImportedPlaylistPreview,
  type PlaylistImportProgress,
} from '../services/playlistImport'
import { useAuth, useLibrary } from '../state/hooks'
import { showNotice } from '../state/notice'
import { DeskRoute, useRoute } from '../state/route'
import { durationSeconds, formatTime, playlistCover, songCover } from '../state/songUtils'
import {
  closeImportPlaylistModal,
  resolvePlaylistViaBridge,
  useImportPlaylistModalOpen,
} from '../state/playlistImportModal'

const PLATFORMS: readonly ImportPlatform[] = ['netease', 'qq', 'kugou']

function field(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  return value == null ? '' : String(value)
}

function formatProgressLabel(progress: PlaylistImportProgress | null): string {
  if (progress == null) return '正在解析歌单…'
  const platformName = progress.platform != null ? IMPORT_PLATFORM_LABELS[progress.platform] : ''
  if (progress.stage === 'resolving_link') {
    return platformName !== '' ? `正在展开${platformName}分享短链…` : '正在展开分享短链…'
  }
  if (progress.stage === 'fetching_info') {
    return platformName !== '' ? `正在获取${platformName}歌单信息…` : '正在获取歌单信息…'
  }
  if (progress.total != null && progress.total > 0) {
    const loaded = Math.min(progress.loaded ?? 0, progress.total)
    return `正在读取曲目 ${loaded} / ${progress.total}…`
  }
  return '正在读取歌单曲目…'
}

export function ImportPlaylistModal() {
  const open = useImportPlaylistModalOpen()
  const auth = useAuth()
  const library = useLibrary()
  const route = useRoute()

  const [rawInput, setRawInput] = useState('')
  const [selectedPlatform, setSelectedPlatform] = useState<ImportPlatform | undefined>(undefined)
  const [guideOpen, setGuideOpen] = useState(false)

  const [resolving, setResolving] = useState(false)
  const [progress, setProgress] = useState<PlaylistImportProgress | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const [preview, setPreview] = useState<ImportedPlaylistPreview | null>(null)
  const [playlistName, setPlaylistName] = useState('')
  const [targetPlaylistId, setTargetPlaylistId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [filterText, setFilterText] = useState('')
  const [importing, setImporting] = useState(false)

  const abortRef = useRef<AbortController | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  const resetAll = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setRawInput('')
    setSelectedPlatform(undefined)
    setGuideOpen(false)
    setResolving(false)
    setProgress(null)
    setErrorMessage(null)
    setPreview(null)
    setPlaylistName('')
    setTargetPlaylistId(null)
    setSelectedIds(new Set())
    setFilterText('')
    setImporting(false)
  }, [])

  const handleClose = useCallback(() => {
    if (importing) return
    resetAll()
    closeImportPlaylistModal()
  }, [importing, resetAll])

  // 打开时聚焦弹窗、支持 Esc 关闭并恢复先前焦点；若运行中退出登录则自动关闭
  useEffect(() => {
    if (!open) return
    if (!auth.isLoggedIn) {
      resetAll()
      closeImportPlaylistModal()
      return
    }
    const prevFocused = document.activeElement as HTMLElement | null
    dialogRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') handleClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      prevFocused?.focus?.()
    }
  }, [auth.isLoggedIn, handleClose, open, resetAll])

  // 卸载时取消在飞解析
  useEffect(
    () => () => {
      abortRef.current?.abort()
      abortRef.current = null
    },
    [],
  )

  /**
   * 两段平台识别：输入本身已明确声明来源时自动唯一高亮该平台，绝不出现双高亮；
   * 仅在纯数字 ID 等未声明平台时才启用手动选择。
   */
  const explicitRef = useMemo(() => parsePlaylistImportInput(rawInput), [rawInput])
  const explicitPlatform: ImportPlatform | undefined = useMemo(() => {
    if (explicitRef.kind === 'resolved') return explicitRef.platform
    if (explicitRef.kind === 'shortlink') return explicitRef.platformHint
    return undefined
  }, [explicitRef])

  const effectiveManualPlatform = explicitPlatform == null ? selectedPlatform : undefined
  const parsedRef = useMemo(
    () => parsePlaylistImportInput(rawInput, effectiveManualPlatform),
    [effectiveManualPlatform, rawInput],
  )
  const activePlatform: ImportPlatform | undefined = explicitPlatform ?? selectedPlatform
  const needsPlatformChoice = explicitRef.kind === 'ambiguous' && selectedPlatform == null

  const createdPlaylists = useMemo(
    () => library.userPlaylists.filter((playlist) => playlist['isCollected'] !== true),
    [library.userPlaylists],
  )

  // 若选中的目标歌单在停留期间被删除，自动回落为新建歌单
  const effectiveTargetPlaylist = useMemo(() => {
    if (targetPlaylistId == null) return null
    return createdPlaylists.find((p) => field(p, 'id') === targetPlaylistId) ?? null
  }, [createdPlaylists, targetPlaylistId])
  const effectiveTargetId = effectiveTargetPlaylist != null ? field(effectiveTargetPlaylist, 'id') : null
  const effectiveTargetName =
    effectiveTargetPlaylist != null
      ? field(effectiveTargetPlaylist, 'name') || field(effectiveTargetPlaylist, 'title') || '未命名歌单'
      : ''

  useEffect(() => {
    if (targetPlaylistId != null && effectiveTargetId == null) {
      setTargetPlaylistId(null)
    }
  }, [effectiveTargetId, targetPlaylistId])

  const handleInputChange = useCallback((value: string) => {
    setRawInput(value)
    setErrorMessage(null)
    const nextExplicit = parsePlaylistImportInput(value)
    if (
      nextExplicit.kind === 'resolved' ||
      (nextExplicit.kind === 'shortlink' && nextExplicit.platformHint != null)
    ) {
      setSelectedPlatform(undefined)
    }
  }, [])

  const handlePasteClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard?.readText()
      if (text == null || text.trim() === '') {
        showNotice('剪贴板为空，请先复制歌单分享链接或酷狗码')
        return
      }
      handleInputChange(text)
    } catch {
      showNotice('无法读取剪贴板，请直接按 Ctrl+V 粘贴')
    }
  }, [handleInputChange])

  const handleResolve = useCallback(async () => {
    if (resolving) return
    if (rawInput.trim() === '') {
      setErrorMessage('请先粘贴歌单分享链接或酷狗歌单码')
      return
    }
    if (parsedRef.kind === 'ambiguous') {
      setErrorMessage('检测到纯数字 ID，请先点选上方来源平台')
      return
    }
    if (parsedRef.kind === 'invalid') {
      setErrorMessage(parsedRef.reason)
      return
    }

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller

    setResolving(true)
    setErrorMessage(null)
    setProgress(
      parsedRef.kind === 'shortlink'
        ? { stage: 'resolving_link', platform: parsedRef.platformHint }
        : { stage: 'fetching_info', platform: activePlatform },
    )

    try {
      const result = await resolvePlaylistViaBridge(rawInput, {
        preferredPlatform: effectiveManualPlatform,
        maxSongs: PLAYLIST_IMPORT_MAX_SONGS,
        signal: controller.signal,
        onProgress: (next) => {
          if (abortRef.current === controller) {
            setProgress(next)
          }
        },
      })
      if (abortRef.current !== controller) return
      setPreview(result)
      setPlaylistName(result.name)
      setTargetPlaylistId(null)
      setFilterText('')
      setSelectedIds(new Set(result.songs.map((song) => song.id)))
    } catch (error) {
      if (abortRef.current !== controller) return
      if (controller.signal.aborted) {
        setErrorMessage(null)
      } else if (error instanceof PlaylistImportError) {
        setErrorMessage(error.message)
      } else {
        setErrorMessage(error instanceof Error ? error.message : '解析失败，请稍后重试')
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
        setResolving(false)
        setProgress(null)
      }
    }
  }, [activePlatform, effectiveManualPlatform, parsedRef, rawInput, resolving])

  const handleCancelResolve = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setResolving(false)
    setProgress(null)
  }, [])

  const filteredSongs = useMemo(() => {
    if (preview == null) return []
    const q = filterText.trim().toLowerCase()
    if (q === '') return preview.songs
    return preview.songs.filter(
      (song) =>
        song.title.toLowerCase().includes(q) || song.artist.toLowerCase().includes(q),
    )
  }, [filterText, preview])

  const allFilteredSelected =
    filteredSongs.length > 0 && filteredSongs.every((song) => selectedIds.has(song.id))

  const handleToggleAllFiltered = useCallback(() => {
    if (filteredSongs.length === 0) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (allFilteredSelected) {
        for (const song of filteredSongs) next.delete(song.id)
      } else {
        for (const song of filteredSongs) next.add(song.id)
      }
      return next
    })
  }, [allFilteredSelected, filteredSongs])

  const handleToggleSong = useCallback((songId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(songId)) next.delete(songId)
      else next.add(songId)
      return next
    })
  }, [])

  const handleConfirmImport = useCallback(async () => {
    if (preview == null || importing) return
    if (!auth.isLoggedIn) {
      showNotice('请先登录后再保存歌单')
      return
    }
    const chosen = preview.songs.filter((song) => selectedIds.has(song.id))
    if (chosen.length === 0) {
      showNotice('请至少选择一首歌曲')
      return
    }
    const finalName = playlistName.trim() || preview.name
    setImporting(true)
    try {
      const result = await library.importPlaylist({
        name: finalName,
        description: `导入自 ${preview.platformLabel}`,
        coverUrl: preview.coverUrl,
        songs: chosen,
        ...(effectiveTargetId != null ? { targetPlaylistId: effectiveTargetId } : {}),
        importSource: {
          platform: preview.platform,
          externalId: preview.externalId,
        },
      })
      const savedId = field(result.playlist, 'id')
      if (result.created) {
        showNotice(`已保存歌单「${finalName}」，共 ${result.addedCount} 首`)
      } else if (result.addedCount === 0) {
        showNotice(`所选歌曲已全部在「${effectiveTargetName}」中`)
      } else if (result.skippedCount > 0) {
        showNotice(
          `已添加到「${effectiveTargetName}」${result.addedCount} 首（跳过 ${result.skippedCount} 首重复）`,
        )
      } else {
        showNotice(`已添加到「${effectiveTargetName}」共 ${result.addedCount} 首`)
      }
      resetAll()
      closeImportPlaylistModal()
      if (savedId !== '') {
        route.go(DeskRoute.PlaylistDetail, { playlistId: savedId })
      }
    } catch (error) {
      showNotice(error instanceof Error ? error.message : '导入失败，请稍后重试')
    } finally {
      setImporting(false)
    }
  }, [
    auth.isLoggedIn,
    effectiveTargetId,
    effectiveTargetName,
    importing,
    library,
    playlistName,
    preview,
    resetAll,
    route,
    selectedIds,
  ])

  if (!open) return null

  const isPreview = preview != null
  const selectedCount = selectedIds.size
  const displayPlaylistName = preview != null ? playlistName.trim() || preview.name : ''

  const recognizedHint = (() => {
    if (rawInput.trim() === '') return null
    if (parsedRef.kind === 'resolved') {
      const label = IMPORT_PLATFORM_LABELS[parsedRef.platform]
      if (parsedRef.platform === 'kugou' && parsedRef.kugouKind === 'code') {
        return `已识别为 ${label} 歌单码`
      }
      return `已识别为 ${label} 歌单`
    }
    if (parsedRef.kind === 'shortlink') {
      const label =
        parsedRef.platformHint != null ? IMPORT_PLATFORM_LABELS[parsedRef.platformHint] : ''
      return label !== '' ? `已识别为 ${label} 分享短链` : '已识别为分享短链'
    }
    if (parsedRef.kind === 'ambiguous') {
      return '检测到纯数字 ID，请点选上方来源平台'
    }
    return null
  })()

  const progressRatio =
    progress != null && progress.total != null && progress.total > 0
      ? Math.min(1, Math.max(0, (progress.loaded ?? 0) / progress.total))
      : null

  return (
    <div
      data-testid="import-playlist-modal"
      data-import-step={isPreview ? 'preview' : 'input'}
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-playlist-title"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className={`relative flex max-h-[82vh] max-w-full flex-col overflow-hidden rounded-2xl border border-subtle/75 bg-card/95 shadow-[0_24px_64px_rgba(0,0,0,0.22)] outline-none backdrop-blur-2xl ${
          isPreview ? 'w-[820px] h-[min(640px,82vh)]' : 'w-[540px]'
        }`}
      >
        {/* 顶部极淡品牌光晕 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-accent/[0.06] via-accent/[0.02] to-transparent"
        />

        {/* Header */}
        <div className="relative z-10 flex items-start justify-between gap-4 border-b border-subtle/60 px-6 pb-4 pt-5">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
              <CloudDownload size={18} strokeWidth={1.85} />
            </div>
            <div className="min-w-0">
              <h2
                id="import-playlist-title"
                className="text-[17px] font-semibold tracking-tight text-primary"
              >
                {isPreview ? '确认导入歌单' : '导入外部歌单'}
              </h2>
              <p className="mt-0.5 text-[12.5px] text-secondary">
                {isPreview
                  ? `已从 ${preview.platformLabel} 解析 ${preview.songs.length} 首曲目，可编辑名称与勾选保留曲目`
                  : '支持网易云音乐、QQ 音乐、酷狗音乐（链接 / 分享文案 / 酷狗码）'}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭导入歌单"
            data-testid="import-modal-close"
            disabled={importing}
            onClick={handleClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-secondary transition-colors hover:bg-hover hover:text-primary disabled:opacity-40"
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        {/* ==================== Step 1：粘贴与解析态 ==================== */}
        {!isPreview && (
          <div className="relative z-10 flex-1 space-y-4 overflow-y-auto px-6 py-5">
            {/* 智能平台识别条 */}
            <div>
              {explicitPlatform != null ? (
                <div
                  data-testid="import-detected-platform"
                  data-platform={explicitPlatform}
                  className="flex items-center justify-between gap-3 rounded-xl border border-subtle bg-fill/70 px-3.5 py-2.5"
                >
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-accent px-3 py-1 text-[12px] font-medium text-white">
                    <Check size={12} strokeWidth={2.5} />
                    {IMPORT_PLATFORM_LABELS[explicitPlatform]}
                  </span>
                  <span className="text-[12px] text-secondary">已根据粘贴内容自动匹配音源</span>
                </div>
              ) : (
                <div
                  role="group"
                  aria-label="选择歌单来源平台"
                  data-testid="import-platform-selector"
                  className={`flex gap-1 rounded-xl border bg-fill/80 p-1 transition-colors ${
                    needsPlatformChoice ? 'border-accent/60' : 'border-transparent'
                  }`}
                >
                  {PLATFORMS.map((platform) => {
                    const active = activePlatform === platform
                    return (
                      <button
                        key={platform}
                        type="button"
                        data-platform-option={platform}
                        aria-pressed={active}
                        disabled={resolving}
                        onClick={() => {
                          setSelectedPlatform((prev) => (prev === platform ? undefined : platform))
                          setErrorMessage(null)
                        }}
                        className={`flex-1 rounded-lg py-1.5 text-[12.5px] font-medium transition-colors ${
                          active
                            ? 'bg-accent text-white shadow-sm'
                            : 'text-secondary hover:text-primary'
                        }`}
                      >
                        {IMPORT_PLATFORM_LABELS[platform]}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {/* 粘贴输入框 */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="import-playlist-textarea"
                  className="text-[12.5px] font-medium text-primary"
                >
                  分享链接 / 完整文案 / 酷狗码
                </label>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="import-paste-clipboard"
                    disabled={resolving}
                    onClick={() => void handlePasteClipboard()}
                    className="inline-flex items-center gap-1 rounded-full bg-fill px-2.5 py-1 text-[11.5px] font-medium text-primary transition-colors hover:bg-hover disabled:opacity-40"
                  >
                    <ClipboardPaste size={12} strokeWidth={1.85} />
                    从剪贴板粘贴
                  </button>
                  {rawInput !== '' && (
                    <button
                      type="button"
                      disabled={resolving}
                      onClick={() => {
                        setRawInput('')
                        setErrorMessage(null)
                      }}
                      className="rounded-full px-2.5 py-1 text-[11.5px] text-secondary transition-colors hover:bg-hover hover:text-primary disabled:opacity-40"
                    >
                      清空
                    </button>
                  )}
                </div>
              </div>
              <textarea
                id="import-playlist-textarea"
                data-testid="import-input"
                rows={4}
                disabled={resolving}
                value={rawInput}
                onChange={(e) => handleInputChange(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault()
                    void handleResolve()
                  }
                }}
                placeholder="直接粘贴网易云 / QQ 音乐 / 酷狗音乐的歌单分享链接、带文字的分享口令或酷狗歌单码（Ctrl+Enter 立即解析）"
                className="w-full resize-none rounded-xl border border-subtle bg-card/80 px-3.5 py-2.5 text-[13px] leading-relaxed text-primary outline-none transition-colors placeholder:text-secondary/75 focus:border-accent/60 disabled:opacity-60"
              />
              {recognizedHint != null && errorMessage == null && !resolving && (
                <p
                  data-testid="import-recognized-hint"
                  className={`text-[12px] ${
                    needsPlatformChoice ? 'text-accent' : 'text-secondary'
                  }`}
                >
                  {recognizedHint}
                </p>
              )}
            </div>

            {/* 解析进度区 */}
            {resolving && (
              <div
                data-testid="import-progress"
                className="space-y-2 rounded-xl border border-subtle bg-fill/60 p-3.5"
              >
                <div className="flex items-center justify-between gap-2 text-[12px]">
                  <span className="flex items-center gap-1.5 font-medium text-primary">
                    <Loader2 size={13} strokeWidth={2.2} className="animate-spin text-accent" />
                    {formatProgressLabel(progress)}
                  </span>
                  <button
                    type="button"
                    data-testid="import-cancel-resolve"
                    onClick={handleCancelResolve}
                    className="text-secondary transition-colors hover:text-accent"
                  >
                    取消
                  </button>
                </div>
                <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-hover">
                  {progressRatio == null ? (
                    <div className="update-progress-indeterminate rounded-full bg-accent" />
                  ) : (
                    <div
                      className="h-full rounded-full bg-accent transition-[width] duration-200 ease-out"
                      style={{ width: `${(progressRatio * 100).toFixed(1)}%` }}
                    />
                  )}
                </div>
              </div>
            )}

            {/* 错误提示 */}
            {errorMessage != null && (
              <div
                data-testid="import-error"
                className="flex items-start gap-2 rounded-xl border border-accent/25 bg-accent/[0.06] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-accent"
              >
                <AlertCircle size={15} strokeWidth={1.9} className="mt-0.5 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            )}

            {/* 可折叠「如何复制链接？」速查 */}
            <div className="rounded-xl border border-subtle/75 bg-fill/40">
              <button
                type="button"
                onClick={() => setGuideOpen((v) => !v)}
                className="flex w-full items-center justify-between px-3.5 py-2.5 text-[12px] font-medium text-secondary transition-colors hover:text-primary"
              >
                <span className="inline-flex items-center gap-1.5">
                  <Info size={13} strokeWidth={1.85} />
                  如何复制歌单链接或酷狗码？
                </span>
                <ChevronDown
                  size={14}
                  strokeWidth={1.85}
                  className={`transition-transform duration-150 ${guideOpen ? 'rotate-180' : ''}`}
                />
              </button>
              {guideOpen && (
                <div className="grid grid-cols-3 gap-2.5 border-t border-subtle/60 px-3.5 py-3 text-[11.5px] leading-relaxed text-secondary">
                  <div className="rounded-lg bg-card/70 p-2.5">
                    <div className="font-medium text-primary">网易云音乐</div>
                    <p className="mt-1">打开公开歌单 → 分享 → 复制链接（支持 163cn 短链）</p>
                  </div>
                  <div className="rounded-lg bg-card/70 p-2.5">
                    <div className="font-medium text-primary">QQ 音乐</div>
                    <p className="mt-1">打开公开歌单 → 分享 → 复制链接（支持 c6 短链）</p>
                  </div>
                  <div className="rounded-lg bg-card/70 p-2.5">
                    <div className="font-medium text-primary">酷狗音乐</div>
                    <p className="mt-1">歌单右上角分享 → 复制链接或直接复制酷狗码</p>
                  </div>
                </div>
              )}
            </div>

            {/* Step 1 Footer */}
            <div className="flex items-center justify-between border-t border-subtle/60 pt-4">
              <span className="text-[11.5px] text-secondary">
                单次最多导入 {PLAYLIST_IMPORT_MAX_SONGS} 首 · 仅同步曲目元数据
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="rounded-full px-4 py-2 text-[13px] text-secondary transition-colors hover:bg-hover hover:text-primary"
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="import-resolve-btn"
                  disabled={rawInput.trim() === '' || resolving}
                  onClick={() => void handleResolve()}
                  className="inline-flex items-center gap-1.5 rounded-full bg-accent px-5 py-2 text-[13px] font-medium text-white shadow-[0_4px_14px_color-mix(in_srgb,var(--color-accent)_30%,transparent)] transition-colors hover:bg-accent-hover disabled:opacity-40 disabled:shadow-none"
                >
                  {resolving ? (
                    <>
                      <Loader2 size={14} strokeWidth={2.2} className="animate-spin" />
                      解析中…
                    </>
                  ) : (
                    '解析歌单'
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ==================== Step 2：宽屏双栏预览与确认态 ==================== */}
        {isPreview && (
          <>
            <div className="relative z-10 flex min-h-0 flex-1 divide-x divide-subtle/60">
              {/* 左栏：歌单封面、名称编辑、保存方式选择 */}
              <div className="flex w-[276px] shrink-0 flex-col gap-4 overflow-y-auto p-5">
                <div className="flex items-center gap-3.5">
                  <Cover
                    src={preview.coverUrl || null}
                    size={76}
                    radius="rounded-xl"
                    iconSize={22}
                    seed={`${preview.platform}:${preview.externalId}`}
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <span className="inline-flex items-center rounded-full bg-accent/12 px-2.5 py-0.5 text-[11px] font-medium text-accent">
                      {preview.platformLabel}
                    </span>
                    <div className="text-[12px] text-secondary tabular-nums">
                      共 {preview.songs.length} 首曲目
                    </div>
                    {preview.creator !== '' && (
                      <div className="truncate text-[11.5px] text-secondary" title={preview.creator}>
                        创建者：{preview.creator}
                      </div>
                    )}
                  </div>
                </div>

                {/* 歌单名称（仅新建模式可编辑） */}
                {effectiveTargetId == null ? (
                  <div className="space-y-1.5">
                    <label
                      htmlFor="import-playlist-name"
                      className="text-[11.5px] font-medium text-secondary"
                    >
                      歌单名称（可修改）
                    </label>
                    <input
                      id="import-playlist-name"
                      data-testid="import-playlist-name"
                      type="text"
                      maxLength={50}
                      disabled={importing}
                      value={playlistName}
                      onChange={(e) => setPlaylistName(e.target.value)}
                      placeholder="输入歌单名称"
                      className="w-full rounded-xl border border-subtle bg-card/80 px-3 py-2 text-[13px] font-medium text-primary outline-none transition-colors focus:border-accent/60"
                    />
                  </div>
                ) : (
                  <div className="rounded-xl bg-fill/60 px-3 py-2">
                    <div className="text-[11px] text-secondary">原歌单名</div>
                    <div className="mt-0.5 truncate text-[13px] font-medium text-primary">
                      {preview.name}
                    </div>
                  </div>
                )}

                {/* 截断或去重提醒 */}
                {(preview.truncated || preview.dedupedCount > 0) && (
                  <div className="flex items-start gap-2 rounded-xl border border-subtle bg-fill/55 px-3 py-2 text-[11.5px] leading-relaxed text-secondary">
                    <Info size={13} strokeWidth={1.9} className="mt-0.5 shrink-0 text-accent" />
                    <span>
                      {[
                        preview.truncated
                          ? `原歌单 ${preview.totalCount} 首，本次最多导入前 ${PLAYLIST_IMPORT_MAX_SONGS} 首`
                          : '',
                        preview.dedupedCount > 0 ? `已自动去重 ${preview.dedupedCount} 首` : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                )}

                {/* 保存方式选择（新建 / 追加到已有自建歌单） */}
                <div className="space-y-2">
                  <div className="text-[11.5px] font-semibold tracking-wide text-secondary">
                    保存方式
                  </div>
                  <div className="space-y-1.5" role="radiogroup" aria-label="保存方式">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={effectiveTargetId == null}
                      data-testid="import-target-new"
                      disabled={importing}
                      onClick={() => setTargetPlaylistId(null)}
                      className={`flex w-full items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors ${
                        effectiveTargetId == null
                          ? 'border-accent/45 bg-accent/[0.08]'
                          : 'border-subtle/75 bg-fill/40 hover:bg-hover'
                      }`}
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/12 text-accent">
                        <Sparkles size={14} strokeWidth={1.9} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-medium text-primary">保存为新歌单</div>
                        <div className="truncate text-[11px] text-secondary">
                          「{displayPlaylistName}」
                        </div>
                      </div>
                      {effectiveTargetId == null && (
                        <Check size={14} strokeWidth={2.4} className="shrink-0 text-accent" />
                      )}
                    </button>

                    {createdPlaylists.length > 0 && (
                      <div className="pt-1">
                        <div className="mb-1.5 px-0.5 text-[11px] text-secondary">
                          或追加到已有自建歌单（自动去重）
                        </div>
                        <div className="max-h-[168px] space-y-1 overflow-y-auto pr-0.5">
                          {createdPlaylists.map((pl) => {
                            const id = field(pl, 'id')
                            if (id === '') return null
                            const name = field(pl, 'name') || field(pl, 'title') || '未命名歌单'
                            const count = Array.isArray(pl['songs'])
                              ? (pl['songs'] as unknown[]).length
                              : 0
                            const selected = effectiveTargetId === id
                            return (
                              <button
                                key={id}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                data-import-target-id={id}
                                disabled={importing}
                                onClick={() => setTargetPlaylistId(id)}
                                className={`flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-colors ${
                                  selected
                                    ? 'border-accent/45 bg-accent/[0.08]'
                                    : 'border-transparent bg-fill/40 hover:bg-hover'
                                }`}
                              >
                                <Cover
                                  src={playlistCover(pl)}
                                  size={32}
                                  radius="rounded-lg"
                                  iconSize={13}
                                  seed={id}
                                />
                                <div className="min-w-0 flex-1">
                                  <div className="truncate text-[12.5px] font-medium text-primary">
                                    {name}
                                  </div>
                                  <div className="text-[11px] text-secondary">{count} 首</div>
                                </div>
                                {selected && (
                                  <Check size={14} strokeWidth={2.4} className="shrink-0 text-accent" />
                                )}
                              </button>
                            )
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 右栏：曲目筛选与勾选列表 */}
              <div className="flex min-w-0 flex-1 flex-col">
                <div className="flex items-center justify-between gap-3 border-b border-subtle/60 px-4 py-3">
                  <div className="relative min-w-0 flex-1">
                    <Search
                      size={13}
                      strokeWidth={1.85}
                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-secondary"
                    />
                    <input
                      type="text"
                      data-testid="import-song-filter"
                      value={filterText}
                      onChange={(e) => setFilterText(e.target.value)}
                      placeholder="筛选歌名或歌手…"
                      className="w-full rounded-lg border border-transparent bg-fill/80 py-1.5 pl-8 pr-7 text-[12.5px] text-primary outline-none transition-colors placeholder:text-secondary focus:border-accent/40 focus:bg-card"
                    />
                    {filterText !== '' && (
                      <button
                        type="button"
                        aria-label="清空筛选"
                        onClick={() => setFilterText('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-secondary hover:text-primary"
                      >
                        <X size={12} strokeWidth={2} />
                      </button>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5 text-[12px]">
                    <span data-testid="import-selected-count" className="tabular-nums text-secondary">
                      已选 {selectedCount}/{preview.songs.length}
                    </span>
                    <button
                      type="button"
                      data-testid="import-toggle-all"
                      disabled={importing || filteredSongs.length === 0}
                      onClick={handleToggleAllFiltered}
                      className="font-medium text-accent transition-opacity hover:opacity-80 disabled:opacity-40"
                    >
                      {allFilteredSelected ? '取消全选' : '全选'}
                    </button>
                  </div>
                </div>

                <div data-testid="import-song-list" className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
                  {filteredSongs.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 py-12 text-[12.5px] text-secondary">
                      <ListMusic size={22} strokeWidth={1.5} />
                      <span>没有匹配的曲目</span>
                    </div>
                  ) : (
                    <div className="space-y-0.5">
                      {filteredSongs.map((song) => {
                        const checked = selectedIds.has(song.id)
                        const sec = durationSeconds(song)
                        return (
                          <button
                            key={song.id}
                            type="button"
                            role="checkbox"
                            aria-checked={checked}
                            data-import-song-id={song.id}
                            disabled={importing}
                            onClick={() => handleToggleSong(song.id)}
                            className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors ${
                              checked ? 'hover:bg-hover' : 'opacity-55 hover:bg-hover'
                            }`}
                          >
                            <Cover
                              src={songCover(song)}
                              size={38}
                              radius="rounded-lg"
                              iconSize={14}
                              seed={song.id}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[13px] font-medium text-primary">
                                {song.title}
                              </div>
                              <div className="truncate text-[11.5px] text-secondary">
                                {song.artist}
                              </div>
                            </div>
                            {sec > 0 && (
                              <span className="shrink-0 text-[11.5px] tabular-nums text-secondary">
                                {formatTime(sec)}
                              </span>
                            )}
                            <span
                              className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border transition-colors ${
                                checked
                                  ? 'border-accent bg-accent text-white'
                                  : 'border-secondary/45 bg-transparent'
                              }`}
                            >
                              {checked && <Check size={12} strokeWidth={2.6} />}
                            </span>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Step 2 吸底操作栏 */}
            <div className="relative z-10 flex items-center justify-between gap-4 border-t border-subtle/60 px-6 py-4">
              <button
                type="button"
                data-testid="import-back-input"
                disabled={importing}
                onClick={() => {
                  setPreview(null)
                  setTargetPlaylistId(null)
                  setFilterText('')
                }}
                className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-2 text-[13px] text-secondary transition-colors hover:bg-hover hover:text-primary disabled:opacity-40"
              >
                <ArrowLeft size={14} strokeWidth={1.9} />
                重新输入链接
              </button>

              <button
                type="button"
                data-testid="import-confirm-btn"
                disabled={selectedCount === 0 || importing}
                onClick={() => void handleConfirmImport()}
                className="inline-flex items-center gap-2 rounded-full bg-accent px-6 py-2 text-[13px] font-medium text-white shadow-[0_4px_14px_color-mix(in_srgb,var(--color-accent)_30%,transparent)] transition-colors hover:bg-accent-hover disabled:opacity-40 disabled:shadow-none"
              >
                {importing ? (
                  <>
                    <Loader2 size={14} strokeWidth={2.2} className="animate-spin" />
                    正在保存…
                  </>
                ) : effectiveTargetId == null ? (
                  `保存歌单（${selectedCount} 首）`
                ) : (
                  `添加到「${effectiveTargetName}」（${selectedCount} 首）`
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
