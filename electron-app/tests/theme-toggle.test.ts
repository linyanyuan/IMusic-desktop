import assert from 'node:assert/strict'
import test from 'node:test'
import { nextThemeMode, themeModeLabel } from '../src/components/TitleBar'

test('TitleBar 主题三态循环：浅色 → 深色 → 跟随系统 → 浅色，且中文文案齐全', () => {
  assert.equal(nextThemeMode('light'), 'dark')
  assert.equal(nextThemeMode('dark'), 'system')
  assert.equal(nextThemeMode('system'), 'light')

  assert.equal(themeModeLabel('light'), '浅色模式')
  assert.equal(themeModeLabel('dark'), '深色模式')
  assert.equal(themeModeLabel('system'), '跟随系统')
})
