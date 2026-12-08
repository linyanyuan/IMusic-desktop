// 首页展示格式化纯函数单测：播放量角标、动态问候语、日期副标。

import assert from 'node:assert/strict'
import test from 'node:test'
import { formatGreeting, formatPlayCount, formatTodayLabel } from '../src/state/format'

test('formatPlayCount：非正数与非有限数返回空串', () => {
  assert.equal(formatPlayCount(0), '')
  assert.equal(formatPlayCount(-1), '')
  assert.equal(formatPlayCount(-100_000), '')
  assert.equal(formatPlayCount(Number.NaN), '')
  assert.equal(formatPlayCount(Number.POSITIVE_INFINITY), '')
  assert.equal(formatPlayCount(Number.NEGATIVE_INFINITY), '')
})

test('formatPlayCount：小于 1 万返回整数字符串', () => {
  assert.equal(formatPlayCount(1), '1')
  assert.equal(formatPlayCount(420), '420')
  assert.equal(formatPlayCount(9999), '9999')
})

test('formatPlayCount：1 万到 100 万保留 1 位小数并去 .0', () => {
  assert.equal(formatPlayCount(10_000), '1万')
  assert.equal(formatPlayCount(12_000), '1.2万')
  assert.equal(formatPlayCount(12_500), '1.3万')
  assert.equal(formatPlayCount(99_999), '10万')
  assert.equal(formatPlayCount(999_949), '100万')
})

test('formatPlayCount：大于等于 100 万四舍五入取整', () => {
  assert.equal(formatPlayCount(1_000_000), '100万')
  assert.equal(formatPlayCount(2_100_000), '210万')
  assert.equal(formatPlayCount(2_156_000), '216万')
  assert.equal(formatPlayCount(12_345_678), '1235万')
})

test('formatGreeting：按小时分段覆盖全部边界', () => {
  const at = (hour: number) => new Date(2026, 11, 8, hour, 30, 0)
  assert.equal(formatGreeting(at(0)), '夜深了')
  assert.equal(formatGreeting(at(5)), '夜深了')
  assert.equal(formatGreeting(at(6)), '早上好')
  assert.equal(formatGreeting(at(11)), '早上好')
  assert.equal(formatGreeting(at(12)), '中午好')
  assert.equal(formatGreeting(at(13)), '中午好')
  assert.equal(formatGreeting(at(14)), '下午好')
  assert.equal(formatGreeting(at(17)), '下午好')
  assert.equal(formatGreeting(at(18)), '晚上好')
  assert.equal(formatGreeting(at(23)), '晚上好')
})

test('formatTodayLabel：输出「M月D日 星期X」格式', () => {
  assert.equal(formatTodayLabel(new Date(2026, 11, 8)), '12月8日 星期二')
  assert.equal(formatTodayLabel(new Date(2026, 0, 1)), '1月1日 星期四')
  assert.equal(formatTodayLabel(new Date(2026, 11, 6)), '12月6日 星期日')
})
