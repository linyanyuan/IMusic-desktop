/**
 * 服务运行时装配 —— 等价 Flutter 的 Riverpod provider 组合。
 * 依赖 appSettings / auth 的注入函数，避免循环依赖。
 */

import { createMusicService, type MusicService } from './musicService'
import { AppSettings, BUILD_TIME_CHKSZ_API_KEY } from './appSettings'
import { ChkszKeyPool } from './chkszKeyPool'
import { AuthService } from './auth'
import { LibraryService } from './library'
import { tastePreferences } from './tastePreferences'
import { TasteSyncService } from './tasteSync'
import { followedArtists } from './followedArtists'
import { FollowedArtistsSyncService } from './followedArtistsSync'
import { ListeningTracker } from './listeningTelemetry'
import { ClientLaunchTelemetryService } from './clientLaunchTelemetry'

export interface Services {
  settings: AppSettings
  auth: AuthService
  music: MusicService
  library: LibraryService
  tasteSync: TasteSyncService
  followedArtistsSync: FollowedArtistsSyncService
  listeningTelemetry: ListeningTracker
  clientLaunchTelemetry: ClientLaunchTelemetryService
}

function readTelemetryBaseUrl(): string | undefined {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env
  // 须显式包含 `/api` 前缀（如 `https://api.example.com/api`）；不回退未约定的 `VITE_API_URL`
  const raw = env?.['VITE_TELEMETRY_API_URL'] ?? ''
  return raw.trim() || undefined
}

function readTelemetryAllowUnpackaged(): boolean {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env
  const raw = (env?.['VITE_TELEMETRY_ALLOW_UNPACKAGED'] ?? '').trim().toLowerCase()
  return raw === '1' || raw === 'true'
}

let cached: Services | null = null

export function getServices(): Services {
  if (cached != null) return cached
  const settings = new AppSettings()

  // auth 与 library 互相依赖（登录要灌库、请求要带 token）—— 用惰性引用打破构造顺序：
  // 两个回调都在登录/登出那一刻才真正执行，那时 library 已赋值。
  //
  // 这两个回调曾是真实缺口：Dart 端 AuthNotifier 登录后调
  // libraryProvider.setLibraryFromLogin(...)、登出调 clearAccountLibrary()；
  // TS 端没接线，于是「登录成功」提示出现了、云端收藏/歌单却一首也没下来。
  let library: LibraryService | null = null
  let listeningTelemetry: ListeningTracker | null = null

  const auth = new AuthService({
    onLibraryFromLogin: (remote) => library?.setLibraryFromLogin(remote),
    onBeforeLogout: () => listeningTelemetry?.flushBeforeLogout(),
    onAccountLibraryCleared: () => library?.clearAccountLibrary(),
  })
  library = new LibraryService({
    tokenProvider: () => auth.getToken(),
    sessionVersionProvider: () => auth.sessionVersion,
    onAuthExpired: (token, generation, code, status) =>
      auth.handleAuthRejection(token, generation, code, status),
  })

  // 口味同步：与移动端 adapters/runtime.ts 一致，用**已有全局 tastePreferences 单例**
  // 装配一次（不做成 React 生命周期对象），base url 默认复用 auth 的 AUTH_BASE_URL。
  const tasteSync = new TasteSyncService({ auth, preferences: tastePreferences })
  const followedArtistsSync = new FollowedArtistsSyncService({ auth, store: followedArtists })
  const telemetryBaseUrl = readTelemetryBaseUrl()
  listeningTelemetry = new ListeningTracker({
    auth,
    baseUrl: telemetryBaseUrl,
    clientPlatform: 'desktop',
  })
  const clientLaunchTelemetry = new ClientLaunchTelemetryService({
    auth,
    baseUrl: telemetryBaseUrl,
    allowUnpackaged: readTelemetryAllowUnpackaged(),
  })

  // ChKSz Key 池：设置页可配置多条 key，轮询分摊配额，失效（401/403/429）自动切换。
  // 池对象在设置变更时就地更新（AppSettings.subscribe）—— client 持有的是同一引用，
  // 所以增/删 key 无需重建 MusicService，也不需要重启应用。
  const chkszKeyPool = new ChkszKeyPool()
  chkszKeyPool.setKeys(settings.getChkszApiKeys())
  settings.subscribe((snapshot) => chkszKeyPool.setKeys(snapshot.chkszApiKeys))

  const music = createMusicService({
    tokenProvider: () => auth.getToken(),
    // 池为空时才用到的单 key 兜底（构建期注入；池内有 key 时由池接管）
    chkszApiKeyProvider: () => BUILD_TIME_CHKSZ_API_KEY,
    chkszKeyPool,
  })
  cached = {
    settings,
    auth,
    music,
    library,
    tasteSync,
    followedArtistsSync,
    listeningTelemetry,
    clientLaunchTelemetry,
  }
  return cached
}
