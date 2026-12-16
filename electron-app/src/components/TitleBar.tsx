/** 无边框窗口自绘标题栏（Windows 风格控件）
 *
 * 前进/后退按钮放在标题栏里、顶在侧栏右沿（侧栏区 240px 内右对齐）；
 * 按钮自身 no-drag（标题栏其余区域仍可拖动窗口）。
 */

import { useEffect, useState } from 'react'
import { ChevronDown, Minus, Monitor, Moon, Square, Sun, X, Copy } from 'lucide-react'
import type { ThemeMode } from '../services/appSettings'
import { useSettings } from '../state/hooks'
import { showNotice } from '../state/notice'
import { DeskRoute, useRoute } from '../state/route'
import { BrandMark } from './BrandMark'
import { NavHistoryControls } from './NavHistoryControls'

/** 主题三态循环顺序：浅色 → 深色 → 跟随系统 → 浅色 */
export function nextThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'light') return 'dark'
  if (current === 'dark') return 'system'
  return 'light'
}

export function themeModeLabel(mode: ThemeMode): string {
  if (mode === 'light') return '浅色模式'
  if (mode === 'dark') return '深色模式'
  return '跟随系统'
}

function ThemeModeIcon({ mode }: { mode: ThemeMode }) {
  if (mode === 'light') return <Sun size={14} strokeWidth={1.85} />
  if (mode === 'dark') return <Moon size={14} strokeWidth={1.85} />
  return <Monitor size={14} strokeWidth={1.85} />
}

export function TitleBar({ immersive = false }: { immersive?: boolean }) {
  const [maximized, setMaximized] = useState(false)
  const route = useRoute()
  const settings = useSettings()
  const themeMode = settings.themeMode
  const nextMode = nextThemeMode(themeMode)
  const themeTooltip = `当前：${themeModeLabel(themeMode)}（点击切换为${themeModeLabel(nextMode)}）`

  useEffect(() => {
    void window.imusicAPI?.winIsMaximized().then((v) => setMaximized(v ?? false))
  }, [])

  const api = window.imusicAPI
  const controlBtnClass = immersive
    ? 'text-focus-muted hover:bg-focus-surface hover:text-focus-fg'
    : 'text-secondary hover:bg-hover'
  const closeBtnClass = immersive
    ? 'text-focus-muted hover:bg-accent hover:text-white'
    : 'text-secondary hover:bg-accent hover:text-white'

  return (
    <div
      className={`drag-region relative z-10 flex h-[38px] shrink-0 items-center justify-between border-b transition-colors duration-300 ${
        immersive
          ? 'border-transparent bg-transparent'
          : 'border-subtle/70 bg-sidebar/70 backdrop-blur-xl'
      }`}
    >
      {immersive ? (
        <div className="no-drag flex h-full items-center pl-4">
          <button
            type="button"
            data-testid="focus-exit"
            aria-label="退出专注"
            onClick={route.toggleFocus}
            className="inline-flex items-center gap-1.5 rounded-full border border-focus-border bg-focus-surface px-3 py-1 text-[12px] text-focus-fg backdrop-blur-md transition-colors hover:bg-focus-surface-hover"
          >
            <ChevronDown size={14} strokeWidth={1.85} />
            <span>退出专注</span>
          </button>
        </div>
      ) : (
        /* 左侧 240px 与侧栏精准对齐：左上角纯图形 iM 品牌标（点回推荐）+ 中间可拖拽留白 + 右沿前进/后退 */
        <div className="flex h-full w-[240px] shrink-0 items-center justify-between px-3">
          <button
            type="button"
            data-testid="titlebar-brand"
            aria-label="IMusic · 返回推荐"
            title="返回推荐"
            onClick={() => route.go(DeskRoute.Home)}
            className="no-drag group flex h-7 items-center rounded-lg px-1.5 transition-colors hover:bg-hover active:scale-95"
          >
            <BrandMark
              height={20}
              className="transition-opacity duration-200 group-hover:opacity-90"
            />
          </button>
          <div className="no-drag flex items-center">
            <NavHistoryControls />
          </div>
        </div>
      )}
      <div className="no-drag flex h-full items-center">
        {!immersive && (
          <>
            <button
              type="button"
              data-testid="titlebar-theme-toggle"
              data-theme-mode={themeMode}
              aria-label={themeTooltip}
              title={themeTooltip}
              onClick={() => {
                settings.setThemeMode(nextMode)
                showNotice(`已切换为${themeModeLabel(nextMode)}`, 1400)
              }}
              className="flex h-7 w-8 items-center justify-center rounded-md text-secondary transition-colors hover:bg-hover hover:text-primary"
            >
              <ThemeModeIcon mode={themeMode} />
            </button>
            <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-subtle/80" />
          </>
        )}
        <button
          type="button"
          aria-label="最小化"
          onClick={() => void api?.winMinimize()}
          className={`flex h-full w-[46px] items-center justify-center transition-colors ${controlBtnClass}`}
        >
          <Minus size={14} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          aria-label={maximized ? '还原' : '最大化'}
          onClick={() => {
            void api?.winMaximize()
            setMaximized((m) => !m)
          }}
          className={`flex h-full w-[46px] items-center justify-center transition-colors ${controlBtnClass}`}
        >
          {maximized ? (
            <Copy size={12} strokeWidth={1.75} />
          ) : (
            <Square size={12} strokeWidth={1.75} />
          )}
        </button>
        <button
          type="button"
          aria-label="关闭"
          onClick={() => void api?.winClose()}
          className={`flex h-full w-[46px] items-center justify-center transition-colors ${closeBtnClass}`}
        >
          <X size={15} strokeWidth={1.75} />
        </button>
      </div>
    </div>
  )
}
