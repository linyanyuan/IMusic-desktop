/**
 * 歌词精准匹配管线测试：覆盖 lyricText、lyricMatch、bilibiliLyrics 与 lyricResolver。
 * 全部纯函数/结构化替身测试，不依赖网络与并行改造中的具体 provider 类。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { isUsableLyric, plainLyricText } from '../src/services/lyricText'
import {
  chooseLyricCandidate,
  chooseReferenceCandidate,
  decodeHtmlEntities,
  detectVersionKinds,
  normalizeLyricTitle,
  parseBilibiliTitle,
  quotedTitles,
  type LyricCandidate,
} from '../src/services/lyricMatch'
import {
  BILIBILI_LYRICS_ALGORITHM,
  assembleTimelineLyrics,
  bilibiliLyricsCacheFields,
  buildBilibiliLyricPlan,
  estimateTimelineSegments,
  extractNumberedTrackList,
  isMeaningfulPartTitle,
  parseChapterPoints,
  parseDescriptionTimeline,
  resolvePaginatedTitle,
  reusableBilibiliLyrics,
  segmentHasTimedLines,
  type BilibiliLyricContext,
} from '../src/services/bilibiliLyrics'
import {
  NeteaseLyricsResolver,
  neteaseLyricProviderLabel,
  normalizeNeteaseSongId,
} from '../src/services/lyricResolver'

// ================= 1. lyricText =================

test('isUsableLyric 拒收占位/元信息/纯署名，接收包含真实正文的歌词', () => {
  assert.equal(isUsableLyric(''), false)
  assert.equal(isUsableLyric('   \n  '), false)
  assert.equal(isUsableLyric('NULL'), false)
  assert.equal(isUsableLyric('undefined'), false)
  assert.equal(isUsableLyric('[ti:晴天]\n[ar:周杰伦]'), false)
  assert.equal(isUsableLyric('[00:00.00]纯音乐，请欣赏'), false)
  assert.equal(isUsableLyric('[00:00.00]作词 : 周杰伦\n[00:01.00]作曲：周杰伦\n[00:02.00]纯音乐'), false)
  assert.equal(isUsableLyric('[00:00.00]作词 : 周杰伦\n[00:10.00]故事的小黄花'), true)
  assert.equal(isUsableLyric('从出生那年就飘着'), true)
})

test('plainLyricText 剥离元信息、时间戳与署名行', () => {
  const raw = [
    '[ti:晴天]',
    '[00:00.00]作词 : 周杰伦',
    '[00:01.00]Composer: Jay Chou',
    '[00:10.00]故事的小黄花',
    '[00:14.50]从出生那年就飘着',
  ].join('\n')
  assert.equal(plainLyricText(raw), '故事的小黄花\n从出生那年就飘着')
})

// ================= 2. lyricMatch =================

function makeCandidate(patch: Partial<LyricCandidate> = {}): LyricCandidate {
  return {
    neteaseId: '186016',
    title: '晴天',
    artist: '周杰伦',
    durationMs: 269_000,
    album: '叶惠美',
    options: [{ provider: 'netease', lyricId: '186016' }],
    ...patch,
  }
}

function targetOf(rawTitle: string, durationMs: number) {
  const parsed = parseBilibiliTitle(rawTitle)
  return {
    titles: [parsed.title, ...parsed.alternateTitles],
    artistHints: parsed.artistHints,
    artistCandidates: parsed.artistCandidates,
    versions: parsed.versions,
    durationMs,
  }
}

test('decodeHtmlEntities 与防正则回溯：实体正常解码、越界代理区保留、长重复标记有界完成', () => {
  assert.equal(decodeHtmlEntities('A &amp; B &#x26; &#38; &#xD800;'), 'A & B & & &#xD800;')
  const repeated = '官方MV '.repeat(24)
  const started = performance.now()
  assert.equal(normalizeLyricTitle(`晴天 ${repeated}!`), `晴天${'官方mv'.repeat(24)}`)
  assert.ok(performance.now() - started < 1000)
  assert.equal(normalizeLyricTitle(`晴天 ${repeated}Live 无损音质`), '晴天')
  assert.equal(normalizeLyricTitle('Live Forever'), 'liveforever')
})

test('parseBilibiliTitle 保留拉丁词内连字符与多语种文字，过滤格式标签与角色词', () => {
  const parsed = parseBilibiliTitle('【4K修复】i-dle - 퀸카 (Queencard) 官方MV')
  assert.ok(parsed.searchTitles.includes('i-dle'))
  assert.ok(parsed.searchTitles.includes('퀸카'))
  assert.ok(parsed.searchTitles.includes('Queencard'))
  assert.equal(parsed.artistHints.includes('4K修复'), false)

  const roleTitle = parseBilibiliTitle('【起风了】歌手')
  assert.equal(roleTitle.title, '起风了')
  assert.equal(roleTitle.artistHints.length, 0)
})

test('chooseLyricCandidate：标题/歌手/版本/时长硬条件与并列歧义', () => {
  // 精确命中
  const exact = chooseLyricCandidate(targetOf('【4K修复】晴天-周杰伦 高音质', 269_000), [
    makeCandidate(),
  ])
  assert.equal(exact.candidate?.neteaseId, '186016')
  assert.equal(exact.ambiguous, false)

  // 版本冲突拒绝（双向）
  assert.equal(detectVersionKinds('晴天 (Live)').includes('live'), true)
  assert.equal(chooseLyricCandidate(targetOf('晴天 (Live)', 269_000), [makeCandidate()]).candidate, null)
  assert.equal(
    chooseLyricCandidate(targetOf('晴天', 269_000), [makeCandidate({ title: '晴天 (Live)' })]).candidate,
    null,
  )
  assert.equal(chooseLyricCandidate(targetOf('晴天-女声版', 269_000), [makeCandidate()]).candidate, null)

  // 歌手提示冲突拒绝
  assert.equal(
    chooseLyricCandidate(targetOf('【周杰伦】晴天', 269_000), [makeCandidate({ artist: '林俊杰' })])
      .candidate,
    null,
  )

  // 已知时长超界拒绝；缺时长不拒绝但也不给不同标题凑分
  assert.equal(
    chooseLyricCandidate(targetOf('晴天', 269_000), [makeCandidate({ durationMs: 400_000 })]).candidate,
    null,
  )
  assert.equal(
    chooseLyricCandidate(targetOf('晴天', 0), [makeCandidate({ durationMs: 0 })]).candidate?.neteaseId,
    '186016',
  )
  assert.equal(
    chooseLyricCandidate(targetOf('晴天', 0), [
      makeCandidate({ neteaseId: '2', title: '七里香', durationMs: 0 }),
    ]).candidate,
    null,
  )

  // 同歌手重发合并后选时长最接近的一条，且合并备用取词来源
  const multiRelease = chooseLyricCandidate(
    targetOf('【4K修复】周杰伦《大海》', 273_000),
    [
      makeCandidate({
        neteaseId: '188057',
        title: '大海',
        durationMs: 280_026,
        options: [{ provider: 'netease', lyricId: '188057' }],
      }),
      makeCandidate({
        neteaseId: '3382785819',
        title: '大海',
        durationMs: 271_905,
        options: [{ provider: 'chksz', lyricId: '3382785819' }],
      }),
    ],
  )
  assert.equal(multiRelease.ambiguous, false)
  assert.equal(multiRelease.candidate?.neteaseId, '3382785819')
  assert.equal(multiRelease.candidate?.options.length, 2)

  // 不同艺人接近并列 → 判歧义
  const tie = chooseLyricCandidate(targetOf('晴天', 269_000), [
    makeCandidate({ neteaseId: '11', title: '晴天', artist: 'A', durationMs: 269_000 }),
    makeCandidate({ neteaseId: '12', title: '晴天', artist: 'B', durationMs: 277_000 }),
  ])
  assert.equal(tie.candidate, null)
  assert.equal(tie.ambiguous, true)

  // 候选括号别名精确匹配
  const alias = chooseLyricCandidate(targetOf("You're Pitiful", 200_000), [
    makeCandidate({
      neteaseId: '',
      title: "짠해 (You're pitiful)",
      artist: 'FIESTAR',
      durationMs: 200_000,
      options: [{ provider: 'meting', lyricId: 'meting:tencent:abc' }],
    }),
  ])
  assert.equal(alias.candidate?.options[0]?.lyricId, 'meting:tencent:abc')
})

test('chooseReferenceCandidate 仅在无歌手硬提示时返回最高分 exact 候选', () => {
  const candidates = [
    makeCandidate({ neteaseId: '11', title: '晴天', artist: 'A', durationMs: 269_000 }),
    makeCandidate({ neteaseId: '12', title: '晴天', artist: 'B', durationMs: 275_000 }),
  ]
  assert.equal(chooseReferenceCandidate(targetOf('晴天', 269_000), candidates)?.neteaseId, '11')
  assert.equal(chooseReferenceCandidate(targetOf('【周杰伦】晴天', 269_000), candidates), null)
})

// ================= 3. bilibiliLyrics =================

function makeContext(patch: Partial<BilibiliLyricContext> = {}): BilibiliLyricContext {
  return {
    bvid: 'BV1xx411c7mD',
    cid: '111',
    page: 1,
    pageCount: 1,
    parentTitle: '晴天',
    partTitle: '晴天',
    description: '',
    pageDurationMs: 269_000,
    chapters: [],
    ...patch,
  }
}

test('parseChapterPoints 解析 view_points 并拒绝越界/倒序/明显重叠/单段', () => {
  const valid = parseChapterPoints(
    [
      { from: 0, to: 40, content: '开头' },
      { from: 40, to: 136, content: '晴天' },
      { from: 136, to: 200, content: '七里香' },
    ],
    200_000,
  )
  assert.deepEqual(
    valid.map((c) => [c.startMs, c.endMs, c.title]),
    [
      [0, 40_000, '开头'],
      [40_000, 136_000, '晴天'],
      [136_000, 200_000, '七里香'],
    ],
  )
  assert.deepEqual(parseChapterPoints([{ from: 0, to: 10, content: 'a' }], 20_000), [])
  assert.deepEqual(
    parseChapterPoints(
      [
        { from: 0, to: 50, content: 'a' },
        { from: 10, to: 60, content: 'b' },
      ],
      60_000,
    ),
    [],
  )
  assert.deepEqual(
    parseChapterPoints(
      [
        { from: 20, to: 30, content: 'b' },
        { from: 0, to: 10, content: 'a' },
      ],
      60_000,
    ),
    [],
  )
  assert.deepEqual(
    parseChapterPoints(
      [
        { from: 0, to: 10, content: 'a' },
        { from: 10, to: 30, content: 'b' },
      ],
      20_000,
    ),
    [],
  )
})

test('parseDescriptionTimeline 支持常见格式并拒绝乱序/重复/越界', () => {
  const chapters = parseDescriptionTimeline(
    ['00:00 前奏', '[01:30] 晴天', '00:03:20 - 七里香', '无关说明'].join('\n'),
    260_000,
  )
  assert.deepEqual(
    chapters.map((c) => [c.startMs, c.endMs, c.title]),
    [
      [0, 90_000, '前奏'],
      [90_000, 200_000, '晴天'],
      [200_000, 260_000, '七里香'],
    ],
  )
  // 未知时长时末段 endMs 为 Infinity
  const openEnd = parseDescriptionTimeline('00:00 A\n01:00 B', 0)
  assert.equal(openEnd[1]?.endMs, Number.POSITIVE_INFINITY)

  assert.deepEqual(parseDescriptionTimeline('00:10 A\n00:10 B', 120_000), [])
  assert.deepEqual(parseDescriptionTimeline('00:10 A\n05:00 B', 120_000), [])
  assert.deepEqual(parseDescriptionTimeline('02:00 A\n01:00 B', 120_000), [])
})

test('extractNumberedTrackList、isMeaningfulPartTitle 与 resolvePaginatedTitle', () => {
  assert.deepEqual(extractNumberedTrackList('1. 晴天\n2. 七里香\n3. 夜曲'), ['晴天', '七里香', '夜曲'])
  assert.deepEqual(extractNumberedTrackList('1. 晴天\n3. 夜曲'), [])

  assert.equal(isMeaningfulPartTitle('P1', '合集'), false)
  assert.equal(isMeaningfulPartTitle('视频_3840x2160_alq-13_Mux', '晴天'), false)
  assert.equal(isMeaningfulPartTitle('video_1080p_h.264.mp4', '晴天'), false)
  assert.equal(isMeaningfulPartTitle('晴天', '晴天'), false)
  assert.equal(isMeaningfulPartTitle('02 七里香', '合集'), true)

  assert.equal(
    resolvePaginatedTitle(
      makeContext({ page: 2, pageCount: 3, parentTitle: '合集', partTitle: '02 七里香' }),
    ),
    '02 七里香',
  )
  assert.equal(
    resolvePaginatedTitle(
      makeContext({
        page: 2,
        pageCount: 2,
        parentTitle: '《晴天》《晴天》',
        partTitle: 'P2',
      }),
    ),
    '晴天',
  )
  assert.equal(quotedTitles('《晴天》《晴天》').length, 2, '重复曲目不能被去重丢失')
  assert.equal(
    resolvePaginatedTitle(
      makeContext({
        page: 1,
        pageCount: 3,
        parentTitle: '《晴天》《七里香》',
        partTitle: 'P1',
      }),
    ),
    null,
    '数量不符绝不盲配',
  )
})

test('buildBilibiliLyricPlan、estimateTimelineSegments 与 assembleTimelineLyrics', () => {
  const timelinePlan = buildBilibiliLyricPlan(
    makeContext({
      parentTitle: '合集',
      partTitle: '合集',
      description: '00:00 晴天\n04:00 七里香',
      pageDurationMs: 500_000,
    }),
  )
  assert.equal(timelinePlan.kind, 'timeline')
  assert.equal(timelinePlan.segments.length, 2)

  const estimatedPlan = buildBilibiliLyricPlan(
    makeContext({ parentTitle: '《晴天》《七里香》', partTitle: 'P1' }),
  )
  assert.equal(estimatedPlan.kind, 'estimated')
  assert.deepEqual(estimatedPlan.trackTitles, ['晴天', '七里香'])

  assert.equal(estimateTimelineSegments([200_000, 200_000], 410_000)?.length, 2)
  assert.equal(estimateTimelineSegments([200_000, 200_000], 600_000), null)
  assert.equal(estimateTimelineSegments([200_000, 0], 200_000), null)

  // 边界平移、裁切、空档清屏与无时间戳翻译不误粘
  const assembled = assembleTimelineLyrics([
    {
      startMs: 10_000,
      endMs: 30_000,
      lyrics: '[00:05.00]第一句\n第一句翻译\n[00:25.00]越界句\n越界翻译',
    },
    {
      startMs: 40_000,
      endMs: 60_000,
      lyrics: '[00:02.00]第二首第一句',
    },
  ])
  assert.equal(assembled.includes('[00:15.00]第一句\n第一句翻译'), true)
  assert.equal(assembled.includes('越界句'), false)
  assert.equal(assembled.includes('越界翻译'), false)
  assert.equal(assembled.includes('[00:30.00]'), true, '空档起点应插入清屏时间戳')
  assert.equal(assembled.includes('[00:42.00]第二首第一句'), true)
  assert.equal(segmentHasTimedLines('[00:05.00]有效行', 0, 10_000), true)
  assert.equal(segmentHasTimedLines('无时间戳纯文本', 0, 10_000), false)
})

test('reusableBilibiliLyrics 严格校验算法版本、估算标记及 bvid/page/cid', () => {
  const ctx = makeContext({ bvid: 'BV1abc', cid: '999', page: 2 })
  const fields = bilibiliLyricsCacheFields(ctx, 'single')
  const validSong = {
    id: 'bilibili:BV1abc:p2',
    lyrics: '[00:01.00]歌词',
    ...fields,
  }
  assert.equal(reusableBilibiliLyrics(validSong, ctx), '[00:01.00]歌词')
  assert.equal(reusableBilibiliLyrics({ ...validSong, lyricsAlgorithm: 'v1' }, ctx), '')
  assert.equal(reusableBilibiliLyrics({ ...validSong, lyricsEstimated: true }, ctx), '')
  assert.equal(
    reusableBilibiliLyrics(validSong, { ...ctx, cid: '1000' }),
    '',
    'cid 变化（换源/重传）不可复用',
  )
  assert.equal(
    reusableBilibiliLyrics(validSong, null),
    '[00:01.00]歌词',
    'context 为 null（离线模式）时退回 bvid/page 校验',
  )
  assert.equal(fields['lyricsAlgorithm'], BILIBILI_LYRICS_ALGORITHM)
})

// ================= 4. lyricResolver =================

test('normalizeNeteaseSongId 与 neteaseLyricProviderLabel 规范化网易云身份', () => {
  assert.equal(normalizeNeteaseSongId('186016'), '186016')
  assert.equal(normalizeNeteaseSongId('gdstudio:netease:186016'), '186016')
  assert.equal(normalizeNeteaseSongId('chksz:163:186016'), '186016')
  assert.equal(normalizeNeteaseSongId('gdstudio:kugou:186016'), '')
  assert.equal(normalizeNeteaseSongId('chksz:qq:0039'), '')
  assert.equal(normalizeNeteaseSongId('bilibili:BV1xx'), '')
  assert.equal(normalizeNeteaseSongId(''), '')

  assert.equal(neteaseLyricProviderLabel('netease'), '网易云')
  assert.equal(neteaseLyricProviderLabel('gdstudio'), 'GDStudio · 网易云')
  assert.equal(neteaseLyricProviderLabel('chksz'), 'ChKSz')
})

test('NeteaseLyricsResolver：原站命中时不触发备源，命中结果进入缓存且受 cacheLimit 约束', async () => {
  let neteaseCalls = 0
  let gdCalls = 0
  let chkszCalls = 0
  const resolver = new NeteaseLyricsResolver({
    netease: {
      getLyric: async (id) => {
        neteaseCalls += 1
        return `[00:01.00]原站歌词 ${id}`
      },
    },
    gdStudio: {
      getLyric: async () => {
        gdCalls += 1
        return '[00:01.00]GD歌词'
      },
    },
    resolveChksz: () => ({
      getLyrics: async () => {
        chkszCalls += 1
        return '[00:01.00]ChKSz歌词'
      },
    }),
    hedgeMs: 200,
    cacheLimit: 2,
  })

  const first = await resolver.resolve({ songId: 'gdstudio:netease:101' })
  assert.equal(first.provider, 'netease')
  assert.equal(first.lyrics, '[00:01.00]原站歌词 101')
  assert.equal(gdCalls, 0)
  assert.equal(chkszCalls, 0)

  // 同 id 命中内存缓存
  const cached = await resolver.resolve({ songId: 'chksz:163:101' })
  assert.equal(cached.lyrics, '[00:01.00]原站歌词 101')
  assert.equal(neteaseCalls, 1)

  // 超过 cacheLimit 时淘汰最早条目
  await resolver.resolve({ songId: '102' })
  await resolver.resolve({ songId: '103' })
  assert.deepEqual(resolver.cachedSongIds(), ['102', '103'])
})

test('NeteaseLyricsResolver：原站无词/报错时自动切 GDStudio 与 ChKSz，且透传 lyricId', async () => {
  let seenGdLyricId = ''
  let seenChkszId = ''
  const resolver = new NeteaseLyricsResolver({
    netease: {
      getLyric: async () => '[00:00.00]纯音乐，请欣赏',
    },
    gdStudio: {
      getLyric: async ({ lyricId }) => {
        seenGdLyricId = lyricId
        throw new Error('HTTP 403')
      },
    },
    resolveChksz: () => ({
      getLyrics: async (song) => {
        seenChkszId = String(song['id'] ?? '')
        return '[00:01.00]ChKSz 兜底歌词'
      },
    }),
    hedgeMs: 50,
  })

  const res = await resolver.resolve({ songId: '167827', lyricId: 'custom-lyric-id' })
  assert.equal(res.provider, 'chksz')
  assert.equal(res.lyrics, '[00:01.00]ChKSz 兜底歌词')
  assert.equal(seenGdLyricId, 'custom-lyric-id')
  assert.equal(seenChkszId, 'chksz:163:167827')
})

test('NeteaseLyricsResolver：单飞共享请求与取消隔离（单调用者取消不毒死其它等待者，全放弃才 abort）', async () => {
  let neteaseCalls = 0
  let abortedCount = 0
  let releasePrimary!: (value: string) => void

  const resolver = new NeteaseLyricsResolver({
    netease: {
      getLyric: (_id, opts) =>
        new Promise<string>((resolve, reject) => {
          neteaseCalls += 1
          releasePrimary = resolve
          opts?.signal?.addEventListener('abort', () => {
            abortedCount += 1
            reject(new Error('aborted'))
          })
        }),
    },
    gdStudio: {
      getLyric: async () => '',
    },
    hedgeMs: 1000,
    budgetMs: 2000,
  })

  const c1 = new AbortController()
  const p1 = resolver.resolve({ songId: '200', signal: c1.signal })
  const p2 = resolver.resolve({ songId: '200' })
  assert.equal(resolver.inflightCount(), 1)
  assert.equal(neteaseCalls, 1)

  // 第一个调用者取消，共享请求不应被 abort
  c1.abort()
  const r1 = await p1
  assert.equal(r1.lyrics, '')
  assert.equal(r1.note, '歌词请求已取消')
  assert.equal(abortedCount, 0)

  // 第二个调用者仍拿到最终结果
  releasePrimary('[00:01.00]共享成功')
  const r2 = await p2
  assert.equal(r2.provider, 'netease')
  assert.equal(r2.lyrics, '[00:01.00]共享成功')
  assert.equal(resolver.inflightCount(), 0)

  // 只有一个等待者且取消时，底层请求立即被 abort 并从在飞表移除
  const c3 = new AbortController()
  const p3 = resolver.resolve({ songId: '201', signal: c3.signal })
  assert.equal(resolver.inflightCount(), 1)
  c3.abort()
  const r3 = await p3
  assert.equal(r3.note, '歌词请求已取消')
  assert.equal(resolver.inflightCount(), 0)
  assert.ok(abortedCount >= 1)
})
