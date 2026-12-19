/**
 * zb35：回合内压缩的桌面接线（CR-5a / CR-5b / CR-5c）——《桌面端连续执行与可读进度-详细设计-2026-12-18》
 * §13.4~§13.8、§10 T19~T27。
 *
 * 两态口径：
 *  - 纯函数（压力裁决 / 比例 / 展示事实 / doctor 行 / 静态门）与降级形态（T26）在钉住态与覆盖态都跑；
 *  - 依赖内核 1.29 加法的行为用例（步前检查点 / 先修剪后摘要 / 超窗重试）在钉住态（1.28.0）跳过并注明原因，
 *    覆盖联调态（1.29 dist 覆盖进 node_modules）执行。
 *
 * 链形态约定：假模型每步先落一条 usage 事实（chatStep 生产形态——每次响应以 usage 开头），故「第 k 步的
 * 用量」在第 k+1 步的步前检查才可见（检查比实际晚一步，设计 §13.4；超窗由 K-4 兜底）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import type { CompactionConfig } from '@lqc123qwe/car-runtime'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import {
  IN_TURN_NEEDS_KERNEL,
  inTurnDoctorRow,
  inTurnPressureSeq,
  kernelPruneToolResults,
  lastShrinkSeq,
  pressureFactOf,
} from '../src/host-core/turnCompact.ts'
import { compactFactOf, compactLineText } from '../src/renderer/compact-view.ts'
import { factoryContinuationSettings } from '../src/host-core/continuation-run.ts'
import { defaultCompactionThreshold, effectiveThresholdRatio } from '../src/shared/compaction-policy.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

const HAS_KERNEL = kernelPruneToolResults() !== null
const NEED_KERNEL = '需内核 ≥ 1.29（覆盖联调态执行；钉住态为降级形态——见 T26 与 doctor 红行）'
const needKernel = (): false | string => (HAS_KERNEL ? false : NEED_KERNEL)

const ev = (seq: number, kind: string, payload?: unknown) => ({ kind, seq, payload })
const usage = (seq: number, input: number, extra: Record<string, unknown> = {}) => ev(seq, 'usage', { input, cacheRead: 0, cacheCreation: 0, ...extra })

// ────────────── 纯函数 ──────────────

test('zb35-1 步前裁决（inTurnPressureSeq）：窗口未知 / 无用量 / 陈旧 / 已处理 / 未过线都不动作；摘要请求的用量不读', () => {
  assert.equal(inTurnPressureSeq([usage(1, 90_000)], undefined, undefined), null, '窗口未知 = 没有比例线，回合内压缩不启用')
  assert.equal(inTurnPressureSeq([ev(1, 'user', 'x')], 80_000, undefined), null, '无用量事实')
  assert.equal(inTurnPressureSeq([usage(1, 90_000)], 80_000, undefined), 1, '过线且新鲜 → 返回要处理的用量 seq')
  assert.equal(inTurnPressureSeq([usage(1, 80_000)], 80_000, undefined), 1, '边界含等号：达到 80% 即触发（与 k5-7 同口径）')
  assert.equal(inTurnPressureSeq([usage(1, 79_999)], 80_000, undefined), null, '未过线')
  assert.equal(inTurnPressureSeq([usage(1, 90_000)], 80_000, 1), null, '同一条用量只处理一次')
  assert.equal(inTurnPressureSeq([usage(1, 90_000), ev(2, 'compact', { summary: 's', compactedUpTo: 1 })], 80_000, undefined), null, '用量早于上一次压缩 = 陈旧（压缩后下一条用量落地前仍显示过线）')
  assert.equal(inTurnPressureSeq([usage(1, 90_000), ev(2, 'system', { type: 'tool/prune', targets: [] })], 80_000, undefined), null, '用量早于上一次修剪 = 陈旧')
  assert.equal(inTurnPressureSeq([usage(1, 90_000), ev(2, 'compact', {}), usage(3, 85_000)], 80_000, undefined), 3, '压缩之后新的用量仍过线 → 再处理（下一步的用量报告才是压缩后的真实结果）')
  assert.deepEqual(pressureFactOf([usage(1, 10_000), usage(2, 999_999, { purpose: 'compaction' })]), { seq: 1, total: 10_000 }, '摘要请求的用量不计入压力事实')
  assert.equal(lastShrinkSeq([ev(1, 'user'), ev(2, 'system', { type: 'tool/prune' }), ev(3, 'assistant'), ev(4, 'compact')]), 4)
})

test('zb35-2 比例配置（Q-CR11）：合法比例压过缺省 80%；非法 / 缺席回缺省', () => {
  assert.equal(effectiveThresholdRatio(0.5), 0.5)
  for (const bad of [0, 1, 1.5, -0.2, Number.NaN, '0.5', null, undefined]) assert.equal(effectiveThresholdRatio(bad), 0.8, `非法比例 ${String(bad)} 回缺省`)
  assert.equal(defaultCompactionThreshold(100_000, 0.5), 50_000)
  assert.equal(defaultCompactionThreshold(100_000), 80_000)
  assert.equal(defaultCompactionThreshold(100_000, 2), 80_000)
  assert.equal(defaultCompactionThreshold(null, 0.5), null)
})

test('zb35-3 展示事实：回合内压缩分隔条「折叠前 N 步」；缺省压缩 / 老链文案不变（T27）', () => {
  const legacy = compactFactOf({ summary: 's', compactedUpTo: 3, compactedTurns: 7, compactedEvents: 56 })
  assert.deepEqual(legacy, { turns: 7, events: 56, upTo: 3, summary: 's' }, '缺省压缩无 inTurn 键')
  assert.equal(compactLineText(legacy!), '历史已压缩：折叠 7 回合 / 56 条事件')
  const inTurn = compactFactOf({ summary: 's', compactedUpTo: 3, compactedTurns: 1, compactedEvents: 5, mode: 'in-turn', turnId: 'T4', compactedSteps: 2, keptInputs: [] })!
  assert.deepEqual(inTurn.inTurn, { turnId: 'T4', compactedSteps: 2 })
  assert.match(compactLineText(inTurn), /^回合内压缩：折叠前 2 步/)
  assert.match(compactLineText({ ...inTurn, inTurn: { turnId: 'T4', compactedSteps: 0 } }), /^回合内压缩：只折叠了更早的内容/)
  assert.equal(compactFactOf({ summary: 's', compactedUpTo: 3, mode: 'in-turn' })!.inTurn, undefined, 'mode 命中但无回合号 = 不当回合内处理')
})

test('zb35-4 doctor 行：内核有 pruneToolResults = 绿；缺席 = 红行如实陈述降级形态', () => {
  const red = inTurnDoctorRow({})
  assert.deepEqual([red.ok, red.label], [false, '回合内压缩'])
  assert.equal(red.detail, IN_TURN_NEEDS_KERNEL)
  assert.match(red.detail, /步前检查不生效、超窗仍以 error 收口/)
  assert.equal(inTurnDoctorRow({ pruneToolResults: () => [] }).ok, true)
  assert.equal(inTurnDoctorRow().ok, HAS_KERNEL, '真内核：在位性与探测一致')
})

test('zb35-5 接线静态门：步前钩子与恢复回调随 runTurn 传入；修剪 / 跳过两种叙事上屏；doctor 挂行', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const handle = read('../src/host-core/session-handle.ts')
  assert.match(handle, /beforeStep: \(\) => this\.beforeStepCheck\(turnId\)/, 'K-1 步前检查挂在请求快照之前（不在模型回调里追加压缩事件）')
  assert.match(handle, /recover: \(err: unknown\) => this\.recoverFromContextLimit\(turnId, err\)/, 'K-4 超窗恢复回调')
  const app = read('../src/renderer/App.tsx')
  assert.match(app, /type === 'context\/compact'/)
  assert.match(app, /已精简 /)
  assert.match(app, /回合内压缩未执行/)
  assert.match(read('../src/host-core/service.ts'), /inTurnDoctorRow\(\)/, 'doctor 挂「回合内压缩」行')
})

// ────────────── 句柄级 ──────────────

interface Env {
  h: SessionHandle
  /** 每次模型调用时刻的链上事件数（= 该次请求快照的边界） */
  atRequest: number[]
}
interface Opts {
  /** 每步落链的用量 input（缺省 50_000——窗口 100k 的 50%，未过 80% 线） */
  usageInput?: number
  /** 链首放一个带超长工具结果的已闭合回合（修剪候选） */
  bigResult?: boolean
  /** 全新会话：T1 之前没有历史回合——任何方向都没有可折叠区间 */
  fresh?: boolean
  /** 模型跑满这么多步后收口 */
  steps?: number
  compactionCfg?: CompactionConfig
  /** 这些调用序（从 1 起）抛疑似超窗 */
  throwAt?: number[]
}
const cfgOn = (patch: Record<string, unknown> = {}): CompactionConfig => ({ enabled: true, protectLastTurns: 4, ...patch }) as CompactionConfig

async function makeEnv(opts: Opts): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb35-'))
  const env = { atRequest: [] } as Env
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: 100_000,
    compactionCfg: opts.compactionCfg ?? cfgOn(),
    // 本文件只验证回合内压缩：关闭连续执行，不让驱动器因未完成待办续轮（续轮开跑前的常规压缩会混进断言）
    continuationSettings: () => ({ ...factoryContinuationSettings(), mode: 'off' }),
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-zb35', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  if (opts.fresh) {
    // 不放历史回合
  } else if (opts.bigResult) {
    env.h.log.append('user', 'user', 'T0', '旧任务')
    env.h.log.append('model', 'toolCall', 'T0', { id: 'big', tool: 'fs_read', args: { path: 'a.txt' } })
    env.h.log.append('plugin', 'toolResult', 'T0', { id: 'big', result: 'x'.repeat(10_000) })
    env.h.log.append('model', 'assistant', 'T0', '旧回答')
    env.h.log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
  } else {
    env.h.log.append('user', 'user', 'T0', '旧任务')
    env.h.log.append('model', 'assistant', 'T0', '旧回答')
    env.h.log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
  }
  let calls = 0
  const maxSteps = opts.steps ?? 3
  const throwAt = new Set(opts.throwAt ?? [])
  env.h.attachModelFn(async () => {
    calls++
    env.atRequest.push(env.h.log.events.length)
    if (throwAt.has(calls)) throw await overWindowError()
    const t = env.h.currentTurnId()
    env.h.log.append('runtime', 'usage', t, {
      model: 'test-model', adapterId: 'openai-compat',
      input: opts.usageInput ?? 50_000, output: 12, cacheRead: 0, cacheCreation: 0, providerRaw: {},
    })
    if (calls < maxSteps) {
      return { stopReason: 'toolUse', toolCalls: [{ id: `c${calls}`, tool: 'todo_write', args: { todos: [{ content: `第 ${calls} 步`, status: 'in_progress' }] } }] } as HostModelStep
    }
    return { stopReason: 'stop', text: '完成', secretsRedacted: 0 } as HostModelStep
  })
  return env
}

/** 内核的疑似超窗错误（与 llm.ts 的 4xx 分型同形——类实例取自内核 dist，保证 instanceof 成立） */
async function overWindowError(): Promise<Error> {
  const file = join(fileURLToPath(new URL('..', import.meta.url)), 'node_modules', '@lqc123qwe', 'car-runtime', 'dist', 'runtime-core', 'errors.js')
  const mod = (await import(pathToFileURL(file).href)) as { CarM8Error: new (...a: unknown[]) => Error }
  return new mod.CarM8Error('B080001', 'CAR-E-LLM-UNREACHABLE', 'provider HTTP 400：context length exceeded', undefined, true, 'context-limit-suspect')
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function run(env: Env): Promise<void> {
  env.h.sendTurn('当前任务')
  for (let i = 0; i < 300 && env.h.busy; i++) await sleep(10)
  await sleep(30)
}
const kindsAfter = (env: Env, seq: number) => env.h.log.events.filter((e) => e.seq > seq).map((e) => e.kind === 'system' ? `system:${String((e.payload as { type?: string })?.type)}` : e.kind)
const shrinkSeqs = (env: Env): number[] => env.h.log.events
  .filter((e) => e.kind === 'compact' || (e.kind === 'system' && ['tool/prune', 'context/compact'].includes(String((e.payload as { type?: string })?.type))))
  .map((e) => e.seq)

test('zb35-6 比例配置生效于回合开始前（CR-5a）：thresholdRatio=0.5 → 49k 不压缩、50k 压缩', async () => {
  const below = await makeEnv({ usageInput: 49_000, steps: 1, compactionCfg: cfgOn({ thresholdRatio: 0.5 }) })
  try {
    for (const _ of [1, 2, 3, 4, 5]) await run(below)
    assert.equal(below.h.log.events.some((e) => e.kind === 'compact'), false, '49000 < floor(100000×0.5)=50000 → 不触发')
  } finally { below.h.close() }
  const at = await makeEnv({ usageInput: 50_000, steps: 1, compactionCfg: cfgOn({ thresholdRatio: 0.5 }) })
  try {
    for (let i = 0; i < 5; i++) await run(at)
    assert.equal(at.h.log.events.some((e) => e.kind === 'compact'), true, '50000 ≥ 50000 → 过线后出现可折叠区间（第 5 个回合，保护最近 4 回合之前）即触发')
  } finally { at.h.close() }
})

test('zb35-7 未过线不动任何结果：用量 50% 时既不修剪也不压缩，超长结果原样进入请求', { skip: needKernel() }, async () => {
  const env = await makeEnv({ usageInput: 50_000, bigResult: true })
  try {
    await run(env)
    assert.deepEqual(shrinkSeqs(env), [])
    const results = env.h.log.deriveMessages(env.atRequest[0]!).filter((m) => m.role === 'toolResult')
    assert.equal(String((results[0]!.content as { result: unknown }).result), 'x'.repeat(10_000), '平时不动任何结果（设计 §13.6）')
  } finally { env.h.close() }
})

test('zb35-8 先修剪后摘要（T22）：过线且有超长结果 → 先落修剪事件、本步不生成摘要；下一步用量仍过线才回合内压缩', { skip: needKernel() }, async () => {
  const env = await makeEnv({ usageInput: 85_000, bigResult: true, steps: 3 })
  try {
    await run(env)
    const events = env.h.log.events
    const pruned = events.find((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'tool/prune')!
    const note = events.find((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'context/compact')!
    const compact = events.find((e) => e.kind === 'compact')!
    assert.deepEqual((note.payload as Record<string, unknown>).outcome, 'pruned')
    assert.equal(((note.payload as Record<string, unknown>)['count']), 1)
    assert.ok(pruned.seq < env.atRequest[1]!, '修剪事件落在第 2 步请求快照之前')
    assert.ok(compact.seq > env.atRequest[1]!, '第 2 步不发摘要——等下一步的用量报告')
    assert.ok(compact.seq < env.atRequest[2]!, '摘要落在第 3 步请求快照之前')
    const cp = compact.payload as Record<string, unknown>
    assert.deepEqual([cp['mode'], cp['turnId'], cp['compactedSteps']], ['in-turn', 'T1', 0], 'T1 只有 2 步 = 整回合保护，只折叠更早的回合')
    // 第 2 步的请求里：结果已原位替换（头 + 标记 + 尾），配对不破
    const atStep2 = env.h.log.deriveMessages(env.atRequest[1]!)
    const results = atStep2.filter((m) => m.role === 'toolResult')
    const prunedText = String((results[0]!.content as { result: unknown }).result)
    assert.ok(prunedText.includes('已精简') && prunedText.length < 6_000, `已替换为裁剪形态（${prunedText.length} 字符）`)
    assert.deepEqual(events.filter((e) => e.kind === 'compact').length, 1)
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true }, 'T20：全部请求快照重算逐字节一致')
  } finally { env.h.close() }
})

test('zb35-9 步前检查点（T19 / T21）：12 步中每次用量过线后的下一步请求之前必有瘦身或跳过叙事；最近 8 步原文保留、用户原话保留', { skip: needKernel() }, async () => {
  const env = await makeEnv({ usageInput: 85_000, steps: 12 })
  try {
    await run(env)
    const events = env.h.log.events
    const usageSeqs = events.filter((e) => e.kind === 'usage').map((e) => e.seq)
    const shrinks = shrinkSeqs(env)
    // 去重口径：无可折叠区间时同一原因在本回合只记一条 skipped——其后各步「已处理」的凭据 = 区间内有事件，
    // 或本回合此前已记过跳过原因
    const skippedSeqs = events.filter((e) => e.kind === 'system' && (e.payload as { type?: string; outcome?: string })?.type === 'context/compact').map((e) => e.seq)
    for (let i = 1; i < env.atRequest.length; i++) {
      const between = shrinks.filter((s) => s > usageSeqs[i - 1]! && s < env.atRequest[i]!)
      assert.equal(between.length >= 1 || skippedSeqs.some((x) => x < env.atRequest[i]!), true, `第 ${i + 1} 步请求之前（用量 seq ${usageSeqs[i - 1]} 之后）应有瘦身或跳过叙事：${JSON.stringify(kindsAfter(env, usageSeqs[i - 1]!))}`)
    }
    const inTurn = events.filter((e) => e.kind === 'compact' && (e.payload as { mode?: string })?.mode === 'in-turn')
    // 首次过线（第 2 步请求之前）：T1 不足 9 步 = 整回合保护，只折叠更早的回合（T0）
    assert.ok(inTurn[0]!.seq < env.atRequest[1]!, '首次过线的折叠落在第 2 步请求之前')
    assert.equal((inTurn[0]!.payload as { compactedSteps: number }).compactedSteps, 0, '活动回合不足 9 步 = 整回合保护，只折叠更早的回合')
    // 活动回合超过 8 步之后（第 10 步请求起）每次过线检查都折叠自己的早期步，落在该步请求快照之前
    const own = inTurn.filter((e) => e.seq > inTurn[0]!.seq)
    assert.ok(own.length >= 2, `活动回合超过 8 步后开始折叠自己的早期步（实际 ${own.length} 次）`)
    assert.ok(own.every((e) => (e.payload as { compactedSteps: number }).compactedSteps >= 1))
    own.forEach((e, i) => {
      assert.ok(e.seq > usageSeqs[8 + i]! && e.seq < env.atRequest[9 + i]!, `第 ${10 + i} 步请求之前折叠（compact seq ${e.seq}）`)
    })
    // 第 10 步请求：T1 已有 9 步 → 保护最近 8 步，第 1 步折叠；用户原话仍是活消息
    const at10 = env.h.log.deriveMessages(env.atRequest[9]!)
    assert.equal(at10.filter((m) => m.role === 'assistant' && m.toolCall).length, 8, '最近 8 步的工具调用原文保留')
    assert.equal(at10.some((m) => m.role === 'user' && m.content === '当前任务'), true, '本回合用户原话完整保留')
    assert.equal(at10.some((m) => m.role === 'system' && String(m.content).includes('[回合内压缩摘要]')), true)
    assert.equal(at10.some((m) => m.role === 'assistant' && (m.toolCall as { id?: string })?.id === 'c1'), false, '第 1 步已折叠')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb35-10 失败不中断（T23）：无可折叠区间时落 skipped 叙事、同因只记一条，回合照常完成', { skip: needKernel() }, async () => {
  const env = await makeEnv({ usageInput: 85_000, steps: 4 })
  try {
    await run(env)
    const end = env.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.equal((end.meta as Record<string, unknown>)['reason'], 'completed', '压缩失败不收口回合')
    const skipped = env.h.log.events.filter((e) => e.kind === 'system' && (e.payload as { type?: string; outcome?: string })?.type === 'context/compact' && (e.payload as { outcome?: string }).outcome === 'skipped')
    assert.equal(skipped.length, 1, `无可折叠区间连续出现也只记一条（实际 ${skipped.length}）`)
    assert.match(String((skipped[0]!.payload as Record<string, unknown>)['reason']), /CAR-E-COMPACT-NORANGE/)
    assert.equal(skipped[0]!.seq < env.atRequest[3]!, true, '叙事落在最后一次请求之前')
  } finally { env.h.close() }
})

test('zb35-11 超窗重试（T24）：有超长结果 → 修剪后重试同一步成功；更早回合可折叠 → 折叠后重试成功；连续两次 → error 收口；无可缩小 → error 收口', { skip: needKernel() }, async () => {
  const once = await makeEnv({ usageInput: 85_000, bigResult: true, steps: 1, throwAt: [1] })
  try {
    await run(once)
    const end = once.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.equal((end.meta as Record<string, unknown>)['reason'], 'completed')
    assert.equal((end.meta as Record<string, unknown>)['contextRetry'], 1)
    assert.equal(once.atRequest.length, 2, '同一请求位置重试一次')
    assert.ok(shrinkSeqs(once)[0]! < once.atRequest[1]!, '重试之前已瘦身')
    assert.deepEqual(once.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { once.h.close() }
  const history = await makeEnv({ usageInput: 85_000, steps: 1, throwAt: [1] })
  try {
    await run(history)
    const end = history.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.deepEqual([(end.meta as Record<string, unknown>)['reason'], (end.meta as Record<string, unknown>)['contextRetry']], ['completed', 1], '无超长结果可修剪、但更早回合可折叠 → 强制压缩折叠 T0 后重试成功')
    assert.equal(history.atRequest.length, 2)
    const forced = history.h.log.events.filter((e) => e.kind === 'compact')
    assert.deepEqual(forced.map((e) => { const p = e.payload as Record<string, unknown>; return [p['mode'], p['turnId'], p['compactedSteps']] }), [['in-turn', 'T1', 0]], '强制压缩走回合内模式：T1 尚无响应 = 整回合保护，只折叠更早的回合')
    assert.ok(forced[0]!.seq < history.atRequest[1]!, '折叠落在重试的请求快照之前')
    assert.deepEqual(history.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { history.h.close() }
  const twice = await makeEnv({ usageInput: 85_000, bigResult: true, steps: 1, throwAt: [1, 2] })
  try {
    await run(twice)
    const end = twice.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.equal((end.meta as Record<string, unknown>)['reason'], 'error', '重试后仍超窗 → 按现状收口（每回合至多重试 1 次）')
    assert.equal((end.meta as Record<string, unknown>)['kind'], 'context-limit-suspect')
    assert.equal(twice.atRequest.length, 2)
  } finally { twice.h.close() }
  const none = await makeEnv({ usageInput: 85_000, steps: 1, throwAt: [1], fresh: true })
  try {
    await run(none)
    const end = none.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.deepEqual([(end.meta as Record<string, unknown>)['reason'], (end.meta as Record<string, unknown>)['kind'], 'contextRetry' in (end.meta ?? {})], ['error', 'context-limit-suspect', false], '无可缩小（全新会话：无超长结果、无更早回合）→ 不重试')
    assert.equal(none.atRequest.length, 1)
    assert.deepEqual(none.h.log.events.filter((e) => e.kind === 'compact' || (e.payload as { outcome?: string } | null)?.outcome === 'pruned'), [], '没有任何实际的瘦身（既无压缩事件也无修剪叙事）')
    const skipped = none.h.log.events.find((e) => e.kind === 'system' && (e.payload as { type?: string }).type === 'context/compact')!
    assert.match(String((skipped.payload as Record<string, unknown>)['reason']), /强制压缩未执行/, '强制压缩未执行的原因上屏可查')
  } finally { none.h.close() }
  // 长回合中途超窗：强制压缩的保护段缩到最小——只保留最近 1 步（设计 §13.8）；重试不占步数
  const mid = await makeEnv({ usageInput: 85_000, steps: 7, throwAt: [5] })
  try {
    await run(mid)
    const end = mid.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.deepEqual([(end.meta as Record<string, unknown>)['reason'], (end.meta as Record<string, unknown>)['contextRetry']], ['completed', 1])
    const forced = mid.h.log.events.filter((e) => e.kind === 'compact').at(-1)!
    assert.equal((forced.payload as Record<string, unknown>)['compactedSteps'], 3, 'T1 已有 4 步 → 折叠前 3 步，最近 1 步保留')
    assert.equal(mid.atRequest.length, 7, '4 步 + 失败 1 次 + 重试 1 次 + 第 6、7 步（重试不占步数）')
    const atRetry = mid.h.log.deriveMessages(mid.atRequest[5]!)
    assert.equal(atRetry.filter((m) => m.role === 'assistant' && m.toolCall).length, 1, '重试的请求里只剩最近 1 步的原文')
    assert.equal(atRetry.some((m) => m.role === 'user' && m.content === '当前任务'), true, '用户原话保留')
    // 重试之后的两步：强制压缩前的用量已陈旧，不重复折叠；新用量过线后保护窗口内（≤ 8 步）无可折叠区间 = 只记跳过
    const afterRetry = mid.h.log.events.filter((e) => e.seq > forced.seq && e.kind === 'compact')
    assert.deepEqual(afterRetry, [], '强制压缩之后的两步不再生成摘要（最近 8 步全在保护窗口内）')
    assert.deepEqual(mid.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { mid.h.close() }
})

test('zb35-12 旧内核降级（T26）：钉在不含 1.29 加法的内核上——步前检查不生效、超窗仍以 error 收口、不重试', { skip: HAS_KERNEL ? '当前内核已含 1.29 加法（内核 ≥ 1.29）——降级形态只在钉旧内核时成立' : false }, async () => {
  const env = await makeEnv({ usageInput: 85_000, bigResult: true, steps: 3 })
  try {
    await run(env)
    assert.deepEqual(shrinkSeqs(env), [], '步前检查不生效：既不修剪也不压缩')
  } finally { env.h.close() }
  const over = await makeEnv({ usageInput: 85_000, bigResult: true, steps: 1, throwAt: [1] })
  try {
    await run(over)
    const end = over.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.deepEqual([(end.meta as Record<string, unknown>)['reason'], (end.meta as Record<string, unknown>)['kind'], 'contextRetry' in (end.meta ?? {})], ['error', 'context-limit-suspect', false])
    assert.equal(over.atRequest.length, 1)
  } finally { over.h.close() }
})
