/**
 * IMusic 品牌折带「iM」纯图形矢量标 —— 提炼自应用图标 `app_icon.svg`。
 *
 * 专用于标题栏等小尺寸（18–28px）透底场景：
 * - 去除陶瓷白方底与大尺寸高斯模糊滤镜，避免在 OLED 暗色下产生贴纸感或在低 DPI 下发虚；
 * - 使用 `useId()` 隔离渐变 ID，支持多处同时挂载不冲突。
 */

import { useId } from 'react'

export interface BrandMarkProps {
  /** 图标渲染高度（px），宽度按原始 iM 折带比例（586:442）自适应 */
  height?: number
  className?: string
}

export function BrandMark({ height = 20, className }: BrandMarkProps) {
  const uid = useId().replace(/:/g, '')
  const width = Math.round((height * 586) / 442)

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={width}
      height={height}
      viewBox="216 286 586 442"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <radialGradient id={`${uid}-dot`} cx="34%" cy="28%" r="70%">
          <stop offset="0%" stopColor="#FF8A9B" />
          <stop offset="45%" stopColor="#FA233B" />
          <stop offset="100%" stopColor="#C20C2B" />
        </radialGradient>

        <linearGradient id={`${uid}-segI`} x1="20%" y1="0%" x2="80%" y2="100%">
          <stop offset="0%" stopColor="#FF5A70" />
          <stop offset="50%" stopColor="#FA233B" />
          <stop offset="100%" stopColor="#D40E30" />
        </linearGradient>

        <linearGradient id={`${uid}-mLeft`} x1="0%" y1="100%" x2="0%" y2="0%">
          <stop offset="0%" stopColor="#D91032" />
          <stop offset="55%" stopColor="#FA233B" />
          <stop offset="100%" stopColor="#FF4769" />
        </linearGradient>

        <linearGradient id={`${uid}-mLeftDiag`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#FF5272" />
          <stop offset="52%" stopColor="#F2226E" />
          <stop offset="100%" stopColor="#C91D8A" />
        </linearGradient>

        <linearGradient id={`${uid}-mRightDiag`} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#B81F8E" />
          <stop offset="55%" stopColor="#8C3AE0" />
          <stop offset="100%" stopColor="#6B5BF0" />
        </linearGradient>

        <linearGradient id={`${uid}-mRight`} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#7E5BFF" />
          <stop offset="52%" stopColor="#5B5CF0" />
          <stop offset="100%" stopColor="#3E6BF4" />
        </linearGradient>

        <linearGradient id={`${uid}-gloss`} x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.52" />
          <stop offset="50%" stopColor="#FFFFFF" stopOpacity="0.12" />
          <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>

      {/* i 圆点 */}
      <circle cx="272" cy="342" r="45" fill={`url(#${uid}-dot)`} />
      <ellipse
        cx="258"
        cy="326"
        rx="15"
        ry="10"
        transform="rotate(-28 258 326)"
        fill="#FFFFFF"
        opacity="0.58"
      />

      {/* i 竖干 */}
      <rect x="230" y="428" width="84" height="288" rx="42" fill={`url(#${uid}-segI)`} />
      <rect x="245" y="446" width="16" height="252" rx="8" fill={`url(#${uid}-gloss)`} />

      {/* M 左竖干 */}
      <rect x="382" y="308" width="84" height="408" rx="42" fill={`url(#${uid}-mLeft)`} />
      <rect
        x="397"
        y="326"
        width="16"
        height="372"
        rx="8"
        fill={`url(#${uid}-gloss)`}
        opacity="0.7"
      />

      {/* M 右斜折带（底层） */}
      <path
        d="M 588 564 L 748 350"
        fill="none"
        stroke={`url(#${uid}-mRightDiag)`}
        strokeWidth="84"
        strokeLinecap="round"
      />
      <path
        d="M 596 554 L 742 358"
        fill="none"
        stroke="#FFFFFF"
        strokeOpacity="0.24"
        strokeWidth="14"
        strokeLinecap="round"
      />

      {/* M 右竖干（中层，叠加极细暗色边缘体现折带深度） */}
      <rect x="706" y="308" width="84" height="408" rx="42" fill={`url(#${uid}-mRight)`} />
      <rect x="721" y="326" width="16" height="372" rx="8" fill={`url(#${uid}-gloss)`} />

      {/* M 左斜折带（顶层） */}
      <path
        d="M 424 350 L 588 564"
        fill="none"
        stroke={`url(#${uid}-mLeftDiag)`}
        strokeWidth="84"
        strokeLinecap="round"
      />
      <path
        d="M 430 348 L 580 546"
        fill="none"
        stroke="#FFFFFF"
        strokeOpacity="0.3"
        strokeWidth="14"
        strokeLinecap="round"
      />
    </svg>
  )
}
