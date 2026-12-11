/**
 * 鼠标侧键与系统导航事件归一化 + 跨源去重（纯函数，无 DOM/React 依赖）。
 *
 * 背景：Windows 下 Electron 36 / Chromium 会在渲染进程直接消费 WM_XBUTTONUP
 * 并派发 DOM mouseup(button=3/4)，不再回落到 DefWindowProc 生成 WM_APPCOMMAND；
 * 而在无边框标题栏拖拽区或部分鼠标驱动下则走主进程 app-command。
 * 两路同时监听并在短窗口内按「跨源同向」去重，既确保所有鼠标/区域都可用，
 * 又不会吞掉用户的快速连点。
 */

export type NavDirection = 'back' | 'forward'
export type NavTriggerSource = 'dom-mouse' | 'ipc'

/** W3C MouseEvent.button: 3 = XButton1（后退），4 = XButton2（前进） */
export function mapMouseButtonToNavDirection(button: number): NavDirection | null {
  if (button === 3) return 'back'
  if (button === 4) return 'forward'
  return null
}

export interface NavTriggerDeduper {
  shouldTrigger: (direction: NavDirection, source: NavTriggerSource, now?: number) => boolean
}

export function createNavTriggerDeduper(windowMs = 120): NavTriggerDeduper {
  let last: { direction: NavDirection; source: NavTriggerSource; time: number } | null = null
  return {
    shouldTrigger(direction, source, now = Date.now()) {
      if (
        last != null &&
        last.direction === direction &&
        last.source !== source &&
        now - last.time < windowMs
      ) {
        return false
      }
      last = { direction, source, time: now }
      return true
    },
  }
}
