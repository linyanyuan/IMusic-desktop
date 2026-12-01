// 音乐口味偏好存储 —— 读写 / 上限 / 容错 / 清除 / 订阅 回归锚点。
//
// 与其它设置一致：每次调用实时读取（不做启动快照），所以这里用两个共享同一
// MemoryStorage 的 store 来验证「一个写、另一个立刻读到」。

import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryStorage } from '../src/services/storage'
import {
  DEFAULT_TASTE_PREFERENCES,
  TASTE_ACCOUNTS_KEY,
  TASTE_PREFERENCES_KEY,
  TastePreferencesStore,
  hasTastePreferences,
  shouldOfferTasteOnboarding,
} from '../src/services/tastePreferences'
import { MAX_TASTE_GENRES } from '../src/state/genres'

function makeStore() {
  const storage = new MemoryStorage()
  return { storage, store: new TastePreferencesStore(storage) }
}

test('默认值：未设置时为空偏好、未跳过，且需要展示引导', () => {
  const { store } = makeStore()
  const prefs = store.get()
  assert.deepEqual(prefs, DEFAULT_TASTE_PREFERENCES)
  assert.equal(hasTastePreferences(prefs), false)
  assert.equal(shouldOfferTasteOnboarding(prefs), true)
})

test('读写：set 后 get 能读回，并写入约定 key', () => {
  const { storage, store } = makeStore()
  store.set({ genres: ['pop', 'rock'] })
  assert.deepEqual(store.get().genres, ['pop', 'rock'])
  assert.equal(store.get().skipped, false)
  assert.ok(store.get().updatedAt !== '')
  assert.ok(storage.getString(TASTE_PREFERENCES_KEY)?.includes('"pop"'))
  assert.equal(hasTastePreferences(store.get()), true)
  assert.equal(shouldOfferTasteOnboarding(store.get()), false, '设置过就不再自动引导')
})

test('实时读取：另一个 store 共享同一存储时立刻可见', () => {
  const { storage, store } = makeStore()
  const other = new TastePreferencesStore(storage)
  assert.deepEqual(other.get().genres, [])
  store.set({ genres: ['jazz'] })
  assert.deepEqual(other.get().genres, ['jazz'], '必须每次实时读存储，不能启动时快照')
})

test('上限：最多保留 5 个分类', () => {
  const { store } = makeStore()
  store.set({
    genres: ['pop', 'rock', 'electronic', 'classical', 'folk', 'jazz', 'rap'],
  })
  assert.equal(store.get().genres.length, MAX_TASTE_GENRES)
  assert.deepEqual(store.get().genres, ['pop', 'rock', 'electronic', 'classical', 'folk'])
})

test('去重与未知 key：去重、丢弃不存在的 genre key', () => {
  const { store } = makeStore()
  store.set({ genres: ['pop', 'pop', 'not-a-genre', 'rock', ''] })
  assert.deepEqual(store.get().genres, ['pop', 'rock'])
})

test('损坏 JSON 容错：回退默认值而不是抛错', () => {
  const { storage, store } = makeStore()
  storage.setString(TASTE_PREFERENCES_KEY, '{ genres: [pop')
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES)

  storage.setString(TASTE_PREFERENCES_KEY, '"just a string"')
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES)

  storage.setString(TASTE_PREFERENCES_KEY, JSON.stringify({ genres: 'pop', skipped: 'yes' }))
  const prefs = store.get()
  assert.deepEqual(prefs.genres, [])
  assert.equal(prefs.skipped, false, 'skipped 非 true 一律按 false')
})

test('skip：不计偏好但不再自动引导', () => {
  const { store } = makeStore()
  store.skip()
  assert.deepEqual(store.get().genres, [])
  assert.equal(store.get().skipped, true)
  assert.equal(shouldOfferTasteOnboarding(store.get()), false)
  assert.equal(hasTastePreferences(store.get()), false)
})

test('clear：回到默认推荐，且引导可以再次出现', () => {
  const { storage, store } = makeStore()
  store.set({ genres: ['pop'] })
  store.clear()
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES)
  assert.equal(storage.getString(TASTE_PREFERENCES_KEY), null)
  assert.equal(shouldOfferTasteOnboarding(store.get()), true, '清除后引导应能再次出现')
})

test('订阅：set/clear 都会通知监听者', () => {
  const { store } = makeStore()
  const seen: string[][] = []
  const unsubscribe = store.subscribe((prefs) => seen.push(prefs.genres))
  store.set({ genres: ['pop'] })
  store.clear()
  unsubscribe()
  store.set({ genres: ['rock'] })
  assert.deepEqual(seen, [['pop'], []])
})

// ---- 账号隔离 / 待上传标记（移植自移动端，TasteSyncService 依赖这些能力） ----

test('账户隔离：activateAccount 后各账号缓存互不可见', () => {
  const { store } = makeStore()
  store.activateAccount(1)
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES)
  store.set({ genres: ['pop'] })
  assert.deepEqual(store.get().genres, ['pop'])

  store.activateAccount(2)
  assert.deepEqual(store.get().genres, [], '不能把上一个账号的口味留给新账号')
  store.set({ genres: ['jazz'] })

  store.activateAccount(1)
  assert.deepEqual(store.get().genres, ['pop'])
  store.activateAccount(null)
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES, 'guest 与账号缓存隔离')
})

test('pending/revision：账号内每次 set/clear 都递增 revision 并标待上传', () => {
  const { store } = makeStore()
  store.activateAccount(7)
  assert.equal(store.getAccountCache()?.pending, false)
  assert.equal(store.getAccountCache()?.revision, 0)

  store.set({ genres: ['rock'] })
  assert.equal(store.getAccountCache()?.pending, true)
  assert.equal(store.getAccountCache()?.revision, 1)

  store.skip()
  assert.equal(store.getAccountCache()?.pending, true)
  assert.equal(store.getAccountCache()?.revision, 2)
  assert.equal(store.get().skipped, true)

  store.clear()
  assert.equal(store.getAccountCache()?.pending, true, '清除要留空值墓碑，重启后不能复活云端旧口味')
  assert.equal(store.getAccountCache()?.revision, 3)
  assert.deepEqual(store.getAccountCache()?.preferences, DEFAULT_TASTE_PREFERENCES)
})

test('acceptRemote：只有本地 revision 未变时才接受远端（迟到响应丢弃）', () => {
  const { store } = makeStore()
  store.activateAccount(3)
  store.set({ genres: ['pop'] })
  assert.equal(store.getAccountCache()?.revision, 1)

  assert.equal(store.acceptRemote({ genres: ['rock'], skipped: false, updatedAt: '2026-11-03T12:00:00.000Z' }, 0), false, '旧 revision 的响应必须丢弃')
  assert.deepEqual(store.get().genres, ['pop'])
  assert.equal(store.getAccountCache()?.pending, true)

  assert.equal(store.acceptRemote({ genres: ['rock'], skipped: false, updatedAt: '2026-11-03T12:00:00.000Z' }, 1), true)
  assert.deepEqual(store.get().genres, ['rock'])
  assert.equal(store.getAccountCache()?.pending, false)

  assert.equal(store.acceptRemote(null, 1), true, 'null（云端无数据）等价清空并落盘')
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES)
})

test('旧全局值只迁移给首个账号，第二个账号不继承', () => {
  const { storage } = makeStore()
  storage.setString(
    TASTE_PREFERENCES_KEY,
    JSON.stringify({ genres: ['folk'], skipped: false, updatedAt: '2026-10-01T00:00:00.000Z' }),
  )
  const store = new TastePreferencesStore(storage)
  assert.deepEqual(store.get().genres, ['folk'], '未激活账号时仍读旧 key')

  store.activateAccount(11)
  assert.deepEqual(store.get().genres, ['folk'], '首个账号接管旧值')
  assert.equal(store.getAccountCache()?.migration, true, '标记为迁移候选，云端有值时必须让位')
  assert.equal(store.getAccountCache()?.pending, true)
  assert.equal(storage.getString(TASTE_PREFERENCES_KEY), null, '旧 key 迁移后必须移除')

  store.activateAccount(12)
  assert.deepEqual(store.get().genres, [], '旧值不迁移给第二个账号')
  assert.equal(store.getAccountCache()?.migration, false)
})

test('游客新选择不迁移给后续登录账号', () => {
  const { storage } = makeStore()
  storage.setString(
    TASTE_PREFERENCES_KEY,
    JSON.stringify({ genres: ['folk'], skipped: false, updatedAt: '2026-10-01T00:00:00.000Z' }),
  )
  const store = new TastePreferencesStore(storage)
  store.activateAccount(null)
  store.set({ genres: ['rap'] })
  assert.deepEqual(store.get().genres, ['rap'])

  store.activateAccount(21)
  assert.deepEqual(store.get().genres, [], '游客自己选的口味不自动算作迁移候选')
  assert.equal(store.getAccountCache()?.pending, false, '空账号缓存不产生待上传标记')
})

test('账号模式 clear 写空值墓碑（不删 key），guest 模式仍删旧 key', () => {
  const { storage, store } = makeStore()
  store.activateAccount(31)
  store.set({ genres: ['pop'] })
  store.clear()
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES)
  assert.ok(storage.getString(TASTE_ACCOUNTS_KEY) != null, '账号模式下必须保留存储（待上传墓碑）')

  store.activateAccount(null)
  store.set({ genres: ['jazz'] })
  store.clear()
  assert.equal(storage.getString(TASTE_PREFERENCES_KEY), null)
})

test('accounts 存储损坏或字段非法时容错回退（不抛错）', () => {
  const { storage } = makeStore()
  storage.setString(TASTE_ACCOUNTS_KEY, '{ not json')
  const store = new TastePreferencesStore(storage)
  store.activateAccount(41)
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES)

  storage.setString(
    TASTE_ACCOUNTS_KEY,
    JSON.stringify({
      version: 1,
      guest: { genres: 'pop', skipped: 'yes' },
      legacy: null,
      accounts: {
        '42': { preferences: { genres: ['pop', 'pop', 'not-a-genre', 'rock'], skipped: 1 }, pending: 'yes', revision: -3 },
        'not-a-number': { preferences: { genres: ['jazz'] } },
      },
    }),
  )
  store.activateAccount(42)
  assert.deepEqual(store.get().genres, ['pop', 'rock'], '未知/重复 key 归一化')
  assert.equal(store.get().skipped, false)
  assert.equal(store.getAccountCache()?.pending, false, 'pending 非 true 一律按 false')
  assert.equal(store.getAccountCache()?.revision, 0, '非法 revision 回退 0')

  store.activateAccount(43)
  assert.deepEqual(store.get(), DEFAULT_TASTE_PREFERENCES, '非法账号 key 被丢弃')
})
