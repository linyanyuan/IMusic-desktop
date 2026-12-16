import assert from 'node:assert/strict'
import test from 'node:test'
import {
  SourceRedirectTracker,
  applySourceRequestHeadersForKind,
  detectSourceKind,
} from '../electron/headers'
import { BilibiliMusicProvider, rankMediaUrls } from '../src/services/bilibili'
import { GdStudioMusicClient } from '../src/services/gdstudio'
import { HybridMusicProvider } from '../src/services/hybrid'
import { playbackUrl } from '../src/services/models'
import type { MusicProvider } from '../src/services/musicProvider'
import { describeAudioMediaError, formatUserError } from '../src/state/errorMessage'
import { mapSearchError } from '../src/state/searchState'

test('SourceRedirectTracker：B 站 302 跳转第三方边缘 CDN 后，同请求与后续 Range 请求均继承 Referer 且剥离 Cookie', () => {
  const tracker = new SourceRedirectTracker()
  const originUrl =
    'https://upos-sz-mirrorhw.bilivideo.com/upgcxcode/53/04/1083040453/1083040453_nb3-1-30280.m4s?os=hwbv&trid=1'
  const edgeUrl1 =
    'https://zz12.yirujs.com/upgcxcode/53/04/1083040453/1083040453_nb3-1-30280.m4s?os=hwbv&trid=1'
  const edgeUrl2 =
    'https://zz12.yirujs.com/upgcxcode/53/04/1083040453/1083040453_nb3-1-30280.m4s?os=hwbv&trid=2'

  assert.equal(detectSourceKind(originUrl), 'bilibili')
  assert.equal(detectSourceKind(edgeUrl1), null)

  // 初始请求进入 bilivideo.com
  assert.equal(tracker.resolveRequestSource(101, originUrl, 1000), 'bilibili')
  // 收到 302 跳转到 zz12.yirujs.com
  assert.equal(tracker.recordRedirect(101, originUrl, edgeUrl1, 1010), 'bilibili')

  // 同一 requestId 的跳转目标请求必须命中 bilibili
  const hopKind = tracker.resolveRequestSource(101, edgeUrl1, 1020)
  assert.equal(hopKind, 'bilibili')
  const hopHeaders = applySourceRequestHeadersForKind(
    edgeUrl1,
    { Cookie: 'SESSDATA=secret', Range: 'bytes=0-1023' },
    hopKind,
  )
  assert.equal(hopHeaders.Referer, 'https://www.bilibili.com')
  assert.equal(hopHeaders.Cookie, undefined)
  assert.equal(hopHeaders.Range, 'bytes=0-1023')

  tracker.clearRequest(101)

  // 后续新的 Range 请求（新 requestId、同 origin+pathname 不同 query）仍命中 bilibili
  const nextRangeKind = tracker.resolveRequestSource(102, edgeUrl2, 2000)
  assert.equal(nextRangeKind, 'bilibili')

  // 同一边缘域名的无关路径不得误命中 Referer 注入
  assert.equal(
    tracker.resolveRequestSource(103, 'https://zz12.yirujs.com/other/file.html', 2000),
    null,
  )
  // 无关站点与自家后端不得误命中
  assert.equal(tracker.resolveRequestSource(104, 'http://60.205.218.90:8787/api/me', 2000), null)
  assert.equal(tracker.resolveRequestSource(105, 'https://example.com/music.mp3', 2000), null)
})

test('SourceRedirectTracker：支持多跳重定向、QQ/网易云继承、拒绝非 http(s) 目标及 TTL 过期清理', () => {
  const tracker = new SourceRedirectTracker()
  const qqOrigin = 'https://ws.stream.qqmusic.qq.com/C400001.m4a'
  const hop1 = 'https://edge-a.cdn.example.net/audio/C400001.m4a?t=1'
  const hop2 = 'https://edge-b.cdn.example.net/stream/C400001.m4a?t=2'

  assert.equal(tracker.resolveRequestSource(201, qqOrigin, 1000), 'qq')
  assert.equal(tracker.recordRedirect(201, qqOrigin, hop1, 1010), 'qq')
  assert.equal(tracker.recordRedirect(201, hop1, hop2, 1020), 'qq')
  tracker.clearRequest(201)

  const kind = tracker.resolveRequestSource(202, hop2, 5000)
  assert.equal(kind, 'qq')
  const headers = applySourceRequestHeadersForKind(hop2, { Cookie: 'uin=1' }, kind)
  assert.equal(headers.Referer, 'https://y.qq.com/')
  assert.equal(headers.Cookie, undefined)

  // 非 http/https 重定向目标被忽略
  assert.equal(tracker.recordRedirect(203, qqOrigin, 'file:///C:/secret.txt', 5000), null)

  // 命中顺延 TTL（滑动续期）：第 25 分钟命中后再过 20 分钟依然有效
  assert.equal(tracker.resolveRequestSource(205, hop2, 1020 + 25 * 60 * 1000), 'qq')
  assert.equal(tracker.resolveRequestSource(206, hop2, 1020 + 45 * 60 * 1000), 'qq')

  // 超过 30 分钟无访问后过期
  assert.equal(tracker.resolveRequestSource(207, hop2, 1020 + 80 * 60 * 1000), null)

  // kind=null 时原样保留 Cookie，不得误删无关站点请求头
  const untouched = applySourceRequestHeadersForKind(
    'https://example.com/api',
    { Cookie: 'sid=keep', Accept: '*/*' },
    null,
  )
  assert.equal(untouched.Cookie, 'sid=keep')
  assert.equal(untouched.Referer, undefined)
})

test('playbackUrl：对 fallbackUrls 执行 trim、去重并剔除主链（含空白变体）', () => {
  const res = playbackUrl(' https://cdn.a/1.m4s ', {
    fallbackUrls: [
      '  https://cdn.a/1.m4s',
      ' https://cdn.b/2.m4s ',
      'https://cdn.b/2.m4s',
      '   ',
      'https://cdn.c/3.m4s',
    ],
  })
  assert.equal(res.url, 'https://cdn.a/1.m4s')
  assert.deepEqual(res.fallbackUrls, ['https://cdn.b/2.m4s', 'https://cdn.c/3.m4s'])
})

test('HybridMusicProvider：纯 bilibili:* 分支完整透传 fallbackUrls', async () => {
  const stubPlayback: MusicProvider = {
    searchSongs: async () => [],
    getRecommendedSongs: async () => [],
    getHotPlaylists: async () => [],
    getPlaylist: async () => ({}),
    getSongDetail: async () => ({}),
    getPlayUrl: async (id) =>
      playbackUrl('https://upos-sz-mirrorhw.bilivideo.com/a.m4s', {
        resolvedId: id,
        fallbackUrls: ['https://upos-sz-mirrorcos.bilivideo.com/a.m4s'],
      }),
    getLyrics: async () => '',
  }
  const hybrid = new HybridMusicProvider(
    stubPlayback,
    stubPlayback,
    new GdStudioMusicClient(),
    () => null,
  )
  const res = await hybrid.getPlayUrl('bilibili:BV1ps4y1E7oG')
  assert.equal(res.url, 'https://upos-sz-mirrorhw.bilivideo.com/a.m4s')
  assert.deepEqual(res.fallbackUrls, ['https://upos-sz-mirrorcos.bilivideo.com/a.m4s'])
})

test('rankMediaUrls 与 BilibiliMusicProvider.getPlayUrl：保留排序后的多路备用音频流', async () => {
  const ranked = rankMediaUrls([
    'https://xy1.mcdn.bilivideo.cn:8082/a.m4s',
    'https://upos-sz-mirrorhw.bilivideo.com/a.m4s',
    'https://upos-sz-mirrorhw.bilivideo.com/a.m4s',
    'https://upos-sz-mirrorcos.bilivideo.com/a.m4s',
  ])
  assert.deepEqual(ranked, [
    'https://upos-sz-mirrorhw.bilivideo.com/a.m4s',
    'https://upos-sz-mirrorcos.bilivideo.com/a.m4s',
    'https://xy1.mcdn.bilivideo.cn:8082/a.m4s',
  ])

  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.includes('/x/player/pagelist')) {
      return new Response(JSON.stringify({ code: 0, data: [{ cid: 1083040453 }] }), { status: 200 })
    }
    return new Response(
      JSON.stringify({
        code: 0,
        data: {
          dash: {
            audio: [
              {
                id: 30280,
                bandwidth: 246433,
                baseUrl: 'https://xy1.mcdn.bilivideo.cn:8082/30280.m4s',
                backupUrl: ['https://upos-sz-mirrorhw.bilivideo.com/30280.m4s'],
              },
              {
                id: 30232,
                bandwidth: 119649,
                baseUrl: 'https://upos-sz-mirrorcos.bilivideo.com/30232.m4s',
                backupUrl: ['https://upos-sz-estgoss.bilivideo.com/30232.m4s'],
              },
            ],
          },
        },
      }),
      { status: 200 },
    )
  }) as typeof fetch

  try {
    const provider = new BilibiliMusicProvider()
    const res = await provider.getPlayUrl('bilibili:BV1ps4y1E7oG')
    assert.equal(res.url, 'https://upos-sz-mirrorhw.bilivideo.com/30280.m4s')
    assert.ok(Array.isArray(res.fallbackUrls))
    // 其他音轨的标准 CDN 必须排在主音轨的 PCDN 镜像之前
    assert.deepEqual(res.fallbackUrls, [
      'https://upos-sz-mirrorcos.bilivideo.com/30232.m4s',
      'https://upos-sz-estgoss.bilivideo.com/30232.m4s',
      'https://xy1.mcdn.bilivideo.cn:8082/30280.m4s',
    ])
    assert.ok(!res.fallbackUrls.includes(res.url))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('formatUserError 与 describeAudioMediaError：将所有常见英文异常归一为自然中文且不泄漏英文报错', () => {
  assert.equal(describeAudioMediaError({ code: 1 }), '音频加载已中断')
  assert.equal(describeAudioMediaError({ code: 2 }), '网络异常，音频加载失败')
  assert.equal(describeAudioMediaError({ code: 3 }), '音频解码失败')
  assert.equal(describeAudioMediaError({ code: 4 }), '音频源不可用或暂不支持播放')
  assert.equal(describeAudioMediaError(null), '音频加载失败')

  const cases: Array<[unknown, RegExp]> = [
    ['start-failed', /^无法加载音频流$/],
    ['audio error event', /^音频源加载失败$/],
    ['stalled 12s', /^网络缓冲超时$/],
    [new Error('waitForMetadata timeout (20000ms)'), /^音频加载超时/],
    [new Error('startPlayback timeout (12000ms)'), /^音频起播超时/],
    [new TypeError('Failed to fetch'), /^网络连接失败/],
    [new Error('HTTP 403 for https://zz12.yirujs.com/a.m4s'), /403/],
    [new Error('HTTP 521 for https://music-api.gdstudio.xyz/api.php'), /服务暂时不可用/],
    [new Error('API request failed with status 502: bad gateway'), /服务暂时不可用/],
    [new Error('API request failed with status 400: {"message":"请求错误"}'), /^请求错误$/],
    [
      new Error('API request failed with status 400: {"error":{"message":"嵌套错误提示"}}'),
      /^嵌套错误提示$/,
    ],
    [
      new Error('API request failed with status 500: {"error":{"detail":"internal"}}'),
      /^服务暂时不可用（状态码 500），请稍后重试$/,
    ],
    [new Error('net::ERR_SSL_PROTOCOL_ERROR'), /^安全连接失败，请检查网络或代理设置$/],
    [new Error('ERR_CERT_AUTHORITY_INVALID'), /^安全连接失败，请检查网络或代理设置$/],
    [new Error('HTTP 403 for https://cdn.example.com/清明雨上.m4s'), /^音源拒绝访问（状态码 403）$/],
    [new Error("ENOENT: no such file or directory, open 'D:\\音乐\\a.mp3'"), /^文件或目录不存在$/],
    [new Error('获取失败: Error: socket hang up'), /^网络连接中断，请稍后重试$/],
    [new Error('Playlist no longer exists'), /^歌单不存在或已被删除$/],
    [new Error('downloaded empty file'), /^下载的音频文件为空/],
    [new Error('downloaded file failed container-header check'), /格式异常/],
    [
      new Error("Error invoking remote method 'cache:download': Error: ENOSPC: no space left on device"),
      /^磁盘空间不足$/,
    ],
    [
      new Error('无法获取播放地址: Error: 获取播放地址失败: Error: HTTP 403 for https://zz12.yirujs.com/x.m4s'),
      /^无法获取播放地址：音源拒绝访问（状态码 403）$/,
    ],
    [
      new Error('无法获取播放地址: ApiError: API request failed with status 502: {"message":"服务异常"}'),
      /^无法获取播放地址：服务异常$/,
    ],
    [
      new Error('API request failed with status 502: <html><body>502 错误</body></html>'),
      /^服务暂时不可用（状态码 502），请稍后重试$/,
    ],
    [
      new Error('The element has no supported sources.'),
      /^音频源不可用或暂不支持播放$/,
    ],
    [
      Object.assign(new Error('The play() request was interrupted by a call to pause().'), {
        name: 'AbortError',
      }),
      /^操作已取消$/,
    ],
    [
      new Error('无法连接更新服务器：The operation was aborted due to timeout'),
      /^请求超时，请稍后重试$/,
    ],
    [new Error('Completely unknown english failure'), /^操作失败，请稍后重试$/],
  ]

  for (const [input, expected] of cases) {
    const formatted = formatUserError(input)
    assert.match(formatted, expected, `输入 ${String(input)} 格式化结果不符合预期: ${formatted}`)
    assert.ok(/[\u4e00-\u9fff]/.test(formatted), `必须包含中文: ${formatted}`)
    assert.ok(!/Error:|start-failed|Failed to fetch|HTTP \d+ for/i.test(formatted))
  }

  // 搜索层英文网络错误同样转为中文
  assert.match(mapSearchError(new TypeError('Failed to fetch')), /^网络连接失败/)
})
