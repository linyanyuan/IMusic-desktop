// MetingMusicProvider.withCoverUrl 封面归一化单元测试

import assert from 'node:assert/strict'
import test from 'node:test'
import { MetingMusicProvider } from '../src/services/meting'

test('完整 picUrl：http:// 自动升级为 https://，https:// 保持不变', () => {
  const upgraded = MetingMusicProvider.withCoverUrl({
    id: 'meting:tencent:1',
    source: 'tencent',
    picUrl: 'http://y.gtimg.cn/music/photo_new/T002R300x300M000abc.jpg',
  })
  assert.equal(
    upgraded.coverUrl,
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000abc.jpg',
  )

  const kept = MetingMusicProvider.withCoverUrl({
    id: 'meting:tencent:2',
    source: 'tencent',
    picUrl: '  https://y.gtimg.cn/music/photo_new/T002R300x300M000xyz.jpg  ',
  })
  assert.equal(
    kept.coverUrl,
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000xyz.jpg',
  )
})

test('picUrl 为空串或纯空白时不短路，依次回退到 pic 或 pic_id', () => {
  const fromPic = MetingMusicProvider.withCoverUrl({
    id: 'meting:tencent:10',
    source: 'tencent',
    picUrl: '',
    pic: 'http://cdn.example.com/from-pic.jpg',
    pic_id: 'SHOULD_NOT_USE',
  })
  assert.equal(fromPic.coverUrl, 'https://cdn.example.com/from-pic.jpg')

  const fromPicId = MetingMusicProvider.withCoverUrl({
    id: 'meting:tencent:11',
    source: 'tencent',
    picUrl: '   ',
    pic: ' \t ',
    pic_id: '003RMaRI1iFoYd',
  })
  assert.equal(
    fromPicId.coverUrl,
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000003RMaRI1iFoYd.jpg',
  )
})

test('source 为空串或空白时从 id 推断 vendor 并拼出 CDN URL', () => {
  const fromEmptySource = MetingMusicProvider.withCoverUrl({
    id: 'meting:tencent:123',
    source: '',
    pic_id: '00123456',
  })
  assert.equal(
    fromEmptySource.coverUrl,
    'https://y.gtimg.cn/music/photo_new/T002R300x300M00000123456.jpg',
  )

  const fromWhitespaceSource = MetingMusicProvider.withCoverUrl({
    id: 'meting:kugou:456',
    source: '   ',
    pic_id: 'hash789',
  })
  assert.equal(
    fromWhitespaceSource.coverUrl,
    'https://imgessl.kugou.com/cover/480/hash789.jpg',
  )
})

test('tencent、kuwo、kugou 裸 pic_id 正确拼接 CDN URL', () => {
  assert.equal(
    MetingMusicProvider.withCoverUrl({
      id: 'meting:tencent:1',
      source: 'tencent',
      pic_id: 'TENCENT_ID',
    }).coverUrl,
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000TENCENT_ID.jpg',
  )

  assert.equal(
    MetingMusicProvider.withCoverUrl({
      id: 'meting:kuwo:2',
      source: 'kuwo',
      pic_id: '120/12/34/56.jpg',
    }).coverUrl,
    'https://img1.kwcdn.kuwo.cn/star/albumcover/120/12/34/56.jpg',
  )

  assert.equal(
    MetingMusicProvider.withCoverUrl({
      id: 'meting:kugou:3',
      source: 'kugou',
      pic_id: 'KUGOU_HASH',
    }).coverUrl,
    'https://imgessl.kugou.com/cover/480/KUGOU_HASH.jpg',
  )
})

test('netease 裸 pic_id 不产出无效 404 URL，完整 picUrl 正常透传并升级 https', () => {
  const barePicId = MetingMusicProvider.withCoverUrl({
    id: 'meting:netease:100',
    source: 'netease',
    pic_id: '109951163000000000',
  })
  assert.equal('coverUrl' in barePicId, false)
  assert.equal(barePicId.coverUrl, undefined)

  const bareFromIdFallback = MetingMusicProvider.withCoverUrl({
    id: 'meting:netease:101',
    source: '',
    pic: '',
    pic_id: '109951163000000001',
  })
  assert.equal('coverUrl' in bareFromIdFallback, false)

  const fullUrl = MetingMusicProvider.withCoverUrl({
    id: 'meting:netease:102',
    source: 'netease',
    picUrl: 'http://p2.music.126.net/hash-segment/109951163000000002.jpg',
  })
  assert.equal(
    fullUrl.coverUrl,
    'https://p2.music.126.net/hash-segment/109951163000000002.jpg',
  )
})

test('已有非空 coverUrl 时原样返回不覆盖；所有封面字段均为空或 null 时不写 coverUrl', () => {
  const original = {
    id: 'meting:tencent:200',
    source: 'tencent',
    coverUrl: 'https://existing.example.com/cover.jpg',
    picUrl: 'https://new.example.com/should-not-override.jpg',
  }
  const kept = MetingMusicProvider.withCoverUrl(original)
  assert.equal(kept, original)
  assert.equal(kept.coverUrl, 'https://existing.example.com/cover.jpg')

  const emptyFields = MetingMusicProvider.withCoverUrl({
    id: 'meting:tencent:201',
    source: 'tencent',
    picUrl: null,
    pic: '',
    pic_id: '   ',
  })
  assert.equal('coverUrl' in emptyFields, false)

  const noFields = MetingMusicProvider.withCoverUrl({
    id: 'meting:tencent:202',
  })
  assert.equal('coverUrl' in noFields, false)
})

test('已有 http:// 或含 {size} 模板的 coverUrl 会归一化为 https:// 与 400 尺寸，并支持 meting-artist 前缀与 img1v1Url/avatar 回退', () => {
  const upgradedHttp = MetingMusicProvider.withCoverUrl({
    id: 'meting-artist:kugou:99',
    coverUrl: 'http://singerimg.kugou.com/uploadpic/softhead/{size}/20200101.jpg',
  })
  assert.equal(
    upgradedHttp.coverUrl,
    'https://singerimg.kugou.com/uploadpic/softhead/400/20200101.jpg',
  )

  const fromArtistPicId = MetingMusicProvider.withCoverUrl({
    id: 'meting-artist:tencent:88',
    pic_id: '003AOAMID',
  })
  assert.equal(
    fromArtistPicId.coverUrl,
    'https://y.gtimg.cn/music/photo_new/T002R300x300M000003AOAMID.jpg',
  )

  const fromImg1v1 = MetingMusicProvider.withCoverUrl({
    id: 'meting-artist:netease:126312',
    img1v1Url: 'http://p1.music.126.net/hash/aoa.jpg',
  })
  assert.equal(fromImg1v1.coverUrl, 'https://p1.music.126.net/hash/aoa.jpg')
})
