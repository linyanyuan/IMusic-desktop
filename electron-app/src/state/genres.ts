/**
 * 分类（流派）定义 —— 搜索页「热门分类浏览」、分类详情页与「音乐口味」推荐共用。
 *
 * `neteaseCat` 必须是网易云 `/api/playlist/catalogue` 里真实存在的分类名
 * （2026-10 实测 70 个）；写不存在的名字接口会返回空列表，表现为「分类里什么都没有」。
 * 因此 UI 上的中文标签可以与 neteaseCat 不同（如「专注纯音乐」→ 轻音乐）。
 */

export interface Genre {
  /** 稳定 key（存储与路由参数用它，不要用中文标签当 key） */
  key: string
  /** UI 标签 */
  label: string
  /** 网易云分类目录里的真实名字 */
  neteaseCat: string
  /** 分类卡渐变起止色 */
  from: string
  to: string
}

export const GENRES: Genre[] = [
  { key: 'pop', label: '流行', neteaseCat: '流行', from: '#FA233B', to: '#FF7A59' },
  { key: 'chinese', label: '华语', neteaseCat: '华语', from: '#FF375F', to: '#FFB340' },
  { key: 'western', label: '欧美', neteaseCat: '欧美', from: '#5E5CE6', to: '#64D2FF' },
  { key: 'cantonese', label: '粤语', neteaseCat: '粤语', from: '#0A84FF', to: '#30D158' },
  { key: 'japanese', label: '日语', neteaseCat: '日语', from: '#FF2D55', to: '#BF5AF2' },
  { key: 'korean', label: '韩语', neteaseCat: '韩语', from: '#FF2D55', to: '#FF9F0A' },
  { key: 'rock', label: '摇滚', neteaseCat: '摇滚', from: '#5E5CE6', to: '#BF5AF2' },
  { key: 'electronic', label: '电子', neteaseCat: '电子', from: '#30D158', to: '#66D4CF' },
  { key: 'classical', label: '古典', neteaseCat: '古典', from: '#8E8E93', to: '#48484A' },
  { key: 'folk', label: '民谣', neteaseCat: '民谣', from: '#FF9F0A', to: '#FFD60A' },
  { key: 'rap', label: '说唱', neteaseCat: '说唱', from: '#48484A', to: '#1D1D1F' },
  { key: 'jazz', label: '爵士', neteaseCat: '爵士', from: '#C77800', to: '#FFD60A' },
  { key: 'rnb', label: 'R&B/Soul', neteaseCat: 'R&B/Soul', from: '#AF52DE', to: '#FF2D55' },
  { key: 'ancient', label: '古风', neteaseCat: '古风', from: '#1D9E5F', to: '#66D4CF' },
  { key: 'acg', label: 'ACG', neteaseCat: 'ACG', from: '#FF7A59', to: '#FFD60A' },
  { key: 'healing', label: '治愈', neteaseCat: '治愈', from: '#64D2FF', to: '#BF5AF2' },
  // 「专注纯音乐」在网易分类里没有同名项，映射到最接近的「轻音乐」
  { key: 'focus', label: '专注纯音乐', neteaseCat: '轻音乐', from: '#0A84FF', to: '#64D2FF' },
]

export type BrowseCategoryGroup = 'style' | 'scene' | 'mood' | 'theme'

export interface BrowseCategory extends Genre {
  group: BrowseCategoryGroup
}

export interface BrowseCategoryGroupEntry {
  key: BrowseCategoryGroup
  label: string
}

/** 搜索页浏览分类的 4 个维度分组（语种流派 / 场景 / 情感 / 主题） */
export const BROWSE_CATEGORY_GROUPS: readonly BrowseCategoryGroupEntry[] = [
  { key: 'style', label: '语种流派' },
  { key: 'scene', label: '场景' },
  { key: 'mood', label: '情感' },
  { key: 'theme', label: '主题' },
]

/**
 * 扩展的搜索浏览分类（19 个真实网易云可用分类：场景 6 / 情感 5 / 主题 8）。
 * 仅供搜索页浏览与分类详情页使用，不进入 GENRES，
 * 确保设置页「音乐口味」与后端 tasteGenreKeys 17 项白名单完全兼容。
 */
const EXTRA_BROWSE_CATEGORIES: readonly BrowseCategory[] = [
  // 场景（6）
  { key: 'driving', label: '驾车', neteaseCat: '驾车', from: '#007AFF', to: '#38B6FF', group: 'scene' },
  { key: 'workout', label: '运动', neteaseCat: '运动', from: '#FA233B', to: '#FF5E7E', group: 'scene' },
  { key: 'night', label: '夜晚', neteaseCat: '夜晚', from: '#5856D6', to: '#8E7CFF', group: 'scene' },
  { key: 'study', label: '学习', neteaseCat: '学习', from: '#00A2B8', to: '#42D1E0', group: 'scene' },
  { key: 'travel', label: '旅行', neteaseCat: '旅行', from: '#24B47E', to: '#48D597', group: 'scene' },
  { key: 'teatime', label: '下午茶', neteaseCat: '下午茶', from: '#FF6B35', to: '#FF9F43', group: 'scene' },
  // 情感（5，与原有 healing 合计 6）
  { key: 'nostalgia', label: '怀旧', neteaseCat: '怀旧', from: '#FF6B35', to: '#FF9F43', group: 'mood' },
  { key: 'relax', label: '放松', neteaseCat: '放松', from: '#24B47E', to: '#48D597', group: 'mood' },
  { key: 'sad', label: '伤感', neteaseCat: '伤感', from: '#5856D6', to: '#8E7CFF', group: 'mood' },
  { key: 'quiet', label: '安静', neteaseCat: '安静', from: '#00A2B8', to: '#42D1E0', group: 'mood' },
  { key: 'romantic', label: '浪漫', neteaseCat: '浪漫', from: '#FF2D55', to: '#FF6B9D', group: 'mood' },
  // 主题（8，与原有 acg 合计 9）
  { key: 'ost', label: '影视原声', neteaseCat: '影视原声', from: '#AF52DE', to: '#D875F2', group: 'theme' },
  { key: 'classic', label: '经典', neteaseCat: '经典', from: '#FF6B35', to: '#FF9F43', group: 'theme' },
  { key: 'chart', label: '榜单', neteaseCat: '榜单', from: '#FA233B', to: '#FF5E7E', group: 'theme' },
  { key: 'cover', label: '翻唱', neteaseCat: '翻唱', from: '#007AFF', to: '#38B6FF', group: 'theme' },
  { key: 'game', label: '游戏', neteaseCat: '游戏', from: '#5856D6', to: '#8E7CFF', group: 'theme' },
  { key: 'ktv', label: 'KTV', neteaseCat: 'KTV', from: '#FF2D55', to: '#FF6B9D', group: 'theme' },
  { key: 'piano', label: '钢琴', neteaseCat: '钢琴', from: '#00A2B8', to: '#42D1E0', group: 'theme' },
  { key: 'viral', label: '网络歌曲', neteaseCat: '网络歌曲', from: '#24B47E', to: '#48D597', group: 'theme' },
]

function groupOfCoreGenre(key: string): BrowseCategoryGroup {
  if (key === 'healing') return 'mood'
  if (key === 'acg') return 'theme'
  return 'style'
}

/** 搜索页完整浏览分类表（共 36 个：原 17 个 + 扩展 19 个），按维度打标 */
export const BROWSE_CATEGORIES: readonly BrowseCategory[] = [
  ...GENRES.map((genre) => ({ ...genre, group: groupOfCoreGenre(genre.key) })),
  ...EXTRA_BROWSE_CATEGORIES,
]

/** 口味偏好最多可选几个分类 */
export const MAX_TASTE_GENRES = 5

/** 口味白名单表（严格只含 17 个核心 GENRES，与服务端白名单一致） */
const TASTE_GENRE_BY_KEY = new Map(GENRES.map((genre) => [genre.key, genre]))

/** 完整分类索引（供搜索页与分类详情页查表） */
const ALL_CATEGORY_BY_KEY = new Map<string, Genre>(
  BROWSE_CATEGORIES.map((category) => [category.key, category]),
)

export function genreByKey(key: string): Genre | undefined {
  return ALL_CATEGORY_BY_KEY.get(key)
}

export function genreLabel(key: string): string {
  return ALL_CATEGORY_BY_KEY.get(key)?.label ?? key
}

/**
 * genre key 列表 → 真实存在的网易云分类名（去重、丢弃未知 key、保持顺序）。
 * 未知 key 直接丢弃，避免存储里的历史 key 让接口拿到空分类。
 */
export function neteaseCatsForGenreKeys(keys: string[]): string[] {
  const cats: string[] = []
  for (const key of keys) {
    const cat = ALL_CATEGORY_BY_KEY.get(key)?.neteaseCat
    if (cat != null && !cats.includes(cat)) cats.push(cat)
  }
  return cats
}

/** 只保留已知的口味 genre key（严格校验 17 项核心口味白名单，去重、保持顺序） */
export function normalizeGenreKeys(keys: unknown): string[] {
  if (!Array.isArray(keys)) return []
  const result: string[] = []
  for (const key of keys) {
    const text = String(key ?? '').trim()
    if (text === '' || result.includes(text) || !TASTE_GENRE_BY_KEY.has(text)) continue
    result.push(text)
    if (result.length >= MAX_TASTE_GENRES) break
  }
  return result
}
