/**
 * 前进/后退导航控件与全局桥 —— 按钮摆在标题栏（TitleBar.tsx），
 * 键盘与鼠标侧键监听挂在 Shell 级 NavHistoryBridge（进出专注模式不卸载）。
 *
 * 三个入口共用同一历史栈：
 * - 标题栏按钮点击
 * - 键盘 Alt+← / Alt+→（浏览器惯例；与全局热键 Ctrl+Alt+方向键不冲突）
 * - 鼠标侧键（渲染进程 button=3/4 捕获 + 主进程 app-command/swipe IPC，跨源去重）
 */

import { useEffect, useRef } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useRoute } from '../state/route'
import {
  createNavTriggerDeduper,
  mapMouseButtonToNavDirection,
  type NavDirection,
  type NavTriggerSource,
} from '../state/navMouse'

function NavButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string
  disabled: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={`${label}（${label === '后退' ? 'Alt+← / 鼠标侧键' : 'Alt+→ / 鼠标侧键'}）`}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
        disabled
          ? 'cursor-default text-secondary'
          : 'text-primary hover:bg-hover active:scale-90'
      }`}
    >
      {children}
    </button>
  )
}

/**
 * 全局前进/后退事件桥：挂在 Shell 顶层，专注模式下依然生效（按后退可退出专注）。
 */
export function NavHistoryBridge() {
  const route = useRoute()
  const routeRef = useRef(route)
  routeRef.current = route

  useEffect(() => {
    const deduper = createNavTriggerDeduper(120)

    const trigger = (direction: NavDirection, source: NavTriggerSource) => {
      if (!deduper.shouldTrigger(direction, source)) return
      if (direction === 'back') routeRef.current.back()
      else routeRef.current.forward()
    }

    // 1. 键盘：Alt+← / Alt+→（输入框聚焦时不抢键）
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return
      const target = e.target as HTMLElement | null
      if (
        target != null &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        routeRef.current.back()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        routeRef.current.forward()
      }
    }

    // 2. 鼠标侧键（DOM capture：拦截 Chromium 默认前进/后退并在 mouseup 驱动应用内历史栈）
    const onMouseDown = (e: MouseEvent) => {
      if (mapMouseButtonToNavDirection(e.button) != null) {
        e.preventDefault()
      }
    }
    const onAuxClick = (e: MouseEvent) => {
      if (mapMouseButtonToNavDirection(e.button) != null) {
        e.preventDefault()
      }
    }
    const onMouseUp = (e: MouseEvent) => {
      const direction = mapMouseButtonToNavDirection(e.button)
      if (direction == null) return
      e.preventDefault()
      e.stopPropagation()
      trigger(direction, 'dom-mouse')
    }

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mouseup', onMouseUp, true)
    window.addEventListener('auxclick', onAuxClick, true)

    // 3. 主进程 app-command（标题栏拖拽区 / 驱动转发的 WM_APPCOMMAND）与 macOS swipe
    const offIpc = window.imusicAPI?.onNavHistory?.((direction) => {
      trigger(direction, 'ipc')
    })

    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mouseup', onMouseUp, true)
      window.removeEventListener('auxclick', onAuxClick, true)
      offIpc?.()
    }
  }, [])

  return null
}

export function NavHistoryControls() {
  const route = useRoute()

  return (
    <div data-testid="nav-history" className="flex items-center gap-1">
      <NavButton label="后退" disabled={!route.canGoBack} onClick={route.back}>
        <ChevronLeft size={17} strokeWidth={2} />
      </NavButton>
      <NavButton label="前进" disabled={!route.canGoForward} onClick={route.forward}>
        <ChevronRight size={17} strokeWidth={2} />
      </NavButton>
    </div>
  )
}
