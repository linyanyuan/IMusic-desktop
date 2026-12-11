/**
 * 更新弹窗 —— 移植自 Flutter lib/desktop/widgets/update_dialog.dart。
 *
 * 四种形态（发现新版本 / 正在下载 / 下载完成 / 更新失败）共用同一个外壳，
 * 文案与按钮顺序与 Dart 端逐一对齐。
 *
 * 加了 data-update-state / data-update-version 两个机器可读属性，
 * 便于 QA 探针断言状态机（同 LyricsDrawer 的 data-lyric-time 做法）。
 */

import { Modal } from './Modal'
import {
  clampProgressRatio,
  dismissUpdate,
  downloadUpdate,
  installAndQuit,
  isUpdateDialogVisible,
  skipCurrentUpdate,
  useUpdateState,
  type UpdateState,
} from '../state/update'

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatSpeed(bytesPerSec: number | null): string | null {
  if (bytesPerSec == null || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return null
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`
}

function progressPhaseLabel(phase: UpdateProgressPhase, mode: UpdateDownloadMode): string {
  if (phase === 'preparing') return '准备下载'
  if (phase === 'verifying') return '校验完整性'
  if (mode === 'diff') return '增量更新（仅下载变化部分）'
  return '下载完整安装包'
}

function resolveDialogTitle(state: UpdateState): string {
  if (state.kind === 'available') return `发现新版本 v${state.manifest.version}`
  if (state.kind === 'downloading') {
    return state.phase === 'verifying' ? '正在校验安装包' : '正在下载更新'
  }
  if (state.kind === 'downloaded') return '下载完成，可以更新'
  return '更新失败'
}

function ChangelogBox({ text, subtitle }: { text: string | null; subtitle?: string }) {
  return (
    <div className="space-y-2">
      {subtitle != null && <p className="text-[13px] text-accent">{subtitle}</p>}
      <div className="max-h-56 overflow-y-auto whitespace-pre-wrap rounded-md border border-subtle bg-hover p-3 text-[14px] leading-relaxed text-secondary">
        {text != null && text.trim().length > 0 ? text : '暂无更新说明'}
      </div>
    </div>
  )
}

function ProgressBody({
  received,
  total,
  phase,
  mode,
  speedBytesPerSec,
}: {
  received: number
  total: number | null
  phase: UpdateProgressPhase
  mode: UpdateDownloadMode
  speedBytesPerSec: number | null
}) {
  const ratio = phase === 'downloading' ? clampProgressRatio(received, total) : null
  const isIndeterminate = phase === 'preparing' || (phase === 'downloading' && ratio == null)
  let percent: number | null = null
  if (phase === 'verifying') percent = 100
  else if (ratio != null) percent = Math.round(ratio * 100)
  const speedText = phase === 'downloading' ? formatSpeed(speedBytesPerSec) : null
  const clampedReceived =
    total != null && total > 0 ? Math.min(Math.max(0, received), total) : Math.max(0, received)

  let detailText: string
  if (phase === 'preparing') {
    detailText = '正在连接下载服务器…'
  } else if (phase === 'verifying') {
    detailText = '正在校验安装包完整性…'
  } else if (ratio == null) {
    detailText = `已下载 ${formatSize(clampedReceived)}${speedText != null ? `  ·  ${speedText}` : ''}`
  } else {
    detailText = `已下载 ${formatSize(clampedReceived)} / ${formatSize(total ?? 0)}  ·  ${percent}%${
      speedText != null ? `  ·  ${speedText}` : ''
    }`
  }

  return (
    <div
      data-update-phase={phase}
      data-update-mode={mode}
      data-update-percent={percent != null ? String(percent) : ''}
      className="space-y-2.5"
    >
      <div className="flex items-center justify-between text-[12px] text-secondary">
        <span>{progressPhaseLabel(phase, mode)}</span>
        {percent != null && <span className="font-medium tabular-nums text-primary">{percent}%</span>}
      </div>
      <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-hover">
        {isIndeterminate ? (
          <div className="update-progress-indeterminate rounded-full bg-accent" />
        ) : (
          <div
            className={`h-full rounded-full bg-accent transition-[width] duration-200 ease-out ${
              phase === 'verifying' ? 'animate-pulse' : ''
            }`}
            style={{
              width: phase === 'verifying' ? '100%' : `${((ratio ?? 0) * 100).toFixed(1)}%`,
            }}
          />
        )}
      </div>
      <p className="text-[12px] tabular-nums text-secondary">{detailText}</p>
    </div>
  )
}

function Actions({
  onLeft,
  onSecondary,
  onPrimary,
}: {
  onLeft?: { label: string; action: string; onClick: () => void }
  onSecondary?: { label: string; action: string; onClick: () => void }
  onPrimary?: { label: string; action: string; onClick: () => void }
}) {
  return (
    <div className="flex items-center justify-between gap-2 pt-1">
      <div>
        {onLeft != null && (
          <button
            type="button"
            data-update-action={onLeft.action}
            onClick={onLeft.onClick}
            className="rounded-md px-2 py-2 text-[12px] text-secondary transition-colors hover:bg-hover hover:text-primary"
          >
            {onLeft.label}
          </button>
        )}
      </div>
      <div className="flex items-center gap-2">
        {onSecondary != null && (
          <button
            type="button"
            data-update-action={onSecondary.action}
            onClick={onSecondary.onClick}
            className="rounded-md px-3.5 py-2 text-[13px] text-secondary transition-colors hover:bg-hover"
          >
            {onSecondary.label}
          </button>
        )}
        {onPrimary != null && (
          <button
            type="button"
            data-update-action={onPrimary.action}
            onClick={onPrimary.onClick}
            className="rounded-md bg-accent px-4.5 py-2 text-[13px] font-medium text-white transition-opacity hover:opacity-90"
          >
            {onPrimary.label}
          </button>
        )}
      </div>
    </div>
  )
}

export function UpdateDialog() {
  const state = useUpdateState()
  // idle / checking / upToDate 或用户点「稍后」暂缓后不展示弹窗
  if (!isUpdateDialogVisible(state)) return null

  const title = resolveDialogTitle(state)

  return (
    <Modal open title={title} onClose={dismissUpdate} width={432}>
      <div data-update-state={state.kind} data-update-version={
        state.kind === 'available' || state.kind === 'downloading' || state.kind === 'downloaded'
          ? state.manifest.version
          : ''
      } className="space-y-5">
        {state.kind === 'available' && <ChangelogBox text={state.manifest.changelog} />}
        {state.kind === 'downloading' && (
          <ProgressBody
            received={state.received}
            total={state.total}
            phase={state.phase}
            mode={state.mode}
            speedBytesPerSec={state.speedBytesPerSec}
          />
        )}
        {state.kind === 'downloaded' && (
          <ChangelogBox
            text={state.manifest.changelog}
            subtitle="软件会退出并替换当前版本，完成后自动重新打开。"
          />
        )}
        {state.kind === 'error' && (
          <div className="rounded-md border border-subtle bg-hover p-3 text-[14px] leading-relaxed text-accent">
            {state.message}
          </div>
        )}

        {state.kind === 'available' && (
          <Actions
            onLeft={{ label: '跳过此版本', action: 'skip', onClick: skipCurrentUpdate }}
            onSecondary={{ label: '稍后', action: 'dismiss', onClick: dismissUpdate }}
            onPrimary={{
              label: '立即下载',
              action: 'download',
              onClick: () => void downloadUpdate(),
            }}
          />
        )}
        {state.kind === 'downloading' && (
          <Actions
            onSecondary={{ label: '取消', action: 'dismiss', onClick: dismissUpdate }}
          />
        )}
        {state.kind === 'downloaded' && (
          <Actions
            onSecondary={{ label: '稍后更新', action: 'dismiss', onClick: dismissUpdate }}
            onPrimary={{
              label: '立即更新并退出',
              action: 'install',
              onClick: () => void installAndQuit(),
            }}
          />
        )}
        {state.kind === 'error' && (
          <Actions
            onPrimary={{ label: '好的', action: 'dismiss', onClick: dismissUpdate }}
          />
        )}
      </div>
    </Modal>
  )
}
