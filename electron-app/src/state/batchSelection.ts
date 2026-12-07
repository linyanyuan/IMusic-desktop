/**
 * 歌曲列表批量多选状态纯函数（零 React / 零 DOM 依赖）。
 *
 * 用于桌面端歌单详情、搜索结果、收藏、历史等长列表的原位多选操作：
 * - 单选切换（toggleSelectionId）
 * - 全选 / 取消全选当前可见歌曲（toggleSelectAllVisible / isAllVisibleSelected）
 * - Shift + Click 区间连选（selectRangeIds）
 * - 按列表原始顺序解析去重后的已选歌曲（resolveSelectedSongs）
 */

import type { Song } from '../services/models'

function normalizeSongId(songId: string): string {
  return songId.trim()
}

function isSelectableSong(song: Song): boolean {
  return (
    normalizeSongId(song.id) !== '' &&
    song.resultType !== 'playlist' &&
    song.resultType !== 'artist'
  )
}

/** 切换单首歌曲的选中态，返回新 Set（不修改原集合） */
export function toggleSelectionId(
  selectedIds: ReadonlySet<string>,
  songId: string,
): Set<string> {
  const id = normalizeSongId(songId)
  const next = new Set(selectedIds)
  if (id === '') return next
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

/** 当前列表中所有可选歌曲是否已全部选中（空列表或无可选单曲返回 false） */
export function isAllVisibleSelected(
  selectedIds: ReadonlySet<string>,
  songs: readonly Song[],
): boolean {
  let validCount = 0
  for (const song of songs) {
    if (!isSelectableSong(song)) continue
    validCount += 1
    if (!selectedIds.has(normalizeSongId(song.id))) return false
  }
  return validCount > 0
}

/**
 * 全选 / 取消全选当前列表中的可选歌曲：
 * - 若当前列表已全选 → 仅移除当前列表中的 id（保留列表外已选 id，返回新 Set）
 * - 否则 → 将当前列表全部可选歌曲加入选中集
 */
export function toggleSelectAllVisible(
  selectedIds: ReadonlySet<string>,
  songs: readonly Song[],
): Set<string> {
  const next = new Set(selectedIds)
  if (isAllVisibleSelected(selectedIds, songs)) {
    for (const song of songs) {
      if (isSelectableSong(song)) next.delete(normalizeSongId(song.id))
    }
    return next
  }
  for (const song of songs) {
    if (isSelectableSong(song)) next.add(normalizeSongId(song.id))
  }
  return next
}

/**
 * 桌面端 Shift + Click 区间连选：
 * - 将 `anchorId` 到 `targetId` 之间（含两端，支持正/反向）所有可选歌曲批量选中；
 * - `additive = false` 时替换当前选区，`additive = true`（默认）时并入现有选区；
 * - 若 `anchorId` 缺失或不在当前列表中，则退化为仅选中 `targetId`；
 * - 若 `targetId` 无效或不在可选歌曲中，则原样返回新 Set 拷贝，不破坏现有选区。
 */
export function selectRangeIds(
  selectedIds: ReadonlySet<string>,
  songs: readonly Song[],
  anchorId: string | null | undefined,
  targetId: string,
  additive = true,
): Set<string> {
  const normalizedTarget = normalizeSongId(targetId)
  if (normalizedTarget === '') return new Set(selectedIds)

  const targetIndex = songs.findIndex(
    (song) => isSelectableSong(song) && normalizeSongId(song.id) === normalizedTarget,
  )
  if (targetIndex < 0) return new Set(selectedIds)

  const normalizedAnchor = anchorId != null ? normalizeSongId(anchorId) : ''
  const anchorIndex =
    normalizedAnchor === ''
      ? -1
      : songs.findIndex(
          (song) => isSelectableSong(song) && normalizeSongId(song.id) === normalizedAnchor,
        )

  const next = additive ? new Set(selectedIds) : new Set<string>()
  if (anchorIndex < 0) {
    next.add(normalizedTarget)
    return next
  }

  const start = Math.min(anchorIndex, targetIndex)
  const end = Math.max(anchorIndex, targetIndex)
  for (let i = start; i <= end; i += 1) {
    const song = songs[i]
    if (isSelectableSong(song)) {
      next.add(normalizeSongId(song.id))
    }
  }
  return next
}

/** 按列表原始顺序提取已选中的歌曲（按规范化 song.id 去重，忽略非单曲条目） */
export function resolveSelectedSongs(
  selectedIds: ReadonlySet<string>,
  songs: readonly Song[],
): Song[] {
  if (selectedIds.size === 0 || songs.length === 0) return []
  const picked: Song[] = []
  const seen = new Set<string>()
  for (const song of songs) {
    if (!isSelectableSong(song)) continue
    const id = normalizeSongId(song.id)
    if (!selectedIds.has(id) || seen.has(id)) continue
    seen.add(id)
    picked.push(song)
  }
  return picked
}
