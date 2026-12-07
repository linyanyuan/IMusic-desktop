import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { songFromJson, type Song } from '../src/services/models'
import {
  isAllVisibleSelected,
  resolveSelectedSongs,
  selectRangeIds,
  toggleSelectAllVisible,
  toggleSelectionId,
} from '../src/state/batchSelection'

function makeSong(id: string, overrides: Partial<Song> = {}): Song {
  return {
    ...songFromJson({
      id,
      title: `Song ${id}`,
      artist: 'Tester',
      source: 'netease',
      duration: '3:00',
    }),
    ...overrides,
  }
}

describe('batchSelection', () => {
  describe('toggleSelectionId', () => {
    it('adds and removes normalized song id without mutating input set', () => {
      const initial = new Set<string>(['s1'])
      const added = toggleSelectionId(initial, '  s2  ')
      assert.deepEqual([...initial], ['s1'])
      assert.deepEqual([...added], ['s1', 's2'])

      const removed = toggleSelectionId(added, 's1')
      assert.deepEqual([...removed], ['s2'])
    })

    it('ignores empty or whitespace-only ids', () => {
      const initial = new Set<string>(['s1'])
      const next = toggleSelectionId(initial, '   ')
      assert.notEqual(next, initial)
      assert.deepEqual([...next], ['s1'])
    })
  })

  describe('isAllVisibleSelected', () => {
    it('returns false for empty list or list with no selectable songs', () => {
      const selected = new Set<string>(['s1'])
      assert.equal(isAllVisibleSelected(selected, []), false)
      assert.equal(
        isAllVisibleSelected(selected, [
          makeSong('p1', { resultType: 'playlist' }),
          makeSong('a1', { resultType: 'artist' }),
          makeSong('   '),
        ]),
        false,
      )
    })

    it('checks only selectable songs and ignores extra selected ids', () => {
      const songs = [
        makeSong('s1'),
        makeSong('p1', { resultType: 'playlist' }),
        makeSong('a1', { resultType: 'artist' }),
        makeSong(' s2 '),
      ]
      assert.equal(isAllVisibleSelected(new Set(['s1']), songs), false)
      assert.equal(isAllVisibleSelected(new Set(['s1', 's2', 'other']), songs), true)
    })
  })

  describe('toggleSelectAllVisible', () => {
    it('selects all visible selectable songs while preserving external selections', () => {
      const songs = [
        makeSong('s1'),
        makeSong('p1', { resultType: 'playlist' }),
        makeSong('a1', { resultType: 'artist' }),
        makeSong('s2'),
        makeSong(''),
      ]
      const initial = new Set<string>(['external', 's1'])
      const next = toggleSelectAllVisible(initial, songs)

      assert.deepEqual([...initial], ['external', 's1'])
      assert.deepEqual([...next], ['external', 's1', 's2'])
    })

    it('deselects only current visible songs when all visible are already selected', () => {
      const songs = [makeSong('s1'), makeSong('s2')]
      const initial = new Set<string>(['external', 's1', 's2'])
      const next = toggleSelectAllVisible(initial, songs)

      assert.deepEqual([...next], ['external'])
    })
  })

  describe('resolveSelectedSongs', () => {
    it('returns selected songs in list order, deduped by normalized id and excluding non-songs', () => {
      const s1First = makeSong('s1', { title: 'First S1' })
      const s1Dup = makeSong(' s1 ', { title: 'Dup S1' })
      const s2 = makeSong('s2')
      const playlist = makeSong('p1', { resultType: 'playlist' })
      const artist = makeSong('a1', { resultType: 'artist' })
      const empty = makeSong('  ')
      const s3 = makeSong('s3')

      const picked = resolveSelectedSongs(
        new Set(['s3', 's1', 'p1', 'a1']),
        [playlist, s1First, artist, s2, empty, s1Dup, s3],
      )

      assert.deepEqual(
        picked.map((s) => s.title),
        ['First S1', 'Song s3'],
      )
    })

    it('returns empty array when selection or list is empty', () => {
      assert.deepEqual(resolveSelectedSongs(new Set(), [makeSong('s1')]), [])
      assert.deepEqual(resolveSelectedSongs(new Set(['s1']), []), [])
    })
  })

  describe('selectRangeIds', () => {
    const songs = [
      makeSong('s1'),
      makeSong('p1', { resultType: 'playlist' }),
      makeSong('s2'),
      makeSong('a1', { resultType: 'artist' }),
      makeSong('   '),
      makeSong('s3'),
      makeSong('s4'),
    ]

    it('selects forward range from anchor to target while skipping non-selectable items', () => {
      const initial = new Set<string>(['outside'])
      const next = selectRangeIds(initial, songs, 's1', 's3', true)

      assert.deepEqual([...initial], ['outside'])
      assert.deepEqual([...next], ['outside', 's1', 's2', 's3'])
    })

    it('selects reverse range when target precedes anchor', () => {
      const next = selectRangeIds(new Set(['outside']), songs, 's4', 's2', true)
      assert.deepEqual([...next], ['outside', 's2', 's3', 's4'])
    })

    it('replaces existing selection when additive is false', () => {
      const next = selectRangeIds(new Set(['outside', 's1']), songs, 's2', 's4', false)
      assert.deepEqual([...next], ['s2', 's3', 's4'])
    })

    it('handles same anchor and target', () => {
      const next = selectRangeIds(new Set(['outside']), songs, 's2', 's2', false)
      assert.deepEqual([...next], ['s2'])
    })

    it('falls back to selecting target when anchor is missing or not in list', () => {
      assert.deepEqual(
        [...selectRangeIds(new Set(['outside']), songs, null, 's3', true)],
        ['outside', 's3'],
      )
      assert.deepEqual(
        [...selectRangeIds(new Set(['outside']), songs, 'missing', 's3', false)],
        ['s3'],
      )
      assert.deepEqual(
        [...selectRangeIds(new Set(['outside']), songs, 'p1', 's3', false)],
        ['s3'],
      )
    })

    it('keeps selection intact when target is empty, non-selectable, or missing', () => {
      const initial = new Set<string>(['s1'])
      assert.deepEqual([...selectRangeIds(initial, songs, 's1', '', false)], ['s1'])
      assert.deepEqual([...selectRangeIds(initial, songs, 's1', 'p1', false)], ['s1'])
      assert.deepEqual([...selectRangeIds(initial, songs, 's1', 'unknown', false)], ['s1'])
    })

    it('normalizes whitespace on anchorId and targetId', () => {
      const next = selectRangeIds(new Set(), songs, ' s1 ', ' s2 ', false)
      assert.deepEqual([...next], ['s1', 's2'])
    })
  })
})
