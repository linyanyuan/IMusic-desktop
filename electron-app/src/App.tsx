/**
 * 应用壳 —— 无边框全屏三区布局（标题栏 / 侧边栏+主内容 / 播控栏）
 * 对应 Flutter DesktopAppShell 的单 Shell + in-shell 路由。
 */

import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Clock3, LogOut, ShieldAlert } from 'lucide-react'
import { TitleBar } from './components/TitleBar'
import { Sidebar } from './components/Sidebar'
import { PlayerBar } from './components/PlayerBar'
import { PlayerProvider, usePlayer } from './contexts/PlayerContext'
import { DeskRoute, RouteProvider, useRoute } from './state/route'
import { HomeView } from './views/HomeView'
import { DiscoverView } from './views/DiscoverView'
import { SettingsView } from './views/SettingsView'
import { SearchView } from './views/SearchView'
import { FavoritesView } from './views/FavoritesView'
import { FollowedArtistsView } from './views/FollowedArtistsView'
import { HistoryView } from './views/HistoryView'
import { PlaylistDetailView } from './views/PlaylistDetailView'
import { CategoryView } from './views/CategoryView'
import { ArtistView } from './views/ArtistView'
import { DownloadsView } from './views/DownloadsView'
import { PlaylistsView } from './views/PlaylistsView'
import { FocusView } from './views/FocusView'
import { ProfileView } from './views/ProfileView'
import { useAuth, useLibrary, useSettings } from './state/hooks'
import { getServices } from './services/runtime'
import { CLIENT_LAUNCH_DAILY_CHECK_INTERVAL_MS } from './services/clientLaunchTelemetry'
import { songCover, toSong } from './state/songUtils'
import { useShortcuts } from './state/shortcuts'
import { UpdateDialog } from './components/UpdateDialog'
import { TasteOnboardingModal } from './components/TasteOnboardingModal'
import { ImportPlaylistModal } from './components/ImportPlaylistModal'
import { NoticeToast } from './components/NoticeToast'
import { DesktopLyricsBridge } from './components/DesktopLyricsBridge'
import { MediaSessionBridge } from './components/MediaSessionBridge'
import { CasualListenBridge } from './components/CasualListenBridge'
import { NavHistoryBridge } from './components/NavHistoryControls'
import { markAuthBootstrapDone } from './state/tasteOnboarding'
import { refreshCompletedDownloads } from './state/downloadManager'
import {
  BACKGROUND_UPDATE_CHECK_INTERVAL_MS,
  checkForUpdate,
  loadAppVersion,
} from './state/update'

function MainContent() {
  const route = useRoute()
  // 专注模式是自管滚动的全幅沉浸页，不吃外层内边距
  if (route.route === DeskRoute.Focus) {
    return (
      <main className="flex-1 overflow-hidden">
        <FocusView />
      </main>
    )
  }
  return (
    <main className="flex-1 overflow-y-auto px-8 pb-28 pt-6">
      {/* 前进/后退按钮在标题栏（对齐 Flutter 版位置），不在内容区 */}
      {/* 视图切换淡入淡出（M5 动效项）。只动 opacity：一旦带 transform，
          就会给内部 `position: fixed` 的元素（行内右键菜单遮罩等）造出
          包含块，反而让遮罩错位。 */}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={
            route.route +
            (route.playlistId ?? '') +
            (route.categoryKey ?? '') +
            (route.artistId ?? '')
          }
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: 'easeOut' }}
        >
          {route.route === DeskRoute.Home && <HomeView />}
          {route.route === DeskRoute.Discover && <DiscoverView />}
          {route.route === DeskRoute.Search && <SearchView />}
          {route.route === DeskRoute.Downloads && <DownloadsView />}
          {route.route === DeskRoute.Playlists && <PlaylistsView />}
          {route.route === DeskRoute.Favorites && <FavoritesView />}
          {route.route === DeskRoute.FollowedArtists && <FollowedArtistsView />}
          {route.route === DeskRoute.History && <HistoryView />}
          {route.route === DeskRoute.PlaylistDetail && <PlaylistDetailView />}
          {route.route === DeskRoute.Category && <CategoryView />}
          {route.route === DeskRoute.Artist && <ArtistView />}
          {route.route === DeskRoute.Profile && <ProfileView />}
          {route.route === DeskRoute.Settings && <SettingsView />}
        </motion.div>
      </AnimatePresence>
    </main>
  )
}

/** 每次切歌自动推入历史；同曲封面/playbackId 异步补全时原地同步，不重复刷屏 */
function PlaybackHistoryBridge() {
  const player = usePlayer()
  const library = useLibrary()
  const lastRecordedKeyRef = useRef<string | null>(null)
  const current = player.currentSong
  const songId = current?.['id']?.toString().trim() ?? ''
  const rawSource = current?.['source']?.toString().trim() ?? ''
  const songKey = songId !== '' ? `${songId}@${rawSource.toLowerCase()}` : null
  const coverUrl = current?.['coverUrl']?.toString().trim() ?? ''
  const playbackId = current?.['playbackId']?.toString().trim() ?? ''

  useEffect(() => {
    if (current == null || songKey == null) return
    if (lastRecordedKeyRef.current !== songKey) {
      lastRecordedKeyRef.current = songKey
      void library.addToHistory(toSong(current))
      return
    }
    if (coverUrl !== '' || playbackId !== '') {
      void library.updateStoredSong({
        id: songId,
        ...(rawSource !== '' ? { source: rawSource } : {}),
        ...(coverUrl !== '' ? { coverUrl } : {}),
        ...(playbackId !== '' ? { playbackId } : {}),
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [songKey, coverUrl, playbackId])

  return null
}

const sessionNotices = {
  revoked: {
    title: '账号已下线',
    message: '管理员已将此设备下线，播放已停止。请重新登录。',
    icon: LogOut,
  },
  disabled: {
    title: '账号已禁用',
    message: '管理员已禁用此账号，播放已停止。如需解封，请联系管理员。',
    icon: ShieldAlert,
  },
  expired: {
    title: '登录已失效',
    message: '播放已停止，请重新登录。如果账号已被禁用，请联系管理员。',
    icon: Clock3,
  },
}

/** 启动时恢复登录态并拉取音乐库 */
function Bootstrap({ onLogin }: { onLogin: () => void }) {
  const auth = useAuth()
  const library = useLibrary()
  const settings = useSettings()
  const sessionDialog = useRef<HTMLDialogElement>(null)
  const [reason, setReason] = useState(() => auth.getSnapshot().invalidated)

  useEffect(() => {
    const dialog = sessionDialog.current
    if (reason && dialog && !dialog.open) dialog.showModal()
  }, [reason])

  useEffect(() => {
    const onSessionChange = () => {
      setReason(auth.getSnapshot().invalidated)
      // 启动恢复登录（sessionVersion 为 0）立即拉库；手动登录首拉仍由 SettingsView 负责。
      // loadLibrary 自身按会话/generation 去重，isReady 阻止重复拉取。
      if (auth.isLoggedIn && auth.sessionVersion === 0 && !library.isReady) {
        void library.loadLibrary().catch((e) => console.warn('[Bootstrap] 音乐库加载失败', e))
      }
    }
    onSessionChange()
    return auth.subscribe(onSessionChange)
  }, [auth, library])

  useEffect(() => {
    // 更新检查与账号恢复并行，避免慢后端阻塞新版本弹窗
    void (async () => {
      const version = await loadAppVersion()
      if (version != null && version.trim() !== '') {
        getServices().listeningTelemetry.setAppVersion(version)
      }
      await checkForUpdate(false)
    })()

    void (async () => {
      // 把设置里选定的缓存目录同步给主进程（缓存读写都在主进程）
      const snapshot = settings.getSnapshot()
      try {
        const dir = snapshot.cacheDirectory
        await window.imusicAPI?.cacheSetDirectory(dir.trim() === '' ? null : dir.trim())
        if (snapshot.cacheAutoCleanupEnabled) {
          await window.imusicAPI?.cacheClearExpired(
            Math.max(1, snapshot.cacheRetentionDays) * 24 * 60 * 60 * 1000,
          )
        }
      } catch (e) {
        console.warn('[Bootstrap] 缓存目录下发失败', e)
      }
      // 启动即预热已完成下载列表，保证任意搜索页/歌单页右键菜单立刻识别跨音源已下载曲目
      void refreshCompletedDownloads()
      try {
        await auth.restoreStoredAuth()
      } catch {
        /* 离线启动容忍 */
      } finally {
        markAuthBootstrapDone()
        void getServices().clientLaunchTelemetry.reportColdStart()
      }
    })()

    const updateTimer = window.setInterval(() => {
      void checkForUpdate(false)
    }, BACKGROUND_UPDATE_CHECK_INTERVAL_MS)

    const tracker = getServices().listeningTelemetry
    const launchTelemetry = getServices().clientLaunchTelemetry
    // /me 和曲库请求各自合并并发调用。初次同步失败后，联网、聚焦和轮询均可补拉。
    const checkSession = () => {
      const session = auth.sessionVersion
      void auth.restoreStoredAuth().then((valid) => {
        if (valid && auth.isLoggedIn && auth.sessionVersion === session && !library.isReady) {
          return library.loadLibrary()
        }
      }).catch((e) => console.warn('[Bootstrap] 会话复核或音乐库加载失败', e))
    }
    const sessionTimer = window.setInterval(checkSession, 30_000)
    const launchTelemetryTimer = window.setInterval(() => {
      void launchTelemetry.onForegroundOrOnline()
    }, CLIENT_LAUNCH_DAILY_CHECK_INTERVAL_MS)
    const onOnline = () => {
      checkSession()
      tracker.onAppForeground()
      void launchTelemetry.onForegroundOrOnline()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') tracker.onAppBackground()
      else if (document.visibilityState === 'visible') onOnline()
    }
    const onBeforeUnload = () => tracker.onAppBackground({ keepalive: true })
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', checkSession)
    window.addEventListener('online', onOnline)
    window.addEventListener('beforeunload', onBeforeUnload)

    return () => {
      window.clearInterval(updateTimer)
      window.clearInterval(sessionTimer)
      window.clearInterval(launchTelemetryTimer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', checkSession)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!reason) return null
  const { title, message, icon: Icon } = sessionNotices[reason]
  const canLogin = reason !== 'disabled'
  return (
    <dialog
      ref={sessionDialog}
      aria-labelledby="session-ended-title"
      aria-describedby="session-ended-description"
      className="m-auto w-[390px] max-w-full rounded-2xl border border-subtle bg-card p-6 text-primary shadow-xl backdrop:bg-black/30 backdrop:backdrop-blur-sm"
      onKeyDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-3">
        <span className="flex size-9 items-center justify-center rounded-full bg-accent/10 text-accent">
          <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
        </span>
        <h2 id="session-ended-title" className="text-lg font-semibold">{title}</h2>
      </div>
      <p id="session-ended-description" className="mt-3 text-sm leading-relaxed text-primary/80">
        {message}
      </p>
      <form method="dialog" className="mt-5 flex justify-end gap-2 text-sm">
        {canLogin && <button className="rounded-lg px-4 py-2 hover:bg-hover">稍后</button>}
        <button
          className="rounded-lg bg-accent px-4 py-2 font-medium text-white hover:bg-accent-hover"
          onClick={canLogin ? onLogin : undefined}
        >
          {canLogin ? '重新登录' : '知道了'}
        </button>
      </form>
    </dialog>
  )
}

export default function App() {
  return (
    <PlayerProvider>
      <RouteProvider>
        <Shell />
      </RouteProvider>
    </PlayerProvider>
  )
}

/**
 * 壳层内部 —— 抽屉状态提升到这层；快捷键（Space / F / Ctrl+Alt+D）需要在
 * PlayerContext/RouteContext 内部才能拿到播放器与路由。
 */
function Shell() {
  const [drawer, setDrawer] = useState<'lyrics' | 'queue' | null>(null)
  const route = useRoute()
  const player = usePlayer()
  const isFocus = route.route === DeskRoute.Focus
  const focusCover = player.currentSong != null ? songCover(toSong(player.currentSong)) : null

  useShortcuts()

  return (
    <>
      <Bootstrap onLogin={() => {
        setDrawer(null)
        route.go(DeskRoute.Settings)
      }} />
      <PlaybackHistoryBridge />
      <CasualListenBridge />
      <DesktopLyricsBridge />
      <MediaSessionBridge />
      <NavHistoryBridge />
      <UpdateDialog />
      <TasteOnboardingModal />
      <ImportPlaylistModal />
      <NoticeToast />
      <div
        className={`relative flex h-screen w-screen flex-col overflow-hidden select-none ${
          isFocus ? 'bg-focus-bg text-focus-fg' : ''
        }`}
      >
        {/* 沉浸专注态：贯穿 TitleBar / FocusView / PlayerBar 的全窗连续模糊封面氛围背景 */}
        {isFocus && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
          >
            {focusCover != null && (
              <div
                className="absolute inset-0 scale-125 bg-cover bg-center opacity-[0.42] blur-[80px] saturate-150"
                style={{ backgroundImage: `url("${focusCover}")` }}
              />
            )}
            <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_15%,rgba(0,0,0,0.56)_100%)]" />
            <div className="absolute inset-0 bg-gradient-to-b from-focus-bg/40 via-focus-bg/45 to-focus-bg/80" />
          </div>
        )}
        <TitleBar immersive={isFocus} />
        <div className="relative flex min-h-0 flex-1">
          {!isFocus && <Sidebar />}
          <MainContent />
        </div>
        <PlayerBar drawer={drawer} onDrawerChange={setDrawer} />
      </div>
    </>
  )
}
