// 全局热键「上一首」的行为锚点。
//
// 背景（真实回归）：「上一首」在播放超过 3s 时只把进度拉回 0、不切歌 —— 这是移植时
// 自行发明的分支。Dart 原版 lib/playback/playback_commands.dart 的 playPreviousTrack
// 没有这种判断，始终切队列前一首（首项回绕末项）。所以「听了一会儿按上一首」变成了
// 「重播当前这首」，队列里明明有上一首，用户按了却感觉热键没反应。
//
// 锁定方式：本测试不复制算法，而是用 TypeScript 自己的解析器从
// src/contexts/PlayerContext.tsx 里精确取出 `const prev = useCallback(...)` 的那段回调，
// 放进受控 vm 上下文（stateRef / stepTo / getAudio 全是桩）执行真实生产代码。
// 源码是本地受信任文件，不接外部输入。

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import type * as TS from 'typescript'
import { resolvePrevious, type PlayMode } from '../src/state/playbackQueue'

// 测试先被 esbuild 打成 tests/dist/*.cjs，import.meta.url 不可用，按包根（npm test 的 cwd）定位
const PACKAGE_ROOT = process.cwd()
const CONTEXT_FILE = path.resolve(PACKAGE_ROOT, 'src/contexts/PlayerContext.tsx')

// 用 typescript 自己的解析器定位回调（不静态 import，避免被打进 8MB 的测试 bundle）
const ts = createRequire(path.resolve(PACKAGE_ROOT, 'package.json'))(
  'typescript',
) as typeof import('typescript')

/** 取出 `const prev = useCallback(...)` 的第一个实参（真实生产回调）并转成纯 JS 源码 */
function readPrevCallbackSource(): string {
  const source = readFileSync(CONTEXT_FILE, 'utf8')
  const sf = ts.createSourceFile(CONTEXT_FILE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)

  const callback = findPrevCallback(sf)
  if (callback == null) assert.fail('PlayerContext.tsx 里必须存在 `const prev = useCallback(...)`')

  // 连带 TS 语法一起擦掉，未来回调里出现类型标注也不至于让本测试报语法错
  return ts.transpileModule(`;(${callback.getText(sf)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
}

/** 只看这个节点本身是不是 `const prev = useCallback(fn)` 声明，是则返回 fn */
function matchPrevDeclaration(node: TS.Node): TS.ArrowFunction | TS.FunctionExpression | null {
  if (!ts.isVariableDeclaration(node)) return null
  if (!ts.isIdentifier(node.name) || node.name.text !== 'prev') return null
  const init = node.initializer
  if (init == null || !ts.isCallExpression(init)) return null
  if (!ts.isIdentifier(init.expression) || init.expression.text !== 'useCallback') return null

  const arg = init.arguments[0]
  if (arg == null) assert.fail('`const prev = useCallback(...)` 缺少第一个实参')
  if (!ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg)) {
    assert.fail('`prev` 必须是 useCallback 里的函数字面量（测试要取它的真实实现）')
  }
  return arg
}

function childrenOf(node: TS.Node): TS.Node[] {
  const out: TS.Node[] = []
  ts.forEachChild(node, (child) => {
    out.push(child)
  })
  return out
}

function findPrevCallback(node: TS.Node): TS.ArrowFunction | TS.FunctionExpression | null {
  const self = matchPrevDeclaration(node)
  if (self != null) return self
  for (const child of childrenOf(node)) {
    const found = findPrevCallback(child)
    if (found != null) return found
  }
  return null
}

const PREV_SOURCE = readPrevCallbackSource()

interface RunResult {
  /** stepTo 收到的下标（空数组 = 根本没切歌） */
  steppedTo: number[]
  /** stepTo 收到的 options（用于验证 shuffle 回溯传 recordHistory: false） */
  stepOptions: Array<{ recordHistory?: boolean } | undefined>
  /** 执行后随机历史栈的状态 */
  shuffleHistory: number[]
  /** 对 audio.currentTime 的写入（旧实现靠把进度置 0 冒充切歌） */
  progressWrites: number[]
}

/** 在受控 vm 上下文里执行真实的 prev 回调；桩只提供回调会读到的外部依赖 */
function runPrev(options: {
  queue: string[]
  currentIndex: number
  currentTime: number
  paused?: boolean
  playMode?: PlayMode | 0
  shuffleHistory?: number[]
}): RunResult {
  const steppedTo: number[] = []
  const stepOptions: Array<{ recordHistory?: boolean } | undefined> = []
  const progressWrites: number[] = []
  let position = options.currentTime

  const audio = {
    get currentTime(): number {
      return position
    },
    set currentTime(value: number) {
      progressWrites.push(value)
      position = value
    },
    paused: options.paused ?? false,
    duration: 240,
    volume: 1,
  }
  const stateRef = {
    current: {
      queue: options.queue.map((id) => ({ id })),
      currentIndex: options.currentIndex,
      playMode: options.playMode ?? 0,
      volume: 1,
    },
  }
  const shuffleHistoryRef = {
    current: [...(options.shuffleHistory ?? [])],
  }

  const context = {
    stateRef,
    shuffleHistoryRef,
    resolvePrevious,
    stepTo: (index: number, opts?: { recordHistory?: boolean }) => {
      steppedTo.push(index)
      stepOptions.push(opts == null ? undefined : { recordHistory: opts.recordHistory })
    },
    // 旧实现（播放超 3s 先回开头）依赖它：给一个语义真实的桩，让红测试失败在断言上，
    // 而不是失败在 ReferenceError 上
    getAudio: () => audio,
  }

  const prev = vm.runInNewContext(PREV_SOURCE, context) as () => void
  assert.equal(typeof prev, 'function', '必须能从源码中取到 prev 回调')
  prev()
  return {
    steppedTo,
    stepOptions,
    shuffleHistory: shuffleHistoryRef.current,
    progressWrites,
  }
}

const QUEUE = ['a', 'b', 'c', 'd']

// 0/2/3 是旧实现的「回开头」分支不该触发的边界，3.001/30/600 是它曾经触发的位置
for (const currentTime of [0, 2, 3, 3.001, 30, 600]) {
  test(`currentTime=${currentTime}s：队列中间项都切到前一首`, () => {
    const { steppedTo, progressWrites } = runPrev({ queue: QUEUE, currentIndex: 2, currentTime })
    assert.deepEqual(steppedTo, [1], `currentTime=${currentTime}s 时必须切到队列前一首`)
    assert.deepEqual(progressWrites, [], '「上一首」不得靠把 currentTime 置 0 冒充切歌')
  })
}

test('队列任意位置都退一格，首项回绕末项（与 Dart playPreviousTrack 一致）', () => {
  const cases = [
    { index: 0, expected: 3 },
    { index: 1, expected: 0 },
    { index: 2, expected: 1 },
    { index: 3, expected: 2 },
  ]
  for (const item of cases) {
    const { steppedTo } = runPrev({ queue: QUEUE, currentIndex: item.index, currentTime: 42 })
    assert.deepEqual(steppedTo, [item.expected], `index=${item.index} 应切到 ${item.expected}`)
  }
})

test('空队列不做任何事（不切歌、不动进度）', () => {
  const { steppedTo, progressWrites } = runPrev({ queue: [], currentIndex: -1, currentTime: 42 })
  assert.deepEqual(steppedTo, [])
  assert.deepEqual(progressWrites, [])
})

test('队列只有一首：仍请求重播这一首（stepTo(0) → playSong）', () => {
  for (const currentTime of [0, 30]) {
    const { steppedTo, progressWrites } = runPrev({ queue: ['only'], currentIndex: 0, currentTime })
    assert.deepEqual(steppedTo, [0], `currentTime=${currentTime}s 时也必须请求重播`)
    assert.deepEqual(progressWrites, [], '不得只把进度拉回 0')
  }
})

test('暂停态按上一首同样切歌（不能只把进度拉回 0）', () => {
  const { steppedTo, progressWrites } = runPrev({
    queue: QUEUE,
    currentIndex: 3,
    currentTime: 100,
    paused: true,
  })
  assert.deepEqual(steppedTo, [2])
  assert.deepEqual(progressWrites, [])
})

test('随机模式按上一首从历史栈回溯真正播过的曲目，且不反向压栈', () => {
  const step1 = runPrev({
    queue: QUEUE,
    currentIndex: 2,
    currentTime: 55,
    playMode: 'shuffle',
    shuffleHistory: [0, 3, 1],
  })
  assert.deepEqual(step1.steppedTo, [1])
  assert.deepEqual(step1.stepOptions, [{ recordHistory: false }])
  assert.deepEqual(step1.shuffleHistory, [0, 3])
  assert.deepEqual(step1.progressWrites, [])

  // 连续回溯：从 1 再回溯到 3，再回溯到 0
  const step2 = runPrev({
    queue: QUEUE,
    currentIndex: 1,
    currentTime: 10,
    playMode: 'shuffle',
    shuffleHistory: step1.shuffleHistory,
  })
  assert.deepEqual(step2.steppedTo, [3])
  assert.deepEqual(step2.shuffleHistory, [0])

  const step3 = runPrev({
    queue: QUEUE,
    currentIndex: 3,
    currentTime: 10,
    playMode: 'shuffle',
    shuffleHistory: step2.shuffleHistory,
  })
  assert.deepEqual(step3.steppedTo, [0])
  assert.deepEqual(step3.shuffleHistory, [])
})

test('随机模式回溯跳过栈顶失效项（越界 / 等于当前曲）并一并清理', () => {
  const res = runPrev({
    queue: QUEUE,
    currentIndex: 2,
    currentTime: 30,
    playMode: 'shuffle',
    shuffleHistory: [0, 99, 2],
  })
  assert.deepEqual(res.steppedTo, [0])
  assert.deepEqual(res.shuffleHistory, [])
  assert.deepEqual(res.progressWrites, [])
})

test('随机模式历史栈为空时退回随机另一首（永不等于当前曲，不改进度）', () => {
  const res = runPrev({
    queue: QUEUE,
    currentIndex: 1,
    currentTime: 40,
    playMode: 'shuffle',
    shuffleHistory: [],
  })
  assert.equal(res.steppedTo.length, 1)
  assert.notEqual(res.steppedTo[0], 1)
  assert.ok(res.steppedTo[0] >= 0 && res.steppedTo[0] < QUEUE.length)
  assert.deepEqual(res.stepOptions, [{ recordHistory: false }])
  assert.deepEqual(res.progressWrites, [])
})
