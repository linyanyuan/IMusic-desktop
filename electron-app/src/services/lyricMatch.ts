/**
 * 歌词匹配 —— 只接受「标题强匹配」的候选，宁缺毋滥。
 *
 * 背景：B 站视频标题里的版本词（Live / 翻唱 / 伴奏 / DJ）和 UP 主名字
 * 会骗过 `matchScore` 那类「分数 > 0 就收」的旧逻辑；结果是把录音室歌词
 * 贴到现场版上、把伴奏版歌词贴到原曲上。这里把判定拆成硬条件 + 排序：
 *
 *   硬条件：标题强匹配、版本集合一致、歌手提示不冲突、已知时长不超界
 *   排序项：标题强度、歌手命中、时长接近度
 *   接近并列 → 判歧义，直接拒绝（不拿第一个候选赌）
 *
 * 缺时长**不加分**（旧打分把「两边都 0」当成 20 分），也绝不因此拒绝。
 * 权重只是启发式，不宣称统计准确率。
 */

export type LyricVersionKind =
  | 'live'
  | 'cover'
  | 'instrumental'
  | 'remix'
  | 'dj'
  | 'acoustic'
  /** 学生版/改词版/改编版：同一首歌的改词录音，不能与普通版互用 */
  | 'adapted'
  /** 中文版/日文版等语言版：与原版是不同录音，不能互用 */
  | 'localized'
  /** 明示的演唱/编配/平台版本不是艺人，也不能默认与原版互用。 */
  | 'female-vocal'
  | 'piano'
  | 'douyin'

export interface ParsedBilibiliTitle {
  /** 最可能的歌名（已去掉版本词/噪声括号） */
  title: string
  /** 同一标题里可能写反顺序的备选歌名（"A - B" 无法判断哪边是歌名时两边都在） */
  alternateTitles: string[]
  /** 高置信歌手提示（来自【歌手】前缀、书名号对位、"X 原唱"） */
  artistHints: string[]
  /** 低置信歌手候选（"A - B" 两边都算），只用于加分，不用于拒绝 */
  artistCandidates: string[]
  versions: LyricVersionKind[]
  /** 可直接拿去搜索的标题，去重、短优先 */
  searchTitles: string[]
}

export interface LyricFetchOption {
  provider: 'chksz' | 'netease' | 'meting'
  /**
   * provider 侧取词 id：网易云的 `lyric_id`、ChKSz 的歌曲 id、
   * Meting 的 `meting:tencent:<mid>`。每个 id 只能发给它自己的 provider。
   */
  lyricId: string
}

export interface LyricCandidate {
  /**
   * 网易云歌曲 id（网易云候选的去重键）。
   * 腾讯/Meting 候选**没有**网易云身份，必须为空串 —— 拿它的 mid 当网易云 id 发请求
   * 就是把别人的 id 当自己的歌。
   */
  neteaseId: string
  title: string
  artist: string
  durationMs: number
  album: string
  /** 取词来源，按优先级排列；一个失败不影响下一个 */
  options: LyricFetchOption[]
}

/**
 * 候选身份（去重键）。
 *
 * 网易云候选按网易云歌曲 id 归并；Meting 候选按 `meting:<vendor>:<id>` 归并。
 * 两者都不存在的候选不参与选择。
 */
function candidateKey(candidate: LyricCandidate): string {
  if (candidate.neteaseId !== '') return `netease:${candidate.neteaseId}`
  const meting = candidate.options.find((option) => option.provider === 'meting')
  return meting == null ? '' : `meting:${meting.lyricId}`
}

/** 合并取词来源：同一首歌的多个发行条目/多个 provider 都能当备用 */
function mergeOptions(target: LyricCandidate, source: LyricCandidate): void {
  const keys = new Set(target.options.map((option) => `${option.provider}:${option.lyricId}`))
  for (const option of source.options) {
    const key = `${option.provider}:${option.lyricId}`
    if (keys.has(key)) continue
    keys.add(key)
    target.options.push(option)
  }
}

export interface LyricMatchTarget {
  /** 所有可尝试的歌名（主名 + 备选） */
  titles: string[]
  artistHints: string[]
  artistCandidates: string[]
  versions: LyricVersionKind[]
  /** 已知视频/分P时长；0 表示未知（不参与判定也不加分） */
  durationMs: number
}

export interface LyricMatchDecision {
  candidate: LyricCandidate | null
  ambiguous: boolean
  reason: string
  matchedTitle: string
  score: number
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  hellip: '…',
  mdash: '—',
  ndash: '–',
}

/** 数字实体 → 字符；越界（含 UTF-16 代理区）返回 null，按原始文本保留 */
function codePointFromEntity(code: number): string | null {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null
  if (code >= 0xd800 && code <= 0xdfff) return null
  return String.fromCodePoint(code)
}

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      return codePointFromEntity(Number.parseInt(body.slice(2), 16)) ?? whole
    }
    if (body.startsWith('#')) {
      return codePointFromEntity(Number.parseInt(body.slice(1), 10)) ?? whole
    }
    return ENTITIES[body.toLowerCase()] ?? whole
  })
}

/** 版本词检测：括号内容与分隔段优先，中文版本词几乎不会出现在真歌名里 */
export function detectVersionKinds(raw: string): LyricVersionKind[] {
  const text = raw.toLowerCase()
  const parts: string[] = []
  const bracket = /[【\[（(〈「『]([^】\]）)〉」』]*)[】\]）)〉」』]/g
  let match: RegExpExecArray | null
  while ((match = bracket.exec(text)) != null) {
    if (match[1] != null) parts.push(match[1])
  }
  for (const segment of text.split(/\s+[-—–]\s+|[|｜/]/).slice(1)) parts.push(segment)
  // 只在「段尾」识别版本词：Live Forever / Cover Me / DJ Got Us... 是歌名，不是版本
  const trailing = /\s([^\s]+)\s*$/.exec(text)
  if (trailing?.[1] != null) parts.push(trailing[1])

  // 学生版/改词版是明确的中文改词标记，不受「只在段尾识别」限制
  const found = new Set<LyricVersionKind>()
  const latin = (source: string, pattern: RegExp) => pattern.test(source)
  for (const part of parts) {
    if (/(现场|演唱会|\blive\b|\bconcert\b)/i.test(part)) found.add('live')
    if (/(翻唱|翻自|\bcover\b)/i.test(part)) found.add('cover')
    if (/(伴奏|纯音乐|无人声|消音|\binstrumental\b|\boff\s?vocal\b|\bkaraoke\b)/i.test(part)) {
      found.add('instrumental')
    }
    if (/(\bremix\b|混音版?)/i.test(part)) found.add('remix')
    if (/(^|[^a-z])dj([^a-z]|$)/i.test(part)) found.add('dj')
    if (latin(part, /(\bunplugged\b|\bacoustic\b|不插电)/i)) found.add('acoustic')
    if (/(学生版|改词版?|改编版|校园版)/i.test(part)) found.add('adapted')
    if (LOCALIZED_TOKEN.test(part)) found.add('localized')
  }
  /*
    真实标题形如 `《半生雪》学生版 原唱`：版本词在书名号后面，既不在括号证据里
    也可能不是段尾单 token，所以对去括号后的全文再判一次。
  */
  if (/(学生版|改词版?|改编版|校园版)/i.test(stripBrackets(text))) found.add('adapted')
  if (LOCALIZED_TOKEN.test(stripBrackets(text))) found.add('localized')
  for (const [token, kind] of LABELED_RECORDING_VERSIONS) {
    if (text.includes(token)) found.add(kind)
  }
  return [...found].sort()
}

/**
 * 语言版标记。只认「中文版/日文版/English ver.」这类明确声明：
 * 原版标题不带它，带它就跟原版不是同一条录音。
 */
const LOCALIZED_TOKEN =
  /(?:中文|国语|粵語|粤语|日文|日语|英文|英语|韩文|韩语|泰文|越南语)版|\b(?:chinese|japanese|english|korean|mandarin|cantonese)\s+ver\.?/i

// 这些描述词只能提供版本隔离，不能当作歌手身份；也覆盖「晴天-女声版」无空格写法。
const LABELED_RECORDING_VERSIONS = [
  ['女声版', 'female-vocal'],
  ['钢琴版', 'piano'],
  ['抖音版', 'douyin'],
] as const

const VERSION_TOKEN_SOURCE =
  '现场版?|演唱会版?|\\blive\\b\\s*(?:版|version)?|翻唱版?|\\bcover\\b|伴奏版?|纯音乐|无人声|消音版?|\\binstrumental\\b|\\boff\\s?vocal\\b|\\bkaraoke\\b|\\bremix\\b|混音版?|\\bdj\\b\\s*版?|不插电|\\bunplugged\\b|\\bacoustic\\b|学生版|改词版?|改编版|校园版|(?:中文|国语|粵語|粤语|日文|日语|英文|英语|韩文|韩语|泰文|越南语)版|\\b(?:chinese|japanese|english|korean|mandarin|cantonese)\\s+ver\\.?' +
  `|${LABELED_RECORDING_VERSIONS.map(([token]) => token).join('|')}`

const NOISE_TOKEN_SOURCE =
  '网易云音乐|网易云|QQ音乐|酷狗音乐|酷我音乐|哔哩哔哩|B站|bilibili|首发|原创|官方MV|官方|完整版|歌词版|高音质|无损音质|高品质|\\bHQ\\b|\\bHIFI\\b|\\bHi-?Res\\b|高清|超清|\\b4K\\b|\\b8K\\b|\\b60FPS\\b|60帧|修复|收藏级|动态歌词|滚动歌词|CC字幕|字幕|竖屏|横屏|可视化|推荐|热门|新歌|经典|怀旧|治愈|车载|驾驶|跑步|运动|学习|工作|好听|循环播放|单曲循环|神曲|片段|节选|精华|完整|全长|后台播放|可后台|华语流行|音乐合集|合集|歌单|精选|串烧|盘点|原唱|\\bMV\\b'

function stripBrackets(text: string): string {
  return text
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/（[^）]*）/g, ' ')
    .replace(/〈[^〉]*〉/g, ' ')
    .replace(/〔[^〕]*〕/g, ' ')
}

/**
 * 拉丁单词字符（含重音字母）。
 *
 * 用来区分「单词内部的连字符」与「分隔符」：`i-dle` / `AC-DC` / `J-POP` / `A-Lin`
 * 两侧都是拉丁词，不能拆；`晴天-歌手` 这种中文旧样式两侧不是拉丁词，仍按分隔处理。
 */
function isLatinWordChar(ch: string | undefined): boolean {
  return ch != null && /[A-Za-z0-9\u00c0-\u024f]/.test(ch)
}

/**
 * 归一化标题里的连字符：两侧都是拉丁词就保留（`i-dle`），否则当空格（`晴天-歌手`）。
 *
 * 不能用 `\s*[-—–]+\s*` 一律替空格 —— 那会把艺人名/歌名内部的连字符洗掉。
 */
function normalizeInnerHyphens(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string
    if (!/[-—–]/.test(ch)) {
      out += ch
      continue
    }
    let end = i
    while (end + 1 < text.length && /[-—–]/.test(text[end + 1] as string)) end += 1
    const prev = out.trimEnd().slice(-1)
    const next = text.slice(end + 1).trimStart().slice(0, 1)
    out += isLatinWordChar(prev) && isLatinWordChar(next) ? text.slice(i, end + 1) : ' '
    i = end
  }
  return out
}

/** 单次向前扫描连续的段尾标记，避免「官方MV / 官方 + MV」重复组合导致指数回溯。 */
function stripTrailingTitleMarkers(text: string): string {
  const marker = new RegExp(`(?:${VERSION_TOKEN_SOURCE}|${NOISE_TOKEN_SOURCE})`, 'gi')
  let suffixStart = -1
  let previousEnd = 0
  let match: RegExpExecArray | null
  while ((match = marker.exec(text)) != null) {
    if (suffixStart < 0 || /\S/.test(text.slice(previousEnd, match.index))) {
      suffixStart = match.index
    }
    previousEnd = marker.lastIndex
  }
  return suffixStart >= 0 && !/\S/.test(text.slice(previousEnd))
    ? text.slice(0, suffixStart)
    : text
}

function cleanTitleText(text: string): string {
  const withoutTags = decodeHtmlEntities(text).replace(/<[^>]*>/g, ' ')
  const leadingNoise = new RegExp(`^(?:(?:${NOISE_TOKEN_SOURCE})\\s+)+`, 'gi')
  const numbered = stripBrackets(withoutTags)
    // 编号只在明确的分隔（标点 / P / 第N首 / 两位以上编号）后才剥，
    // 否则「7 Rings」「7 Years」会被清成「Rings」「Years」
    .replace(
      /^\s*(?:(?:[pP]\s*\d{1,3}|第\s*\d{1,3}\s*[集首话期]?)\s*[.、,，:：)）\]\-—–]?\s*|\d{1,3}\s*[.、,，:：)）\]\-—–]\s*|\d{2,3}\s+)/,
      '',
    )
  // 版本词只在段尾或括号内剥除；Live Forever / Cover Me 等真歌名仍保留。
  const normalized = stripTrailingTitleMarkers(numbered)
    .replace(leadingNoise, ' ')
    .replace(/[・·•]/g, ' ')
    .replace(/[｜|/\\]+/g, ' ')
  // 连字符只在「不是单词内部」时当空格（保留 i-dle / AC-DC / J-POP）
  return normalizeInnerHyphens(normalized).replace(/\s+/g, ' ').trim()
}

/** 保留重复出现的曲目：合集里同一首歌出现两次时不能丢 occurrence */
export function quotedTitles(raw: string): string[] {
  const text = decodeHtmlEntities(raw).replace(/<[^>]*>/g, ' ')
  const titles: string[] = []
  const pattern = /《([^》]*)》/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) != null) {
    const title = cleanTitleText(match[1] ?? '')
    if (title !== '') titles.push(title)
  }
  return titles
}

function splitTitleSegments(raw: string): string[] {
  const text = decodeHtmlEntities(raw).replace(/<[^>]*>/g, ' ')
  const segments: string[] = []
  let current = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string
    if (/[｜|/\\]/.test(ch)) {
      segments.push(current)
      current = ''
      continue
    }
    if (!/[-—–]/.test(ch)) {
      current += ch
      continue
    }
    let end = i
    while (end + 1 < text.length && /[-—–]/.test(text[end + 1] as string)) end += 1
    const before = text.slice(0, i)
    const after = text.slice(end + 1)
    const spaced = /\s$/.test(before) || /^\s/.test(after)
    const prev = before.trimEnd().slice(-1)
    const next = after.trimStart().slice(0, 1)
    /*
      只把「明确分隔」当分隔符：两侧有空白的 ` - `，或至少一侧不是拉丁词（中文/韩文/日文边界）。
      拉丁词内部的 `i-dle`/`AC-DC`/`J-POP` 必须保留 —— 拆了就把艺人名/歌名拆碎。
    */
    if (spaced || !isLatinWordChar(prev) || !isLatinWordChar(next)) {
      segments.push(current)
      current = ''
    } else {
      current += text.slice(i, end + 1)
    }
    i = end
  }
  segments.push(current)
  return segments.map((part) => part.trim()).filter((part) => part !== '')
}

function looksLikeGenericPartTitle(text: string): boolean {
  return /^(p|第)?\s*\d+\s*(p|集|首|话|期)?$/i.test(text.trim())
}

function artistTokens(value: string): string[] {
  return value
    // feat/ft 必须整词：否则 Taylor Swift / Daft Punk / After 会被拆成 1–2 个字符的假 token
    .split(/[,，、/&＆]|\b(?:feat|ft)\.?(?![a-z])/i)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

/**
 * 保留 Unicode 文字（中文/韩文/日文/重音拉丁）的归一化。
 *
 * 旧实现只留 `一-龥a-z0-9`，于是 `i-dle (아이들)` 被洗成 `idle`、`퀸카` 直接消失，
 * 韩国/日本歌曲的标题证据全丢。
 */
const WORD_CHAR_CLASS =
  'a-z0-9\\u00c0-\\u024f\\u0370-\\u03ff\\u0400-\\u04ff\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\uf900-\\ufaff'

function normalizeArtist(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(new RegExp(`[^${WORD_CHAR_CLASS}]`, 'g'), '')
}

function uniqueText(values: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const text = value.trim()
    if (text === '') continue
    const key = text.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(text)
  }
  return out
}

const ROLE_SUFFIX_PATTERN =
  /^(?:歌手|演唱(?:者)?|翻唱|原唱|作者|up\s*主|制作人|作曲|作词|演奏|cover(?:ed)?\s*by|by)$/i

/** 画质/格式标签：这类括号内容不是歌手，不能当硬 artist hint */
const FORMAT_TAG_PATTERN =
  /^(?:\d{3,4}[pi]|\d+k|\d+k修复|[248]k修复|hd|hq|hdr|pv|mv|mad|amv|audio|lyrics?|lyricvideo|sub(?:title)?s?|cc|fullhd|官方|完整版|高音质|无损(?:音质)?|超清|高清|修复|动态歌词|滚动歌词|字幕|可视化|竖屏|横屏)$/i

function bracketContents(raw: string): string[] {
  const contents: string[] = []
  const pattern = /[【\[（(〈「『]([^】\]）)〉」』]*)[】\]）)〉」』]/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(raw)) != null) {
    const inside = (match[1] ?? '').trim()
    if (inside !== '') contents.push(inside)
  }
  return contents
}

function isFormatTag(inside: string): boolean {
  return FORMAT_TAG_PATTERN.test(inside.replace(/\s+/g, ''))
}

/** 原始 B 站标题 → 歌名/歌手提示/版本。先抽版本再清洗，避免版本信息被洗掉。 */
export function parseBilibiliTitle(raw: string): ParsedBilibiliTitle {
  const decoded = decodeHtmlEntities(raw).replace(/<[^>]*>/g, ' ').trim()
  const versions = detectVersionKinds(decoded)
  const quoted = quotedTitles(decoded)
  const segments = splitTitleSegments(decoded)
  const roleSuffixes = segments
    .map((segment) => cleanTitleText(segment))
    .filter((segment) => ROLE_SUFFIX_PATTERN.test(segment))
  const cleaned = segments
    .map((segment) => cleanTitleText(segment))
    .filter(
      (segment) =>
        segment !== '' &&
        !ROLE_SUFFIX_PATTERN.test(segment) &&
        normalizeArtist(segment).length >= 2 &&
        !looksLikeGenericPartTitle(segment),
    )

  // 括号内容：`【起风了】` 这种歌名只能从这里拿到；格式标签（1080P/PV/Audio/Lyrics）不是标题
  const bracketTitles = uniqueText(
    bracketContents(decoded)
      .filter((inside) => !isFormatTag(inside))
      .filter((inside) => detectVersionKinds(inside).length === 0)
      .map((inside) => cleanTitleText(inside))
      .filter(
        (inside) =>
          inside !== '' &&
          !ROLE_SUFFIX_PATTERN.test(inside) &&
          normalizeArtist(inside).length >= 2,
      ),
  )

  const artistHints: string[] = []
  const softHints: string[] = []
  /*
    明确分隔（` - ` / 中文边界连字符）拆成两段时，两端互为「题目 / 艺人」候选，
    但顺序不明确（`歌名 - 歌手` 与 `歌手 - 歌名` 都存在）。所以两端都进 artistHints：
    候选艺人必须命中其中一端才能接受，不能只凭标题+相近时长强贴到另一个艺人。
    只对连字符分隔生效：`|` / `/` 并列多个歌名时不当作艺人证据。
  */
  const pairSides =
    /[-—–]/.test(decoded) &&
    !/[｜|/\\]/.test(decoded) &&
    cleaned.length === 2 &&
    cleaned.every(
      (side) =>
        side.length <= 24 &&
        detectVersionKinds(side).length === 0 &&
        normalizeArtist(side).length >= 2,
    )
      ? cleaned
      : []
  for (const side of pairSides) {
    if (!artistHints.includes(side)) artistHints.push(side)
  }
  // 【歌手】歌名 / （歌手）歌名：只有右侧不是角色词时才当硬提示。
  // 【起风了】歌手 右侧是角色词，括号里才是歌名，不能反过来拒掉正确候选。
  const bracketPrefix = /^[【\[（(]\s*([^】\]）)]{1,30})\s*[】\]）)]\s*(.+)$/.exec(decoded)
  if (bracketPrefix != null) {
    const inside = (bracketPrefix[1] ?? '').trim()
    const rest = (bracketPrefix[2] ?? '').trim()
    const restIsRole = ROLE_SUFFIX_PATTERN.test(cleanTitleText(rest))
    const insideIsNoise =
      inside === '' ||
      isFormatTag(inside) ||
      detectVersionKinds(inside).length > 0 ||
      cleanTitleText(inside) === ''
    if (!insideIsNoise && rest !== '' && !restIsRole) artistHints.push(inside)
  }
  // 歌手《歌名》
  const beforeQuote = /^([^《》]{1,30})\s*《/.exec(decoded)
  if (beforeQuote != null) {
    const candidate = cleanTitleText(beforeQuote[1] ?? '')
    if (candidate !== '') artistHints.push(candidate)
  }
  // 《歌名》 - 歌手
  const afterQuoted = /》\s*[-—–]\s*(.+)$/.exec(decoded)
  if (afterQuoted != null) {
    const candidate = cleanTitleText(afterQuoted[1] ?? '')
    if (candidate !== '') artistHints.push(candidate)
  }
  // X 原唱：捕获边界不牢，只当软提示（加分），不能拿它硬拒正确候选
  const originalSinger = /([一-龥A-Za-z0-9·.]{2,20})\s*原唱/.exec(decoded)
  if (originalSinger != null) {
    const candidate = cleanTitleText(originalSinger[1] ?? '')
    if (candidate !== '') softHints.push(candidate)
  }

  const quotedCleaned = quoted.filter((title) => title !== '')
  const titlePool = cleaned.length > 0 ? cleaned : bracketTitles
  const primary =
    quotedCleaned.length > 0
      ? (quotedCleaned[0] as string)
      : (titlePool.slice().sort((a, b) => a.length - b.length)[0] ??
        cleanTitleText(decoded))

  const alternateTitles = uniqueText([
    ...cleaned.filter((item) => item !== primary),
    ...bracketTitles.filter((item) => item !== primary),
    ...quotedCleaned.filter((item) => item !== primary),
  ]).filter((item) => normalizeArtist(item) !== normalizeArtist(primary))

  const artistCandidates = uniqueText([
    ...softHints,
    ...roleSuffixes,
    ...bracketTitles,
    ...cleaned.filter(
      (item) =>
        item !== primary &&
        item.length <= 20 &&
        normalizeArtist(item) !== '' &&
        item !== primary,
    ),
  ])

  const searchTitles = uniqueText([
    primary,
    ...quotedCleaned,
    ...cleaned.slice().sort((a, b) => a.length - b.length),
    // 括号里的英文/原文别名（`퀸카 (Queencard)` 的 Queencard）也参与标题证据：
    // 它是**软**证据（同时进 alternateTitles），不是艺人硬 hint。
    ...bracketTitles,
  ]).filter((item) => normalizeArtist(item).length >= 2)
  return {
    title: primary,
    alternateTitles,
    artistHints: uniqueText(artistHints),
    artistCandidates,
    versions,
    searchTitles,
  }
}

/** 比较用标题：去括号、去版本词、去标点与空格（保留 Unicode 文字） */
export function normalizeLyricTitle(value: string): string {
  return cleanTitleText(value)
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(new RegExp(`[^${WORD_CHAR_CLASS}]`, 'g'), '')
}

type TitleStrength = 'exact' | 'strong' | 'weak'

/** 章节/编排说明不是歌曲别名；真正名为 Intro 的歌仍由主标题相等路径匹配。 */
const NON_ALIAS_TAG = /^(intro|outro|interlude|opening|ending|前奏|尾奏|间奏|序曲)$/i

function titleStrength(targetTitle: string, candidateTitle: string, candidateArtist: string): TitleStrength {
  const target = normalizeLyricTitle(targetTitle)
  const candidate = normalizeLyricTitle(candidateTitle)
  if (target === '' || candidate === '') return 'weak'
  if (target === candidate) return 'exact'
  /*
    候选括号里的别名也是标题证据：腾讯把《You're Pitiful》命名为
    `짠해 (You're pitiful)`。只认**完全相等**的别名，不做包含/模糊匹配，
    也不会因此放宽 artist/version/时长/并列判定。
  */
  if (
    target.length >= 2 &&
    bracketContents(candidateTitle)
      .filter((inside) =>
        !isFormatTag(inside) &&
        !NON_ALIAS_TAG.test(normalizeLyricTitle(inside)) &&
        !ROLE_SUFFIX_PATTERN.test(inside) &&
        detectVersionKinds(`(${inside})`).length === 0 &&
        artistMatch([inside], candidateArtist) !== 'match',
      )
      .map(normalizeLyricTitle)
      .some((alias) => alias !== '' && alias === target)
  ) {
    return 'exact'
  }
  if (Math.min(target.length, candidate.length) < 2) return 'weak'
  const shorter = target.length <= candidate.length ? target : candidate
  const longer = target.length <= candidate.length ? candidate : target
  if (shorter.length >= 4 && longer.includes(shorter) && shorter.length / longer.length >= 0.6) {
    return 'strong'
  }
  return 'weak'
}

type ArtistMatch = 'match' | 'miss' | 'unknown'

function artistMatch(hints: string[], candidateArtist: string): ArtistMatch {
  const targets = hints.map(normalizeArtist).filter((item) => item !== '')
  if (targets.length === 0) return 'unknown'
  const artists = artistTokens(candidateArtist)
    .map(normalizeArtist)
    .filter((item) => item !== '')
  if (artists.length === 0) return 'unknown'
  for (const target of targets) {
    for (const artist of artists) {
      if (target === artist || target.includes(artist) || artist.includes(target)) return 'match'
    }
  }
  return 'miss'
}

function sameVersions(a: LyricVersionKind[], b: LyricVersionKind[]): boolean {
  if (a.length !== b.length) return false
  const set = new Set(a)
  return b.every((item) => set.has(item))
}

/** 组内择优：时长最接近目标的胜出；任一方时长未知时保持先到者（不拿缺字段当证据） */
function closerToTarget(
  target: LyricMatchTarget,
  next: LyricCandidate,
  kept: LyricCandidate,
): boolean {
  if (target.durationMs <= 0 || next.durationMs <= 0 || kept.durationMs <= 0) return false
  return (
    Math.abs(next.durationMs - target.durationMs) < Math.abs(kept.durationMs - target.durationMs)
  )
}

/**
 * 两条候选是不是「同一首录音的不同发行条目」。
 * 判据全是严格相等：归一后的标题、归一后的艺人、版本集合。时长只用来排除
 * 「同名同歌手但明显不同的录音」（超过与打分相同的容差就不合并）。
 */
function sameRelease(a: LyricCandidate, b: LyricCandidate): boolean {
  /*
    原始标题（含括号里的版本描述）必须严格相等：不能只用 6 类 detectVersionKinds 代替，
    `学生版` / `Japanese ver.` / `0.8x` 等未必进枚举，被去重吃掉就会贴错词。
  */
  if (rawTitleKey(a.title) !== rawTitleKey(b.title)) return false
  const artist = normalizeArtist(a.artist)
  if (artist === '' || artist !== normalizeArtist(b.artist)) return false
  // 时长未知不参与判定（不能因为缺字段就把两条当成不同录音）
  if (a.durationMs <= 0 || b.durationMs <= 0) return true
  const tolerance = Math.max(15_000, Math.round(Math.max(a.durationMs, b.durationMs) * 0.06))
  return Math.abs(a.durationMs - b.durationMs) <= tolerance
}

/** 原始标题键：只去标签/空白，**保留括号版本描述**（`大海` ≠ `大海 (Live)`） */
function rawTitleKey(title: string): string {
  return decodeHtmlEntities(title)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, '')
    .toLowerCase()
}

interface Scored {
  candidate: LyricCandidate
  score: number
  title: string
  strength: TitleStrength
}

function candidateVersions(candidate: LyricCandidate): LyricVersionKind[] {
  return detectVersionKinds(candidate.title)
}

function scoreCandidate(
  target: LyricMatchTarget,
  candidate: LyricCandidate,
): Scored | { reject: string } {
  const targetVersions = target.versions.slice().sort()
  if (!sameVersions(targetVersions, candidateVersions(candidate).sort())) {
    return { reject: '版本不一致' }
  }

  let best: { score: number; title: string; strength: TitleStrength } | null = null
  for (const title of target.titles) {
    const strength = titleStrength(title, candidate.title, candidate.artist)
    if (strength === 'weak') continue
    let score = strength === 'exact' ? 50 : 35
    const hint = artistMatch(target.artistHints, candidate.artist)
    if (hint === 'miss') return { reject: '歌手提示冲突' }
    if (hint === 'match') score += 25
    else if (target.artistHints.length === 0) {
      if (artistMatch(target.artistCandidates, candidate.artist) === 'match') score += 10
    }
    if (target.durationMs > 0 && candidate.durationMs > 0) {
      const delta = Math.abs(target.durationMs - candidate.durationMs)
      const tolerance = Math.max(15_000, Math.round(target.durationMs * 0.06))
      if (delta > tolerance) return { reject: '时长不匹配' }
      score += delta <= 5_000 ? 20 : delta <= 12_000 ? 12 : 4
    }
    if (best == null || score > best.score) best = { score, title, strength }
  }
  if (best == null) return { reject: '标题不匹配' }
  return { candidate, score: best.score, title: best.title, strength: best.strength }
}

/**
 * 参考候选：只用于「标题完整且版本描述一致，但没提供歌手证据、同歌多演唱者」的并列。
 *
 * 这是可用度的分层，不是降低精确门槛：
 * - 目标带歌手硬提示时一律返回 null（冲突早在 `scoreCandidate` 里拒绝了）
 * - 只接受 `exact` 标题，不接受包含/模糊匹配
 * - 版本集合已由 `scoreCandidate` 硬性校齐
 * 调用方必须标注「演唱版本未确认」；可保留来源时间戳作为估算时间轴，不缓存。
 */
export function chooseReferenceCandidate(
  target: LyricMatchTarget,
  candidates: LyricCandidate[],
): LyricCandidate | null {
  if (target.artistHints.length > 0) return null
  let best: { candidate: LyricCandidate; score: number } | null = null
  for (const candidate of candidates) {
    const result = scoreCandidate(target, candidate)
    if ('reject' in result) continue
    if (result.strength !== 'exact') continue
    if (best == null || result.score > best.score) best = { candidate, score: result.score }
  }
  return best?.candidate ?? null
}

/**
 * 选出唯一候选。任何不确定（并列、缺标题证据）都返回 null：
 * 播放器侧只展示空歌词，不会生成「貌似精确」的错词。
 */
export function chooseLyricCandidate(
  target: LyricMatchTarget,
  candidates: LyricCandidate[],
): LyricMatchDecision {
  // 同一身份去重：合并取词来源，保留最高分
  const merged = new Map<string, LyricCandidate>()
  for (const candidate of candidates) {
    const key = candidateKey(candidate)
    if (key === '') continue
    const existing = merged.get(key)
    if (existing == null) {
      merged.set(key, { ...candidate, options: [...candidate.options] })
      continue
    }
    mergeOptions(existing, candidate)
  }

  const scored: Scored[] = []
  for (const candidate of merged.values()) {
    const result = scoreCandidate(target, candidate)
    if ('reject' in result) continue
    if (result.score < 50) continue
    scored.push(result)
  }
  scored.sort((a, b) => b.score - a.score)
  if (scored.length === 0) {
    return { candidate: null, ambiguous: false, reason: '无强匹配候选', matchedTitle: '', score: 0 }
  }
  /*
    同 artist + 同 title + 同版本 = 同一首录音的多个发行条目（专辑/单曲/精选重发）。
    它们在列表里并排时会被「接近并列」误拒，让本来可靠的歌永久无词 —— 这不是歧义。
    组内保留**时长最接近目标**的一条（分数只按 5s/12s 分档，不够细）；
    不同 artist/版本仍照旧并列拒绝。
  */
  const deduped: Scored[] = []
  for (const item of scored) {
    const keptIndex = deduped.findIndex((kept) => sameRelease(kept.candidate, item.candidate))
    if (keptIndex < 0) {
      deduped.push(item)
      continue
    }
    const kept = deduped[keptIndex] as Scored
    // 同一首录音的其它发行条目/其它 provider 只作为备用取词来源保留
    mergeOptions(kept.candidate, item.candidate)
    if (closerToTarget(target, item.candidate, kept.candidate)) {
      // 替换保留项时把已有的备用来源带过去，否则会丢掉刚合并的那条
      mergeOptions(item.candidate, kept.candidate)
      deduped[keptIndex] = item
    }
  }
  const best = deduped[0] as Scored
  const second = deduped[1]
  if (second != null && best.score - second.score <= 8) {
    return {
      candidate: null,
      ambiguous: true,
      reason: '候选接近并列',
      matchedTitle: best.title,
      score: best.score,
    }
  }
  return {
    candidate: best.candidate,
    ambiguous: false,
    reason: '强匹配',
    matchedTitle: best.title,
    score: best.score,
  }
}
