/**
 * 统一三源聚合搜索纯函数测试：覆盖跨目录身份归一、去重优选、封面与付费标记补齐、
 * 版本词保留、翻唱降权、梯队回落与「全部」结果聚合。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  isSubstituteSongTitle,
  mergeUnifiedAllResults,
  mergeUnifiedSearchSongs,
  normalizeArtistDedupeKey,
  normalizeSearchDedupeText,
  platformIdentityKey,
} from '../src/services/unifiedSearch'

test('platformIdentityKey 将跨目录同平台 ID 归一化到同一把身份键', () => {
  assert.equal(platformIdentityKey({ id: 'chksz:163:186016' }), 'platform:netease:186016')
  assert.equal(platformIdentityKey({ id: 'gdstudio:netease:186016' }), 'platform:netease:186016')
  assert.equal(platformIdentityKey({ id: 'chksz:qq:0039MnYb0qxYhV' }), 'platform:qq:0039MnYb0qxYhV')
  assert.equal(platformIdentityKey({ id: 'meting:tencent:0039MnYb0qxYhV' }), 'platform:qq:0039MnYb0qxYhV')

  // 非匹配或残缺前缀返回空串
  assert.equal(platformIdentityKey({ id: 'bilibili:BV1xx411c7mD' }), '')
  assert.equal(platformIdentityKey({ id: 'gdstudio:kugou:123' }), '')
  assert.equal(platformIdentityKey({ id: 'gdstudio:186016' }), '')
  assert.equal(platformIdentityKey({ id: 'chksz:163:' }), '')
  assert.equal(platformIdentityKey({ id: 'chksz:qq:' }), '')
  assert.equal(platformIdentityKey({ id: 'meting:tencent:   ' }), '')
  assert.equal(platformIdentityKey({ id: '' }), '')
})

test('normalizeSearchDedupeText 与 normalizeArtistDedupeKey 清洗括号、标点并排序多歌手', () => {
  assert.equal(normalizeSearchDedupeText('晴天 (Album Version) - 周杰伦!'), '晴天周杰伦')
  assert.equal(normalizeSearchDedupeText('【官方】七里香（无损）'), '七里香')
  assert.equal(
    normalizeArtistDedupeKey('周杰伦 / 费玉清'),
    normalizeArtistDedupeKey('费玉清、周杰伦'),
  )
  assert.equal(normalizeArtistDedupeKey('A & B, A'), 'a,b')
  assert.equal(normalizeArtistDedupeKey('   '), '')
})

test('isSubstituteSongTitle 准确识别翻唱/伴奏/衍生版，不误伤原唱与 Live', () => {
  assert.equal(isSubstituteSongTitle('晴天 (原唱 周杰伦)'), true)
  assert.equal(isSubstituteSongTitle('晴天 伴奏'), true)
  assert.equal(isSubstituteSongTitle('晴天 (DJ版)'), true)
  assert.equal(isSubstituteSongTitle('晴天-钢琴版'), true)
  assert.equal(isSubstituteSongTitle('晴天'), false)
  assert.equal(isSubstituteSongTitle('晴天 (Live)'), false)
})

test('mergeUnifiedSearchSongs：同曲优先保留 ChKSz，保留 Live 等不同版本，精确命中排第一', () => {
  const merged = mergeUnifiedSearchSongs('晴天', {
    chkszQq: [
      { id: 'chksz:qq:0039MnYb0qxYhV', title: '晴天', artist: '周杰伦', resultType: 'song' },
      { id: 'chksz:qq:live-1', title: '晴天 (Live)', artist: '周杰伦', resultType: 'song' },
    ],
    chkszNetease: [
      {
        id: 'chksz:163:186016',
        title: '晴天',
        artist: '周杰伦',
        coverUrl: 'http://p1.music.126.net/qingtian.jpg',
        resultType: 'song',
      },
      { id: 'chksz:163:999', title: '七里香', artist: '周杰伦', resultType: 'song' },
    ],
    gdStudio: [
      { id: 'gdstudio:netease:186016', title: '晴天', artist: '周杰伦', resultType: 'song' },
      { id: 'gdstudio:netease:888', title: '稻香', artist: '周杰伦', resultType: 'song' },
    ],
    metadata: [
      {
        id: 'meting:tencent:0039MnYb0qxYhV',
        title: '晴天',
        artist: '周杰伦',
        coverUrl: 'https://y.gtimg.cn/q.jpg',
        resultType: 'song',
      },
    ],
  })

  const qingtians = merged.filter((item) => item['title'] === '晴天')
  assert.equal(qingtians.length, 1)
  assert.equal(qingtians[0]?.['id'], 'chksz:163:186016')
  assert.equal(merged.some((item) => item['id'] === 'chksz:qq:live-1'), true)
  assert.equal(merged.some((item) => item['id'] === 'gdstudio:netease:888'), true)
  assert.equal(merged[0]?.['title'], '晴天')
})

test('mergeUnifiedSearchSongs：QQ 胜出且无封面时借用 Meting 封面，同平台补齐 neteaseFee', () => {
  const merged = mergeUnifiedSearchSongs('告白气球', {
    chkszQq: [
      { id: 'chksz:qq:003OUlho2HcRHC', title: '告白气球', artist: '周杰伦', resultType: 'song' },
    ],
    metadata: [
      {
        id: 'meting:tencent:003OUlho2HcRHC',
        title: '告白气球',
        artist: '周杰伦',
        coverUrl: 'http://y.gtimg.cn/balloon.jpg',
        neteaseFee: 1,
        resultType: 'song',
      },
    ],
  })

  assert.equal(merged.length, 1)
  assert.equal(merged[0]?.['id'], 'chksz:qq:003OUlho2HcRHC')
  assert.equal(merged[0]?.['coverUrl'], 'https://y.gtimg.cn/balloon.jpg', '补齐封面应升级为 https')
  assert.equal(merged[0]?.['neteaseFee'], 1, '同平台身份（platform:qq）重复项允许补齐 neteaseFee')

  // 网易云同平台：chksz:163 缺 neteaseFee，从 gdstudio:netease 补齐
  const neteaseMerged = mergeUnifiedSearchSongs('夜曲', {
    chkszNetease: [
      { id: 'chksz:163:186001', title: '夜曲', artist: '周杰伦', resultType: 'song' },
    ],
    neteaseCloud: [
      {
        id: 'gdstudio:netease:186001',
        title: '夜曲',
        artist: '周杰伦',
        neteaseFee: 8,
        resultType: 'song',
      },
    ],
  })
  assert.equal(neteaseMerged.length, 1)
  assert.equal(neteaseMerged[0]?.['id'], 'chksz:163:186001')
  assert.equal(neteaseMerged[0]?.['neteaseFee'], 8)
})

test('mergeUnifiedSearchSongs：网易云无版权翻唱自动降权，腾讯原唱排第一；用户主动搜翻唱时不降权', () => {
  const originalFirst = mergeUnifiedSearchSongs('晴天', {
    neteaseCloud: [
      {
        id: 'gdstudio:netease:2668397359',
        title: '晴天 (原唱 周杰伦)',
        artist: 'RyaVocal',
        resultType: 'song',
      },
    ],
    metadata: [
      { id: 'meting:tencent:0039MnYb0qxYhV', title: '晴天', artist: '周杰伦', resultType: 'song' },
    ],
  })
  assert.equal(originalFirst[0]?.['id'], 'meting:tencent:0039MnYb0qxYhV')

  const coverRequested = mergeUnifiedSearchSongs('晴天 翻唱', {
    neteaseCloud: [
      { id: 'gdstudio:netease:999', title: '晴天 翻唱', artist: '翻唱歌手', resultType: 'song' },
    ],
    metadata: [
      { id: 'meting:tencent:888', title: '七里香', artist: '周杰伦', resultType: 'song' },
    ],
  })
  assert.equal(coverRequested[0]?.['id'], 'gdstudio:netease:999')
})

test('mergeUnifiedSearchSongs：正式源有结果时屏蔽 B 站单曲；正式源全空时回落 B 站', () => {
  const withOfficial = mergeUnifiedSearchSongs('晴天', {
    metadata: [{ id: 'meting:tencent:1', title: '晴天', artist: '周杰伦', resultType: 'song' }],
    playback: [{ id: 'bilibili:BV1a', title: '晴天', artist: 'UP主', resultType: 'song' }],
  })
  assert.deepEqual(
    withOfficial.map((item) => item['id']),
    ['meting:tencent:1'],
  )

  const fallbackBili = mergeUnifiedSearchSongs('冷门曲', {
    playback: [{ id: 'bilibili:BV1b', title: '冷门曲', artist: 'UP主', resultType: 'song' }],
  })
  assert.deepEqual(
    fallbackBili.map((item) => item['id']),
    ['bilibili:BV1b'],
  )
})

test('mergeUnifiedSearchSongs：多词「歌手+歌名」组合匹配排在单一字段命中前，双快源交错不霸屏', () => {
  const merged = mergeUnifiedSearchSongs('周杰伦 稻香', {
    metadata: [
      { id: 'meting:tencent:m1', title: '稻香', artist: '周杰伦', resultType: 'song' },
      { id: 'meting:tencent:m2', title: '晴天', artist: '周杰伦', resultType: 'song' },
    ],
    neteaseCloud: [
      { id: 'gdstudio:netease:n1', title: '夜曲', artist: '周杰伦', resultType: 'song' },
      { id: 'gdstudio:netease:n2', title: '七里香', artist: '周杰伦', resultType: 'song' },
    ],
  })
  assert.equal(merged[0]?.['id'], 'meting:tencent:m1')
  // 剩余同分歌曲保留 metadata 与 neteaseCloud 的交错顺序
  assert.deepEqual(
    merged.slice(1).map((item) => item['id']),
    ['gdstudio:netease:n1', 'meting:tencent:m2', 'gdstudio:netease:n2'],
  )
})

test('mergeUnifiedAllResults：按 歌手 → 歌曲 → 歌单 顺序聚合，且歌手与歌单正确去重', () => {
  const merged = mergeUnifiedAllResults('周杰伦', {
    chkszQq: [{ id: 'chksz:qq:1', title: '晴天', artist: '周杰伦', resultType: 'song' }],
    metadata: [
      { id: 'meting-artist:1', title: '周杰伦', artist: '周杰伦', resultType: 'artist' },
      { id: 'meting-artist:2', title: '周杰伦 (Jay)', artist: '周杰伦', resultType: 'artist' },
      { id: 'pl:1', title: '元数据歌单', artist: '官方', resultType: 'playlist' },
    ],
    playback: [
      { id: 'bilibili:pl1', title: '周杰伦精选歌单', artist: 'UP', resultType: 'playlist' },
    ],
    extraPlaylists: [
      { id: 'pl:1', title: '重复歌单应去重', artist: '官方', resultType: 'playlist' },
      { id: 'netease-pl:2', title: '网易云歌单', artist: '网易云', resultType: 'playlist' },
    ],
  })

  assert.deepEqual(
    merged.map((item) => `${item['resultType']}:${item['id']}`),
    [
      'artist:meting-artist:1',
      'song:chksz:qq:1',
      'playlist:pl:1',
      'playlist:bilibili:pl1',
      'playlist:netease-pl:2',
    ],
  )
})

test('mergeUnifiedAllResults：为缺封面歌手优先用 artistCovers 补齐，其次用同歌手歌曲封面兜底，并升级 http 与 {size}', () => {
  const merged = mergeUnifiedAllResults('AOA', {
    metadata: [
      { id: 'meting-artist:kugou:1', title: 'AOA', artist: 'AOA', resultType: 'artist' },
      { id: 'meting-artist:kugou:2', title: 'AOA Cream', artist: 'AOA Cream', resultType: 'artist' },
      {
        id: 'meting-artist:kugou:3',
        title: 'A2A',
        artist: 'A2A',
        resultType: 'artist',
        coverUrl: 'http://singerimg.kugou.com/softhead/{size}/a2a.jpg',
      },
    ],
    neteaseCloud: [
      {
        id: 'gdstudio:netease:100',
        title: 'Miniskirt',
        artist: 'AOA',
        resultType: 'song',
        coverUrl: 'https://p2.music.126.net/song-aoa.jpg',
      },
      {
        id: 'gdstudio:netease:101',
        title: 'I am Jelly BABY',
        artist: 'AOA Cream',
        resultType: 'song',
        coverUrl: 'https://p2.music.126.net/song-aoa-cream.jpg',
      },
    ],
    artistCovers: [
      {
        id: 'netease-artist:126312',
        title: 'AOA',
        artist: 'AOA',
        resultType: 'artist',
        coverUrl: 'https://p1.music.126.net/artist-aoa-hd.jpg',
      },
    ],
  })

  const byId = new Map(merged.map((item) => [item['id'], item]))
  // 1) AOA 优先采用网易云歌手高清头像（而非专辑封面）
  assert.equal(byId.get('meting-artist:kugou:1')?.['coverUrl'], 'https://p1.music.126.net/artist-aoa-hd.jpg')
  // 2) AOA Cream 不在 artistCovers 里，回退借用同歌手歌曲封面
  assert.equal(byId.get('meting-artist:kugou:2')?.['coverUrl'], 'https://p2.music.126.net/song-aoa-cream.jpg')
  // 3) 已有 http + {size} 头像自动归一化为 https + 400
  assert.equal(
    byId.get('meting-artist:kugou:3')?.['coverUrl'],
    'https://singerimg.kugou.com/softhead/400/a2a.jpg',
  )
})
