/**
 * 首次启动 / 首次登录「音乐口味选择」居中弹窗 —— Apple Music / iOS 18 OLED 毛玻璃体系。
 *
 * 挂载于 App.tsx Shell 层（与 UpdateDialog 同级），确保：
 * - 居中悬浮在应用内容区中央，不挤占首页顶部空间；
 * - 首次启动（游客无口味）或首次登录/切号（云端无口味且未跳过）时自动弹出；
 * - 与 UpdateDialog 严格互斥，永不双弹窗叠加；
 * - 全量使用 tokens.css 语义色类，亮/暗色自动适配。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Sparkles, X } from 'lucide-react'
import { useAuth, useTastePreferences, useTasteSync } from '../state/hooks'
import { MAX_TASTE_GENRES } from '../state/genres'
import { showNotice } from '../state/notice'
import { isUpdateDialogVisible, useUpdateState } from '../state/update'
import {
  evaluateTasteOnboarding,
  genresForOnboardingGroup,
  TASTE_ONBOARDING_GROUPS,
  useAuthBootstrapDone,
} from '../state/tasteOnboarding'

export function TasteOnboardingModal() {
  const auth = useAuth()
  const taste = useTastePreferences()
  const tasteSync = useTasteSync()
  const updateState = useUpdateState()
  const authBootstrapDone = useAuthBootstrapDone()

  const [selected, setSelected] = useState<string[]>([])
  const [handledKeys, setHandledKeys] = useState<Set<string>>(() => new Set())
  const activeSessionRef = useRef<string | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)

  const prefs = taste.get()
  const syncState = tasteSync.getSnapshot()
  const decision = evaluateTasteOnboarding({
    authBootstrapDone,
    isLoggedIn: auth.isLoggedIn,
    userId: auth.user?.id ?? null,
    sessionVersion: auth.sessionVersion,
    tasteSyncStatus: syncState.status,
    preferences: prefs,
    updateDialogVisible: isUpdateDialogVisible(updateState),
    handledSessionKeys: handledKeys,
  })

  const markHandled = useCallback((sessionKey: string) => {
    setHandledKeys((prev) => {
      if (prev.has(sessionKey)) return prev
      const next = new Set(prev)
      next.add(sessionKey)
      return next
    })
  }, [])

  // 已有口味或已跳过时，静默记为本会话已处理（避免设置页手动点「清除」触发首次引导）
  useEffect(() => {
    if (!decision.shouldMarkHandled) return
    markHandled(decision.sessionKey)
  }, [decision.shouldMarkHandled, decision.sessionKey, markHandled])

  // 切换到新会话打开弹窗时清空临时勾选草稿
  useEffect(() => {
    if (!decision.shouldOpen) return
    if (activeSessionRef.current !== decision.sessionKey) {
      activeSessionRef.current = decision.sessionKey
      setSelected([])
    }
  }, [decision.shouldOpen, decision.sessionKey])

  // 仅本次关闭（点击 × / 遮罩 / Esc）：不持久化 skipped，避免误触永久关闭跨端引导
  const handleDismiss = useCallback(() => {
    markHandled(decision.sessionKey)
    setSelected([])
  }, [decision.sessionKey, markHandled])

  // 显式点击「先跳过」：持久化 skipped=true，后续不再自动弹出
  const handleSkip = useCallback(() => {
    markHandled(decision.sessionKey)
    taste.skip()
    setSelected([])
    showNotice('已跳过，随时可在首页「调整口味」中设置')
  }, [decision.sessionKey, markHandled, taste])

  const handleConfirm = useCallback(() => {
    if (selected.length === 0) return
    markHandled(decision.sessionKey)
    taste.set({ genres: selected })
    setSelected([])
    showNotice('已为你定制推荐口味')
  }, [decision.sessionKey, markHandled, selected, taste])

  const dismissRef = useRef(handleDismiss)
  dismissRef.current = handleDismiss

  useEffect(() => {
    if (!decision.shouldOpen) return
    const prevFocused = document.activeElement as HTMLElement | null
    dialogRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') dismissRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      prevFocused?.focus?.()
    }
  }, [decision.shouldOpen])

  if (!decision.shouldOpen) return null

  const atLimit = selected.length >= MAX_TASTE_GENRES
  const displayName = auth.user?.nickname?.trim() || auth.user?.username?.trim() || ''
  const title = auth.isLoggedIn
    ? `欢迎回来${displayName !== '' ? `，${displayName}` : ''}，定制你的音乐口味`
    : '选几个你常听的音乐风格'
  const subtitle = auth.isLoggedIn
    ? `选择后将自动同步到你的账号，多端生效（最多选 ${MAX_TASTE_GENRES} 个）`
    : '为你定制首页推荐与「私人漫游」，之后随时可在首页或设置中修改'

  const toggleGenre = (key: string) => {
    setSelected((prev) => {
      if (prev.includes(key)) return prev.filter((item) => item !== key)
      if (prev.length >= MAX_TASTE_GENRES) return prev
      return [...prev, key]
    })
  }

  return (
    <div
      data-testid="taste-onboarding-modal"
      data-onboarding-mode={auth.isLoggedIn ? 'login' : 'guest'}
      role="dialog"
      aria-modal="true"
      aria-labelledby="taste-onboarding-title"
      className="fixed inset-0 z-[95] flex items-center justify-center bg-black/30 p-4 backdrop-blur-sm"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleDismiss()
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="relative w-[560px] max-w-full overflow-hidden rounded-2xl border border-subtle/75 bg-card/95 p-6 shadow-[0_24px_64px_rgba(0,0,0,0.22)] outline-none backdrop-blur-2xl"
      >
        {/* 顶部极淡品牌光晕 */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-b from-accent/[0.06] via-accent/[0.02] to-transparent"
        />

        {/* Header */}
        <div className="relative z-10 flex items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent/12 text-accent">
              <Sparkles size={18} strokeWidth={1.85} />
            </div>
            <div className="min-w-0">
              <h2
                id="taste-onboarding-title"
                className="text-[17px] font-semibold tracking-tight text-primary"
              >
                {title}
              </h2>
              <p className="mt-1 text-[12.5px] leading-relaxed text-secondary">{subtitle}</p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭口味选择"
            data-testid="taste-onboarding-close"
            onClick={handleDismiss}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            <X size={15} strokeWidth={1.75} />
          </button>
        </div>

        {/* Body：三组轻量分栏，17 项一屏完整呈现 */}
        <div className="relative z-10 mt-5 space-y-4">
          {TASTE_ONBOARDING_GROUPS.map((group) => (
            <div key={group.id} data-taste-group={group.id}>
              <div className="mb-2 text-[11.5px] font-semibold tracking-wide text-secondary">
                {group.label}
              </div>
              <div className="flex flex-wrap gap-2">
                {genresForOnboardingGroup(group).map((genre) => {
                  const active = selected.includes(genre.key)
                  const disabled = !active && atLimit
                  return (
                    <button
                      key={genre.key}
                      type="button"
                      data-genre-key={genre.key}
                      data-active={active ? 'true' : 'false'}
                      aria-pressed={active}
                      disabled={disabled}
                      onClick={() => toggleGenre(genre.key)}
                      className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                        active
                          ? 'bg-accent font-medium text-white shadow-[0_2px_10px_color-mix(in_srgb,var(--color-accent)_30%,transparent)]'
                          : 'bg-fill text-primary hover:bg-hover'
                      }`}
                    >
                      {active ? (
                        <Check size={12} strokeWidth={2.5} />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="h-1.5 w-1.5 shrink-0 rounded-full opacity-85"
                          style={{ backgroundColor: genre.from }}
                        />
                      )}
                      <span>{genre.label}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>

        {/* Footer：左侧跳过 + 右侧实时计数点与主确认按钮 */}
        <div className="relative z-10 mt-6 flex items-center justify-between gap-4 border-t border-subtle/60 pt-4">
          <button
            type="button"
            data-testid="taste-onboarding-skip"
            onClick={handleSkip}
            className="rounded-full px-3.5 py-2 text-[13px] text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            先跳过
          </button>

          <div className="flex items-center gap-3.5">
            <div className="flex items-center gap-1.5" aria-live="polite">
              <div className="flex items-center gap-1" aria-hidden="true">
                {Array.from({ length: MAX_TASTE_GENRES }, (_, idx) => (
                  <span
                    key={idx}
                    className={`h-1.5 w-1.5 rounded-full transition-colors ${
                      idx < selected.length ? 'bg-accent' : 'bg-subtle'
                    }`}
                  />
                ))}
              </div>
              <span
                data-testid="taste-onboarding-count"
                className="text-[12px] tabular-nums text-secondary"
              >
                {selected.length}/{MAX_TASTE_GENRES}
              </span>
            </div>

            <button
              type="button"
              data-testid="taste-onboarding-confirm"
              disabled={selected.length === 0}
              onClick={handleConfirm}
              className="rounded-full bg-accent px-5 py-2 text-[13px] font-medium text-white shadow-[0_4px_14px_color-mix(in_srgb,var(--color-accent)_30%,transparent)] transition-colors hover:bg-accent-hover disabled:opacity-40 disabled:shadow-none"
            >
              开启专属推荐
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
