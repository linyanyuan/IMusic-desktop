/**
 * 「这段文本算不算歌词」的唯一判定。
 *
 * 三个来源都会回空串 / `NULL` / 「纯音乐」/ 只有 `[ti:]` 元信息标签的假歌词，
 * 还有「作词/作曲署名 + 纯音乐」这种只有署名没有正文的假歌词。
 * 判定分散就会把占位文本当精确歌词写进缓存并跳过备源。
 */

/** 明确表示「这首歌没有歌词」的占位词，出现在正文行首才算 */
const PLACEHOLDER_PREFIX = /^(纯音乐|暂无歌词|无歌词|歌词获取失败|该歌曲没有歌词|此歌曲为没有填词的纯音乐)/

/** 只有这些标签、没有任何正文行的 LRC 视为空歌词（`[ti:歌名]` 不算歌词） */
const METADATA_LINE = /^\[[a-zA-Z#]+:[^\]]*\]$/

/** 时间戳标签（`[00:01.00]`）—— 判占位前先去掉，否则 `[00:00.00]纯音乐` 会被当成正文 */
const TIMESTAMP_TAG = /\[[^\]]*\]/g

/**
 * 署名行：`作词 : X` / `作曲：X` / `Composer: X`。
 * 它们不是歌词正文，只有署名 + 纯音乐就等于「这首歌没词」，不能算成功。
 */
const CREDIT_LINE =
  /^(作词|作曲|编曲|填词|词曲|词|曲|演唱者?|OP|SP|制作人|监制|混音|录音|母带|出品|发行|和声|吉他|贝斯|鼓|弦乐|录音室|作词人|作曲人|composer|lyricist|arranger|producer|mixing|mastering|guitar|bass|drums|vocals?)\s*[:：]/i

/** 是否为署名行（先去掉行首时间戳） */
function isCreditLine(body: string): boolean {
  return CREDIT_LINE.test(body.replace(TIMESTAMP_TAG, '').trim())
}

/** 去时间戳/元信息标签后的纯文本歌词（无时间轴时的展示用，不伪造对齐） */
export function plainLyricText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !METADATA_LINE.test(line))
    .map((line) => line.replace(TIMESTAMP_TAG, '').trim())
    .filter((line) => line !== '' && !isCreditLine(line))
    .join('\n')
}

export function isUsableLyric(raw: string): boolean {
  const text = raw.trim()
  if (text === '') return false
  if (/^(NULL|null|undefined)$/i.test(text)) return false

  const bodies: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '' || METADATA_LINE.test(trimmed)) continue
    const body = trimmed.replace(TIMESTAMP_TAG, '').trim()
    // 署名行不参与「有没有正文」的判定；但它不影响原文（true 时调用方仍拿原文）
    if (body === '' || isCreditLine(body)) continue
    bodies.push(body)
  }
  if (bodies.length === 0) return false
  // 全部正文都是占位词 → 没有歌词；只要有一行真实正文仍算可用
  return bodies.some((body) => !PLACEHOLDER_PREFIX.test(body))
}
