import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cacheIndexPathIn,
  cacheKeyFor,
  listCachedIn,
  lookupCachedIn,
  migrateCacheDirectoryIn,
  readCacheIndex,
  writeCacheIndex,
  type CachedTrack,
} from '../electron/audioCache'
import { APP_SETTINGS_KEYS, AppSettings } from '../src/services/appSettings'
import { MemoryStorage } from '../src/services/storage'
import { formatCacheDirectorySwitchMessage } from '../src/state/offlineCache'

function makeTrack(id: string, title: string, artist: string, fileName: string, bytes: number): CachedTrack {
  return {
    id,
    title,
    artist,
    source: 'netease',
    bytes,
    cachedAt: Date.now(),
    format: 'flac',
    quality: 'lossless',
    fileName,
  }
}

test('migrateCacheDirectoryIn：自动迁移已下载歌曲与索引，保留源目录用户自有文件', async () => {
  const root = mkdtempSync(join(tmpdir(), 'imusic-migrate-basic-'))
  const fromDir = join(root, 'old')
  const toDir = join(root, 'new')
  mkdirSync(fromDir, { recursive: true })

  try {
    const id1 = 'gdstudio:netease:167882'
    const key1 = cacheKeyFor(id1)
    const file1 = '清明雨上 - 许嵩.flac'
    const payload1 = Buffer.from('fLaC' + 'A'.repeat(128))
    writeFileSync(join(fromDir, file1), payload1)

    // 源目录中混入用户自有文件，迁移时不得触碰
    writeFileSync(join(fromDir, '用户自带笔记.txt'), 'keep me')
    writeFileSync(join(fromDir, '用户自有音乐.mp3'), Buffer.from('ID3' + 'B'.repeat(32)))

    writeCacheIndex(fromDir, {
      [key1]: makeTrack(id1, '清明雨上', '许嵩', file1, payload1.length),
    })

    const res = await migrateCacheDirectoryIn(fromDir, toDir)
    assert.deepEqual(res, { moved: 1, skipped: 0, failed: 0 })

    // 源目录歌曲与索引已迁走，用户自有文件完好保留
    assert.equal(existsSync(join(fromDir, file1)), false)
    assert.equal(existsSync(cacheIndexPathIn(fromDir)), false)
    assert.equal(existsSync(join(fromDir, '用户自带笔记.txt')), true)
    assert.equal(existsSync(join(fromDir, '用户自有音乐.mp3')), true)

    // 目标目录歌曲与索引完好可读且可 lookup 命中
    assert.equal(existsSync(join(toDir, file1)), true)
    assert.deepEqual(readFileSync(join(toDir, file1)), payload1)
    const hit = lookupCachedIn(toDir, id1)
    assert.ok(hit != null)
    const listed = listCachedIn(toDir)
    assert.equal(listed.length, 1)
    assert.equal(listed[0]?.id, id1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('migrateCacheDirectoryIn：合并已有目标索引、自动规避同名冲突并跳过重复曲目', async () => {
  const root = mkdtempSync(join(tmpdir(), 'imusic-migrate-merge-'))
  const fromDir = join(root, 'old')
  const toDir = join(root, 'new')
  mkdirSync(fromDir, { recursive: true })
  mkdirSync(toDir, { recursive: true })

  try {
    const idExisting = 'gdstudio:netease:1001'
    const idDup = 'gdstudio:netease:1002'
    const idCollide = 'gdstudio:netease:1003'
    const keyExisting = cacheKeyFor(idExisting)
    const keyDup = cacheKeyFor(idDup)
    const keyCollide = cacheKeyFor(idCollide)

    const bufA = Buffer.from('fLaC' + '1'.repeat(64))
    const bufB = Buffer.from('fLaC' + '2'.repeat(64))
    const bufC = Buffer.from('fLaC' + '3'.repeat(64))
    const bufCNew = Buffer.from('fLaC' + '4'.repeat(64))

    // 目标目录已有：idExisting、idDup，以及一个同名文件「同名 - 歌手.flac」
    writeFileSync(join(toDir, '旧歌 - 甲.flac'), bufA)
    writeFileSync(join(toDir, '重复歌 - 乙.flac'), bufB)
    writeFileSync(join(toDir, '同名 - 歌手.flac'), bufC)
    writeCacheIndex(toDir, {
      [keyExisting]: makeTrack(idExisting, '旧歌', '甲', '旧歌 - 甲.flac', bufA.length),
      [keyDup]: makeTrack(idDup, '重复歌', '乙', '重复歌 - 乙.flac', bufB.length),
    })

    // 源目录有：idDup（与目标重复应跳过）和 idCollide（不同 id 但文件名冲突应自动编号）
    writeFileSync(join(fromDir, '重复歌 - 乙.flac'), bufB)
    writeFileSync(join(fromDir, '同名 - 歌手.flac'), bufCNew)
    writeCacheIndex(fromDir, {
      [keyDup]: makeTrack(idDup, '重复歌', '乙', '重复歌 - 乙.flac', bufB.length),
      [keyCollide]: makeTrack(idCollide, '同名', '歌手', '同名 - 歌手.flac', bufCNew.length),
    })

    const res = await migrateCacheDirectoryIn(fromDir, toDir)
    assert.deepEqual(res, { moved: 1, skipped: 1, failed: 0 })

    // 目标目录保留原同名文件，迁移文件自动编号为「同名 - 歌手 (2).flac」
    assert.deepEqual(readFileSync(join(toDir, '同名 - 歌手.flac')), bufC)
    assert.deepEqual(readFileSync(join(toDir, '同名 - 歌手 (2).flac')), bufCNew)

    const nextToIndex = readCacheIndex(toDir)
    assert.equal(Object.keys(nextToIndex).length, 3)
    assert.equal(nextToIndex[keyCollide]?.fileName, '同名 - 歌手 (2).flac')

    // 源目录保留被跳过的重复曲目
    assert.equal(existsSync(join(fromDir, '重复歌 - 乙.flac')), true)
    assert.equal(existsSync(join(fromDir, '同名 - 歌手.flac')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('migrateCacheDirectoryIn：同目录切换与旧版 64 位哈希文件迁移', async () => {
  const root = mkdtempSync(join(tmpdir(), 'imusic-migrate-legacy-'))
  const fromDir = join(root, 'old')
  const toDir = join(root, 'new')
  mkdirSync(fromDir, { recursive: true })

  try {
    // 同目录直接空操作
    const same = await migrateCacheDirectoryIn(fromDir, fromDir)
    assert.deepEqual(same, { moved: 0, skipped: 0, failed: 0 })

    // 未入索引的旧版 64 位哈希音频 + .sha256 receipt
    const legacyHash = 'a'.repeat(64)
    const legacyName = `${legacyHash}.m4a`
    writeFileSync(join(fromDir, legacyName), Buffer.from('00000018ftypM4A '))
    writeFileSync(join(fromDir, `${legacyName}.sha256`), 'deadbeef')

    const res = await migrateCacheDirectoryIn(fromDir, toDir)
    assert.deepEqual(res, { moved: 1, skipped: 0, failed: 0 })
    assert.equal(existsSync(join(toDir, legacyName)), true)
    assert.equal(existsSync(join(toDir, `${legacyName}.sha256`)), true)
    assert.equal(existsSync(join(fromDir, legacyName)), false)
    // 仅迁移未入索引的旧版 64 位哈希文件时，不得往目标目录写入空 cache-index.json
    assert.equal(existsSync(cacheIndexPathIn(toDir)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('migrateCacheDirectoryIn：无 fileName 的旧索引条目被跳过时，不得被旧版哈希扫描误搬为孤儿副本', async () => {
  const root = mkdtempSync(join(tmpdir(), 'imusic-migrate-legacy-indexed-'))
  const fromDir = join(root, 'old')
  const toDir = join(root, 'new')
  mkdirSync(fromDir, { recursive: true })
  mkdirSync(toDir, { recursive: true })

  try {
    const id = 'gdstudio:netease:2001'
    const key = cacheKeyFor(id)
    const oldBuf = Buffer.from('00000018ftypM4A ' + '1'.repeat(32))
    const newBuf = Buffer.from('fLaC' + '2'.repeat(64))

    // 源目录：旧版索引条目（无 fileName），文件按 <key>.m4a 命名
    writeFileSync(join(fromDir, `${key}.m4a`), oldBuf)
    writeCacheIndex(fromDir, {
      [key]: {
        id,
        title: '旧歌',
        artist: '甲',
        source: 'netease',
        bytes: oldBuf.length,
        cachedAt: Date.now() - 1000,
      },
    })

    // 目标目录：同 key 已存在新版可读命名文件
    writeFileSync(join(toDir, '旧歌 - 甲.flac'), newBuf)
    writeCacheIndex(toDir, {
      [key]: makeTrack(id, '旧歌', '甲', '旧歌 - 甲.flac', newBuf.length),
    })

    const res = await migrateCacheDirectoryIn(fromDir, toDir)
    assert.deepEqual(res, { moved: 0, skipped: 1, failed: 0 })
    // 源目录文件保留，目标目录不得出现无主哈希副本
    assert.equal(existsSync(join(fromDir, `${key}.m4a`)), true)
    assert.equal(existsSync(join(toDir, `${key}.m4a`)), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('AppSettings：默认关闭并强制清理旧版本残留的自动清理开关', () => {
  const storage = new MemoryStorage()
  storage.setString(APP_SETTINGS_KEYS.cacheAutoCleanupEnabled, 'true')
  const settings = new AppSettings(storage)
  assert.equal(settings.getSnapshot().cacheAutoCleanupEnabled, false)
  assert.equal(storage.getString(APP_SETTINGS_KEYS.cacheAutoCleanupEnabled), null)
})

test('formatCacheDirectorySwitchMessage：正确呈现跳过数与部分失败时的原目录路径', () => {
  const withSkipped = formatCacheDirectorySwitchMessage({
    directory: 'D:\\Music',
    previousDirectory: 'C:\\Old',
    moved: 3,
    skipped: 2,
    failed: 0,
  })
  assert.match(withSkipped, /已自动迁移 3 首歌曲/)
  assert.match(withSkipped, /另有 2 首在目标目录已存在/)

  const partialFailed = formatCacheDirectorySwitchMessage({
    directory: 'D:\\Music',
    previousDirectory: 'C:\\Old',
    moved: 2,
    skipped: 0,
    failed: 1,
  })
  assert.match(partialFailed, /1 首迁移失败/)
  assert.match(partialFailed, /C:\\Old/)
})
