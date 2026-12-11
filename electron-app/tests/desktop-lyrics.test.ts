// 桌面歌词展示纯逻辑单测：双语拆分、下一句回退、空歌词曲目副标、光学阴影与进度钳制

import assert from 'node:assert/strict'
import test from 'node:test'
import { parseLyrics, plainLyricLines } from '../src/state/lyrics'
import {
  buildActiveLyricShadow,
  buildSecondaryLyricShadow,
  computeSecondaryFontSize,
  formatDesktopSongLabel,
  resolveDesktopLyricsDisplay,
  splitLyricText,
} from '../src/lyrics-window/lyricsDisplay'

test('splitLyricText 正确拆分双语原文与译文，不把单行误判为译文', () => {
  assert.deepEqual(splitLyricText('Hello world\n你好世界'), {
    primary: 'Hello world',
    translation: '你好世界',
  })
  assert.deepEqual(splitLyricText('  只有一行歌词  '), {
    primary: '只有一行歌词',
    translation: null,
  })
  assert.deepEqual(splitLyricText('   '), {
    primary: '',
    translation: null,
  })
})

test('双语歌词优先在次行显示译文，单语歌词显示下一句原文', () => {
  const raw = '[00:05.00]First line\n第一句译文\n[00:10.00]Second line\n第二句译文\n[00:15.00]Third line'
  const lines = parseLyrics(raw)
  const plain = plainLyricLines(raw)

  const bilingual = resolveDesktopLyricsDisplay(
    { song: { title: 'Test', artist: 'Singer' }, lyrics: raw, currentTime: 6, duration: 120 },
    lines,
    plain,
    0,
  )
  assert.equal(bilingual.primaryText, 'First line')
  assert.equal(bilingual.secondaryText, '第一句译文')
  assert.equal(bilingual.secondaryKind, 'translation')
  assert.equal(bilingual.progressRatio, 0.05)

  // 无译文行回退展示下一句的首行（不拼入译文）
  const mono = resolveDesktopLyricsDisplay(
    { song: null, lyrics: '[00:05.00]Line A\n[00:10.00]Line B\nB 译文', currentTime: 6, duration: 60 },
    parseLyrics('[00:05.00]Line A\n[00:10.00]Line B\nB 译文'),
    plainLyricLines('[00:05.00]Line A\n[00:10.00]Line B\nB 译文'),
    0,
  )
  assert.equal(mono.primaryText, 'Line A')
  assert.equal(mono.secondaryText, 'Line B')
  assert.equal(mono.secondaryKind, 'next')
})

test('无歌词时保留「暂无歌词」并在次行展示当前播放曲目', () => {
  const display = resolveDesktopLyricsDisplay(
    { song: { title: '稻香', artist: '周杰伦' }, lyrics: '   ', currentTime: 30, duration: 200 },
    [],
    [],
    -1,
  )
  assert.equal(display.hasLyrics, false)
  assert.equal(display.primaryText, '暂无歌词')
  assert.equal(display.secondaryText, '稻香 · 周杰伦')
  assert.equal(display.secondaryKind, 'song')
  assert.equal(display.songLabel, '稻香 · 周杰伦')
  assert.equal(formatDesktopSongLabel({ name: '晴天' }), '晴天')
})

test('字号缩放与多层光学阴影保持合法输出', () => {
  assert.equal(computeSecondaryFontSize(22, 'translation'), 15)
  assert.equal(computeSecondaryFontSize(22, 'next'), 16)
  assert.equal(computeSecondaryFontSize(22, 'song'), 13)
  assert.ok(buildActiveLyricShadow('#1ED760', true, false).includes('color-mix'))
  assert.ok(!buildActiveLyricShadow('#1ED760', false, true).includes('color-mix'))
  assert.ok(buildSecondaryLyricShadow(false).includes('rgba(0, 0, 0'))
})
