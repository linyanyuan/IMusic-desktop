/**
 * 首次启动 / 首次登录「音乐口味选择」弹窗的状态机与展示分组 —— 纯逻辑可单测。
 *
 * 关键防护：
 * 1. 启动时必须等 `auth.restoreStoredAuth()` 落定后再判断是否弹游客弹窗，防止已登录老用户闪现游客弹窗；
 * 2. 登录/切号后必须等 `TasteSyncService` 首次云端 GET 落定（`status === 'synced'`），
 *    若云端已有偏好或已跳过则绝不弹窗；离线 `error` 时也不自动弹，避免本地覆盖云端；
 * 3. 记录本会话已处理/已评估的 `sessionKey`，防止用户在设置页手动点击「清除」时突兀弹窗；
 * 4. 与 `UpdateDialog` 严格互斥：更新弹窗可见时延后口味弹窗（不标记已处理），关闭后自动接续。
 */

import { useSyncExternalStore } from 'react'
import { shouldOfferTasteOnboarding, type TastePreferences } from '../services/tastePreferences'
import type { TasteSyncState } from '../services/tasteSync'
import { GENRES, type Genre } from './genres'

export interface TasteOnboardingGroup {
  id: 'mainstream' | 'style' | 'mood'
  label: string
  keys: readonly string[]
}

/** 17 项核心口味的三维轻量分组（严格 1:1 覆盖 GENRES，与服务端白名单一致） */
export const TASTE_ONBOARDING_GROUPS: readonly TasteOnboardingGroup[] = [
  {
    id: 'mainstream',
    label: '语种与主流',
    keys: ['pop', 'chinese', 'western', 'cantonese', 'japanese', 'korean'],
  },
  {
    id: 'style',
    label: '风格流派',
    keys: ['rock', 'electronic', 'folk', 'rap', 'rnb', 'jazz', 'classical', 'ancient'],
  },
  {
    id: 'mood',
    label: '氛围与主题',
    keys: ['healing', 'acg', 'focus'],
  },
] as const

const GENRE_BY_KEY = new Map<string, Genre>(GENRES.map((genre) => [genre.key, genre]))

export function genresForOnboardingGroup(group: TasteOnboardingGroup): Genre[] {
  const result: Genre[] = []
  for (const key of group.keys) {
    const genre = GENRE_BY_KEY.get(key)
    if (genre != null) result.push(genre)
  }
  return result
}

export function onboardingSessionKey(
  isLoggedIn: boolean,
  userId: number | null,
  sessionVersion: number,
): string {
  return isLoggedIn && userId != null ? `user:${userId}:v${sessionVersion}` : 'guest'
}

export interface TasteOnboardingDecisionInput {
  authBootstrapDone: boolean
  isLoggedIn: boolean
  userId: number | null
  sessionVersion: number
  tasteSyncStatus: TasteSyncState['status']
  preferences: TastePreferences
  updateDialogVisible: boolean
  handledSessionKeys: ReadonlySet<string>
}

export interface TasteOnboardingDecision {
  /** 是否立即弹出居中口味选择窗口 */
  shouldOpen: boolean
  /** 若当前会话已完成判定且无需弹出，应记入 handledSessionKeys，防止后续设置页点「清除」误弹 */
  shouldMarkHandled: boolean
  sessionKey: string
}

export function evaluateTasteOnboarding(
  input: TasteOnboardingDecisionInput,
): TasteOnboardingDecision {
  const sessionKey = onboardingSessionKey(input.isLoggedIn, input.userId, input.sessionVersion)
  if (!input.authBootstrapDone) {
    return { shouldOpen: false, shouldMarkHandled: false, sessionKey }
  }
  // 更新弹窗打开时延后，不标记已处理，等更新弹窗关闭后自动接续
  if (input.updateDialogVisible) {
    return { shouldOpen: false, shouldMarkHandled: false, sessionKey }
  }
  if (input.handledSessionKeys.has(sessionKey)) {
    return { shouldOpen: false, shouldMarkHandled: false, sessionKey }
  }
  // 退出登录或登录失效回到游客态（sessionVersion > 0）不是「首次启动 App」，绝不弹出游客首次引导
  if (!input.isLoggedIn && input.sessionVersion > 0) {
    return { shouldOpen: false, shouldMarkHandled: true, sessionKey }
  }
  // 已登录账号必须等云端首次 GET 落定（synced）才决策；syncing/error 均不抢跑
  if (input.isLoggedIn && input.userId != null && input.tasteSyncStatus !== 'synced') {
    return { shouldOpen: false, shouldMarkHandled: false, sessionKey }
  }
  if (shouldOfferTasteOnboarding(input.preferences)) {
    return { shouldOpen: true, shouldMarkHandled: false, sessionKey }
  }
  // 已有口味或已跳过 → 记为本会话已处理，避免用户在设置页手动点「清除」后突兀弹出首次引导
  return { shouldOpen: false, shouldMarkHandled: true, sessionKey }
}

// ---------------------------------------------------------------------------
// 启动认证恢复完成标记（Bootstrap 在 restoreStoredAuth 结束后触发）
// ---------------------------------------------------------------------------

let authBootstrapDone = false
const bootstrapListeners = new Set<() => void>()

export function markAuthBootstrapDone(): void {
  if (authBootstrapDone) return
  authBootstrapDone = true
  for (const listener of bootstrapListeners) listener()
}

export function isAuthBootstrapDone(): boolean {
  return authBootstrapDone
}

/** 仅用于测试重置 */
export function resetAuthBootstrapDoneForTests(): void {
  authBootstrapDone = false
  for (const listener of bootstrapListeners) listener()
}

function subscribeBootstrap(listener: () => void): () => void {
  bootstrapListeners.add(listener)
  return () => {
    bootstrapListeners.delete(listener)
  }
}

export function useAuthBootstrapDone(): boolean {
  return useSyncExternalStore(
    subscribeBootstrap,
    isAuthBootstrapDone,
    isAuthBootstrapDone,
  )
}
