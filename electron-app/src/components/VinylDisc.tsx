/**
 * 黑胶唱盘 + 银白金属 S 形唱臂 —— 专注模式黑胶视觉组件。
 *
 * 设计灵感源自移动端 TurntableTonearm：
 * - 唱盘主体：深黑胶碟片 + 多重极细同心音槽 + 居中圆形专辑封面 + 唱片轴孔点；
 *   旋转层使用 .vinyl-disc-spin 与 .vinyl-paused（暂停就地停住，不回跳 0°）。
 * - 固定光影层：不随碟片旋转的对角斜向高光反射与外圈微弱玻璃光泽描边。
 * - 右上角金属唱臂（SVG，pointer-events-none，aria-hidden）：
 *   固定银白金属支点圆顶底座（带左上高光与深色轴点）盖在旋转 S 形臂杆之上；
 *   播放时落针在纹槽上（0deg），暂停时向外抬起（-22deg），纯 CSS 阻尼过渡。
 */

import { useId } from 'react'
import { Cover } from './Cover'

export interface VinylDiscProps {
  src: string | null
  playing: boolean
  size?: number
  seed?: string
  coverTestId?: string
  className?: string
}

/** 唱臂支点在 320×320 坐标系中的位置（比例 0.925, 0.09375 → 296, 30） */
const PIVOT_PCT_X = 92.5
const PIVOT_PCT_Y = 9.375

/** 同心音槽半径（320×320 坐标系：封面半径 ~99.2，碟片外径 159） */
const GROOVE_RADII = [
  104, 108, 111.5, 115, 118.5, 122, 125.5, 129, 132.5, 136, 139.5, 143, 146.5, 150, 153.5, 156,
]

export function VinylDisc({
  src,
  playing,
  size = 320,
  seed,
  coverTestId,
  className = '',
}: VinylDiscProps) {
  const uid = useId()
  const labelSize = Math.round(size * 0.62)
  const spindleOuter = Math.max(14, Math.round(size * 0.05))
  const spindleInner = Math.max(6, Math.round(size * 0.02))

  const idVinylBase = `${uid}-vinyl-base`
  const idVinylRim = `${uid}-vinyl-rim`
  const idSheenA = `${uid}-sheen-a`
  const idSheenB = `${uid}-sheen-b`
  const idSheenMask = `${uid}-sheen-mask`
  const idArmMetal = `${uid}-arm-metal`
  const idHeadMetal = `${uid}-head-metal`
  const idDomeMetal = `${uid}-dome-metal`

  return (
    <div
      style={{ width: size, height: size }}
      className={`relative select-none ${className}`}
    >
      {/* 唱盘外壳：柔和投影（不加 overflow-hidden，以免裁切右上角唱臂） */}
      <div className="relative h-full w-full rounded-full shadow-[0_28px_72px_rgba(0,0,0,0.58)]">
        {/* 旋转层：黑胶碟片 + 同心音槽 + 圆形专辑封面 + 轴孔 */}
        <div
          className={`vinyl-disc-spin relative h-full w-full rounded-full ${
            playing ? '' : 'vinyl-paused'
          }`}
        >
          <svg
            viewBox="0 0 320 320"
            width={size}
            height={size}
            aria-hidden="true"
            className="pointer-events-none block h-full w-full rounded-full"
          >
            <defs>
              <radialGradient id={idVinylBase} cx="50%" cy="50%" r="50%">
                <stop offset="0%" stopColor="#1b1c20" />
                <stop offset="62%" stopColor="#121317" />
                <stop offset="86%" stopColor="#0b0c0f" />
                <stop offset="97%" stopColor="#17181d" />
                <stop offset="100%" stopColor="#090a0d" />
              </radialGradient>
            </defs>

            {/* 深黑胶本体 */}
            <circle cx="160" cy="160" r="159.5" fill={`url(#${idVinylBase})`} />

            {/* 多重极细同心音槽 */}
            {GROOVE_RADII.map((r, index) => (
              <circle
                key={r}
                cx="160"
                cy="160"
                r={r}
                fill="none"
                stroke={index % 2 === 0 ? 'rgba(255,255,255,0.055)' : 'rgba(0,0,0,0.42)'}
                strokeWidth={index === 0 || index === GROOVE_RADII.length - 1 ? 0.9 : 0.65}
              />
            ))}

            {/* 封面标签外圈轻微压槽 */}
            <circle
              cx="160"
              cy="160"
              r="101.2"
              fill="none"
              stroke="rgba(255,255,255,0.1)"
              strokeWidth="0.9"
            />
          </svg>

          {/* 居中圆形专辑封面（约盘面 62% 直径） */}
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="relative rounded-full ring-[3px] ring-black/75">
              <Cover
                testid={coverTestId}
                src={src}
                size={labelSize}
                radius="rounded-full"
                seed={seed}
                iconSize={44}
              />
              {/* 唱片中心轴孔点 */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center"
              >
                <div
                  style={{ width: spindleOuter, height: spindleOuter }}
                  className="flex items-center justify-center rounded-full bg-focus-bg/85 ring-1 ring-white/25 backdrop-blur-sm"
                >
                  <div
                    style={{ width: spindleInner, height: spindleInner }}
                    className="rounded-full bg-focus-bg ring-1 ring-white/35"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 固定顶层光影：不随碟片旋转的对角斜向高光与玻璃光泽外缘 */}
        <svg
          viewBox="0 0 320 320"
          width={size}
          height={size}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 h-full w-full rounded-full"
        >
          <defs>
            <linearGradient id={idSheenA} x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="rgba(255,255,255,0)" />
              <stop offset="42%" stopColor="rgba(255,255,255,0.03)" />
              <stop offset="50%" stopColor="rgba(255,255,255,0.13)" />
              <stop offset="58%" stopColor="rgba(255,255,255,0.03)" />
              <stop offset="100%" stopColor="rgba(255,255,255,0)" />
            </linearGradient>
            <linearGradient id={idSheenB} x1="100%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="rgba(255,255,255,0)" />
              <stop offset="46%" stopColor="rgba(255,255,255,0.025)" />
              <stop offset="50%" stopColor="rgba(255,255,255,0.075)" />
              <stop offset="54%" stopColor="rgba(255,255,255,0.025)" />
              <stop offset="100%" stopColor="rgba(255,255,255,0)" />
            </linearGradient>
            <linearGradient id={idVinylRim} x1="15%" y1="10%" x2="85%" y2="90%">
              <stop offset="0%" stopColor="rgba(255,255,255,0.28)" />
              <stop offset="45%" stopColor="rgba(255,255,255,0.07)" />
              <stop offset="100%" stopColor="rgba(255,255,255,0.18)" />
            </linearGradient>
            {/* 仅在黑胶纹槽环形区域叠加反射光，避免冲淡中心专辑封面 */}
            <mask id={idSheenMask}>
              <circle cx="160" cy="160" r="159" fill="white" />
              <circle cx="160" cy="160" r="100.5" fill="black" />
            </mask>
          </defs>

          <g mask={`url(#${idSheenMask})`}>
            <circle cx="160" cy="160" r="159" fill={`url(#${idSheenA})`} />
            <circle cx="160" cy="160" r="159" fill={`url(#${idSheenB})`} />
          </g>

          {/* 外圈细腻玻璃光泽描边 */}
          <circle
            cx="160"
            cy="160"
            r="159"
            fill="none"
            stroke={`url(#${idVinylRim})`}
            strokeWidth="1.25"
          />
        </svg>
      </div>

      {/* 右上角银白金属 S 形唱臂 —— 旋转臂杆层（绕支点 92.5% 9.375% 旋转） */}
      <svg
        viewBox="0 0 320 320"
        width={size}
        height={size}
        aria-hidden="true"
        style={{
          transformOrigin: `${PIVOT_PCT_X}% ${PIVOT_PCT_Y}%`,
          transform: playing ? 'rotate(0deg)' : 'rotate(-22deg)',
        }}
        className="pointer-events-none absolute inset-0 overflow-visible transition-transform duration-500 ease-out motion-reduce:transition-none"
      >
        <defs>
          <linearGradient id={idArmMetal} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="38%" stopColor="#F0F3F8" />
            <stop offset="72%" stopColor="#D3D9E4" />
            <stop offset="100%" stopColor="#A9B2C2" />
          </linearGradient>
          <linearGradient id={idHeadMetal} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="45%" stopColor="#EDF1F7" />
            <stop offset="82%" stopColor="#D5DCE7" />
            <stop offset="100%" stopColor="#B8C1D0" />
          </linearGradient>
        </defs>

        {/* 唱臂柔和投影（在黑胶上落出轻微景深） */}
        <g opacity={playing ? 0.36 : 0.18} transform="translate(2.5 5)">
          <path
            d="M 297.5 23 C 296.5 44, 300 66, 297.5 85 C 295.5 101, 289 116, 282 132"
            fill="none"
            stroke="black"
            strokeWidth="6.4"
            strokeLinecap="round"
          />
          <rect
            x="273"
            y="128"
            width="13"
            height="22"
            rx="3.2"
            fill="black"
            transform="rotate(22 279.5 139)"
          />
        </g>

        {/* 流线型 S 形银白金属臂杆（尾端藏进上方固定支点圆顶之下） */}
        <path
          d="M 297.5 23 C 296.5 44, 300 66, 297.5 85 C 295.5 101, 289 116, 282 132"
          fill="none"
          stroke={`url(#${idArmMetal})`}
          strokeWidth="6.2"
          strokeLinecap="round"
        />
        {/* 臂杆迎光细高光 */}
        <path
          d="M 296.3 25 C 295.3 44, 298.8 66, 296.3 85 C 294.3 101, 287.8 115, 281.2 130"
          fill="none"
          stroke="rgba(255,255,255,0.72)"
          strokeWidth="1.2"
          strokeLinecap="round"
        />

        {/* 倾斜唱头与细唱针 */}
        <g transform="rotate(22 279.5 139)">
          {/* 细唱针 */}
          <line
            x1="279.5"
            y1="149"
            x2="279.5"
            y2="157.5"
            stroke="rgba(18,22,30,0.72)"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          {/* 唱头外壳 */}
          <rect
            x="273"
            y="127.5"
            width="13"
            height="22"
            rx="3.2"
            fill={`url(#${idHeadMetal})`}
            stroke="rgba(12,15,22,0.34)"
            strokeWidth="0.9"
          />
          {/* 唱头顶部高光条 */}
          <rect
            x="275.4"
            y="130.5"
            width="3.2"
            height="10"
            rx="1.6"
            fill="rgba(255,255,255,0.76)"
          />
          {/* 唱头侧面指形小拉手 */}
          <path
            d="M 286 135 L 290.5 133.5"
            stroke={`url(#${idArmMetal})`}
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          {/* 针尖落点 */}
          <circle
            cx="279.5"
            cy="157.5"
            r="1.9"
            fill="white"
            stroke="rgba(12,15,22,0.45)"
            strokeWidth="0.8"
          />
        </g>
      </svg>

      {/* 固定支点圆顶底座（后绘制，盖住臂杆尾端，不随臂旋转） */}
      <svg
        viewBox="0 0 320 320"
        width={size}
        height={size}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 overflow-visible"
      >
        <defs>
          <radialGradient id={idDomeMetal} cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#FFFFFF" />
            <stop offset="52%" stopColor="#EEF1F7" />
            <stop offset="100%" stopColor="#BAC2D0" />
          </radialGradient>
        </defs>

        {/* 底座柔和暗晕投影 */}
        <circle cx="296" cy="30.5" r="16.5" fill="rgba(4,6,10,0.32)" />
        {/* 银白金属圆顶 */}
        <circle
          cx="296"
          cy="30"
          r="12"
          fill={`url(#${idDomeMetal})`}
          stroke="rgba(10,13,19,0.36)"
          strokeWidth="0.9"
        />
        {/* 左上高光点 */}
        <circle cx="292.2" cy="26.2" r="3.4" fill="rgba(255,255,255,0.78)" />
        {/* 中心深色轴点 */}
        <circle cx="296" cy="30" r="2.6" fill="rgba(18,22,30,0.58)" />
      </svg>
    </div>
  )
}
