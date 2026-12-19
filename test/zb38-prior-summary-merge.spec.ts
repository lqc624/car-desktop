/**
 * zb38：前序摘要合并的桌面接线（K-5——《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.13；
 * 2026-12-19 用户裁决 N3 立项，同日用户令「1、2、3按序执行」第 2 项开工，不发版）。
 *
 * 目标：任一时刻上下文里至多一份摘要；新摘要由「当时活着的前序摘要 + 本次折叠区间」生成并取代它们。
 *  - 内核加法（1.30 候选，S95）：applyCompaction 选项 mergePriorSummaries、compact 载荷尾键 supersedes、
 *    liveSummaries 出面（seam 53 → 54）；
 *  - 桌面接线：能力探测收进包装函数（回合内 / 常规两个包装），六个压缩调用点全部开启合并；检查点提示词加
 *    「前序摘要」段与合并规则（模型摘要成功即取代）；确定性退回经内核缺省合并器同样取代（前序原文保留）；
 *    分隔条与 context/compact 叙事注明「合并了 N 份前序摘要」；
 *  - 钉旧内核（探不到 liveSummaries）= 不传新选项、提示词无前序段 → 维持各自顺延（1.29 形态，zb36-11 守卫）。
 *
 * 两态：纯函数 / 静态门 / doctor 两态都跑；宿主级行为用例依赖内核 1.30 加法——钉住态（1.29.0）按探测跳过并
 * 注明原因，覆盖联调态（1.30 候选 dist 覆盖进 node_modules）执行。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionLog } from '@lqc123qwe/car-runtime'
import * as carRuntime from '@lqc123qwe/car-runtime'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import {
  applyInTurnCompaction,
  applyRegularCompaction,
  inTurnDoctorRow,
  kernelLiveSummaries,
  mergePriorOpt,
  mergedCountOf,
  type PriorSummary,
} from '../src/host-core/turnCompact.ts'
import { buildCheckpointPrompt, CHECKPOINT_PRIOR_CHARS, renderCheckpointPrior, type CheckpointOutcome } from '../src/host-core/turnCheckpoint.ts'
import { compactFactOf, compactLineText, mergedSuffix } from '../src/renderer/compact-view.ts'
import { factoryContinuationSettings } from '../src/host-core/continuation-run.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

const HAS_MERGE = kernelLiveSummaries() !== null
const needMerge = (): false | string => (HAS_MERGE ? false : '需内核 ≥ 1.30（liveSummaries 出面——覆盖联调态执行；钉住态 1.29.0 = 前序摘要各自顺延，见 zb36-11）')

// ────────────── 能力探测与包装调用 ──────────────

test('zb38-1 能力探测：liveSummaries 出面 = 可合并（选项开启）；缺席 / 非函数 = 不传选项（旧内核调用形态不变）；真内核两态各如实', () => {
  assert.equal(kernelLiveSummaries({}), null)
  assert.equal(kernelLiveSummaries({ liveSummaries: 'x' }), null, '非函数不当能力')
  assert.equal(typeof kernelLiveSummaries({ liveSummaries: () => [] }), 'function')
  assert.deepEqual(mergePriorOpt({}), {})
  assert.deepEqual(mergePriorOpt({ liveSummaries: 'x' }), {})
  assert.deepEqual(mergePriorOpt({ liveSummaries: () => [] }), { mergePriorSummaries: true })
  assert.deepEqual(mergePriorOpt(), HAS_MERGE ? { mergePriorSummaries: true } : {}, '真内核：与探测一致')
  // 两个包装把选项交给内核；旧内核形态下不出现该键
  const seen: unknown[] = []
  const fake = (extra: Record<string, unknown>) => ({
    pruneToolResults: () => [],
    applyCompaction: (_log: unknown, opts: unknown) => { seen.push(opts); return { payload: { summary: 's', compactedUpTo: 0 } } },
    ...extra,
  })
  const log = new SessionLog('S-zb38')
  applyInTurnCompaction(log, { turnId: 'compaction', inTurn: { turnId: 'T1' } }, fake({}))
  applyRegularCompaction(log, { turnId: 'compaction', protectLastTurns: 4 }, fake({}))
  assert.deepEqual(seen, [
    { turnId: 'compaction', inTurn: { turnId: 'T1' } },
    { turnId: 'compaction', protectLastTurns: 4 },
  ], '旧内核：不传 mergePriorSummaries')
  seen.length = 0
  applyInTurnCompaction(log, { turnId: 'compaction', inTurn: { turnId: 'T1' }, summarize: () => 'x' }, fake({ liveSummaries: () => [] }))
  applyRegularCompaction(log, { turnId: 'compaction', protectLastTurns: 1 }, fake({ liveSummaries: () => [] }))
  assert.deepEqual(seen, [
    { turnId: 'compaction', inTurn: { turnId: 'T1' }, summarize: seen[0]!.summarize, mergePriorSummaries: true },
    { turnId: 'compaction', protectLastTurns: 1, mergePriorSummaries: true },
  ], '新内核：开启合并；摘要缝原样透传')
  assert.equal(applyInTurnCompaction(log, { turnId: 'compaction', inTurn: { turnId: 'T1' } }, { liveSummaries: () => [] }), null, '回合内包装仍以 pruneToolResults 判整批在位性（缺席 = null）')
  // 取代份数：无键 / 空数组 / 非数组 = 0（不注明）
  for (const p of [null, undefined, {}, { supersedes: [] }, { supersedes: 'x' }, { supersedes: null }]) assert.equal(mergedCountOf(p), 0, JSON.stringify(p))
  assert.equal(mergedCountOf({ supersedes: [12, 40] }), 2)
})

// ────────────── 提示词的前序段 ──────────────

test('zb38-2 前序摘要段（输入有界）：无前序 = null；有 = 链序逐份定界；超封顶 = 最旧的整份省略并写明份数；单份超长 = 截顶注明', () => {
  assert.equal(renderCheckpointPrior([]), null)
  const two = renderCheckpointPrior(['摘要甲\n下一行', '摘要乙'])!
  assert.equal(two, '<前序摘要 1/2>\n摘要甲\n下一行\n</前序摘要 1/2>\n\n<前序摘要 2/2>\n摘要乙\n</前序摘要 2/2>', '链序（旧 → 新）、逐份定界')
  const capped = renderCheckpointPrior(['A'.repeat(4000), 'B'.repeat(4000), 'C'.repeat(4000)], 9000)!
  assert.equal(capped.includes('A'.repeat(4000)), false, '最旧的一份整份省略')
  assert.ok(capped.includes('B'.repeat(4000)) && capped.includes('C'.repeat(4000)), '最近的整份保留')
  assert.match(capped, /<前序摘要 2\/3>\nB+\n<\/前序摘要 2\/3>\n\n<前序摘要 3\/3>\nC+\n<\/前序摘要 3\/3>\n…（另有 1 份更早的前序摘要未列入：合计超出 9000 字符）$/, '省略注记在末尾、写明份数；编号仍按原链序')
  assert.equal(capped.length <= 9000 + 120, true, `总量不超封顶加注记（实际 ${capped.length}）`)
  const single = renderCheckpointPrior(['Z'.repeat(5000)], 1000)!
  assert.match(single, /^<前序摘要 1\/1>\nZ+\n…（前序摘要超长，已截断，原长 5000 字符）\n<\/前序摘要 1\/1>$/)
  assert.equal(single.length <= 1000 + 120, true, '单份超长：截到封顶并注明')
  assert.equal(renderCheckpointPrior(['A'.repeat(4000), 'B'.repeat(4000), 'C'.repeat(4000)]).length <= CHECKPOINT_PRIOR_CHARS + 120, true, '缺省封顶')
})

test('zb38-3 提示词的前序段：有前序 = 「取代 + 三条合并规则」+ 前序摘要原文（定界、在执行记录之前）；无前序 = 与两参调用逐字节相同（1.26 形态）', () => {
  const meta = { turnId: 'T7', foldedSteps: 5, foldedEvents: 12 }
  const plain = buildCheckpointPrompt('记录', meta)
  assert.equal(buildCheckpointPrompt('记录', meta, []), plain, '无前序：逐字节不变')
  const p = buildCheckpointPrompt('记录', meta, ['旧摘要：路径 a.ts', '更新：b.ts 已改'])
  assert.ok(p.includes('此前已有 2 份摘要') && p.includes('你这次的摘要将取代它们'), '写明份数与「取代」')
  for (const rule of ['仍然有效的关键事实', '以本次为准', '不逐字照搬']) assert.ok(p.includes(rule), `缺合并规则：${rule}`)
  assert.ok(p.includes('<前序摘要 1/2>\n旧摘要：路径 a.ts\n</前序摘要 1/2>') && p.includes('<前序摘要 2/2>\n更新：b.ts 已改\n</前序摘要 2/2>'), '前序摘要原文逐份定界')
  const priorAt = p.indexOf('<前序摘要 1/2>')
  const execAt = p.indexOf('<执行记录>')
  assert.ok(priorAt > 0 && priorAt < execAt, '前序段在执行记录之前')
  assert.ok(p.startsWith(plain.slice(0, plain.indexOf('<执行记录>'))), '此前的规则与折叠事实不变')
  assert.equal(p.endsWith('<执行记录>\n记录\n</执行记录>'), true, '执行记录仍在末尾')
})

// ────────────── 展示事实 ──────────────

test('zb38-4 展示事实：supersedes → merged；分隔条与检查点叙事注明「合并了 N 份前序摘要」；无键 / 空数组 / 非数组 = 不注明（1.26 文案不变）', () => {
  const legacy = { summary: 's', compactedUpTo: 373, compactedTurns: 7, compactedEvents: 56 }
  assert.deepEqual(compactFactOf(legacy), { turns: 7, events: 56, upTo: 373, summary: 's' }, '无 supersedes：事实面不变（无 merged 键）')
  for (const bad of [[], 'x', null, 3, [1, 'x']]) {
    const fact = compactFactOf({ ...legacy, supersedes: bad })!
    assert.equal('merged' in fact, false, `非法 supersedes ${JSON.stringify(bad)}：不注明`)
    assert.equal(compactLineText(fact), '历史已压缩：折叠 7 回合 / 56 条事件')
  }
  const merged = compactFactOf({ ...legacy, supersedes: [12, 40] })!
  assert.equal(merged.merged, 2)
  assert.equal(compactLineText(merged), '历史已压缩：折叠 7 回合 / 56 条事件（合并了 2 份前序摘要）')
  const inTurn = compactFactOf({ summary: 's', compactedUpTo: 3, mode: 'in-turn', turnId: 'T4', compactedSteps: 2, supersedes: [1] })!
  assert.equal(compactLineText(inTurn), '回合内压缩：折叠前 2 步（本回合的用户原话与最近几步保留原文）（合并了 1 份前序摘要）')
  assert.equal(mergedSuffix(1), '（合并了 1 份前序摘要）')
  for (const bad of [0, -1, 1.5, '2', null, undefined, Number.NaN]) assert.equal(mergedSuffix(bad), '', `非法 merged ${String(bad)}：空串`)
})

test('zb38-5 接线静态门与 doctor：六个压缩调用点都走带能力探测的包装（宿主不直调内核 applyCompaction）；检查点提示词带前序；留痕带合并份数；渲染行用 mergedSuffix', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').split(/\r?\n/).join('\n')
  const handle = read('../src/host-core/session-handle.ts')
  assert.equal(handle.split('applyInTurnCompaction(this.log, {').length - 1, 3, '回合内三处（无通道 ×2 + 检查点）')
  assert.equal(handle.split('applyRegularCompaction(this.log, {').length - 1, 3, '常规三处（立即压缩 / 回合开始 / 超窗降级）')
  assert.equal(handle.split('applyCompaction(this.log').length - 1, 0, '宿主不直调内核 applyCompaction（合并选项只经包装给）')
  const compactMod = read('../src/host-core/turnCompact.ts')
  assert.equal(compactMod.split('...mergePriorOpt(ns)').length - 1, 2, '两个包装各自把合并选项交给内核')
  assert.match(handle, /const liveFn = kernelLiveSummaries\(\)\n\s+const prior = liveFn \? liveFn\(this\.log\)\.map\(\(s\) => s\.summary\) : \[\]/, '请求摘要之前先取此刻活着的前序摘要（旧内核 = 无前序段）')
  assert.match(handle, /foldedEvents: folded\.length \}, prior\)\)/, '前序摘要交给提示词')
  assert.equal(handle.split('...(merged ? { merged } : {})').length - 1, 2, '模型摘要与确定性退回两条留痕都带合并份数')
  assert.match(handle, /const merged = mergedCountOf\(/, '合并份数取自实际落链的 compact 载荷（非请求时的前序数）')
  const app = read('../src/renderer/App.tsx')
  assert.match(app, /const merged = mergedSuffix\(p\['merged'\]\)/)
  assert.equal(app.split('${merged}').length - 1, 2, '检查点两条叙事行都接合并注记')
  // doctor：合并在位性与探测一致
  const row = inTurnDoctorRow()
  assert.equal(row.ok, true)
  assert.equal(row.detail.includes('前序摘要合并已接入'), HAS_MERGE, '真内核：两态各如实')
  const old = inTurnDoctorRow({ pruneToolResults: () => [], planCompaction: () => ({ events: [] }) })
  assert.equal(old.detail.includes('前序摘要合并已接入'), false)
  assert.match(old.detail, /前序摘要各自顺延/)
})

// ────────────── 宿主级（真实 SessionHandle + 假模型 + 假摘要通道） ──────────────

interface Env {
  h: SessionHandle
  /** 每次模型调用时刻的链上事件数（= 该次请求快照的边界） */
  calls: number[]
  requests: Array<{ prompt: string; aborted: () => boolean }>
}
interface Opts {
  /** 每次模型调用的用量 input（缺省恒 85_000——窗口 100k 的 85%，过 80% 线） */
  usageOf?: (call: number) => number
  /** 这些调用序（从 1 起）以 stop 收口本回合；其余调用 = 一步工具调用 */
  stopAt: number[]
  /** 自动压缩配置的保护段（回合数） */
  protectLastTurns?: number
  request?: (prompt: string, signal: { aborted: boolean }) => Promise<CheckpointOutcome | null>
  noHistory?: boolean
}
/** 每次检查点摘要请求的模型产出：固定八节 + 可辨识的版本标记 */
const checkpointText = (n: number): string => [
  '## 主要请求与意图', `第 ${n} 版：整理发票目录`, '## 关键技术概念', '（无）', '## 文件与代码', 'invoices/a.csv',
  '## 错误与修复', '（无）', '## 待办事项', '（无）', '## 当前工作', '已读完 a.csv', '## 下一步', '继续', '## 关键背景', `CHECKPOINT-${n}`,
].join('\n')

async function makeEnv(opts: Opts): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb38-'))
  const env = { calls: [], requests: [] } as Env
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: 100_000,
    compactionCfg: { enabled: true, protectLastTurns: opts.protectLastTurns ?? 4 },
    // 本文件只验证前序摘要合并：关闭连续执行，不让驱动器因未完成待办续轮
    continuationSettings: () => ({ ...factoryContinuationSettings(), mode: 'off' }),
    ...(opts.request
      ? {
          checkpointRequest: async (prompt: string, signal: { aborted: boolean }) => {
            env.requests.push({ prompt, aborted: () => signal.aborted })
            return opts.request!(prompt, signal)
          },
        }
      : {}),
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-zb38', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  if (!opts.noHistory) {
    env.h.log.append('user', 'user', 'T0', '旧任务：整理发票')
    env.h.log.append('model', 'assistant', 'T0', '先看一下目录')
    env.h.log.append('model', 'toolCall', 'T0', { id: 'c0', tool: 'fs_read', args: { path: 'invoices/a.csv' } })
    env.h.log.append('plugin', 'toolResult', 'T0', { id: 'c0', result: 'date,amount\n2026-01-01,100' })
    env.h.log.append('model', 'assistant', 'T0', '共 1 行')
    env.h.log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
  }
  let calls = 0
  env.h.attachModelFn(async () => {
    calls++
    env.calls.push(env.h.log.events.length)
    const t = env.h.currentTurnId()
    env.h.log.append('runtime', 'usage', t, {
      model: 'test-model', adapterId: 'openai-compat',
      input: opts.usageOf?.(calls) ?? 85_000, output: 12, cacheRead: 0, cacheCreation: 0, providerRaw: {},
    })
    if (opts.stopAt.includes(calls)) return { stopReason: 'stop', text: '完成', secretsRedacted: 0 } as HostModelStep
    return { stopReason: 'toolUse', toolCalls: [{ id: `c${calls}`, tool: 'todo_write', args: { todos: [{ content: `第 ${calls} 步`, status: 'in_progress' }] } }] } as HostModelStep
  })
  return env
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** 发一个回合并等它收口 */
async function run(env: Env): Promise<void> {
  env.h.sendTurn('当前任务')
  for (let i = 0; i < 600 && env.h.busy; i++) await sleep(10)
  await sleep(30)
}
const payloadOf = (e: { payload?: unknown }) => (e.payload ?? {}) as Record<string, unknown>
const compactsOf = (env: Env) => env.h.log.events.filter((e) => e.kind === 'compact')
const notesOf = (env: Env, outcome: string) => env.h.log.events.filter((e) => e.kind === 'system' && payloadOf(e)['type'] === 'context/compact' && payloadOf(e)['outcome'] === outcome)
const summariesAt = (env: Env, atSeq: number): string[] => env.h.log.deriveMessages(atSeq).filter((m) => m.role === 'system' && /CHECKPOINT-\d/.test(String(m.content))).map((m) => String(m.content))

test('zb38-6 模型检查点合并前序摘要：长回合三次检查点——后两次的提示词带「此刻活着的那一份」原文与合并规则；supersedes 逐次指向它；上下文里恰一份摘要；留痕带合并份数', { skip: needMerge() }, async () => {
  const env = await makeEnv({ stopAt: [11], request: async () => ({ text: checkpointText(env.requests.length) }) })
  try {
    await run(env)
    // 与 zb36-11 同一条链：第 2 步前折叠 T0（请求 1）；第 10、11 步前各折叠让出保护窗口的 1 步（请求 2、3）
    assert.deepEqual([env.requests.length, compactsOf(env).map((e) => payloadOf(e)['compactedSteps'])], [3, [0, 1, 1]])
    const [r1, r2, r3] = env.requests.map((r) => r.prompt)
    assert.equal(r1.includes('<前序摘要'), false, '首次没有前序')
    assert.ok(r2.includes('此前已有 1 份摘要') && r2.includes('你这次的摘要将取代它们'), '第 2 次：写明取代')
    assert.ok(r2.includes(`<前序摘要 1/1>\n${String(payloadOf(compactsOf(env)[0]!)['summary'])}\n</前序摘要 1/1>`), '前序段 = 上一份检查点摘要原文（含内核头行，逐字）')
    assert.equal(r2.includes('CHECKPOINT-1'), true)
    assert.ok(r3.includes('CHECKPOINT-2') && !r3.includes('CHECKPOINT-1'), '第 3 次：只有还活着的那一份（更早的已被取代）')
    for (const r of [r2, r3]) assert.ok(r.indexOf('<前序摘要') < r.indexOf('<执行记录>'), '前序段在执行记录之前')
    const [c1, c2, c3] = compactsOf(env)
    assert.deepEqual(compactsOf(env).map((e) => payloadOf(e)['supersedes']), [[], [c1!.seq], [c2!.seq]], '取代标记逐次指向被取代的那一份')
    for (const [c, n] of [[c2!, 2], [c3!, 3]] as const) {
      const s = String(payloadOf(c)['summary'])
      assert.ok(s.endsWith(checkpointText(n)), '模型摘要原文落链（合并由模型完成，宿主不再拼接前序）')
      assert.equal(s.split(`CHECKPOINT-${n}`).length - 1, 1, `模型产出的第 ${n} 版只出现一次`)
    }
    assert.deepEqual(summariesAt(env, env.calls[9]!).map((s) => s.match(/CHECKPOINT-\d/g)), [['CHECKPOINT-2']], '第 10 步请求：恰一份摘要')
    assert.deepEqual(summariesAt(env, env.calls[10]!).map((s) => s.match(/CHECKPOINT-\d/g)), [['CHECKPOINT-3']], '第 11 步请求：恰一份摘要——前两版不再占上下文')
    assert.deepEqual(notesOf(env, 'checkpoint').map((e) => payloadOf(e)['merged']), [undefined, 1, 1], '留痕：首次无合并键，其后各合并 1 份')
    assert.deepEqual(notesOf(env, 'checkpoint').map((e) => payloadOf(e)['source']), ['model', 'model', 'model'])
    assert.equal(env.h.log.deriveMessages(env.calls[9]!).some((m) => m.role === 'user' && m.content === '当前任务'), true, '用户原话仍是活消息')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb38-7 确定性退回同样取代：模型摘要未成 → 内核确定性摘要保留前序摘要原文并取代它；下一次模型摘要成功即取代合并产物；上下文仍恰一份', { skip: needMerge() }, async () => {
  let n = 0
  const env = await makeEnv({
    stopAt: [11],
    request: async () => {
      n++
      return n === 2 ? { text: null, reason: 'failed', detail: 'HTTP 500' } : { text: checkpointText(n) }
    },
  })
  try {
    await run(env)
    const [c1, c2, c3] = compactsOf(env)
    assert.deepEqual([env.requests.length, compactsOf(env).length], [3, 3])
    assert.deepEqual(compactsOf(env).map((e) => payloadOf(e)['supersedes']), [[], [c1!.seq], [c2!.seq]])
    const s2 = String(payloadOf(c2!)['summary'])
    const lead = `[合并摘要] 以下 1 份为此前留下的摘要（seq ${c1!.seq}），原文保留；其后是本次折叠区间的事实概要。\n\n${String(payloadOf(c1!)['summary'])}\n\n`
    assert.ok(s2.startsWith(lead + '[回合内压缩摘要] 回合 T1'), '退回路径：前序摘要原文逐字在前（不丢信息）、本次折叠的事实在后')
    assert.equal(s2.split('CHECKPOINT-1').length - 1, 1, '前序只出现一次（不是「顺延 + 副本」）')
    assert.deepEqual(payloadOf(notesOf(env, 'checkpoint')[1]!), { type: 'context/compact', outcome: 'checkpoint', source: 'deterministic', reason: '摘要请求失败：HTTP 500', merged: 1 }, '退回留痕带合并份数')
    const s3 = String(payloadOf(c3!)['summary'])
    assert.ok(s3.endsWith(checkpointText(3)) && !s3.includes('[合并摘要]'), '第 3 次模型摘要成功：取代合并产物，不再拼接')
    assert.ok(env.requests[2]!.prompt.includes('CHECKPOINT-1') && env.requests[2]!.prompt.includes('<前序摘要 1/1>'), '第 3 次的提示词拿到的 = 刚才那份合并产物')
    assert.deepEqual(summariesAt(env, env.calls[10]!).map((s) => s.match(/CHECKPOINT-\d/g)), [['CHECKPOINT-3']], '恰一份摘要')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb38-8 回合开始前的常规压缩也合并：不把检查点摘要整份丢掉——常规摘要保留它原文并取代；新回合首个请求里恰一份摘要', { skip: needMerge() }, async () => {
  // T1（调用 1~4）：第 2 步前做一次检查点；第 4 步用量回到线下 → T2 开始前不压缩。
  // T2（调用 5~6）：末步过线 → T3 开始前命中 token 阈值，常规压缩（保护段 = 最近 1 回合）折叠 T1、T2
  const env = await makeEnv({
    stopAt: [4, 6, 7], protectLastTurns: 1,
    usageOf: (call) => (call === 4 || call === 5 ? 50_000 : 85_000),
    request: async () => ({ text: checkpointText(1) }),
  })
  try {
    await run(env)
    const cp = compactsOf(env)[0]!
    assert.deepEqual([compactsOf(env).length, payloadOf(cp)['mode'], env.requests.length], [1, 'in-turn', 1], 'T1：恰一次检查点')
    await run(env)
    assert.equal(compactsOf(env).length, 1, 'T2 开始前未过线：不压缩')
    await run(env)
    const regular = compactsOf(env)[1]!
    assert.deepEqual([payloadOf(regular)['mode'], payloadOf(regular)['supersedes']], [undefined, [cp.seq]], 'T3 开始前的常规压缩取代那份检查点摘要')
    const s = String(payloadOf(regular)['summary'])
    assert.ok(s.startsWith(`[合并摘要] 以下 1 份为此前留下的摘要（seq ${cp.seq}），原文保留；其后是本次折叠区间的事实概要。\n\n${String(payloadOf(cp)['summary'])}\n\n[会话压缩摘要] 折叠事件 `), '检查点摘要原文在前、本次折叠的事实在后')
    assert.deepEqual(summariesAt(env, env.calls[6]!).map((x) => x.match(/CHECKPOINT-\d/g)), [['CHECKPOINT-1']], 'T3 首个请求：恰一份摘要（检查点内容还在）')
    assert.deepEqual(notesOf(env, 'checkpoint').map((e) => payloadOf(e)['merged']), [undefined], '常规压缩不留 checkpoint 叙事（分隔条承载合并注记）')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb38-9 立即压缩（session:compact）同样合并：连续两次常规压缩，第二次保留第一份摘要原文并取代', { skip: needMerge() }, async () => {
  const env = await makeEnv({ stopAt: [1], protectLastTurns: 1 })
  try {
    for (let i = 1; i <= 6; i++) {
      env.h.log.append('user', 'user', `H${i}`, `历史回合 ${i}`)
      env.h.log.append('model', 'assistant', `H${i}`, `答复 ${i}`)
      env.h.log.append('runtime', 'turnEnd', `H${i}`, null, { reason: 'completed' })
    }
    const r1 = env.h.compactNow()
    env.h.log.append('user', 'user', 'H7', '历史回合 7')
    env.h.log.append('model', 'assistant', 'H7', '答复 7')
    env.h.log.append('runtime', 'turnEnd', 'H7', null, { reason: 'completed' })
    const r2 = env.h.compactNow()
    assert.deepEqual([payloadOf(compactsOf(env)[1]!)['supersedes'], r2.seq > r1.seq], [[compactsOf(env)[0]!.seq], true])
    const s = String(payloadOf(compactsOf(env)[1]!)['summary'])
    assert.ok(s.startsWith(`[合并摘要] 以下 1 份为此前留下的摘要（seq ${r1.seq}），原文保留；其后是本次折叠区间的事实概要。\n\n${String(payloadOf(compactsOf(env)[0]!)['summary'])}\n\n`), '第一份摘要原文在前')
    const sys = env.h.log.deriveMessages().filter((m) => m.role === 'system').map((m) => String(m.content))
    assert.equal(sys.filter((t) => t.includes('历史回合 1')).length, 1, '上下文里恰一份摘要含最早回合的事实')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb38-10 旧链无需迁移：1.29 形态留下的多份活摘要（常规 + 回合内），第一次带合并的压缩把它们并成一份——前序摘要按链序列全、一次取代两份', { skip: needMerge() }, async () => {
  const env = await makeEnv({ stopAt: [3], request: async () => ({ text: checkpointText(1) }) })
  try {
    const log = env.h.log
    // 用内核缝手工搭一条 1.29 形态的链（不开合并）：常规摘要 → 其后一条回合内摘要，两份都活着
    const liveOf = (carRuntime as unknown as { liveSummaries?: (log: SessionLog) => PriorSummary[] }).liveSummaries!
    const closed = (id: string): void => {
      log.append('user', 'user', id, `历史回合 ${id}`)
      log.append('model', 'assistant', id, `答复 ${id}`)
      log.append('runtime', 'turnEnd', id, null, { reason: 'completed' })
    }
    closed('H1')
    const regular = carRuntime.applyCompaction(log, { turnId: 'compaction', protectLastTurns: 1 })
    closed('H2')
    log.append('user', 'user', 'A1', '手工活动回合')
    for (let i = 1; i <= 10; i++) {
      log.append('runtime', 'usage', 'A1', { model: 'test-model', adapterId: 'openai-compat', input: 1000 + i, output: 10, cacheRead: 0, cacheCreation: 0, providerRaw: {} })
      log.append('model', 'assistant', 'A1', `手工步 ${i}`)
    }
    const inTurn = carRuntime.applyCompaction(log, { turnId: 'compaction', inTurn: { turnId: 'A1', protectLastSteps: 8 } })
    log.append('runtime', 'turnEnd', 'A1', null, { reason: 'completed' })
    assert.deepEqual([regular.payload, inTurn.payload].map((p) => 'supersedes' in (p as object)), [false, false], '前提：两条 compact 都不带 supersedes（1.29 形态）')
    assert.deepEqual(liveOf(log).map((s) => s.seq), [regular.seq, inTurn.seq], '前提：两份摘要都活着')
    const summaryCount = (): number => env.h.log.deriveMessages().filter((m) => m.role === 'system' && /\[(会话|回合内)压缩摘要\]|CHECKPOINT-\d/.test(String(m.content))).length
    assert.equal(summaryCount(), 2, '前提：投影里两份摘要各自顺延')
    await run(env)
    const compacts = compactsOf(env)
    assert.deepEqual([env.requests.length, compacts.length], [1, 3], 'T1 第 2 步前一次带合并的检查点')
    const prompt = env.requests[0]!.prompt
    assert.ok(prompt.includes('此前已有 2 份摘要') && prompt.includes('<前序摘要 1/2>') && prompt.includes('<前序摘要 2/2>'), '两份都进了前序段')
    const rAt = prompt.indexOf(String(payloadOf(regular)['summary']))
    const iAt = prompt.indexOf(String(payloadOf(inTurn)['summary']))
    assert.ok(rAt > 0 && iAt > rAt, '按链序：常规摘要在前、回合内摘要在后')
    assert.deepEqual(payloadOf(compacts[2]!)['supersedes'], [regular.seq, inTurn.seq], '一次取代两份')
    assert.deepEqual(notesOf(env, 'checkpoint').map((e) => payloadOf(e)['merged']), [2], '留痕：合并了 2 份')
    assert.deepEqual(summariesAt(env, env.calls[2]!).map((s) => s.match(/CHECKPOINT-\d/g)), [['CHECKPOINT-1']], '之后恰一份摘要')
    assert.equal(summaryCount(), 1)
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})
