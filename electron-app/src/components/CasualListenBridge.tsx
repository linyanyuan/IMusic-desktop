/**
 * 随心听 / 随便听听全局桥接组件（无 UI，挂载于 App Shell 层）。
 *
 * 为什么不能写在 HomeView 里：路由切走或进入 FocusView 时 HomeView 会卸载，
 * 自动续播、口味变化同步、普通播放退出以及失败自动跳过必须由顶层常驻节点驱动。
 */

import { useEffect, useRef } from 'react'
import { usePlayer } from '../contexts/PlayerContext'
import {
  CASUAL_REFILL_THRESHOLD,
  casualListen,
  useCasualListen,
} from '../state/casualListen'
import { useTastePreferences } from '../state/hooks'

const AUTO_SKIP_DELAY_MS = 250

export function CasualListenBridge() {
  const player = usePlayer()
  const casual = useCasualListen()
  const taste = useTastePreferences()

  const hasSeenCasualQueueRef = useRef(false)
  const lastRecordedKeyRef = useRef<string | null>(null)
  const lastHandledErrorKeyRef = useRef<string | null>(null)

  const tasteGenres = taste.get().genres
  const tasteKey = tasteGenres.join(',')

  // 1) 退出同步：用户点播普通队列或清空队列后自动退出随便听听；
  //    通过 hasSeenCasualQueueRef 规避刚启动时 active 与 queueTag 的跨批次竞态。
  useEffect(() => {
    if (!casual.active) {
      hasSeenCasualQueueRef.current = false
      return
    }
    if (player.queueTag === 'casual' && player.queue.length > 0) {
      hasSeenCasualQueueRef.current = true
      return
    }
    if (
      !casual.starting &&
      hasSeenCasualQueueRef.current &&
      (player.queueTag !== 'casual' || player.queue.length === 0)
    ) {
      casualListen.exit()
    }
  }, [casual.active, casual.starting, player.queueTag, player.queue.length])

  // 2) 口味变化实时同步（重置 taste 频道游标，后续续播立即匹配新口味）
  useEffect(() => {
    casualListen.syncTasteGenres(tasteGenres)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasteKey])

  // 3) 真正起播后记录已播歌曲，并清零连续失败计数
  const current = player.currentSong
  const currentId = current?.['id']?.toString().trim() ?? ''
  const currentSource = current?.['source']?.toString().trim().toLowerCase() ?? ''
  const currentKey = currentId !== '' ? `${currentId}@${currentSource}` : ''

  useEffect(() => {
    if (!casual.active) {
      lastRecordedKeyRef.current = null
      return
    }
    if (
      player.queueTag === 'casual' &&
      player.isPlaying &&
      current != null &&
      currentKey !== '' &&
      lastRecordedKeyRef.current !== currentKey
    ) {
      lastRecordedKeyRef.current = currentKey
      casualListen.recordPlayed(current)
    }
  }, [casual.active, player.queueTag, player.isPlaying, current, currentKey])

  // 4) 队列尾部剩余 <= 3 首时静默自动续播
  useEffect(() => {
    if (
      !casual.active ||
      player.queueTag !== 'casual' ||
      casual.starting ||
      casual.refilling ||
      player.queue.length === 0
    ) {
      return
    }
    const remaining = player.queue.length - 1 - Math.max(0, player.currentIndex)
    if (remaining <= CASUAL_REFILL_THRESHOLD) {
      void casualListen.refillIfNeeded(player)
    }
  }, [
    casual.active,
    casual.starting,
    casual.refilling,
    player,
    player.queueTag,
    player.queue.length,
    player.currentIndex,
  ])

  // 5) 漫游态播放取链彻底失败时自动切下一首（挂钟定时器，连续上限 3 次防死循环）
  useEffect(() => {
    if (player.error == null) {
      lastHandledErrorKeyRef.current = null
      return
    }
    if (!casual.active || player.queueTag !== 'casual' || player.isLoading) {
      return
    }
    const errorKey = `${player.currentIndex}:${currentId}:${player.error}`
    if (lastHandledErrorKeyRef.current === errorKey) return
    lastHandledErrorKeyRef.current = errorKey

    if (!casualListen.handlePlaybackError()) return
    const timer = window.setTimeout(() => {
      player.next()
    }, AUTO_SKIP_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
    }
  }, [
    casual.active,
    player,
    player.queueTag,
    player.error,
    player.isLoading,
    player.currentIndex,
    currentId,
  ])

  return null
}
