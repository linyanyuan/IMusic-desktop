/**
 * 设置页 —— 左侧分组粘性导航 + 右侧卡片区（账号与外观 / 音源与音质 / 下载与缓存 / 歌词与快捷键 / 口味与关于）。
 * 所有改动立即写 localStorage（与 Dart 侧 key 一致）并即时生效。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ComponentType, ReactNode } from 'react'
import {
  AlertCircle,
  Camera,
  Check,
  Disc3,
  FolderOpen,
  HardDrive,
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

type SettingsGroupId = 'account' | 'source' | 'storage' | 'lyrics' | 'about'

interface SettingsNavItem {
  id: SettingsGroupId
  label: string
  description: string
  icon: ComponentType<{ size?: number; strokeWidth?: number; className?: string }>
}

/** 左侧分组目录定义：顺序与右侧区块一一对应 */
const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: 'account', label: '账号与外观', description: '账号同步与浅/深色主题', icon: UserCircle2 },
  { id: 'source', label: '音源与音质', description: 'ChKSz Key 池与下载音质', icon: Disc3 },
  { id: 'storage', label: '下载与缓存', description: '保存目录与自动清理策略', icon: HardDrive },
  { id: 'lyrics', label: '歌词与快捷键', description: '桌面歌词、外观预览与热键', icon: Type },
  { id: 'about', label: '口味与关于', description: '个性推荐偏好与版本更新', icon: Sparkles },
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
  hint: string
}> = [
  { value: 'lossless', label: '无损 FLAC', hint: '优先无损音质' },
  { value: 'high', label: '极高 320k', hint: '高码率均衡' },
  { value: 'standard', label: '标准 128k', hint: '更省存储空间' },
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

function GroupHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2 px-1">
      <h2 className="text-[13px] font-semibold text-primary">{title}</h2>
      <span className="text-[11.5px] text-secondary">{subtitle}</span>
    </div>
  )
}

function Section({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section className="rounded-2xl border border-subtle bg-card/70 p-5 backdrop-blur-xl">
      <h3 className="text-[15px] font-semibold text-primary">{title}</h3>
      {description != null && (
        <p className="mt-1 text-[12px] leading-5 text-secondary">{description}</p>
      )}
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  )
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
      className={`rounded-lg border border-subtle bg-card/80 px-3 py-2 text-[13px] text-primary outline-none transition-colors placeholder:text-secondary focus:border-accent/60 ${className}`}
    />
  )
}

function Button({
  children,
  onClick,
  variant = 'default',
  disabled,
  ariaLabel,
  dataTestId,
}: {
  children: ReactNode
  onClick: () => void
  variant?: 'default' | 'primary' | 'danger'
  disabled?: boolean
  ariaLabel?: string
  dataTestId?: string
}) {
  const tone =
    variant === 'primary'
      ? 'bg-accent text-white hover:bg-accent-hover'
      : variant === 'danger'
        ? 'border border-accent/40 text-accent hover:bg-accent/8'
        : 'border border-subtle text-primary hover:bg-hover'
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      data-testid={dataTestId}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3.5 py-2 text-[12.5px] font-medium transition-colors disabled:opacity-40 ${tone}`}
    >
      {children}
    </button>
  )
}

function accountErrorMessage(error: unknown, mode: 'login' | 'register'): string {
  if (error instanceof ApiError) {
    if (error.code === 'ACCOUNT_DISABLED') return '账号已被禁用，请联系管理员解封'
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
    storage: null,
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
    if (username.trim() === '' || password === '') {
      setAuthError('请填写账号与密码')
      return
    }
    if (mode === 'register' && nickname.trim().length > 18) {
      setAuthError('昵称不能超过 18 个字符')
      return
    }
    setAuthBusy(true)
    setAuthError(null)
    setAuthMessage(null)
    try {
      if (mode === 'login') {
        await auth.login(username.trim(), password)
      } else {
        await auth.register(username.trim(), password, nickname.trim() || undefined)
      }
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
  }, [auth, library, mode, nickname, password, username])

  const logout = useCallback(async () => {
    setAuthBusy(true)
    setAuthError(null)
    setAuthMessage(null)
    try {
      await auth.logout()
      setAuthMessage('已退出登录')
    } catch {
      setAuthError('退出登录失败，请重试')
    } finally {
      setAuthBusy(false)
    }
  }, [auth])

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

  // ---- 缓存与下载目录 ----
  const [cacheDirInput, setCacheDirInput] = useState(snapshot.cacheDirectory)
  const [cacheInfo, setCacheInfo] = useState<{ fileCount: number; totalBytes: number; directory: string } | null>(null)
  const [cacheMessage, setCacheMessage] = useState<string | null>(null)
  const [cacheBusy, setCacheBusy] = useState(false)

  const refreshCacheInfo = useCallback(async () => {
    try {
      const info = await window.imusicAPI?.cacheStats()
      if (info != null) setCacheInfo(info)
    } catch (e) {
      setCacheMessage(`读取缓存信息失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [])

  useEffect(() => {
    void refreshCacheInfo()
  }, [refreshCacheInfo])

  const applyCacheDirectory = useCallback(
    async (value: string) => {
      settings.setCacheDirectory(value)
      setCacheDirInput(value)
      try {
        const effective = await window.imusicAPI?.cacheSetDirectory(
          value.trim() === '' ? null : value.trim(),
        )
        setCacheMessage(effective != null ? `缓存目录已切换到 ${effective}` : '缓存目录已切换')
        await refreshCacheInfo()
      } catch (e) {
        setCacheMessage(`切换缓存目录失败：${e instanceof Error ? e.message : String(e)}`)
      }
    },
    [refreshCacheInfo, settings],
  )

  const pickCacheDirectory = useCallback(async () => {
    try {
      const picked = await window.imusicAPI?.cachePickDirectory?.()
      if (picked != null && picked.trim() !== '') {
        await applyCacheDirectory(picked)
      }
    } catch (e) {
      setCacheMessage(`选择文件夹失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [applyCacheDirectory])

  const openCacheDirectory = useCallback(async () => {
    try {
      const ok = await window.imusicAPI?.cacheOpenDirectory?.()
      if (ok === false) {
        setCacheMessage('无法打开当前缓存目录')
      }
    } catch (e) {
      setCacheMessage(`打开目录失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [])

  const clearCache = useCallback(async () => {
    setCacheBusy(true)
    try {
      const result = await window.imusicAPI?.cacheClear()
      setCacheMessage(
        result != null
          ? `已清理 ${result.removed} 个文件，释放 ${formatBytes(result.freedBytes)}`
          : '已清理缓存',
      )
      await refreshCacheInfo()
    } catch (e) {
      setCacheMessage(`清理缓存失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCacheBusy(false)
    }
  }, [refreshCacheInfo])

  const user = auth.user
  const downloadQuality: DownloadQuality = snapshot.downloadQuality ?? 'lossless'

  // ChKSz 状态文案：池为空时 runtime 会回落到构建期内置 key（有则可用），
  // 所以只有「池空且无内置 key」才是真的关闭该音源。平铺 if/else 不用嵌套三元。
  let chkszStatusText: string
  if (snapshot.chkszApiKeys.length > 0) {
    chkszStatusText = `已配置 ${snapshot.chkszApiKeys.length} 个 Key（轮询使用，失效自动切换）`
  } else if (BUILD_TIME_CHKSZ_API_KEY.trim() !== '') {
    chkszStatusText = '池为空，当前使用构建期内置 Key'
  } else {
    chkszStatusText = '未配置（网易云音源已关闭）'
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

  return (
    <div ref={containerRef} className="mx-auto w-full max-w-[940px] space-y-5 px-2 py-2">
      <header className="space-y-1 px-1">
        <h1 className="text-[22px] font-semibold tracking-tight text-primary">设置</h1>
        <p className="text-[12.5px] text-secondary">
          配置账号、音源音质、下载缓存与歌词外观，所有改动即时生效。
        </p>
      </header>

      <div className="flex items-start gap-6">
        {/* 左侧分组粘性导航 */}
        <nav
          aria-label="设置分组导航"
          className="sticky top-0 w-[176px] shrink-0 self-start rounded-2xl border border-subtle bg-card/70 p-2 backdrop-blur-xl"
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
                    className={`flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] transition-colors ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-secondary hover:bg-hover hover:text-primary'
                    }`}
                  >
                    <Icon size={15} strokeWidth={1.85} className="shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </nav>

        {/* 右侧分组卡片区（全部渲染 + 平滑滚动锚点，完整兼容所有单测与桌面端快速浏览） */}
        <div className="min-w-0 flex-1 space-y-7">
          {/* 1. 账号与外观 */}
          <div
            id="settings-group-account"
            data-settings-group="account"
            ref={(el) => {
              groupRefs.current.account = el
            }}
            className="scroll-mt-4 space-y-4"
          >
            <GroupHeader title="账号与外观" subtitle="云端歌单同步与界面主题" />

            {/* 账号 */}
            <Section title="账号" description="登录后可在多端同步歌单与收藏（后端与移动端共用）。">
              {user != null ? (
                <div className="space-y-2">
                  <div className="flex items-center gap-3">
                    {/* 头像：点击更换（hover 浮出相机遮罩） */}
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
                          <Loader2 size={14} strokeWidth={2} className="animate-spin" />
                        ) : (
                          <Camera size={14} strokeWidth={2} />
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
                        e.target.value = '' // 允许重选同一文件
                      }}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-primary">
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
                <>
                  <div className="flex gap-1 rounded-lg bg-hover p-1">
                    {(['login', 'register'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        aria-label={m === 'login' ? '登录' : '注册'}
                        onClick={() => {
                          setMode(m)
                          setAuthError(null)
                          setAuthMessage(null)
                        }}
                        className={`flex-1 rounded-md py-1.5 text-[12.5px] font-medium transition-colors ${
                          mode === m ? 'bg-card text-primary shadow-sm' : 'text-secondary'
                        }`}
                      >
                        {m === 'login' ? '登录' : '注册'}
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <TextInput
                      value={username}
                      onChange={setUsername}
                      placeholder="账号"
                      ariaLabel="账号"
                      className="min-w-[180px] flex-1"
                    />
                    <TextInput
                      value={password}
                      onChange={setPassword}
                      type="password"
                      placeholder="密码"
                      ariaLabel="密码"
                      className="min-w-[180px] flex-1"
                    />
                    {mode === 'register' && (
                      <TextInput
                        value={nickname}
                        onChange={setNickname}
                        placeholder="昵称（可选）"
                        ariaLabel="昵称"
                        className="min-w-[180px] flex-1"
                      />
                    )}
                  </div>
                  <div className="flex items-center gap-3">
                    <Button
                      variant="primary"
                      onClick={() => void submitAuth()}
                      disabled={authBusy}
                      ariaLabel="提交账号表单"
                    >
                      {authBusy ? '处理中…' : mode === 'login' ? '登录' : '注册并登录'}
                    </Button>
                    {authMessage != null && (
                      <span className="text-[12px] text-secondary">{authMessage}</span>
                    )}
                  </div>
                </>
              )}
              {authError != null && <p role="alert" className="text-[12px] text-accent">{authError}</p>}
              {user != null && authMessage != null && (
                <p className="text-[12px] text-secondary">{authMessage}</p>
              )}
            </Section>

            {/* 外观 —— 主题切换（浅色 / 深色 / 跟随系统），改动立即生效并持久保存 */}
            <Section
              title="外观"
              description="切换浅色 / 深色主题，或跟随系统设置；改动立即生效，重启后保持。"
            >
              <div
                className="flex gap-1 rounded-lg bg-hover p-1"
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
                      className={`flex flex-1 items-center justify-center gap-1.5 rounded-md py-1.5 text-[12.5px] font-medium transition-colors ${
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
            </Section>
          </div>

          {/* 2. 音源与音质 */}
          <div
            id="settings-group-source"
            data-settings-group="source"
            ref={(el) => {
              groupRefs.current.source = el
            }}
            className="scroll-mt-4 space-y-4"
          >
            <GroupHeader title="音源与音质" subtitle="多 Key 池分摊额度与默认下载档位" />

            {/* ChKSz Key 池 */}
            <Section
              title="ChKSz 音源"
              description={`用于网易云高音质与播放直链解析。每个 Key 每日 ${CHKSZ_DAILY_QUOTA_PER_KEY} 次额度，常规搜索优先免额度快源；可添加多条 Key 轮询分摊，单条失效后冷却 ${
                CHKSZ_KEY_COOLDOWN_MS / 1000
              } 秒自动切换。池为空时若有构建期内置 Key 则自动兜底，增删立即生效。`}
            >
              <div className="rounded-xl border border-subtle bg-fill/70 px-3.5 py-2.5 text-[12px] leading-5 text-secondary">
                配额说明：每个 Key 每日 <span className="font-medium text-primary">{CHKSZ_DAILY_QUOTA_PER_KEY}</span>{' '}
                次额度，常规搜索优先免额度快源，多 Key 自动轮询分摊。
              </div>

              {snapshot.chkszApiKeys.length === 0 ? (
                <p className="text-[12px] text-secondary">还没有 Key，在下方输入框添加。</p>
              ) : (
                <ul className="space-y-1.5">
                  {snapshot.chkszApiKeys.map((key) => {
                    const check = keyChecks[key]
                    const checking = checkingKey === key
                    return (
                      <li key={key} className="rounded-lg border border-subtle bg-fill/60 px-3 py-2">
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
                            className={`mt-1 flex items-center gap-1.5 text-[12px] ${
                              check.ok ? 'text-primary' : 'text-accent'
                            }`}
                          >
                            {check.ok ? (
                              <Check size={13} strokeWidth={2} />
                            ) : (
                              <AlertCircle size={13} strokeWidth={2} />
                            )}
                            {check.message}
                          </p>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <TextInput
                  value={apiKeyInput}
                  onChange={(v) => {
                    setApiKeyInput(v)
                    setKeyNotice(null)
                  }}
                  placeholder="chksz_..."
                  ariaLabel="ChKSz API Key"
                  className="min-w-[260px] flex-1 font-mono"
                />
                <Button variant="primary" ariaLabel="添加 ChKSz Key" onClick={addChkszKey}>
                  添加
                </Button>
              </div>
              <p className="text-[11.5px] text-secondary">
                当前状态：
                {chkszStatusText}
                {keyNotice != null && <span className="ml-1 text-accent">{keyNotice}</span>}
              </p>
            </Section>

            {/* 下载默认音质 */}
            <Section
              title="下载默认音质"
              description="离线下载与本地缓存优先按所选音质获取，目标音源不支持时自动逐级降级。"
            >
              <div
                className="flex gap-1 rounded-lg bg-hover p-1"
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
                      className={`flex flex-1 flex-col items-center justify-center rounded-md px-2 py-2 text-center transition-colors ${
                        active ? 'bg-card text-primary shadow-sm' : 'text-secondary hover:text-primary'
                      }`}
                    >
                      <span className="text-[12.5px] font-medium">{option.label}</span>
                      <span className="mt-0.5 text-[11px] text-secondary">{option.hint}</span>
                    </button>
                  )
                })}
              </div>
            </Section>
          </div>

          {/* 3. 下载与缓存 */}
          <div
            id="settings-group-storage"
            data-settings-group="storage"
            ref={(el) => {
              groupRefs.current.storage = el
            }}
            className="scroll-mt-4 space-y-4"
          >
            <GroupHeader title="下载与缓存" subtitle="离线文件存放位置与自动清理" />

            <Section
              title="下载与播放缓存"
              description="离线下载与 B 站音源缓存均保存在此处；可直接通过系统文件夹选择切换目录。"
            >
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <TextInput
                    value={cacheDirInput}
                    onChange={setCacheDirInput}
                    placeholder={cacheInfo?.directory ?? '默认目录'}
                    ariaLabel="缓存目录"
                    className="min-w-[240px] flex-1 font-mono text-[12px]"
                  />
                  <Button
                    variant="primary"
                    ariaLabel="保存缓存目录"
                    onClick={() => void applyCacheDirectory(cacheDirInput)}
                  >
                    保存
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    ariaLabel="选择缓存目录"
                    dataTestId="cache-pick-directory"
                    onClick={() => void pickCacheDirectory()}
                  >
                    <FolderOpen size={14} strokeWidth={1.75} />
                    选择文件夹…
                  </Button>
                  <Button
                    ariaLabel="打开缓存目录"
                    dataTestId="cache-open-directory"
                    onClick={() => void openCacheDirectory()}
                  >
                    <ExternalLink size={14} strokeWidth={1.75} />
                    打开目录
                  </Button>
                  <Button ariaLabel="恢复默认缓存目录" onClick={() => void applyCacheDirectory('')}>
                    恢复默认
                  </Button>
                </div>
              </div>

              <div className="flex items-center gap-2 text-[12.5px] text-primary">
                <span className="text-secondary">当前占用：</span>
                <span data-testid="cache-usage">
                  {cacheInfo != null
                    ? `${cacheInfo.fileCount} 个文件 · ${formatBytes(cacheInfo.totalBytes)}`
                    : '统计中…'}
                </span>
                <button
                  type="button"
                  aria-label="刷新缓存统计"
                  onClick={() => void refreshCacheInfo()}
                  className="text-secondary transition-colors hover:text-primary"
                >
                  <RefreshCw size={13} strokeWidth={1.75} />
                </button>
              </div>
              {cacheInfo != null && (
                <p className="break-all font-mono text-[11px] text-secondary">
                  {cacheInfo.directory}
                </p>
              )}

              <div className="space-y-3 border-t border-subtle pt-3">
                <label className="flex items-center gap-2 text-[12.5px] text-primary">
                  <input
                    type="checkbox"
                    aria-label="自动清理过期缓存"
                    checked={snapshot.cacheAutoCleanupEnabled}
                    onChange={(e) => settings.setCacheAutoCleanupEnabled(e.target.checked)}
                    className="h-4 w-4 accent-accent"
                  />
                  自动清理过期缓存
                </label>
                <div className="flex items-center gap-2 text-[12.5px] text-primary">
                  <span className="text-secondary">保留天数</span>
                  <TextInput
                    type="number"
                    value={String(snapshot.cacheRetentionDays)}
                    onChange={(v) => settings.setCacheRetentionDays(Number(v) || 1)}
                    ariaLabel="缓存保留天数"
                    className="w-[80px]"
                  />
                  <span className="text-[11.5px] text-secondary">1–90 天</span>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="danger"
                    onClick={() => void clearCache()}
                    disabled={cacheBusy}
                    ariaLabel="清理缓存"
                  >
                    <Trash2 size={14} strokeWidth={1.75} />
                    清理缓存
                  </Button>
                  {cacheMessage != null && (
                    <span className="text-[12px] text-secondary">{cacheMessage}</span>
                  )}
                </div>
              </div>
            </Section>
          </div>

          {/* 4. 歌词与快捷键 */}
          <div
            id="settings-group-lyrics"
            data-settings-group="lyrics"
            ref={(el) => {
              groupRefs.current.lyrics = el
            }}
            className="scroll-mt-4 space-y-4"
          >
            <GroupHeader title="歌词与快捷键" subtitle="桌面歌词窗口、排版预览与全局热键" />

            {/* 桌面歌词窗口 */}
            <Section
              title="桌面歌词"
              description="独立透明置顶歌词条，可拖到屏幕任意位置；全局热键 Ctrl+Alt+D 也可开关。"
            >
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  variant="primary"
                  ariaLabel={desktopLyricsOpen ? '关闭桌面歌词窗口' : '打开桌面歌词窗口'}
                  onClick={() => {
                    void window.imusicAPI?.lyricsToggle().then(setDesktopLyricsOpen).catch(() => {})
                  }}
                >
                  {desktopLyricsOpen ? '关闭桌面歌词窗口' : '打开桌面歌词窗口'}
                </Button>
                <span className="text-[12px] text-secondary">
                  当前：{desktopLyricsOpen ? '已打开' : '未打开'} · 播控栏右侧也可一键开关
                </span>
              </div>
            </Section>

            {/* 歌词样式与实时预览 */}
            <Section title="歌词" description="歌词抽屉与桌面歌词的字号与高亮颜色，改动即时生效。">
              <div className="flex items-center gap-4">
                <span className="w-[60px] shrink-0 text-[12.5px] text-secondary">字号</span>
                <input
                  type="range"
                  min={LYRICS_FONT_MIN}
                  max={LYRICS_FONT_MAX}
                  value={snapshot.lyricsFontSize}
                  aria-label="歌词字号"
                  onChange={(e) => settings.setLyricsFontSize(Number(e.target.value))}
                  className="h-1 flex-1 cursor-pointer accent-accent"
                />
                <span className="w-[46px] text-right text-[12.5px] tabular-nums text-primary">
                  {snapshot.lyricsFontSize}px
                </span>
              </div>
              <div className="flex items-center gap-3">
                <span className="w-[60px] shrink-0 text-[12.5px] text-secondary">高亮色</span>
                <div className="flex items-center gap-2">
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
                            ? 'ring-2 ring-primary/30 ring-offset-2 ring-offset-card'
                            : 'hover:ring-2 hover:ring-primary/20 hover:ring-offset-1 hover:ring-offset-card'
                        }`}
                      />
                    )
                  })}
                </div>
              </div>

              {/* 实时预览条 */}
              <div
                data-testid="lyrics-preview"
                className="rounded-xl border border-subtle bg-fill/70 px-4 py-3.5 text-center"
              >
                <p
                  className="truncate font-semibold leading-snug transition-colors"
                  style={{
                    fontSize: `${snapshot.lyricsFontSize}px`,
                    color: lyricsPreviewColor,
                  }}
                >
                  此刻旋律正合心意 · 歌词实时预览
                </p>
                <p className="mt-1 truncate text-[12px] text-secondary">
                  下一句歌词将以辅助色柔和呈现（当前 {snapshot.lyricsFontSize}px）
                </p>
              </div>
            </Section>

            {/* 快捷键 */}
            <Section
              title="快捷键"
              description="应用内快捷键（空格 / F）窗口聚焦时生效；全局热键由主进程注册，窗口未聚焦时也能控制播放。"
            >
              <SettingsShortcuts />
            </Section>
          </div>

          {/* 5. 口味与关于 */}
          <div
            id="settings-group-about"
            data-settings-group="about"
            ref={(el) => {
              groupRefs.current.about = el
            }}
            className="scroll-mt-4 space-y-4"
          >
            <GroupHeader title="口味与关于" subtitle="个性化推荐与客户端版本更新" />

            {/* 音乐口味 */}
            <Section
              title="音乐口味"
              description="首页「推荐歌曲」会按这里选择的分类做个性化推荐（网易云分类热门）；清除后回到默认推荐。"
            >
              <TasteGenreChips
                selected={tastePrefs.genres}
                onChange={(genres) => taste.set({ genres })}
              />
              <div className="flex flex-wrap items-center gap-3">
                <span data-testid="taste-summary" className="text-[12px] text-secondary">
                  {tastePrefs.genres.length > 0
                    ? `已选 ${tastePrefs.genres.length}/${MAX_TASTE_GENRES} 个分类 · 改动即时生效`
                    : '未选择分类（使用默认推荐）'}
                </span>
                {tastePrefs.genres.length > 0 && (
                  <Button ariaLabel="清除音乐口味" onClick={() => taste.clear()}>
                    <Trash2 size={14} strokeWidth={1.75} />
                    清除
                  </Button>
                )}
              </div>
              {/* 账号同步状态：本地优先，失败只影响同步、不影响已保存的选择 */}
              <div className="flex flex-wrap items-center gap-3 border-t border-subtle pt-3">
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
            </Section>

            {/* 关于 —— 对应 Flutter desktop_settings_screen.dart 的「关于」段 */}
            <AboutSection />
          </div>
        </div>
      </div>
    </div>
  )
}

function AboutSection() {
  const version = useAppVersion()
  const state = useUpdateState()

  // 按钮文案跟随更新状态机，与 Dart 端 switch 出来的一致
  const { label, disabled, hint } = (() => {
    switch (state.kind) {
      case 'checking':
        return { label: '检查中…', disabled: true, hint: '正在获取最新版本信息…' }
      case 'available':
        return {
          label: `有新版本 v${state.manifest.version}`,
          disabled: false,
          hint: `发现新版本 v${state.manifest.version}，点击立即更新`,
        }
      case 'downloading': {
        if (state.phase === 'preparing') {
          return {
            label: '准备下载…',
            disabled: true,
            hint: `正在准备下载 v${state.manifest.version}…`,
          }
        }
        if (state.phase === 'verifying') {
          return {
            label: '校验中…',
            disabled: true,
            hint: `正在校验 v${state.manifest.version} 安装包完整性…`,
          }
        }
        const ratio = clampProgressRatio(state.received, state.total)
        const percent = ratio != null ? `${Math.round(ratio * 100)}%` : '…'
        return {
          label: `下载中 ${percent}`,
          disabled: true,
          hint: `正在下载 v${state.manifest.version}（${percent}）`,
        }
      }
      case 'downloaded':
        return {
          label: '去安装',
          disabled: false,
          hint: `v${state.manifest.version} 已下载并校验通过，随时可以安装`,
        }
      case 'upToDate':
        return { label: '已是最新', disabled: false, hint: '当前已是最新版本' }
      case 'error':
        return { label: '检查失败，重试', disabled: false, hint: state.message }
      default:
        return { label: '检查更新', disabled: false, hint: null }
    }
  })()

  return (
    <Section title="关于" description="检查新版本；下载会校验 sha256，安装时软件会退出并自动重启。">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-baseline gap-2">
            <span className="text-[12.5px] text-secondary">当前版本</span>
            <span
              data-app-version={version ?? ''}
              className="text-[13px] tabular-nums text-primary"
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
          className={`flex items-center gap-1.5 rounded-lg border border-subtle bg-card px-3 py-1.5 text-[12.5px] transition-colors ${
            disabled ? 'cursor-default text-secondary' : 'text-primary hover:bg-hover'
          }`}
        >
          <RefreshCw
            size={13}
            strokeWidth={1.75}
            className={state.kind === 'checking' ? 'animate-spin' : ''}
          />
          {label}
        </button>
      </div>
    </Section>
  )
}
