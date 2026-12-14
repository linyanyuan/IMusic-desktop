import assert from 'node:assert/strict'
import test from 'node:test'
import { LibraryService } from '../src/services/library'
import { songFromJson } from '../src/services/models'
import { MemoryStorage } from '../src/services/storage'

function makeService(
  fetchImpl: typeof fetch,
  sessionVersion: () => number = () => 0,
): LibraryService {
  return new LibraryService({
    tokenProvider: () => 'token',
    sessionVersionProvider: sessionVersion,
    storage: new MemoryStorage(),
    fetchImpl,
  })
}

const emptyLibrary = { likedSongs: [], userPlaylists: [], themeMode: 'light' }

const fresh = songFromJson({ id: 'new', title: 'New', artist: 'B' })
const remote = {
  likedSongs: [{ id: 'old', title: 'Old', artist: 'A' }],
  userPlaylists: [{ id: 'p1', name: 'P', songs: [] }],
  themeMode: 'dark',
}

test('首次拉取失败时禁止全量写回，恢复后收藏保留原有歌曲和歌单', async () => {
  let gets = 0
  const writes: (typeof remote)[] = []
  const service = makeService(async (_url, init) => {
    if (init?.method === 'GET') {
      return ++gets === 1 ? new Response(null, { status: 503 }) : Response.json({ library: remote })
    }
    writes.push(JSON.parse(String(init?.body)))
    return Response.json({ library: writes.at(-1) })
  })
  await assert.rejects(service.loadLibrary())
  assert.equal(service.isLoading, false)
  await assert.rejects(service.toggleLike(fresh))
  await assert.rejects(service.createPlaylist('New'))
  assert.equal(writes.length, 0)
  assert.equal(service.likedSongs.length, 0)
  assert.equal(service.playlists.length, 0)
  await service.loadLibrary()
  await service.toggleLike(fresh)
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].likedSongs.map(song => song.id).sort(), ['new', 'old'])
  assert.deepEqual(writes[0].userPlaylists.map(playlist => playlist.id), ['p1'])
  assert.equal(writes[0].themeMode, 'dark')
})

test('响应异常不能解锁写入，真实空库可以写，登出后重新上锁', async () => {
  const invalid = [{}, { likedSongs: [] }, { ...emptyLibrary, userPlaylists: [null] }]
  let puts = 0
  const service = makeService(async (_url, init) => {
    if (init?.method === 'PUT') puts++
    return Response.json({ library: invalid.shift() ?? emptyLibrary })
  })
  while (invalid.length) {
    await assert.rejects(service.loadLibrary())
    assert.equal(service.isReady, false)
  }
  await service.loadLibrary()
  assert.equal(service.isReady, true)
  await service.toggleLike(fresh)
  service.clearAccountLibrary()
  await assert.rejects(service.toggleLike(fresh))
  assert.equal(puts, 1)
})

test('同会话并发加载去重，旧响应不覆盖新会话，旧快照不能用于新账号写入', async () => {
  let version = 0
  const pending: Array<(response: Response) => void> = []
  const service = makeService(() => new Promise(resolve => pending.push(resolve)), () => version)
  const first = service.loadLibrary()
  const second = service.loadLibrary()
  assert.equal(pending.length, 1)
  await assert.rejects(service.toggleLike(fresh))
  version++
  const current = service.loadLibrary()
  assert.equal(pending.length, 2)
  pending[0](Response.json({ library: remote }))
  await Promise.all([first, second])
  assert.equal(service.isReady, false)
  assert.equal(service.isLoading, true)
  assert.equal(service.likedSongs.length, 0)
  pending[1](Response.json({ library: emptyLibrary }))
  await current
  assert.equal(service.isLoading, false)
  assert.equal(service.isReady, true)
  version++
  await assert.rejects(service.createPlaylist('wrong account'))
  assert.equal(pending.length, 2)
})
