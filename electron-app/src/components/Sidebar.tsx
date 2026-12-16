/**
 * 左侧导航栏（w-240）—— 搜索框 / 主导航 / 我的音乐 / 创建的歌单
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  Clock,
  CloudDownload,
  Compass,
  Download,
  Heart,
  HeartOff,
  Home,
  ListMusic,
  ListPlus,
  Loader2,
  LogOut,
  Plus,
  Search,
  Settings,
  Trash2,
  Users,
  X,
} from 'lucide-react'
import { UserAvatar } from './UserAvatar'
import { Cover } from './Cover'
import { Modal } from './Modal'
import { DeskRoute, useRoute } from '../state/route'
import { useDownloadManager } from '../state/downloadManager'
import { useHasPendingUpdateBadge } from '../state/update'
import { openImportPlaylistModal } from '../state/playlistImportModal'
import { formatUserError } from '../state/errorMessage'
import { showNotice } from '../state/notice'
import { useAuth, useFollowedArtists, useLibrary } from '../state/hooks'
import { playlistCover } from '../state/songUtils'

const SIDEBAR_CREATED_COLLAPSED_KEY = 'imusic:sidebar:createdCollapsed'
const SIDEBAR_COLLECTED_COLLAPSED_KEY = 'imusic:sidebar:collectedCollapsed'
const SIDEBAR_MY_MORE_EXPANDED_KEY = 'imusic:sidebar:myMoreExpanded'

function readCollapsed(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeCollapsed(key: string, collapsed: boolean): void {
  try {
    window.localStorage.setItem(key, collapsed ? '1' : '0')
  } catch {
    // ignore storage errors
  }
}

function NavItem({
  active,
  icon,
  label,
  onClick,
  testid,
  badge,
}: {
  active: boolean
  icon: React.ReactNode
  label: string
  onClick: () => void
  testid?: string
  badge?: React.ReactNode
}) {
  return (
    <button
      type="button"
      data-testid={testid}
      onClick={onClick}
      className={`flex w-full items-center gap-3 rounded-lg px-3 py-[7px] text-left text-[13.5px] transition-colors ${
        active
          ? 'bg-accent/10 font-medium text-accent'
          : 'text-primary hover:bg-hover'
      }`}
    >
      {icon}
      <span className="truncate">{label}</span>
      {badge}
    </button>
  )
}

function GroupTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="mb-1.5 mt-1 flex items-center justify-between px-3">
      <span className="text-[11.5px] font-medium text-secondary">
        {children}
      </span>
      {action}
    </div>
  )
}

function CollapsibleGroupTitle({
  children,
  count,
  collapsed,
  onToggle,
  action,
  testid,
  className = 'mt-4',
}: {
  children: React.ReactNode
  count: number
  collapsed: boolean
  onToggle: () => void
  action?: React.ReactNode
  testid?: string
  className?: string
}) {
  return (
    <div className={`mb-1 flex items-center justify-between px-3 ${className}`}>
      <button
        type="button"
        data-testid={testid}
        aria-expanded={!collapsed}
        onClick={onToggle}
        className="group flex min-w-0 items-center gap-1.5 text-left text-[13.5px] font-normal text-primary transition-colors hover:text-accent"
      >
        <span className="truncate">{children}</span>
        {count > 0 && (
          <span className="text-[11.5px] font-normal tabular-nums text-secondary">
            {count}
          </span>
        )}
        <ChevronDown
          size={14}
          strokeWidth={1.9}
          className={`shrink-0 text-secondary transition-transform duration-150 group-hover:text-primary ${
            collapsed ? '' : 'rotate-180'
          }`}
        />
      </button>
      {action}
    </div>
  )
}

export function Sidebar() {
  const route = useRoute()
  const library = useLibrary()
  const auth = useAuth()
  const followedArtists = useFollowedArtists()
  const downloads = useDownloadManager()
  const hasPendingUpdate = useHasPendingUpdateBadge()
  const followedCount = followedArtists.count()
  const [query, setQuery] = useState('')
  const [searchFocused, setSearchFocused] = useState(false)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const [logoutBusy, setLogoutBusy] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [createdCollapsed, setCreatedCollapsed] = useState(() =>
    readCollapsed(SIDEBAR_CREATED_COLLAPSED_KEY),
  )
  const [collectedCollapsed, setCollectedCollapsed] = useState(() =>
    readCollapsed(SIDEBAR_COLLECTED_COLLAPSED_KEY),
  )
  const [myMoreExpanded, setMyMoreExpanded] = useState(() =>
    readCollapsed(SIDEBAR_MY_MORE_EXPANDED_KEY),
  )
  const addMenuRef = useRef<HTMLDivElement | null>(null)
  const logoutPopoverRef = useRef<HTMLDivElement | null>(null)

  const playlists = library.userPlaylists
  const createdPlaylists = useMemo(
    () => playlists.filter((pl) => pl['isCollected'] !== true),
    [playlists],
  )
  const collectedPlaylists = useMemo(
    () => playlists.filter((pl) => pl['isCollected'] === true),
    [playlists],
  )

  // 点击外部或 Esc 关闭「+」两项轻菜单
  useEffect(() => {
    if (!addMenuOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (addMenuRef.current != null && !addMenuRef.current.contains(e.target as Node)) {
        setAddMenuOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAddMenuOpen(false)
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [addMenuOpen])

  // 点击外部或 Esc 关闭退出登录确认气泡
  useEffect(() => {
    if (!confirmLogout) return
    const onMouseDown = (e: MouseEvent) => {
      if (
        !logoutBusy &&
        logoutPopoverRef.current != null &&
        !logoutPopoverRef.current.contains(e.target as Node)
      ) {
        setConfirmLogout(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !logoutBusy) setConfirmLogout(false)
    }
    window.addEventListener('mousedown', onMouseDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onMouseDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [confirmLogout, logoutBusy])

  useEffect(() => {
    if (auth.user == null && confirmLogout) setConfirmLogout(false)
  }, [auth.user, confirmLogout])

  const toggleCreatedCollapsed = () => {
    setCreatedCollapsed((prev) => {
      const next = !prev
      writeCollapsed(SIDEBAR_CREATED_COLLAPSED_KEY, next)
      return next
    })
  }

  const toggleCollectedCollapsed = () => {
    setCollectedCollapsed((prev) => {
      const next = !prev
      writeCollapsed(SIDEBAR_COLLECTED_COLLAPSED_KEY, next)
      return next
    })
  }

  const toggleMyMoreExpanded = () => {
    setMyMoreExpanded((prev) => {
      const next = !prev
      writeCollapsed(SIDEBAR_MY_MORE_EXPANDED_KEY, next)
      return next
    })
  }

  const hasActiveHiddenMyRoute =
    !myMoreExpanded &&
    (route.route === DeskRoute.Downloads || route.route === DeskRoute.Playlists)

  const handleOpenCreate = () => {
    setAddMenuOpen(false)
    if (!auth.isLoggedIn) {
      showNotice('请先登录后再新建歌单')
      return
    }
    setCreating(true)
  }

  const handleOpenImport = () => {
    setAddMenuOpen(false)
    openImportPlaylistModal(auth)
  }

  const submitCreate = async () => {
    const name = newName.trim()
    if (name === '' || busy) return
    setBusy(true)
    try {
      await library.createPlaylist(name)
      setNewName('')
      setCreating(false)
    } finally {
      setBusy(false)
    }
  }

  const submitLogout = async () => {
    if (logoutBusy) return
    setLogoutBusy(true)
    try {
      await auth.logout()
      setConfirmLogout(false)
      showNotice('已退出登录')
    } catch (e) {
      showNotice(`退出登录失败：${formatUserError(e, '请稍后重试')}`)
    } finally {
      setLogoutBusy(false)
    }
  }

  return (
    <aside className="flex w-[240px] shrink-0 flex-col bg-sidebar/85 backdrop-blur-xl">
      {/* 搜索框 */}
      <div className="px-3 pt-3">
        <div className="group relative">
          <Search
            size={14}
            strokeWidth={1.75}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-secondary"
          />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return
              const trimmed = query.trim()
              if (route.route === DeskRoute.Search) {
                if (trimmed === '') {
                  window.dispatchEvent(new CustomEvent('imusic:focus-search'))
                } else if (trimmed === route.searchSeed.trim()) {
                  window.dispatchEvent(new CustomEvent('imusic:submit-search', { detail: trimmed }))
                } else {
                  route.openSearch(trimmed)
                }
              } else {
                route.openSearch(trimmed)
              }
            }}
            onFocus={() => setSearchFocused(true)}
            onBlur={() => setSearchFocused(false)}
            placeholder="搜索歌曲、歌手、歌单"
            className={`w-full rounded-lg border border-transparent bg-hover py-[7px] pl-8 text-[13px] text-primary outline-none transition-colors placeholder:text-secondary focus:border-accent/30 focus:bg-card ${
              query === '' && !searchFocused ? 'pr-14' : 'pr-7'
            }`}
          />
          {query === '' && !searchFocused && (
            <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded border border-subtle bg-card/80 px-1.5 py-0.5 font-sans text-[10px] font-medium leading-none text-secondary">
              Ctrl K
            </kbd>
          )}
          {query !== '' && (
            <button
              type="button"
              aria-label="清空"
              onClick={() => setQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-secondary hover:text-primary"
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </div>

      <nav className="flex-1 overflow-y-auto px-2 pb-4">
        <div className="mt-3 space-y-0.5">
          <NavItem
            active={route.route === DeskRoute.Home}
            icon={<Home size={16} strokeWidth={1.75} />}
            label="推荐"
            testid="nav-home"
            onClick={() => route.go(DeskRoute.Home)}
          />
          <NavItem
            active={route.route === DeskRoute.Search}
            icon={<Search size={16} strokeWidth={1.75} />}
            label="搜索"
            testid="nav-search"
            onClick={() => route.go(DeskRoute.Search)}
          />
          <NavItem
            active={route.route === DeskRoute.Discover}
            icon={<Compass size={16} strokeWidth={1.75} />}
            label="精选"
            testid="nav-discover"
            onClick={() => route.go(DeskRoute.Discover)}
          />
        </div>

        <div className="mx-3 my-3 border-t border-subtle/60" />

        <GroupTitle>我的</GroupTitle>
        <div className="space-y-0.5">
          <NavItem
            active={route.route === DeskRoute.Favorites}
            icon={<Heart size={16} strokeWidth={1.75} />}
            label="我喜欢的音乐"
            testid="nav-favorites"
            onClick={() => route.go(DeskRoute.Favorites)}
          />
          <NavItem
            active={route.route === DeskRoute.History}
            icon={<Clock size={16} strokeWidth={1.75} />}
            label="最近播放"
            testid="nav-recent-history"
            onClick={() => route.go(DeskRoute.History)}
          />
          <NavItem
            active={route.route === DeskRoute.FollowedArtists}
            icon={<Users size={16} strokeWidth={1.75} />}
            label="关注的歌手"
            testid="nav-followed-artists"
            onClick={() => route.go(DeskRoute.FollowedArtists)}
            badge={
              followedCount > 0 ? (
                <span className="ml-auto text-[11.5px] tabular-nums text-secondary">
                  {followedCount}
                </span>
              ) : undefined
            }
          />
          {myMoreExpanded && (
            <div data-testid="sidebar-my-more-items" className="space-y-0.5">
              <NavItem
                active={route.route === DeskRoute.Downloads}
                icon={<Download size={16} strokeWidth={1.75} />}
                label="本地与下载"
                testid="nav-downloads"
                onClick={() => route.go(DeskRoute.Downloads)}
                badge={
                  downloads.activeCount > 0 ? (
                    <span
                      data-testid="nav-download-badge"
                      className="ml-auto flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-accent px-1.5 text-[10.5px] font-semibold tabular-nums leading-none text-white"
                    >
                      {downloads.activeCount > 99 ? '99+' : downloads.activeCount}
                    </span>
                  ) : undefined
                }
              />
              <NavItem
                active={route.route === DeskRoute.Playlists}
                icon={<ListMusic size={16} strokeWidth={1.75} />}
                label="全部歌单"
                testid="nav-playlists"
                onClick={() => route.go(DeskRoute.Playlists)}
              />
            </div>
          )}
          <button
            type="button"
            data-testid="sidebar-my-more-toggle"
            aria-expanded={myMoreExpanded}
            onClick={toggleMyMoreExpanded}
            className={`flex w-full items-center gap-3 rounded-lg px-3 py-[7px] text-left text-[13.5px] transition-colors ${
              hasActiveHiddenMyRoute
                ? 'bg-accent/10 font-medium text-accent'
                : 'text-secondary hover:bg-hover hover:text-primary'
            }`}
          >
            <ChevronDown
              size={16}
              strokeWidth={1.75}
              className={`shrink-0 transition-transform duration-150 ${
                myMoreExpanded ? 'rotate-180' : ''
              }`}
            />
            <span className="truncate">{myMoreExpanded ? '收起' : '更多'}</span>
            {!myMoreExpanded && downloads.activeCount > 0 && (
              <span
                data-testid="nav-download-badge"
                className="ml-auto flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-accent px-1.5 text-[10.5px] font-semibold tabular-nums leading-none text-white"
              >
                {downloads.activeCount > 99 ? '99+' : downloads.activeCount}
              </span>
            )}
          </button>
        </div>

        <div className="mx-3 mt-3 border-t border-subtle/60" />

        {/* 自建歌单（可折叠 + 右侧「+」两项轻菜单：新建空歌单 / 导入外部歌单） */}
        <CollapsibleGroupTitle
          testid="sidebar-created-toggle"
          className="mt-3"
          count={createdPlaylists.length}
          collapsed={createdCollapsed}
          onToggle={toggleCreatedCollapsed}
          action={
            <div ref={addMenuRef} className="relative">
              <button
                type="button"
                data-testid="sidebar-playlist-add"
                aria-label="添加歌单"
                aria-haspopup="menu"
                aria-expanded={addMenuOpen}
                onClick={() => setAddMenuOpen((prev) => !prev)}
                className="flex h-5 w-5 items-center justify-center rounded-md text-secondary transition-colors hover:bg-hover hover:text-primary"
              >
                <Plus size={14} strokeWidth={2} />
              </button>
              {addMenuOpen && (
                <div
                  role="menu"
                  data-testid="sidebar-playlist-add-menu"
                  className="absolute right-0 top-6 z-40 w-[148px] overflow-hidden rounded-xl border border-subtle bg-card/95 p-1 shadow-[0_12px_32px_rgba(0,0,0,0.16)] backdrop-blur-xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="sidebar-action-create-playlist"
                    onClick={handleOpenCreate}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-primary transition-colors hover:bg-hover"
                  >
                    <ListPlus size={14} strokeWidth={1.85} className="text-secondary" />
                    <span>新建空歌单</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    data-testid="sidebar-action-import-playlist"
                    onClick={handleOpenImport}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-primary transition-colors hover:bg-hover"
                  >
                    <CloudDownload size={14} strokeWidth={1.85} className="text-accent" />
                    <span>导入外部歌单</span>
                  </button>
                </div>
              )}
            </div>
          }
        >
          自建歌单
        </CollapsibleGroupTitle>
        {!createdCollapsed && (
          <div data-testid="sidebar-created-list" className="space-y-0.5">
            {createdPlaylists.length === 0 && (
              <p className="px-3 py-1 text-[12px] text-secondary">还没有自建歌单</p>
            )}
            {createdPlaylists.map((pl) => {
              const id = pl['id']?.toString() ?? ''
              const name = pl['name']?.toString() ?? pl['title']?.toString() ?? '未命名歌单'
              const cover = playlistCover(pl)
              const active =
                route.route === DeskRoute.PlaylistDetail && route.playlistId === id
              return (
                <div
                  key={id}
                  data-testid="sidebar-created-playlist"
                  className="group/pl relative"
                >
                  <button
                    type="button"
                    onClick={() => route.go(DeskRoute.PlaylistDetail, { playlistId: id })}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-[6px] pr-7 text-left text-[13.5px] transition-colors ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-primary hover:bg-hover'
                    }`}
                  >
                    <Cover
                      src={cover}
                      size={28}
                      radius="rounded-md"
                      iconSize={12}
                      seed={id !== '' ? id : name}
                    />
                    <span className="truncate">{name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`删除歌单 ${name}`}
                    title="删除歌单"
                    onClick={(e) => {
                      e.stopPropagation()
                      if (window.confirm(`删除歌单「${name}」？此操作不可恢复。`)) {
                        void library.deletePlaylist(id).catch((err) => {
                          showNotice(
                            `删除歌单失败：${formatUserError(err, '请稍后重试')}`,
                          )
                        })
                      }
                    }}
                    className="absolute right-2 top-1/2 hidden -translate-y-1/2 rounded-md p-1 text-secondary transition-colors hover:bg-hover hover:text-accent group-hover/pl:block"
                  >
                    <Trash2 size={13} strokeWidth={2} />
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {/* 收藏歌单（可折叠，hover 为取消收藏而非删除） */}
        <CollapsibleGroupTitle
          testid="sidebar-collected-toggle"
          count={collectedPlaylists.length}
          collapsed={collectedCollapsed}
          onToggle={toggleCollectedCollapsed}
        >
          收藏歌单
        </CollapsibleGroupTitle>
        {!collectedCollapsed && (
          <div data-testid="sidebar-collected-list" className="space-y-0.5">
            {collectedPlaylists.length === 0 && (
              <p className="px-3 py-1 text-[12px] text-secondary">还没有收藏歌单</p>
            )}
            {collectedPlaylists.map((pl) => {
              const id = pl['id']?.toString() ?? ''
              const name = pl['name']?.toString() ?? pl['title']?.toString() ?? '未命名歌单'
              const cover = playlistCover(pl)
              const active =
                route.route === DeskRoute.PlaylistDetail && route.playlistId === id
              return (
                <div
                  key={id}
                  data-testid="sidebar-collected-playlist"
                  className="group/pl relative"
                >
                  <button
                    type="button"
                    onClick={() => route.go(DeskRoute.PlaylistDetail, { playlistId: id })}
                    className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-[6px] pr-7 text-left text-[13.5px] transition-colors ${
                      active
                        ? 'bg-accent/10 font-medium text-accent'
                        : 'text-primary hover:bg-hover'
                    }`}
                  >
                    <Cover
                      src={cover}
                      size={28}
                      radius="rounded-md"
                      iconSize={12}
                      seed={id !== '' ? id : name}
                    />
                    <span className="truncate">{name}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={`取消收藏歌单 ${name}`}
                    title="取消收藏"
                    onClick={(e) => {
                      e.stopPropagation()
                      if (window.confirm(`取消收藏歌单「${name}」？`)) {
                        void library.collectPlaylist(pl).catch((err) => {
                          showNotice(
                            `取消收藏失败：${formatUserError(err, '请稍后重试')}`,
                          )
                        })
                      }
                    }}
                    className="absolute right-2 top-1/2 hidden -translate-y-1/2 rounded-md p-1 text-secondary transition-colors hover:bg-hover hover:text-accent group-hover/pl:block"
                  >
                    <HeartOff size={13} strokeWidth={2} />
                  </button>
                </div>
              )
            })}
          </div>
        )}
      </nav>

      <div className="border-t border-subtle/70 p-2">
        <NavItem
          active={route.route === DeskRoute.Settings}
          // 与下方 20×20 的头像盒子同尺寸、同左缘起点，两行中轴才共线
          icon={
            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
              <Settings size={16} strokeWidth={1.75} />
            </span>
          }
          label="设置"
          testid="nav-settings"
          onClick={() => route.go(DeskRoute.Settings)}
          badge={
            hasPendingUpdate ? (
              <span
                data-testid="nav-update-badge"
                role="status"
                title="有可用更新"
                aria-label="有可用更新"
                className="ml-auto h-2 w-2 shrink-0 rounded-full bg-accent"
              />
            ) : undefined
          }
        />
        {/* 我的主页（登录态入口）+ 快捷退出登录 / 登录 */}
        <div className="mt-0.5 flex items-center gap-1">
          <button
            type="button"
            data-testid="nav-profile"
            onClick={() => route.go(DeskRoute.Profile)}
            className={`flex min-w-0 flex-1 items-center gap-3 rounded-lg px-3 py-[7px] text-left text-[13.5px] transition-colors ${
              route.route === DeskRoute.Profile
                ? 'bg-accent/10 font-medium text-accent'
                : 'text-primary hover:bg-hover'
            }`}
          >
            {auth.user != null ? (
              <UserAvatar user={auth.user} size={20} />
            ) : (
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-hover text-[9px] font-semibold text-secondary">
                ·
              </span>
            )}
            <span className="truncate">
              {auth.user != null ? auth.user.nickname || auth.user.username : '未登录'}
            </span>
          </button>
          {auth.user != null ? (
            <div ref={logoutPopoverRef} className="relative shrink-0">
              <button
                type="button"
                data-testid="sidebar-logout"
                aria-label="退出登录"
                aria-haspopup="dialog"
                aria-expanded={confirmLogout}
                title="退出登录"
                disabled={logoutBusy}
                onClick={() => setConfirmLogout((prev) => !prev)}
                className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors disabled:opacity-40 ${
                  confirmLogout
                    ? 'bg-accent/10 text-accent'
                    : 'text-secondary hover:bg-accent/10 hover:text-accent'
                }`}
              >
                {logoutBusy ? (
                  <Loader2 size={14} strokeWidth={1.85} className="animate-spin" />
                ) : (
                  <LogOut size={15} strokeWidth={1.75} />
                )}
              </button>
              {confirmLogout && (
                <div
                  role="dialog"
                  aria-label="确认退出登录"
                  data-testid="sidebar-logout-popover"
                  className="absolute bottom-full right-0 z-50 mb-2 w-[216px] rounded-xl border border-subtle bg-card p-3 shadow-[0_12px_32px_rgba(0,0,0,0.16)]"
                >
                  <p className="truncate text-[13px] font-medium text-primary">
                    退出「{auth.user.nickname || auth.user.username}」？
                  </p>
                  <div className="mt-2.5 flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      disabled={logoutBusy}
                      onClick={() => setConfirmLogout(false)}
                      className="rounded-lg px-2.5 py-1 text-[12px] text-secondary transition-colors hover:bg-hover hover:text-primary disabled:opacity-40"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="sidebar-logout-confirm"
                      disabled={logoutBusy}
                      onClick={() => void submitLogout()}
                      className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[12px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
                    >
                      {logoutBusy ? <Loader2 size={12} className="animate-spin" /> : null}
                      退出
                    </button>
                  </div>
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -bottom-[5px] right-[11px] h-2.5 w-2.5 rotate-45 border-b border-r border-subtle bg-card"
                  />
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              data-testid="sidebar-login"
              aria-label="去登录"
              onClick={() => route.go(DeskRoute.Settings)}
              className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent transition-colors hover:bg-accent/10"
            >
              登录
            </button>
          )}
        </div>
      </div>

      <Modal open={creating} title="新建歌单" onClose={() => setCreating(false)}>
        <input
          autoFocus
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void submitCreate()
          }}
          placeholder="歌单名称"
          className="w-full rounded-lg border border-subtle px-3 py-2 text-[13.5px] outline-none focus:border-accent/40"
        />
        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setCreating(false)}
            className="rounded-lg px-3.5 py-1.5 text-[13px] text-secondary hover:bg-hover"
          >
            取消
          </button>
          <button
            type="button"
            disabled={newName.trim() === '' || busy}
            onClick={() => void submitCreate()}
            className="rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover disabled:opacity-40"
          >
            创建
          </button>
        </div>
      </Modal>
    </aside>
  )
}
