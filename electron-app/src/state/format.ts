/**
 * 展示格式化工具 —— 缓存视图（SettingsView / LibraryView）共用，
 * 避免同一份 cacheStats 结果在两处用不同实现格式化而分叉。
 */

/** 字节 → 人类可读（0 B / 1.5 MB / 320 MB） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** 播放量格式化（<=0 或非有限数 → ''；<1万 → 整数；<100万 → 1位小数去.0；>=100万 → 四舍五入取整） */
export function formatPlayCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return ''
  if (count < 10_000) return String(Math.round(count))
  if (count < 1_000_000) {
    const wan = Math.round((count / 10_000) * 10) / 10
    return `${wan.toFixed(1).replace(/\.0$/, '')}万`
  }
  return `${Math.round(count / 10_000)}万`
}

/** 按小时返回问候语（<6 夜深了 / <12 早上好 / <14 中午好 / <18 下午好 / 其余 晚上好） */
export function formatGreeting(date: Date = new Date()): string {
  const hour = date.getHours()
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 14) return '中午好'
  if (hour < 18) return '下午好'
  return '晚上好'
}

const WEEKDAYS_ZH = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'] as const

/** 日期副标（形如「12月8日 星期二」） */
export function formatTodayLabel(date: Date = new Date()): string {
  const month = date.getMonth() + 1
  const day = date.getDate()
  const weekday = WEEKDAYS_ZH[date.getDay()] ?? ''
  return `${month}月${day}日 ${weekday}`
}
