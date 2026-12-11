// 鼠标侧键映射与跨源去重单测（Windows XButton1/2 DOM 与主进程 app-command 协同）

import assert from 'node:assert/strict'
import test from 'node:test'
import { createNavTriggerDeduper, mapMouseButtonToNavDirection } from '../src/state/navMouse'

test('MouseEvent.button 映射：3 为后退、4 为前进，其余按键忽略', () => {
  assert.equal(mapMouseButtonToNavDirection(0), null)
  assert.equal(mapMouseButtonToNavDirection(1), null)
  assert.equal(mapMouseButtonToNavDirection(2), null)
  assert.equal(mapMouseButtonToNavDirection(3), 'back')
  assert.equal(mapMouseButtonToNavDirection(4), 'forward')
  assert.equal(mapMouseButtonToNavDirection(5), null)
})

test('跨源同向在去重窗口内只触发一次（防止 DOM mouseup + app-command 双跳）', () => {
  const deduper = createNavTriggerDeduper(120)
  assert.equal(deduper.shouldTrigger('back', 'dom-mouse', 1000), true)
  assert.equal(deduper.shouldTrigger('back', 'ipc', 1020), false)
  // 超出窗口后恢复触发
  assert.equal(deduper.shouldTrigger('back', 'ipc', 1130), true)
})

test('同源快速连点不被吞掉，异向切换也不被拦截', () => {
  const deduper = createNavTriggerDeduper(120)
  assert.equal(deduper.shouldTrigger('back', 'dom-mouse', 2000), true)
  assert.equal(deduper.shouldTrigger('back', 'dom-mouse', 2050), true)
  assert.equal(deduper.shouldTrigger('forward', 'ipc', 2070), true)
})
