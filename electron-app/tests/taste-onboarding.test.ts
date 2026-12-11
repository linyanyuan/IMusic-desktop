// 首次启动 / 首次登录「音乐口味选择」弹窗状态机与分组覆盖单测。

import assert from 'node:assert/strict'
import test from 'node:test'
import { GENRES } from '../src/state/genres'
import { DEFAULT_TASTE_PREFERENCES } from '../src/services/tastePreferences'
import {
  evaluateTasteOnboarding,
  genresForOnboardingGroup,
  isAuthBootstrapDone,
  markAuthBootstrapDone,
  onboardingSessionKey,
  resetAuthBootstrapDoneForTests,
  TASTE_ONBOARDING_GROUPS,
} from '../src/state/tasteOnboarding'

test('TASTE_ONBOARDING_GROUPS 严格 1:1 覆盖全部 17 项核心 GENRES，无遗漏无重复', () => {
  const groupedKeys = TASTE_ONBOARDING_GROUPS.flatMap((g) => [...g.keys])
  assert.equal(groupedKeys.length, GENRES.length, '分组总条目数必须等于 GENRES 长度')
  assert.equal(new Set(groupedKeys).size, GENRES.length, '分组内不能有重复口味 key')

  const validKeys = new Set(GENRES.map((g) => g.key))
  for (const key of groupedKeys) {
    assert.ok(validKeys.has(key), `未知口味 key: ${key}`)
  }

  const resolvedCount = TASTE_ONBOARDING_GROUPS.reduce(
    (sum, group) => sum + genresForOnboardingGroup(group).length,
    0,
  )
  assert.equal(resolvedCount, GENRES.length)
})

test('启动未完成认证恢复前绝不抢跑弹窗', () => {
  const decision = evaluateTasteOnboarding({
    authBootstrapDone: false,
    isLoggedIn: false,
    userId: null,
    sessionVersion: 0,
    tasteSyncStatus: 'guest',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(),
  })
  assert.equal(decision.shouldOpen, false)
  assert.equal(decision.shouldMarkHandled, false)
})

test('首次启动（游客无口味）自动弹窗；已选口味或已跳过不弹并标记本会话已处理', () => {
  const freshGuest = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: false,
    userId: null,
    sessionVersion: 0,
    tasteSyncStatus: 'guest',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(),
  })
  assert.equal(freshGuest.shouldOpen, true)
  assert.equal(freshGuest.sessionKey, 'guest')

  const chosenGuest = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: false,
    userId: null,
    sessionVersion: 0,
    tasteSyncStatus: 'guest',
    preferences: { genres: ['pop'], skipped: false, updatedAt: '2026-12-10T00:00:00.000Z' },
    updateDialogVisible: false,
    handledSessionKeys: new Set(),
  })
  assert.equal(chosenGuest.shouldOpen, false)
  assert.equal(chosenGuest.shouldMarkHandled, true)

  const skippedGuest = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: false,
    userId: null,
    sessionVersion: 0,
    tasteSyncStatus: 'guest',
    preferences: { genres: [], skipped: true, updatedAt: '2026-12-10T00:00:00.000Z' },
    updateDialogVisible: false,
    handledSessionKeys: new Set(),
  })
  assert.equal(skippedGuest.shouldOpen, false)
  assert.equal(skippedGuest.shouldMarkHandled, true)
})

test('登录/切号必须等云端 synced 才决策；syncing/error 不弹，新账号无口味弹出', () => {
  // 同步中不抢跑
  const syncing = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: true,
    userId: 101,
    sessionVersion: 1,
    tasteSyncStatus: 'syncing',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(['guest']),
  })
  assert.equal(syncing.shouldOpen, false)
  assert.equal(syncing.shouldMarkHandled, false)

  // 离线失败不自动弹（避免本地覆盖云端已有口味）
  const error = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: true,
    userId: 101,
    sessionVersion: 1,
    tasteSyncStatus: 'error',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(['guest']),
  })
  assert.equal(error.shouldOpen, false)
  assert.equal(error.shouldMarkHandled, false)

  // 同步落定且云端无偏好 → 弹窗
  const syncedEmpty = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: true,
    userId: 101,
    sessionVersion: 1,
    tasteSyncStatus: 'synced',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(['guest']),
  })
  assert.equal(syncedEmpty.shouldOpen, true)
  assert.equal(syncedEmpty.sessionKey, onboardingSessionKey(true, 101, 1))

  // 同步落定且云端已有偏好 → 不弹窗且标记本会话已处理（防止设置页点清除时突兀弹窗）
  const syncedExisting = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: true,
    userId: 101,
    sessionVersion: 1,
    tasteSyncStatus: 'synced',
    preferences: { genres: ['rock'], skipped: false, updatedAt: '2026-12-10T00:00:00.000Z' },
    updateDialogVisible: false,
    handledSessionKeys: new Set(['guest']),
  })
  assert.equal(syncedExisting.shouldOpen, false)
  assert.equal(syncedExisting.shouldMarkHandled, true)

  // 本会话已处理后即使在设置页清除了口味，也不再突兀弹出
  const clearedInSettings = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: true,
    userId: 101,
    sessionVersion: 1,
    tasteSyncStatus: 'synced',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(['guest', 'user:101:v1']),
  })
  assert.equal(clearedInSettings.shouldOpen, false)
})

test('UpdateDialog 可见时延后口味弹窗，且不标记已处理，更新弹窗关闭后可接续弹出', () => {
  const deferred = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: false,
    userId: null,
    sessionVersion: 0,
    tasteSyncStatus: 'guest',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: true,
    handledSessionKeys: new Set(),
  })
  assert.equal(deferred.shouldOpen, false)
  assert.equal(deferred.shouldMarkHandled, false)

  const resumed = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: false,
    userId: null,
    sessionVersion: 0,
    tasteSyncStatus: 'guest',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(),
  })
  assert.equal(resumed.shouldOpen, true)
})

test('退出登录回到游客态（sessionVersion > 0）绝不弹出首次游客口味引导', () => {
  const afterLogout = evaluateTasteOnboarding({
    authBootstrapDone: true,
    isLoggedIn: false,
    userId: null,
    sessionVersion: 1,
    tasteSyncStatus: 'guest',
    preferences: DEFAULT_TASTE_PREFERENCES,
    updateDialogVisible: false,
    handledSessionKeys: new Set(['user:101:v0']),
  })
  assert.equal(afterLogout.shouldOpen, false)
  assert.equal(afterLogout.shouldMarkHandled, true)
  assert.equal(afterLogout.sessionKey, 'guest')
})

test('markAuthBootstrapDone 状态切换与重置正确', () => {
  resetAuthBootstrapDoneForTests()
  assert.equal(isAuthBootstrapDone(), false)
  markAuthBootstrapDone()
  assert.equal(isAuthBootstrapDone(), true)
  resetAuthBootstrapDoneForTests()
  assert.equal(isAuthBootstrapDone(), false)
})
