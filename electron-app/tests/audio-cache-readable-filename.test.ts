import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  buildDownloadFileName,
  cacheIndexPathIn,
  cacheKeyFor,
  cacheStats,
  cacheStatsIn,
  clearCacheIn,
  clearExpiredIn,
  downloadToCache,
  isOwnedCacheAudioFile,
  listCachedIn,
  lookupCachedIn,
  readCacheIndex,
  removeCachedIn,
  resolveVerifiedAudioByTokenIn,
  sanitizeDownloadFileName,
  setCacheDirectory,
  truncateUtf8Bytes,
  writeCacheIndex,
} from '../electron/audioCache'

function makeTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'imusic-readable-dl-'))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const FAKE_FLAC = Buffer.concat([Buffer.from('fLaC', 'ascii'), Buffer.alloc(64, 1)])
const FAKE_MP3 = Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.alloc(64, 2)])
const FAKE_M4A = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypM4A ', 'ascii'),
  Buffer.alloc(64, 3),
])

test('sanitizeDownloadFileName 清理非法字符、尾部点空格与 Windows 保留名', () => {
  assert.equal(sanitizeDownloadFileName('天龙八部之宿敌 / 许嵩:*?<>|'), '天龙八部之宿敌 许嵩')
  assert.equal(sanitizeDownloadFileName('  ...Song Name...  '), 'Song Name')
  assert.equal(sanitizeDownloadFileName('CON'), 'CON_')
  assert.equal(sanitizeDownloadFileName('nul'), 'nul_')
  assert.equal(sanitizeDownloadFileName('   '), '')
})

test('buildDownloadFileName 生成可读文件名并对不同歌曲的同名冲突附加短哈希', () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const key1 = cacheKeyFor('gdstudio:netease:1001')
    const key2 = cacheKeyFor('meting:tencent:2002')
    const name1 = buildDownloadFileName(
      dir,
      key1,
      '.flac',
      { title: '天龙八部之宿敌', artist: '许嵩', source: 'netease' },
      {},
    )
    assert.equal(name1, '天龙八部之宿敌 - 许嵩.flac')

    // 模拟 key1 已占用该文件名，key2 同名时自动附加 6 位短哈希
    writeFileSync(join(dir, name1), FAKE_FLAC)
    const name2 = buildDownloadFileName(
      dir,
      key2,
      '.flac',
      { title: '天龙八部之宿敌', artist: '许嵩', source: 'tencent' },
      {
        [key1]: {
          id: 'gdstudio:netease:1001',
          title: '天龙八部之宿敌',
          artist: '许嵩',
          source: 'netease',
          bytes: FAKE_FLAC.length,
          cachedAt: Date.now(),
          fileName: name1,
        },
      },
    )
    assert.equal(name2, `天龙八部之宿敌 - 许嵩 (${key2.slice(0, 6)}).flac`)
  } finally {
    cleanup()
  }
})

test('downloadToCache 按真实容器落盘 .flac/.mp3 可读文件名，不生成 .sha256 杂文件，且支持音质升级替换旧 .m4a', async () => {
  const { dir, cleanup } = makeTempDir()
  const server = await startServer((req, res) => {
    if (req.url === '/m4a') {
      res.writeHead(200, { 'Content-Length': String(FAKE_M4A.length) })
      res.end(FAKE_M4A)
      return
    }
    if (req.url === '/flac') {
      res.writeHead(200, { 'Content-Length': String(FAKE_FLAC.length) })
      res.end(FAKE_FLAC)
      return
    }
    res.writeHead(200, { 'Content-Length': String(FAKE_MP3.length) })
    res.end(FAKE_MP3)
  })

  try {
    setCacheDirectory(dir)
    const songId = 'gdstudio:netease:167876'

    // 1. 先按 standard 下载 M4A
    const first = await downloadToCache(
      {
        id: songId,
        title: '天龙八部之宿敌',
        artist: '许嵩',
        source: 'netease',
        quality: 'standard',
      },
      `${server.url}/m4a`,
      {},
    )
    assert.equal(first.format, 'M4A')
    assert.equal(existsSync(join(dir, '天龙八部之宿敌 - 许嵩.m4a')), true)
    assert.equal(
      readdirSync(dir).some((f) => f.endsWith('.sha256')),
      false,
      '新下载不应在目录里产生 .sha256 杂文件',
    )

    // 2. 升级到 lossless 下载 FLAC：必须真正重下，替换为 .flac 并删掉旧 .m4a
    const upgraded = await downloadToCache(
      {
        id: songId,
        title: '天龙八部之宿敌',
        artist: '许嵩',
        source: 'netease',
        quality: 'lossless',
      },
      `${server.url}/flac`,
      {},
    )
    assert.equal(upgraded.format, 'FLAC')
    assert.equal(existsSync(join(dir, '天龙八部之宿敌 - 许嵩.flac')), true)
    assert.equal(existsSync(join(dir, '天龙八部之宿敌 - 许嵩.m4a')), false, '旧 .m4a 应被清理')

    // 3. lookup / list / stats / 协议层校验全部支持可读 .flac 文件
    const key = cacheKeyFor(songId)
    const index = readCacheIndex(dir)
    assert.equal(index[key]?.fileName, '天龙八部之宿敌 - 许嵩.flac')
    assert.equal(index[key]?.format, 'FLAC')
    assert.equal(index[key]?.quality, 'lossless')
    assert.ok(typeof index[key]?.sha256 === 'string' && index[key].sha256.length === 64)

    const hit = lookupCachedIn(dir, songId)
    assert.ok(hit != null && hit.bytes === FAKE_FLAC.length)

    const verified = await resolveVerifiedAudioByTokenIn(dir, key)
    assert.ok(verified != null)
    assert.equal(verified.kind, 'flac')
    assert.equal(verified.path, join(dir, '天龙八部之宿敌 - 许嵩.flac'))

    const stats = cacheStats()
    assert.equal(stats.fileCount, 1)
    assert.equal(stats.totalBytes, FAKE_FLAC.length)
    assert.equal(listCachedIn(dir).length, 1)

    // 4. 删除缓存时联动删除可读 .flac 文件与索引项
    assert.equal(removeCachedIn(dir, songId), true)
    assert.equal(existsSync(join(dir, '天龙八部之宿敌 - 许嵩.flac')), false)
    assert.deepEqual(readCacheIndex(dir), {})
  } finally {
    await server.close()
    cleanup()
  }
})

test('downloadToCache 支持歌名含内部省略号（如 Wait... What），重读索引与播放协议不丢条目', async () => {
  const { dir, cleanup } = makeTempDir()
  const server = await startServer((_req, res) => {
    res.writeHead(200, { 'Content-Length': String(FAKE_FLAC.length) })
    res.end(FAKE_FLAC)
  })
  try {
    setCacheDirectory(dir)
    const songId = 'gdstudio:netease:ellipsis-1'
    await downloadToCache(
      { id: songId, title: 'Wait... What', artist: 'Artist', source: 'netease', quality: 'lossless' },
      `${server.url}/track.flac`,
      {},
    )
    const key = cacheKeyFor(songId)
    const index = readCacheIndex(dir)
    assert.equal(index[key]?.fileName, 'Wait... What - Artist.flac')
    assert.ok(lookupCachedIn(dir, songId) != null)
    const verified = await resolveVerifiedAudioByTokenIn(dir, key)
    assert.ok(verified != null && verified.kind === 'flac')
  } finally {
    await server.close()
    cleanup()
  }
})

test('truncateUtf8Bytes / buildDownloadFileName 对长中文与 emoji 按 UTF-8 字节安全截断且不劈断代理对', () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const hasLoneSurrogate = (s: string) =>
      /[\uD800-\uDFFF]/.test(s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''))

    const longChinese = '天龙八部之宿敌'.repeat(30)
    const sanitizedCn = sanitizeDownloadFileName(longChinese)
    assert.ok(Buffer.byteLength(sanitizedCn, 'utf8') <= 180)
    assert.equal(Buffer.from(sanitizedCn, 'utf8').toString('utf8'), sanitizedCn)

    const longEmoji = `a${'🎵'.repeat(80)}`
    const sanitizedEmoji = sanitizeDownloadFileName(longEmoji)
    assert.ok(Buffer.byteLength(sanitizedEmoji, 'utf8') <= 180)
    assert.equal(hasLoneSurrogate(sanitizedEmoji), false, '截断不得劈断 UTF-16 代理对')
    assert.equal(Buffer.from(sanitizedEmoji, 'utf8').toString('utf8'), sanitizedEmoji)
    assert.equal(truncateUtf8Bytes('a🎵', 4), 'a')
    assert.equal(truncateUtf8Bytes('a🎵', 5), 'a🎵')

    const key1 = cacheKeyFor('long:1')
    const key2 = cacheKeyFor('long:2')
    const name1 = buildDownloadFileName(
      dir,
      key1,
      '.flac',
      { title: longChinese, artist: '许嵩'.repeat(30), source: 'netease' },
      {},
    )
    assert.ok(Buffer.byteLength(name1, 'utf8') <= 240)
    assert.equal(hasLoneSurrogate(name1), false)

    // 同名冲突附加短哈希后仍严格 <= 240 字节且无尾随点/空格
    writeFileSync(join(dir, name1), FAKE_FLAC)
    const name2 = buildDownloadFileName(
      dir,
      key2,
      '.flac',
      { title: longChinese, artist: '许嵩'.repeat(30), source: 'tencent' },
      {},
    )
    assert.notEqual(name2, name1)
    assert.ok(name2.endsWith(`(${key2.slice(0, 6)}).flac`))
    assert.ok(Buffer.byteLength(name2, 'utf8') <= 240)
    assert.equal(hasLoneSurrogate(name2), false)
  } finally {
    cleanup()
  }
})

test('cacheStatsIn / clearExpiredIn / clearCacheIn 仅操作本应用托管缓存并保护用户文件与在途 .part', () => {
  const { dir, cleanup } = makeTempDir()
  try {
    const ownedKey = cacheKeyFor('netease:owned-1')
    const legacyKey = cacheKeyFor('netease:legacy-2')
    const activeKey = cacheKeyFor('netease:active-3')
    const stalePartKey = cacheKeyFor('netease:stale-4')

    const ownedName = '应用缓存 - 歌手.flac'
    const activeName = '正在升级 - 歌手.m4a'
    const legacyName = `${legacyKey}.m4a`
    const userMusicName = '用户自有收藏 - 晴天.flac'
    const userNoteName = 'my-notes.txt'
    const userPartName = 'custom-user.part'

    writeFileSync(join(dir, ownedName), FAKE_FLAC)
    writeFileSync(join(dir, `${ownedName}.sha256`), 'a'.repeat(64))
    writeFileSync(join(dir, activeName), FAKE_M4A)
    writeFileSync(join(dir, legacyName), FAKE_M4A)
    writeFileSync(join(dir, `${legacyName}.sha256`), 'b'.repeat(64))
    writeFileSync(join(dir, `${stalePartKey}.part`), Buffer.alloc(16, 1))
    writeFileSync(join(dir, `${activeKey}.part`), Buffer.alloc(32, 2))
    writeFileSync(join(dir, userMusicName), Buffer.alloc(500, 7))
    writeFileSync(join(dir, `${userMusicName}.sha256`), 'c'.repeat(64))
    writeFileSync(join(dir, userNoteName), 'keep me', 'utf8')
    writeFileSync(join(dir, userPartName), 'keep part', 'utf8')

    writeCacheIndex(dir, {
      [ownedKey]: {
        id: 'netease:owned-1',
        title: '应用缓存',
        artist: '歌手',
        source: 'netease',
        bytes: FAKE_FLAC.length,
        cachedAt: Date.now(),
        fileName: ownedName,
      },
      [activeKey]: {
        id: 'netease:active-3',
        title: '正在升级',
        artist: '歌手',
        source: 'netease',
        bytes: FAKE_M4A.length,
        cachedAt: Date.now(),
        fileName: activeName,
      },
    })

    const map = new Map([[ownedName.toLowerCase(), ownedKey]])
    assert.equal(isOwnedCacheAudioFile(ownedName, map), true)
    assert.equal(isOwnedCacheAudioFile(legacyName, map), true)
    assert.equal(isOwnedCacheAudioFile(userMusicName, map), false)

    // 1. cacheStatsIn 只统计应用托管音频（indexed 2 + legacy 1 = 3），不计入用户自有音乐
    const stats = cacheStatsIn(dir)
    assert.equal(stats.fileCount, 3)
    assert.equal(stats.totalBytes, FAKE_FLAC.length + FAKE_M4A.length + FAKE_M4A.length)

    // 2. clearExpiredIn：把所有文件 mtime 调老，仅删除托管过期缓存，绝不删除用户自有文件
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    for (const f of [ownedName, legacyName, userMusicName]) {
      utimesSync(join(dir, f), oldTime, oldTime)
    }
    const expired = clearExpiredIn(dir, 24 * 60 * 60 * 1000)
    assert.equal(expired.removed, 2)
    assert.equal(existsSync(join(dir, ownedName)), false)
    assert.equal(existsSync(join(dir, `${ownedName}.sha256`)), false)
    assert.equal(existsSync(join(dir, legacyName)), false)
    assert.equal(existsSync(join(dir, `${legacyName}.sha256`)), false)
    assert.equal(existsSync(join(dir, userMusicName)), true, '用户自有音乐绝不能被 clearExpired 删除')
    assert.equal(existsSync(join(dir, `${userMusicName}.sha256`)), true)
    assert.equal(readCacheIndex(dir)[ownedKey], undefined)
    assert.ok(readCacheIndex(dir)[activeKey] != null)

    // 3. clearCacheIn：跳过活跃下载对应的 .part 与条目，清理其余托管文件与陈旧 .part，保留用户文件
    writeFileSync(join(dir, ownedName), FAKE_FLAC)
    writeCacheIndex(dir, {
      ...readCacheIndex(dir),
      [ownedKey]: {
        id: 'netease:owned-1',
        title: '应用缓存',
        artist: '歌手',
        source: 'netease',
        bytes: FAKE_FLAC.length,
        cachedAt: Date.now(),
        fileName: ownedName,
      },
    })
    const clearedWithActive = clearCacheIn(dir, new Set([activeKey]))
    assert.equal(clearedWithActive.removed, 1)
    assert.equal(clearedWithActive.freedBytes, FAKE_FLAC.length)
    assert.equal(existsSync(join(dir, ownedName)), false)
    assert.equal(existsSync(join(dir, `${stalePartKey}.part`)), false, '非在途 .part 应被清理')
    assert.equal(existsSync(join(dir, `${activeKey}.part`)), true, '在途 .part 必须保留')
    assert.equal(existsSync(join(dir, activeName)), true, '在途条目旧文件应保留')
    assert.ok(readCacheIndex(dir)[activeKey] != null, '活跃条目索引应保留')
    assert.equal(existsSync(join(dir, userMusicName)), true, '用户自有音乐必须保留')
    assert.equal(existsSync(join(dir, userNoteName)), true, '用户文档必须保留')
    assert.equal(existsSync(join(dir, userPartName)), true, '用户自有 .part 必须保留')

    // 4. 无活跃下载后再次 clearCacheIn：清空剩余托管文件与索引，仍保留用户文件
    const clearedAll = clearCacheIn(dir)
    assert.equal(clearedAll.removed, 1)
    assert.equal(existsSync(join(dir, activeName)), false)
    assert.equal(existsSync(join(dir, `${activeKey}.part`)), false)
    assert.equal(existsSync(cacheIndexPathIn(dir)), false)
    assert.equal(existsSync(join(dir, userMusicName)), true)
    assert.equal(existsSync(join(dir, userNoteName)), true)
    assert.equal(existsSync(join(dir, userPartName)), true)
  } finally {
    cleanup()
  }
})
