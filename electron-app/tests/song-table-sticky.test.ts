import assert from 'node:assert/strict'
import test from 'node:test'
import { isStickySentinelStuck } from '../src/components/SongTable'

test('isStickySentinelStuck：仅当哨兵滚出滚动容器顶边上方时进入吸顶态', () => {
  // 哨兵仍在视口内（未吸顶）
  assert.equal(isStickySentinelStuck(260, 38, true), false)
  assert.equal(isStickySentinelStuck(38, 38, true), false)

  // 哨兵在视口下方不可见（如高 Hero 占满小窗口，尚未滚到表头）—— 绝不能误触发吸顶
  assert.equal(isStickySentinelStuck(820, 38, false), false)

  // 哨兵刚好滚出容器顶边（含 1px 浮点/DPI 容差）—— 触发吸顶
  assert.equal(isStickySentinelStuck(38.5, 38, false), true)
  assert.equal(isStickySentinelStuck(38, 38, false), true)
  assert.equal(isStickySentinelStuck(-120, 38, false), true)
})
