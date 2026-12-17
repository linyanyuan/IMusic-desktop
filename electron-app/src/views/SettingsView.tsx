/**
 * 设置页 —— 左侧 4 组平铺导航 + 右侧 macOS 分组列表面板。
 * 遵循克制、零冗余小字原则：左标签右控件，1px 细线分隔，改动即时生效。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import {
  AlertCircle,
  ArrowRight,
  Camera,
  Check,
  Disc3,
  FolderOpen,
  Loader2,
  LogOut,
  Monitor,
  Moon,
  PlugZap,
  RefreshCw,
  Sparkles,
  Sun,
  Trash2,
  Type,
  UserCircle2,
  ExternalLink,
} from 'lucide-react'
import { UserAvatar } from '../components/UserAvatar'
import { TasteGenreChips } from '../components/TasteGenreChips'
import { SettingsShortcuts } from '../components/SettingsShortcuts'
import { useAuth, useLibrary, useSettings, useTastePreferences, useTasteSync } from '../state/hooks'
import { MAX_TASTE_GENRES } from '../state/genres'
import { verifyChkszKey, type ChkszKeyCheck } from '../services/chksz'
import { ApiError } from '../services/auth'
import { BUILD_TIME_CHKSZ_API_KEY, type ThemeMode } from '../services/appSettings'
import { CHKSZ_DAILY_QUOTA_PER_KEY, CHKSZ_KEY_COOLDOWN_MS } from '../services/chkszKeyPool'
import type { DownloadQuality } from '../services/models'
import { formatBytes } from '../state/format'
import { formatUserError } from '../state/errorMessage'
import { formatCacheDirectorySwitchMessage } from '../state/offlineCache'
import { refreshCompletedDownloads } from '../state/downloadManager'
import { DeskRoute, useOptionalRoute } from '../state/route'
import { argbToCss } from '../state/color'
import {
  checkForUpdate,
  clampProgressRatio,
  installAndQuit,
  reopenUpdateDialog,
  useAppVersion,
  useUpdateState,
} from '../state/update'

const LYRICS_FONT_MIN = 16
const LYRICS_FONT_MAX = 32

type SettingsGroupId = 'account' | 'source' | 'lyrics' | 'about'

interface SettingsNavItem {
  id: SettingsGroupId
  label: string
  icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>
}

/** 左侧分组目录定义：顺序与右侧区块一一对应 */
const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: 'account', label: '账号与外观', icon: UserCircle2 },
  { id: 'source', label: '音源与下载', icon: Disc3 },
  { id: 'lyrics', label: '歌词与快捷键', icon: Type },
  { id: 'about', label: '偏好与关于', icon: Sparkles },
]

/** 外观三选一 —— 直接对应 AppSettings.setThemeMode */
const THEME_OPTIONS: Array<{ mode: ThemeMode; label: string }> = [
  { mode: 'light', label: '浅色' },
  { mode: 'dark', label: '深色' },
  { mode: 'system', label: '跟随系统' },
]

/** 下载默认音质三选一 —— 对应 AppSettings.setDownloadQuality */
const DOWNLOAD_QUALITY_OPTIONS: Array<{
  value: DownloadQuality
  label: string
}> = [
  { value: 'lossless', label: '无损 FLAC' },
  { value: 'high', label: '极高 320k' },
  { value: 'standard', label: '标准 128k' },
]

/** 歌词颜色预设（Dart ARGB int，与 AppSettings 存储一致） */
const LYRICS_COLOR_PRESETS: Array<{ value: number; label: string }> = [
  { value: 0xff1ed760, label: '网易绿' },
  { value: 0xfffa233b, label: 'IMusic 红' },
  { value: 0xff0a84ff, label: '系统蓝' },
  { value: 0xff1d1d1f, label: '墨黑' },
]

/** Key 掩码：前 8 字符 + … + 后 4；过短的 key 原样显示 */
function maskChkszKey(key: string): string {
  const trimmed = key.trim()
  if (trimmed.length <= 12) return trimmed
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`
}

/** 向上寻找最近的可纵向滚动祖先（Shell 内为 <main>），找不到时回落 null（监听 window） */
function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  let current = element?.parentElement ?? null
  while (current != null) {
    const overflowY = window.getComputedStyle(current).overflowY
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return current
    }
    current = current.parentElement
  }
  return null
}

function GroupHeader({ title }: { title: string }) {
  return (
    <h2 className="px-1 text-[13px] font-semibold text-secondary">{title}</h2>
  )
}

function GroupedPanel({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-subtle/70 rounded-xl border border-subtle bg-card">
      {children}
    </div>
  )
}

function PanelRow({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return <section className={`px-5 py-4 ${className}`}>{children}</section>
}

function TextInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  type = 'text',
  className = '',
}: {
  value: string
  onChange: (v: string) => void
  placeholder?: string
  ariaLabel: string
  type?: 'text' | 'password' | 'number'
  className?: string
}) {
  return (
    <input
      type={type}
      value={value}
      aria-label={ariaLabel}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      className={`h-9 rounded-lg border border-subtle bg-bg-main px-3 text-[13px] text-primary outline-none transition-colors placeholder:text-secondary focus:border-accent/60 ${className}`}
    />
  )
}

function Button({
  children,
  onClick,
  variant = 'default',
  type = 'button',
  disabled,
  ariaLabel,
  dataTestId,
}: {
  children: ReactNode
  onClick?: () => void
  variant?: 'default' | 'primary' | 'danger'
  type?: 'button' | 'submit'
  disabled?: boolean
  ariaLabel?: string
  dataTestId?: string
}) {
  const tone =
    variant === 'primary'
      ? 'bg-accent text-white hover:bg-accent-hover'
      : variant === 'danger'
        ? 'border border-accent/40 text-accent hover:bg-accent/8'
        : 'border border-subtle bg-bg-main text-primary hover:bg-hover'
  return (
    <button
      type={type}
      aria-label={ariaLabel}
      data-testid={dataTestId}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg px-3.5 text-[13px] font-medium transition-colors disabled:opacity-40 ${tone}`}
    >
      {children}
    </button>
  )
}

function accountErrorMessage(error: unknown, mode: 'login' | 'register'): string {
  if (error instanceof ApiError) {
    if (error.code === 'ACCOUNT_DISABLED') return '账号已被禁用，请联系管理员解封'
    if (error.code === 'INVITE_CODE_REQUIRED') return '请填写邀请码'
    if (error.code === 'INVALID_INVITE_CODE') return '邀请码无效、名额已满或已过期'
    if (error.status === 401) return '账号或密码不正确，请重新输入'
    if (error.status === 409) return '该账号已注册，请直接登录'
    if (error.status === 400) return '账号需为 2–32 位字母、数字、下划线或短横线，密码需为 6–128 位'
    if (error.status === 429) return '操作太频繁，请稍后再试'
    if (error.status >= 500) return '服务器暂时不可用，请稍后再试'
  }
  if (error instanceof TypeError || (error instanceof Error && error.name === 'AbortError')) {
    return '无法连接服务器，请检查网络后重试'
  }
  return mode === 'login' ? '登录失败，请重试' : '注册失败，请重试'
}

export function SettingsView() {
  const settings = useSettings()
  const auth = useAuth()
  const library = useLibrary()
  const snapshot = settings.getSnapshot()
  // 音乐口味偏好（localStorage）：实时读取，改动即时生效
  const taste = useTastePreferences()
  const tastePrefs = taste.get()
  // 音乐口味同步（按账号）：游客 / 同步中 / 已同步 / 失败由服务快照驱动
  const tasteSync = useTasteSync()
  const tasteSyncState = tasteSync.getSnapshot()
  // 重试同步：服务保证失败不抛到 UI（内部转成 error 状态再通知订阅者）
  const retryTasteSync = useCallback(() => {
    void tasteSync.retry()
  }, [tasteSync])

  // ---- 左侧分组导航与滚动联动 ----
  const [activeGroup, setActiveGroup] = useState<SettingsGroupId>('account')
  const containerRef = useRef<HTMLDivElement>(null)
  const groupRefs = useRef<Record<SettingsGroupId, HTMLDivElement | null>>({
    account: null,
    source: null,
    lyrics: null,
    about: null,
  })
  // 点击导航触发平滑滚动期间暂缓 scroll spy 抢占高亮（用挂钟时间戳，不依赖 rAF）
  const scrollSpyLockUntilRef = useRef<number>(0)

  const scrollToGroup = useCallback((id: SettingsGroupId) => {
    setActiveGroup(id)
    scrollSpyLockUntilRef.current = Date.now() + 500
    const target = groupRefs.current[id]
    if (target != null && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const scroller = findScrollContainer(containerRef.current)
    const target: EventTarget = scroller ?? window

    const updateActiveFromScroll = () => {
      if (Date.now() < scrollSpyLockUntilRef.current) return
      const containerTop = scroller != null ? scroller.getBoundingClientRect().top : 0
      // 已滚到最底部时直接高亮最后一组，避免末组偏短时无法越过阈值
      if (
        scroller != null &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 24
      ) {
        setActiveGroup('about')
        return
      }
      const threshold = containerTop + 96
      let current: SettingsGroupId = 'account'
      for (const item of SETTINGS_NAV_ITEMS) {
        const el = groupRefs.current[item.id]
        if (el == null) continue
        if (el.getBoundingClientRect().top <= threshold) {
          current = item.id
        }
      }
      setActiveGroup(current)
    }

    target.addEventListener('scroll', updateActiveFromScroll, { passive: true })
    return () => {
      target.removeEventListener('scroll', updateActiveFromScroll)
    }
  }, [])

  // ---- 账号 ----
  const [mode, setMode] = useState<'login' | 'register'>('login')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [nickname, setNickname] = useState('')
  const [inviteCode, setInviteCode] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [authMessage, setAuthMessage] = useState<string | null>(null)
  const [authError, setAuthError] = useState<string | null>(null)

  // ---- 头像上传（PUT /me/avatar，与移动端一致：居中裁方缩到 256px JPEG） ----
  const avatarInputRef = useRef<HTMLInputElement>(null)
  const [avatarBusy, setAvatarBusy] = useState(false)
  const [avatarMessage, setAvatarMessage] = useState<string | null>(null)

  // 正在设置页注册或同步曲库时也可能被下线，路由相同不会重新挂载表单。
  const invalidated = auth.getSnapshot().invalidated
  useEffect(() => {
    if (!invalidated) return
    setMode('login')
    setPassword('')
    setNickname('')
    setInviteCode('')
    setAuthMessage(null)
    setAuthError(null)
    setAvatarMessage(null)
    scrollToGroup('account')
  }, [invalidated, scrollToGroup])

  const onAvatarFile = useCallback(
    async (file: File | undefined) => {
      if (file == null) return
      if (!file.type.startsWith('image/')) {
        setAvatarMessage('请选择图片文件')
        return
      }
      setAvatarBusy(true)
      setAvatarMessage(null)
      try {
        const bitmap = await createImageBitmap(file)
        const size = 256
        const canvas = document.createElement('canvas')
        canvas.width = size
        canvas.height = size
        const ctx = canvas.getContext('2d')
        if (ctx == null) throw new Error('canvas 不可用')
        const side = Math.min(bitmap.width, bitmap.height)
        const sx = (bitmap.width - side) / 2
        const sy = (bitmap.height - side) / 2
        ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size)
        bitmap.close()
        const dataUrl = canvas.toDataURL('image/jpeg', 0.9)
        const base64 = dataUrl.split(',')[1] ?? ''
        if (base64 === '') throw new Error('图片编码失败')
        await auth.uploadAvatar(base64, 'image/jpeg')
        setAvatarMessage('头像已更新')
      } catch {
        if (auth.isLoggedIn) setAvatarMessage('头像上传失败，请稍后重试')
      } finally {
        setAvatarBusy(false)
      }
    },
    [auth],
  )

  // 桌面歌词窗口开关状态（设置页也能开，与播控栏/热键同步）
  const [desktopLyricsOpen, setDesktopLyricsOpen] = useState(false)
  useEffect(() => {
    const api = window.imusicAPI
    if (api?.onLyricsToggled == null) return
    void api.lyricsIsOpen?.().then(setDesktopLyricsOpen).catch(() => {})
    return api.onLyricsToggled(setDesktopLyricsOpen)
  }, [])

  const submitAuth = useCallback(async () => {
    if (authBusy) return
    setAuthMessage(null)
    if (username.trim() === '' || password === '') {
      setAuthError('请填写账号与密码')
      return
    }
    if (mode === 'register' && nickname.trim().length > 18) {
      setAuthError('昵称不能超过 18 个字符')
      return
    }
    if (mode === 'register' && inviteCode.trim() === '') {
      setAuthError('请填写邀请码')
      return
    }
    setAuthBusy(true)
    setAuthError(null)
    try {
      if (mode === 'login') {
        await auth.login(username.trim(), password)
      } else {
        await auth.register(
          username.trim(),
          password,
          nickname.trim() || undefined,
          inviteCode.trim(),
        )
      }
      setInviteCode('')
      setPassword('')
      const session = auth.sessionVersion

      // 登录/注册响应里带 library 时，AuthService 已经通过 onLibraryFromLogin
      // 灌进本地库（runtime.ts 接线）；这里再拉一次作为兜底（响应没带库/字段改名都能兼容），
      // 并显示真实数量——不能让 UI 在没同步到时也显示「已同步」。
      let syncNote = ''
      try {
        await library.loadLibrary()
        syncNote = `，已同步 ${library.likedSongs.length} 首收藏 / ${library.playlists.length} 个歌单`
      } catch {
        syncNote = '（音乐库同步失败，请稍后重试）'
      }
      if (!auth.isLoggedIn || auth.sessionVersion !== session) return
      setAuthMessage(
        mode === 'login' ? `登录成功${syncNote}` : `注册成功，已自动登录${syncNote}`,
      )
    } catch (e) {
      setAuthError(accountErrorMessage(e, mode))
    } finally {
      setAuthBusy(false)
    }
  }, [auth, authBusy, inviteCode, library, mode, nickname, password, username])

  const logout = useCallback(async () => {
    if (authBusy) return
    setAuthBusy(true)
    setAuthError(null)
    setAuthMessage(null)
    try {
      await auth.logout()
      setInviteCode('')
      setAuthMessage('已退出登录')
    } catch {
      setAuthError('退出登录失败，请重试')
    } finally {
      setAuthBusy(false)
    }
  }, [auth, authBusy])

  // ---- ChKSz Key 池 ----
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [keyNotice, setKeyNotice] = useState<string | null>(null)
  const [keyChecks, setKeyChecks] = useState<Record<string, ChkszKeyCheck>>({})
  const [checkingKey, setCheckingKey] = useState<string | null>(null)

  // 增删即写设置（服务实时读设置）；池的读取走 getChkszApiKeys，避免拿到旧快照
  const addChkszKey = useCallback(() => {
    const value = apiKeyInput.trim()
    if (value === '') {
      setKeyNotice('请先填写 API Key')
      return
    }
    const current = settings.getChkszApiKeys()
    if (current.includes(value)) {
      setKeyNotice('该 Key 已在池中')
      return
    }
    settings.setChkszApiKeys([...current, value])
    setApiKeyInput('')
    setKeyNotice(null)
  }, [apiKeyInput, settings])

  const removeChkszKey = useCallback(
    (key: string) => {
      settings.setChkszApiKeys(settings.getChkszApiKeys().filter((k) => k !== key))
      setKeyChecks((prev) => {
        if (prev[key] == null) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      setKeyNotice(null)
    },
    [settings],
  )

  const checkChkszKey = useCallback((key: string) => {
    setCheckingKey(key)
    setKeyChecks((prev) => {
      if (prev[key] == null) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    void verifyChkszKey(key)
      .then((result) => {
        // 校验期间该 key 可能已被删除：不要再写回，避免留下脏条目/重加后显示旧结果
        if (!settings.getChkszApiKeys().includes(key)) return
        setKeyChecks((prev) => ({ ...prev, [key]: result }))
      })
      .finally(() => setCheckingKey((current) => (current === key ? null : current)))
  }, [settings])

  // ---- 下载目录 ----
  const optionalRoute = useOptionalRoute()
  const [cacheDirInput, setCacheDirInput] = useState(snapshot.cacheDirectory)
  const [cacheInfo, setCacheInfo] = useState<{ fileCount: number; totalBytes: number; directory: string } | null>(null)
  const [cacheMessage, setCacheMessage] = useState<string | null>(null)
  const [cacheBusy, setCacheBusy] = useState(false)

  const refreshCacheInfo = useCallback(async (opts?: { silentError?: boolean }) => {
    try {
      const info = await window.imusicAPI?.cacheStats()
      if (info != null) setCacheInfo(info)
    } catch (e) {
      if (opts?.silentError !== true) {
        setCacheMessage(`读取下载目录信息失败：${formatUserError(e, '请稍后重试')}`)
      }
    }
  }, [])

  useEffect(() => {
    void refreshCacheInfo()
  }, [refreshCacheInfo])

  useEffect(() => {
    setCacheDirInput(snapshot.cacheDirectory)
  }, [snapshot.cacheDirectory])

  const applyCacheDirectory = useCallback(
    async (value: string) => {
      if (cacheBusy) return
      const trimmed = value.trim()
      setCacheBusy(true)
      setCacheMessage('正在切换下载目录并迁移已下载歌曲…')
      try {
        const api = window.imusicAPI
        if (api?.cacheSwitchDirectory != null) {
          const result = await api.cacheSwitchDirectory(trimmed === '' ? null : trimmed)
          settings.setCacheDirectory(trimmed)
          setCacheDirInput(trimmed)
          setCacheMessage(formatCacheDirectorySwitchMessage(result))
        } else {
          const effective = await api?.cacheSetDirectory(trimmed === '' ? null : trimmed)
          settings.setCacheDirectory(trimmed)
          setCacheDirInput(trimmed)
          setCacheMessage(effective != null ? `下载目录已切换至 ${effective}` : '下载目录已切换')
        }
        await Promise.all([refreshCacheInfo({ silentError: true }), refreshCompletedDownloads()])
      } catch (e) {
        setCacheMessage(`切换下载目录失败：${formatUserError(e, '请稍后重试')}`)
      } finally {
        setCacheBusy(false)
      }
    },
    [cacheBusy, refreshCacheInfo, settings],
  )

  const pickCacheDirectory = useCallback(async () => {
    if (cacheBusy) return
    try {
      const picked = await window.imusicAPI?.cachePickDirectory?.()
      if (picked != null && picked.trim() !== '') {
        await applyCacheDirectory(picked)
      }
    } catch (e) {
      setCacheMessage(`选择文件夹失败：${formatUserError(e, '请稍后重试')}`)
    }
  }, [applyCacheDirectory, cacheBusy])

  const openCacheDirectory = useCallback(async () => {
    try {
      const ok = await window.imusicAPI?.cacheOpenDirectory?.()
      if (ok === false) {
        setCacheMessage('无法打开当前下载目录')
      }
    } catch (e) {
      setCacheMessage(`打开目录失败：${formatUserError(e, '请稍后重试')}`)
    }
  }, [])

  const user = auth.user
  const downloadQuality: DownloadQuality = snapshot.downloadQuality ?? 'lossless'

  // ChKSz 简洁状态标签（避免括号堆叠废话）
  let chkszStatusText: string
  if (snapshot.chkszApiKeys.length > 0) {
    chkszStatusText = `${snapshot.chkszApiKeys.length} 个 Key 轮询中`
  } else if (BUILD_TIME_CHKSZ_API_KEY.trim() !== '') {
    chkszStatusText = '使用内置 Key'
  } else {
    chkszStatusText = '未配置'
  }

  // 同步状态文案：pending 表示「本地已保存、还没传上去」，不能显示成「已同步」。
  let tasteSyncText: string
  if (tasteSyncState.status === 'guest') {
    tasteSyncText = '登录后同步到账号'
  } else if (tasteSyncState.status === 'syncing') {
    tasteSyncText = '正在同步到账号…'
  } else if (tasteSyncState.status === 'error') {
    tasteSyncText = tasteSyncState.pending
      ? `${tasteSyncState.error ?? '同步失败'}（本地已保存，待同步）`
      : tasteSyncState.error ?? '同步失败'
  } else if (tasteSyncState.pending) {
    tasteSyncText = '已保存到本地，待同步到账号'
  } else {
    tasteSyncText = '已同步到账号'
  }

  const lyricsPreviewColor = argbToCss(snapshot.lyricsColorValue)
  const authInputClassName = mode === 'register' ? 'w-full min-w-0' : 'min-w-[160px] flex-1'
  const renderAuthInputs = () => (
    <>
      <TextInput
        value={username}
        onChange={setUsername}
        placeholder="账号"
        ariaLabel="账号"
        className={authInputClassName}
      />
      <TextInput
        value={password}
        onChange={setPassword}
        type="password"
        placeholder="密码"
        ariaLabel="密码"
        className={authInputClassName}
      />
      {mode === 'register' && (
        <>
          <TextInput
            value={nickname}
            onChange={setNickname}
            placeholder="昵称（可选）"
            ariaLabel="昵称"
            className={authInputClassName}
          />
          <TextInput
            value={inviteCode}
            onChange={setInviteCode}
            placeholder="邀请码（XXXX-XXXX-XXXX）"
            ariaLabel="邀请码"
            className={authInputClassName}
          />
        </>
      )}
    </>
  )
  const renderAuthSubmitButton = () => (
    <Button
      variant="primary"
      type="submit"
      disabled={authBusy}
      ariaLabel="提交账号表单"
    >
      {authBusy ? '处理中…' : mode === 'login' ? '登录' : '注册'}
    </Button>
  )

  return (
    <div ref={containerRef} className="mx-auto w-full max-w-[880px] space-y-6 px-2 py-2">
      <header className="px-1">
        <h1 className="text-[24px] font-semibold tracking-tight text-primary">设置</h1>
      </header>

      <div className="flex items-start gap-8">
        {/* 左侧平铺分组导航（无多余外框与伪毛玻璃） */}
        <nav
          aria-label="设置分组导航"
          className="sticky top-4 w-[168px] shrink-0 self-start"
        >
          <ul className="space-y-1">
            {SETTINGS_NAV_ITEMS.map((item) => {
              const Icon = item.icon
              const active = activeGroup === item.id
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    data-testid={`settings-nav-${item.id}`}
                    aria-current={active ? 'location' : undefined}
                    onClick={() => scrollToGroup(item.id)}
                    className={`flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-[13px] transition-colors ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-secondary hover:bg-hover hover:text-primary'
                    }`}
                  >
                    <Icon size={16} strokeWidth={1.75} className="shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </nav>

        {/* 右侧分组列表面板 */}
        <div className="min-w-0 flex-1 space-y-8">
          {/* 1. 账号与外观 */}
          <div
            id="settings-group-account"
            data-settings-group="account"
            ref={(el) => {
              groupRefs.current.account = el
            }}
            className="scroll-mt-4 space-y-2"
          >
            <GroupHeader title="账号与外观" />
            <GroupedPanel>
              {/* 账号 */}
              <PanelRow className="space-y-3">
                <h3 className="text-[14px] font-medium text-primary">账号</h3>
                {user != null ? (
                  <div className="space-y-2">
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        aria-label="更换头像"
                        title="更换头像"
                        disabled={avatarBusy}
                        onClick={() => avatarInputRef.current?.click()}
                        className="group relative h-11 w-11 shrink-0 rounded-full"
                      >
                        <UserAvatar user={user} size={44} />
                        <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/45 text-white opacity-0 transition-opacity group-hover:opacity-100">
                          {avatarBusy ? (
                            <Loader2 size={14} strokeWidth={1.75} className="animate-spin" />
                          ) : (
                            <Camera size={14} strokeWidth={1.75} />
                          )}
                        </span>
                      </button>
                      <input
                        ref={avatarInputRef}
                        type="file"
                        accept="image/*"
                        data-testid="avatar-file-input"
                        className="hidden"
                        onChange={(e) => {
                          void onAvatarFile(e.target.files?.[0])
                          e.target.value = ''
                        }}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[14px] font-medium text-primary">
                          {user.nickname || user.username}
                        </div>
                        <div className="truncate text-[12px] text-secondary">@{user.username}</div>
                      </div>
                      <Button onClick={() => void logout()} disabled={authBusy} ariaLabel="退出登录">
                        <LogOut size={14} strokeWidth={1.75} />
                        退出登录
                      </Button>
                    </div>
                    {avatarMessage != null && (
                      <p className="text-[12px] text-secondary">{avatarMessage}</p>
                    )}
                  </div>
                ) : (
                  <form
                    className="space-y-3"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void submitAuth()
                    }}
                  >
                    <div className="inline-flex gap-1 rounded-lg bg-fill p-1">
                      {(['login', 'register'] as const).map((m) => (
                        <button
                          key={m}
                          type="button"
                          aria-label={m === 'login' ? '登录' : '注册'}
                          disabled={authBusy}
                          onClick={() => {
                            if (authBusy) return
                            setMode(m)
                            setAuthError(null)
                            setAuthMessage(null)
                          }}
                          className={`rounded-md px-4 py-1 text-[13px] font-medium transition-colors disabled:opacity-40 ${
                            mode === m ? 'bg-card text-primary shadow-sm' : 'text-secondary hover:text-primary'
                          }`}
                        >
                          {m === 'login' ? '登录' : '注册'}
                        </button>
                      ))}
                    </div>
                    {mode === 'register' ? (
                      <>
                        <div className="grid grid-cols-2 gap-2">
                          {renderAuthInputs()}
                        </div>
                        <div className="flex justify-end">
                          {renderAuthSubmitButton()}
                        </div>
                      </>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {renderAuthInputs()}
                        {renderAuthSubmitButton()}
                      </div>
                    )}
                  </form>
                )}
                {authError != null && <p role="alert" className="text-[12px] text-accent">{authError}</p>}
                {authMessage != null && (
                  <p className="text-[12px] text-secondary">{authMessage}</p>
                )}
              </PanelRow>

              {/* 外观：左标签右分段控件 */}
              <PanelRow className="flex flex-wrap items-center justify-between gap-4">
                <h3 className="text-[14px] font-medium text-primary">外观</h3>
                <div
                  className="inline-flex w-[264px] gap-1 rounded-lg bg-fill p-1"
                  role="radiogroup"
                  aria-label="外观主题"
                >
                  {THEME_OPTIONS.map((option) => {
                    const active = snapshot.themeMode === option.mode
                    return (
                      <button
                        key={option.mode}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-theme-mode={option.mode}
                        onClick={() => settings.setThemeMode(option.mode)}
                        className={`flex flex-1 items-center justify-center gap-1.5 rounded-md py-1.5 text-[13px] font-medium transition-colors ${
                          active ? 'bg-card text-primary shadow-sm' : 'text-secondary hover:text-primary'
                        }`}
                      >
                        {option.mode === 'light' ? (
                          <Sun size={14} strokeWidth={1.75} />
                        ) : option.mode === 'dark' ? (
                          <Moon size={14} strokeWidth={1.75} />
                        ) : (
                          <Monitor size={14} strokeWidth={1.75} />
                        )}
                        {option.label}
                      </button>
                    )
                  })}
                </div>
              </PanelRow>
            </GroupedPanel>
          </div>

          {/* 2. 音源与下载 */}
          <div
            id="settings-group-source"
            data-settings-group="source"
            ref={(el) => {
              groupRefs.current.source = el
            }}
            className="scroll-mt-4 space-y-2"
          >
            <GroupHeader title="音源与下载" />
            <GroupedPanel>
              {/* 下载音质：左标签右分段控件 */}
              <PanelRow className="flex flex-wrap items-center justify-between gap-4">
                <h3 className="text-[14px] font-medium text-primary">下载音质</h3>
                <div
                  className="inline-flex w-[320px] gap-1 rounded-lg bg-fill p-1"
                  role="radiogroup"
                  aria-label="下载默认音质"
                >
                  {DOWNLOAD_QUALITY_OPTIONS.map((option) => {
                    const active = downloadQuality === option.value
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-testid={`download-quality-${option.value}`}
                        onClick={() => settings.setDownloadQuality(option.value)}
                        className={`flex-1 rounded-md py-1.5 text-[13px] font-medium transition-colors ${
                          active ? 'bg-card text-primary shadow-sm' : 'text-secondary hover:text-primary'
                        }`}
                      >
                        {option.label}
                      </button>
                    )
                  })}
                </div>
              </PanelRow>

              {/* 下载目录 */}
              <PanelRow className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    <h3 className="text-[14px] font-medium text-primary">下载目录</h3>
                    <span
                      data-testid="cache-usage"
                      className="text-[12px] tabular-nums text-secondary"
                    >
                      {cacheInfo != null
                        ? `${cacheInfo.fileCount} 首 · ${formatBytes(cacheInfo.totalBytes)}`
                        : '统计中…'}
                    </span>
                    <button
                      type="button"
                      aria-label="刷新下载目录统计"
                      onClick={() => void refreshCacheInfo()}
                      className="text-secondary transition-colors hover:text-primary"
                    >
                      <RefreshCw size={13} strokeWidth={1.75} />
                    </button>
                  </div>
                  {optionalRoute != null && (
                    <button
                      type="button"
                      aria-label="前往本地与下载管理"
                      data-testid="settings-open-downloads"
                      onClick={() => optionalRoute.go(DeskRoute.Downloads)}
                      className="inline-flex items-center gap-1 text-[13px] font-medium text-accent transition-opacity hover:opacity-80"
                    >
                      本地与下载
                      <ArrowRight size={14} strokeWidth={1.75} />
                    </button>
                  )}
                </div>

                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void applyCacheDirectory(cacheDirInput)
                  }}
                >
                  <TextInput
                    value={cacheDirInput}
                    onChange={setCacheDirInput}
                    placeholder={cacheInfo?.directory ?? '默认目录'}
                    ariaLabel="下载目录"
                    className="min-w-[240px] flex-1 font-mono text-[12px]"
                  />
                  <Button
                    variant="primary"
                    type="submit"
                    disabled={cacheBusy}
                    ariaLabel="保存下载目录"
                  >
                    {cacheBusy ? <Loader2 size={14} className="animate-spin" /> : null}
                    {cacheBusy ? '迁移中…' : '保存'}
                  </Button>
                </form>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    disabled={cacheBusy}
                    ariaLabel="选择下载目录"
                    dataTestId="cache-pick-directory"
                    onClick={() => void pickCacheDirectory()}
                  >
                    <FolderOpen size={14} strokeWidth={1.75} />
                    选择文件夹
                  </Button>
                  <Button
                    disabled={cacheBusy}
                    ariaLabel="打开下载目录"
                    dataTestId="cache-open-directory"
                    onClick={() => void openCacheDirectory()}
                  >
                    <ExternalLink size={14} strokeWidth={1.75} />
                    打开目录
                  </Button>
                  <Button
                    disabled={cacheBusy}
                    ariaLabel="恢复默认下载目录"
                    onClick={() => void applyCacheDirectory('')}
                  >
                    恢复默认
                  </Button>
                  <span className="ml-auto text-[12px] text-secondary">
                    更改目录时自动迁移已下载歌曲
                  </span>
                </div>

                {cacheMessage != null && (
                  <p data-testid="cache-directory-message" className="text-[12px] text-secondary">
                    {cacheMessage}
                  </p>
                )}
              </PanelRow>

              {/* ChKSz 音源 */}
              <PanelRow className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-[14px] font-medium text-primary">ChKSz 音源</h3>
                  <span className="text-[12px] tabular-nums text-secondary">
                    {chkszStatusText}
                  </span>
                </div>

                {snapshot.chkszApiKeys.length > 0 && (
                  <ul className="space-y-2">
                    {snapshot.chkszApiKeys.map((key) => {
                      const check = keyChecks[key]
                      const checking = checkingKey === key
                      return (
                        <li
                          key={key}
                          className="rounded-lg border border-subtle bg-bg-main px-3 py-2"
                        >
                          <div className="flex items-center gap-2">
                            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-primary">
                              {maskChkszKey(key)}
                            </span>
                            <Button
                              ariaLabel={`验证 Key ${maskChkszKey(key)}`}
                              disabled={checking}
                              onClick={() => checkChkszKey(key)}
                            >
                              {checking ? (
                                <Loader2 size={14} className="animate-spin" />
                              ) : (
                                <PlugZap size={14} strokeWidth={1.75} />
                              )}
                              验证
                            </Button>
                            <Button
                              variant="danger"
                              ariaLabel={`删除 Key ${maskChkszKey(key)}`}
                              onClick={() => removeChkszKey(key)}
                            >
                              <Trash2 size={14} strokeWidth={1.75} />
                              删除
                            </Button>
                          </div>
                          {check != null && (
                            <p
                              data-chksz-check={check.ok ? 'ok' : 'fail'}
                              className={`mt-2 flex items-center gap-1.5 text-[12px] ${
                                check.ok ? 'text-primary' : 'text-accent'
                              }`}
                            >
                              {check.ok ? (
                                <Check size={14} strokeWidth={1.75} />
                              ) : (
                                <AlertCircle size={14} strokeWidth={1.75} />
                              )}
                              {check.message}
                            </p>
                          )}
                        </li>
                      )
                    })}
                  </ul>
                )}

                <form
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault()
                    addChkszKey()
                  }}
                >
                  <TextInput
                    value={apiKeyInput}
                    onChange={(v) => {
                      setApiKeyInput(v)
                      setKeyNotice(null)
                    }}
                    placeholder="chksz_..."
                    ariaLabel="ChKSz API Key"
                    className="min-w-[240px] flex-1 font-mono text-[12px]"
                  />
                  <Button variant="primary" type="submit" ariaLabel="添加 ChKSz Key">
                    添加
                  </Button>
                </form>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-secondary">
                  <span>
                    每日每 Key {CHKSZ_DAILY_QUOTA_PER_KEY} 次额度，多 Key 自动轮询，失效冷却{' '}
                    {CHKSZ_KEY_COOLDOWN_MS / 1000}s
                  </span>
                  {keyNotice != null && <span className="text-accent">{keyNotice}</span>}
                </div>
              </PanelRow>
            </GroupedPanel>
          </div>

          {/* 3. 歌词与快捷键 */}
          <div
            id="settings-group-lyrics"
            data-settings-group="lyrics"
            ref={(el) => {
              groupRefs.current.lyrics = el
            }}
            className="scroll-mt-4 space-y-2"
          >
            <GroupHeader title="歌词与快捷键" />
            <GroupedPanel>
              {/* 桌面歌词 */}
              <PanelRow className="flex flex-wrap items-center justify-between gap-4">
                <h3 className="text-[14px] font-medium text-primary">桌面歌词</h3>
                <Button
                  variant={desktopLyricsOpen ? 'default' : 'primary'}
                  ariaLabel={desktopLyricsOpen ? '关闭桌面歌词窗口' : '打开桌面歌词窗口'}
                  onClick={() => {
                    void window.imusicAPI?.lyricsToggle().then(setDesktopLyricsOpen).catch(() => {})
                  }}
                >
                  {desktopLyricsOpen ? '关闭桌面歌词' : '打开桌面歌词'}
                </Button>
              </PanelRow>

              {/* 歌词样式 + 真实歌词预览 */}
              <PanelRow className="space-y-4">
                <h3 className="text-[14px] font-medium text-primary">歌词样式</h3>
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="flex items-center gap-3">
                    <span className="w-12 shrink-0 text-[13px] text-secondary">字号</span>
                    <input
                      type="range"
                      min={LYRICS_FONT_MIN}
                      max={LYRICS_FONT_MAX}
                      value={snapshot.lyricsFontSize}
                      aria-label="歌词字号"
                      onChange={(e) => settings.setLyricsFontSize(Number(e.target.value))}
                      className="h-1 flex-1 cursor-pointer accent-accent"
                    />
                    <span className="w-11 text-right text-[13px] tabular-nums text-primary">
                      {snapshot.lyricsFontSize}px
                    </span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="w-12 shrink-0 text-[13px] text-secondary">高亮色</span>
                    <div className="flex items-center gap-2.5">
                      {LYRICS_COLOR_PRESETS.map((preset) => {
                        const selected = snapshot.lyricsColorValue === preset.value
                        return (
                          <button
                            key={preset.value}
                            type="button"
                            aria-label={`歌词高亮色 ${preset.label}`}
                            title={preset.label}
                            onClick={() => settings.setLyricsColorValue(preset.value)}
                            style={{ backgroundColor: argbToCss(preset.value) }}
                            className={`h-6 w-6 rounded-full transition-shadow ${
                              selected
                                ? 'ring-2 ring-primary/35 ring-offset-2 ring-offset-card'
                                : 'hover:ring-2 hover:ring-primary/20 hover:ring-offset-1 hover:ring-offset-card'
                            }`}
                          />
                        )
                      })}
                    </div>
                  </div>
                </div>

                {/* 真实歌词排印预览 */}
                <div
                  data-testid="lyrics-preview"
                  className="rounded-lg border border-subtle bg-bg-main px-5 py-4 text-center"
                >
                  <p
                    className="truncate font-semibold leading-relaxed transition-colors"
                    style={{
                      fontSize: `${snapshot.lyricsFontSize}px`,
                      color: lyricsPreviewColor,
                    }}
                  >
                    窗外的麻雀 在电线杆上多嘴
                  </p>
                  <p className="mt-1 truncate text-[13px] text-secondary">
                    你说这一句 很有夏天的感觉
                  </p>
                </div>
              </PanelRow>

              {/* 快捷键 */}
              <PanelRow className="space-y-3">
                <h3 className="text-[14px] font-medium text-primary">快捷键</h3>
                <SettingsShortcuts />
              </PanelRow>
            </GroupedPanel>
          </div>

          {/* 4. 偏好与关于 */}
          <div
            id="settings-group-about"
            data-settings-group="about"
            ref={(el) => {
              groupRefs.current.about = el
            }}
            className="scroll-mt-4 space-y-2"
          >
            <GroupHeader title="偏好与关于" />
            <GroupedPanel>
              {/* 音乐口味 */}
              <PanelRow className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3">
                    <h3 className="text-[14px] font-medium text-primary">音乐口味</h3>
                    <span
                      data-testid="taste-summary"
                      className="text-[12px] tabular-nums text-secondary"
                    >
                      {tastePrefs.genres.length > 0
                        ? `已选 ${tastePrefs.genres.length}/${MAX_TASTE_GENRES} 个分类`
                        : '未选择'}
                    </span>
                  </div>
                  {tastePrefs.genres.length > 0 && (
                    <button
                      type="button"
                      aria-label="清除音乐口味"
                      onClick={() => taste.clear()}
                      className="inline-flex items-center gap-1 text-[12px] text-secondary transition-colors hover:text-accent"
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                      清除
                    </button>
                  )}
                </div>

                <TasteGenreChips
                  selected={tastePrefs.genres}
                  onChange={(genres) => taste.set({ genres })}
                />

                <div className="flex flex-wrap items-center gap-3">
                  <span
                    data-testid="taste-sync-status"
                    data-status={tasteSyncState.status}
                    data-pending={tasteSyncState.pending ? 'true' : 'false'}
                    className={`text-[12px] ${
                      tasteSyncState.status === 'error' ? 'text-accent' : 'text-secondary'
                    }`}
                  >
                    {tasteSyncText}
                  </span>
                  {tasteSyncState.status === 'error' && (
                    <Button
                      ariaLabel="重试同步音乐口味"
                      dataTestId="taste-sync-retry"
                      onClick={retryTasteSync}
                    >
                      <RefreshCw size={14} strokeWidth={1.75} />
                      重试
                    </Button>
                  )}
                </div>
              </PanelRow>

              {/* 关于与更新 */}
              <AboutSection />
            </GroupedPanel>
          </div>
        </div>
      </div>
    </div>
  )
}

function AboutSection() {
  const version = useAppVersion()
  const state = useUpdateState()

  const { label, disabled, hint } = (() => {
    switch (state.kind) {
      case 'checking':
        return { label: '检查中…', disabled: true, hint: null }
      case 'available':
        return {
          label: `更新 v${state.manifest.version}`,
          disabled: false,
          hint: `发现新版本 v${state.manifest.version}`,
        }
      case 'downloading': {
        if (state.phase === 'preparing') {
          return { label: '准备下载…', disabled: true, hint: null }
        }
        if (state.phase === 'verifying') {
          return { label: '校验中…', disabled: true, hint: null }
        }
        const ratio = clampProgressRatio(state.received, state.total)
        const percent = ratio != null ? `${Math.round(ratio * 100)}%` : '…'
        return { label: `下载中 ${percent}`, disabled: true, hint: null }
      }
      case 'downloaded':
        return {
          label: '安装并重启',
          disabled: false,
          hint: `v${state.manifest.version} 已就绪`,
        }
      case 'upToDate':
        return { label: '已是最新', disabled: false, hint: null }
      case 'error':
        return { label: '重试', disabled: false, hint: state.message }
      default:
        return { label: '检查更新', disabled: false, hint: null }
    }
  })()

  return (
    <PanelRow className="flex flex-wrap items-center justify-between gap-4">
      <div className="space-y-0.5">
        <div className="flex items-baseline gap-2.5">
          <h3 className="text-[14px] font-medium text-primary">关于 IMusic</h3>
          <span
            data-app-version={version ?? ''}
            className="text-[13px] tabular-nums text-secondary"
          >
            v{version ?? '…'}
          </span>
        </div>
        {hint != null && (
          <p
            className={`text-[12px] ${
              state.kind === 'error' ? 'text-accent' : 'text-secondary'
            }`}
          >
            {hint}
          </p>
        )}
      </div>
      <button
        type="button"
        data-update-action="check"
        disabled={disabled}
        onClick={() => {
          if (state.kind === 'downloaded') {
            void installAndQuit()
            return
          }
          if (state.kind === 'available' && state.dismissed === true) {
            reopenUpdateDialog()
            return
          }
          void checkForUpdate(true)
        }}
        className={`inline-flex h-9 items-center gap-1.5 rounded-lg border border-subtle bg-bg-main px-3.5 text-[13px] font-medium transition-colors ${
          disabled ? 'cursor-default text-secondary' : 'text-primary hover:bg-hover'
        }`}
      >
        <RefreshCw
          size={14}
          strokeWidth={1.75}
          className={state.kind === 'checking' ? 'animate-spin' : ''}
        />
        {label}
      </button>
    </PanelRow>
  )
}
