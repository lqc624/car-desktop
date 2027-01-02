/**
 * zb37：CR-2 可读进度——《桌面端连续执行与可读进度-详细设计-2026-12-18》§6.9 ~ §6.11、§10 T13 / T14 / T15 / T17 / T27。
 *
 * 事实本体在链：每个检查点的 turn/continuation.progress 记当时快照；运行时快照的 progress 是同一套计数的
 * 实时投影（宿主单一口径——与检查点叙事同源，屏面数字 = 链上数字）。渲染只做派生，不新增事实源。
 *
 * 口径：
 *  - 段头 / 检查点行 / 细分隔线只认带 runId + progress 的 CR-1 形态叙事与带 meta.source 的续轮 user 事件；
 *    旧链（12-17 之前的续段：叙事无 runId、user 事件无 meta）逐项按现状渲染（T14 / T27）；
 *  - 断点改判（R4）：Run 中间轮的 error/max-steps 仅当**紧随**同源 scheduled（或 wrapup）时不成失败块；
 *    退避等待中、被让位 / 止损、其后夹着别的实质事件 = 保持失败块；
 *  - 续轮消息不进问题地图（T17）；
 *  - Run 正常收口补一条 finished 叙事（设计 §6.9「每个检查点记录一份快照」的末检查点——CR-1 的 finish
 *    裁决原不落链，末轮的步数 / 调用 / 待办于是没有链上落点）；单轮即结束的普通回合不落（链形态不变）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as rp from '../src/renderer/run-progress.ts'
import { questionMapOf } from '../src/renderer/chat-search.ts'
import { groupToolRuns, sameItem, sameRows, type GroupRow } from '../src/renderer/chat-flow.ts'
import type { ChatItem, ToolCard } from '../src/renderer/chat-items.ts'
import type { RunBudgetKey, RunProgressState, SessionEventDTO } from '../src/shared/ipc-contract.ts'
import * as run from '../src/host-core/continuation-run.ts'
import { runProgressOf, runningToolOf } from '../src/host-core/runProgress.ts'
import { kernelPlanCompaction, kernelPruneToolResults } from '../src/host-core/turnCompact.ts'
import { SessionHandle, type AuthzResponse, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import type { HostModelFn, HostModelStep, HostToolDef } from '../src/host-core/types.ts'

// ────────────── 合成链 ──────────────

const BASE_TS = 1_700_000_000_000
interface Chain { events: SessionEventDTO[]; add(kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>): SessionEventDTO }
function chain(): Chain {
  const events: SessionEventDTO[] = []
  const add = (kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>) => {
    const e = { seq: events.length, ts: BASE_TS + events.length, actor: 'runtime', kind, turnId, payload, ...(meta ? { meta } : {}) } as unknown as SessionEventDTO
    events.push(e)
    return e
  }
  return { events, add }
}
const budgetOf = (rounds: number, steps: number): Record<RunBudgetKey, { used: number; max: number }> => ({
  rounds: { used: rounds, max: 16 }, steps: { used: steps, max: 512 }, wallClock: { used: 1000, max: 1_800_000 }, requests: { used: 0, max: 256 },
})
const prog = (o: Record<string, unknown>): Record<string, unknown> => ({
  round: 1, stepsInRound: 32, stepsTotal: 32, toolCalls: 30, writes: 0, todo: null, elapsedMs: 1000,
  usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }, ...o,
})
const CONT = 'turn/continuation'

/** 把另一条合成链接到本链后面（合成链各自从 seq 0 起——seq / ts 顺延，内容不变） */
function append(c: Chain, events: SessionEventDTO[]): void {
  for (const e of events) {
    const seq = c.events.length
    c.events.push({ ...e, seq, ts: BASE_TS + seq })
  }
}

/** k 轮的 Run：每轮 32 步（usage + 一张工具卡）后 max-steps 收口；末轮之后的叙事按 end 给 */
function runChain(end: 'finished' | 'stopped' | 'open', rounds = 3, base = 1): Chain {
  const c = chain()
  const id = (k: number): string => `T${base + k - 1}`
  for (let k = 1; k <= rounds; k++) {
    const t = id(k)
    if (k === 1) c.add('user', t, '做任务')
    else {
      c.add('system', id(k - 1), { type: CONT, outcome: 'scheduled', runId: id(1), round: k, sourceTurnId: id(k - 1), continuationTurnId: t, reason: 'max-steps', attempt: k, maxAttempts: 16, progress: prog({ round: k - 1, stepsTotal: 32 * (k - 1), toolCalls: 30 * (k - 1) }), budget: budgetOf(k - 1, 32 * (k - 1)) })
      c.add('user', t, `[自动续跑 · 第 ${k} 轮] …`, { source: 'continuation', runId: id(1), round: k, reason: 'max-steps' })
    }
    for (let s = 1; s <= 32; s++) {
      c.add('usage', t, { input: 100, output: 10 })
      c.add('toolCall', t, { id: `c-${k}-${s}`, tool: 'bash_run', args: { cmd: 'ls' } })
      c.add('toolResult', t, { id: `c-${k}-${s}`, result: 'ok' })
    }
    const last = k === rounds
    c.add('turnEnd', t, null, last && end === 'finished' ? { reason: 'completed' } : { reason: 'error', detail: 'max-steps', usage: { input: 3200, output: 320, requests: 32 } })
  }
  const t = id(rounds)
  if (end === 'finished') {
    c.add('system', t, { type: CONT, outcome: 'finished', runId: id(1), round: rounds, sourceTurnId: t, attempt: rounds, maxAttempts: 16, progress: prog({ round: rounds, stepsTotal: 32 * rounds, toolCalls: 30 * rounds, writes: 2, todo: { done: 5, total: 5, current: '终验' } }), budget: budgetOf(rounds, 32 * rounds) })
  } else if (end === 'stopped') {
    c.add('system', t, { type: CONT, outcome: 'stopped', runId: id(1), round: rounds, sourceTurnId: t, reason: 'max-steps', cause: 'max-steps', code: 'budget-rounds', message: '已达到连续执行的轮次上限（3/16 轮）', attempt: rounds, maxAttempts: 16, progress: prog({ round: rounds, stepsTotal: 32 * rounds, toolCalls: 30 * rounds }), budget: budgetOf(rounds, 32 * rounds) })
  }
  return c
}

// ────────────── 纯函数：链上派生 ──────────────

test('zb37-1 checkpointOf：CR-1 形态叙事（runId + progress）取全检查点事实；旧叙事（无 runId / 无 progress）→ null（调用方走旧文案）', () => {
  const c = runChain('finished', 2)
  const sched = c.events.find((e) => e.kind === 'system' && (e.payload as { outcome?: string })?.outcome === 'scheduled')!
  const f = rp.checkpointOf(sched)!
  assert.deepEqual([f.seq, f.outcome, f.runId, f.round, f.sourceTurnId, f.reason, f.code, f.stepsTotal, f.toolCalls, f.writes, f.todo], [sched.seq, 'scheduled', 'T1', 2, 'T1', 'max-steps', null, 32, 30, 0, null])
  assert.deepEqual(f.budget.rounds, { used: 1, max: 16 })
  const fin = rp.checkpointOf(c.events.at(-1)!)!
  assert.deepEqual([fin.outcome, fin.round, fin.stepsTotal, fin.writes, fin.todo], ['finished', 2, 64, 2, { done: 5, total: 5, current: '终验' }])
  const stopped = rp.checkpointOf(runChain('stopped', 2).events.at(-1)!)!
  assert.deepEqual([stopped.outcome, stopped.code, stopped.message], ['stopped', 'budget-rounds', '已达到连续执行的轮次上限（3/16 轮）'])
  // 出检查点行的只有 scheduled / finished；stopped 走止损文案（R7 / R9 归 CR-3）
  assert.deepEqual([rp.checkpointRowOf(sched), rp.checkpointRowOf(c.events.at(-1)!), rp.checkpointRowOf(runChain('stopped', 2).events.at(-1)!)].map((x) => x?.outcome ?? null), ['scheduled', 'finished', null])
  // 有 progress 但没有 runId（不成 Run 的叙事）同样 = null
  const noRun = chain()
  noRun.add('system', 'T1', { type: CONT, outcome: 'scheduled', sourceTurnId: 'T1', continuationTurnId: 'T2', progress: prog({}), budget: budgetOf(1, 32) })
  assert.equal(rp.checkpointOf(noRun.events[0]!), null)
  // 旧版续段叙事：无 runId / 无 progress
  assert.equal(rp.checkpointOf(c.events[0]!), null, '非叙事事件 → null')
  const legacy = chain()
  legacy.add('system', 'T1', { type: CONT, outcome: 'scheduled', sourceTurnId: 'T1', continuationTurnId: 'T2', reason: 'max-steps', attempt: 1, maxAttempts: 1 })
  assert.equal(rp.checkpointOf(legacy.events[0]!), null)
  const noProgress = chain()
  noProgress.add('system', 'T1', { type: CONT, outcome: 'scheduled', runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: 'T2' })
  assert.equal(rp.checkpointOf(noProgress.events[0]!), null)
})

test('zb37-2 runsOf：多轮 Run 归一个段（锚 = 首轮首条 user 事件）；各轮 turnId、末检查点与状态；单轮 / 旧链不登记（T14）', () => {
  const fin = runChain('finished', 3)
  const heads = rp.runsOf(fin.events)
  assert.equal(heads.size, 1)
  const head = heads.get(fin.events[0]!.seq)!
  assert.deepEqual([head.runId, head.seq, head.startTs, head.rounds, head.state], ['T1', fin.events[0]!.seq, fin.events[0]!.ts, ['T1', 'T2', 'T3'], 'finished'])
  assert.deepEqual([head.last!.outcome, head.last!.round, head.last!.stepsTotal], ['finished', 3, 96])
  const stopped = rp.runsOf(runChain('stopped', 2).events).values().next().value!
  assert.deepEqual([stopped.rounds, stopped.state, stopped.last!.outcome, stopped.last!.code], [['T1', 'T2'], 'stopped', 'stopped', 'budget-rounds'])
  // 链停在末轮执行中（或续轮被让位后无收口叙事）= 未收口
  const open = rp.runsOf(runChain('open', 2).events).values().next().value!
  assert.deepEqual([open.state, open.last!.outcome, open.last!.round], ['open', 'scheduled', 2])
  // 单轮即结束的普通回合：没有续轮叙事 → 不是 Run 段
  const single = chain()
  single.add('user', 'T1', '问'); single.add('assistant', 'T1', '答'); single.add('turnEnd', 'T1', null, { reason: 'completed' })
  assert.equal(rp.runsOf(single.events).size, 0)
  // 旧链：续段叙事无 runId、user 事件无 meta → 不登记（按现状渲染）
  const legacy = chain()
  legacy.add('user', 'T1', '旧任务'); legacy.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  legacy.add('system', 'T1', { type: CONT, outcome: 'scheduled', sourceTurnId: 'T1', continuationTurnId: 'T2', reason: 'max-steps', attempt: 1, maxAttempts: 1 })
  legacy.add('user', 'T2', '[自动续跑] 旧版续段')
  assert.equal(rp.runsOf(legacy.events).size, 0)
  assert.equal(rp.runsOf([]).size, 0)
  // 链不完整：只有一条预约且没约到下一轮（叙事缺 continuationTurnId）、或首轮首条 user 不在事件里 = 不成段
  const dangling = chain()
  dangling.add('user', 'T1', 'x'); dangling.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  dangling.add('system', 'T1', { type: CONT, outcome: 'scheduled', runId: 'T1', round: 2, sourceTurnId: 'T1', reason: 'max-steps', attempt: 2, maxAttempts: 16, progress: prog({}), budget: budgetOf(1, 32) })
  assert.equal(rp.runsOf(dangling.events).size, 0)
  const orphan = chain()
  orphan.events.push(...fin.events.slice(1))
  assert.equal(rp.runsOf(orphan.events).size, 0)
})

test('zb37-2b runsOf：多个 Run 各自成段；runTurnsOf 给出回合 → Run 与轮号的映射（R8 分组维度的数据源）', () => {
  // 合成链各自从 seq 0 起——接到后面时 seq / ts 顺延（段头表以首轮首条 user 的链 seq 为键）
  const c = chain()
  append(c, runChain('finished', 2).events)
  c.add('user', 'T9', '另一个任务'); c.add('assistant', 'T9', '答'); c.add('turnEnd', 'T9', null, { reason: 'completed' })
  append(c, runChain('stopped', 2, 10).events)
  assert.deepEqual([c.events[0]!.seq, c.events[c.events.length - 1]!.seq], [0, c.events.length - 1], 'seq 连续无重复')
  const heads = rp.runsOf(c.events)
  assert.equal(heads.size, 2, '两个 Run 各自成段')
  assert.deepEqual([...heads.keys()], [c.events.findIndex((e) => e.kind === 'user' && e.turnId === 'T1'), c.events.findIndex((e) => e.kind === 'user' && e.turnId === 'T10')])
  const turns = rp.runTurnsOf(heads)
  assert.deepEqual([turns.get('T1'), turns.get('T2'), turns.get('T10'), turns.get('T11'), turns.get('T9')], [{ runId: 'T1', round: 1 }, { runId: 'T1', round: 2 }, { runId: 'T10', round: 1 }, { runId: 'T10', round: 2 }, undefined])
  assert.deepEqual([...heads.values()].map((h) => h.state), ['finished', 'stopped'])
})

test('zb37-3 断点改判（R4 / T15）：max-steps 收口仅当紧随同源 scheduled / wrapup 时改判；夹着实质事件、被让位、退避未落链、别的收口 = 不改判', () => {
  const idxOf = (c: Chain, kind: string, turnId: string) => c.events.findIndex((e) => e.kind === kind && e.turnId === turnId)
  const ok = runChain('open', 2)
  assert.equal(rp.resumedMaxSteps(ok.events, idxOf(ok, 'turnEnd', 'T1')), true)
  // 中间夹着结算行 / 强制压缩 / 授权决策记录：仍算紧随
  const between = chain()
  between.add('user', 'T1', 'x'); between.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  between.add('system', 'T1', { type: 'settlement', hasUnknownOutcomes: false })
  between.add('turnEnd', 'authz:s:ro-tool:todo_write:c1', null, { decision: 'APPROVED', decidedBy: 'policy' })
  between.add('compact', 'compaction', '[摘要]')
  between.add('system', 'T1', { type: CONT, outcome: 'scheduled', runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: 'T2', progress: prog({}) })
  assert.equal(rp.resumedMaxSteps(between.events, 1), true)
  const wrapup = chain()
  wrapup.add('user', 'T1', 'x'); wrapup.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  wrapup.add('system', 'T1', { type: CONT, outcome: 'scheduled', wrapup: true, runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: 'T2', progress: prog({}) })
  assert.equal(rp.resumedMaxSteps(wrapup.events, 1), true)
  // 退避等待中：收口后暂无续轮叙事
  const pending = chain()
  pending.add('user', 'T1', 'x'); pending.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  assert.equal(rp.resumedMaxSteps(pending.events, 1), false)
  // 续轮被让位（withdrawn）= 没有续跑
  const withdrawn = chain()
  withdrawn.add('user', 'T1', 'x'); withdrawn.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  withdrawn.add('system', 'T1', { type: CONT, outcome: 'stopped', runId: 'T1', round: 1, sourceTurnId: 'T1', code: 'continuation-off', progress: prog({}) })
  assert.equal(rp.resumedMaxSteps(withdrawn.events, 1), false)
  // 收口与续轮叙事之间夹着别的回合的实质事件
  const late = chain()
  late.add('user', 'T1', 'x'); late.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  late.add('user', 'T5', '插话'); late.add('assistant', 'T5', '答')
  late.add('system', 'T1', { type: CONT, outcome: 'scheduled', runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: 'T2', progress: prog({}) })
  assert.equal(rp.resumedMaxSteps(late.events, 1), false)
  // 预约的是别的回合
  const other = chain()
  other.add('user', 'T1', 'x'); other.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  other.add('system', 'T7', { type: CONT, outcome: 'scheduled', runId: 'T7', round: 2, sourceTurnId: 'T7', continuationTurnId: 'T8', progress: prog({}) })
  assert.equal(rp.resumedMaxSteps(other.events, 1), false)
  // 不是 error/max-steps 收口：正常完成、别的 error、用户停止——即使后面有同源预约也不改判
  for (const meta of [{ reason: 'completed' }, { reason: 'error', detail: 'HTTP 500' }, { reason: 'aborted' }, { reason: 'max-tokens' }]) {
    const c = chain()
    c.add('user', 'T1', 'x'); c.add('turnEnd', 'T1', null, meta)
    c.add('system', 'T1', { type: CONT, outcome: 'scheduled', runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: 'T2', progress: prog({}) })
    assert.equal(rp.resumedMaxSteps(c.events, 1), false, JSON.stringify(meta))
  }
  // 旧版预约（无 runId / progress——没有检查点行承接信息）：不改判，保持失败块
  const legacySched = chain()
  legacySched.add('user', 'T1', 'x'); legacySched.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' })
  legacySched.add('system', 'T1', { type: CONT, outcome: 'scheduled', sourceTurnId: 'T1', continuationTurnId: 'T2', reason: 'max-steps' })
  assert.equal(rp.resumedMaxSteps(legacySched.events, 1), false)
  // 授权决策的 turnEnd、非收口事件 → false
  assert.equal(rp.resumedMaxSteps(ok.events, idxOf(ok, 'turnEnd', 'authz:x')), false)
  assert.equal(rp.resumedMaxSteps(ok.events, 0), false)
})

test('zb37-4 检查点行（R3）：✓ 检查点 · 第 N 步 · 已写 X 个文件 · 待办 D/T · 用量…；无写入 / 无待办不留空段；收口行带轮次与耗时', () => {
  const sched = rp.checkpointOf(runChain('open', 2).events.find((e) => e.kind === 'system' && (e.payload as { outcome?: string })?.outcome === 'scheduled')!)!
  assert.equal(rp.checkpointRowText(sched, null), '✓ 检查点 · 第 32 步 · 30 次工具调用')
  assert.equal(rp.checkpointRowText({ ...sched, writes: 3, todo: { done: 2, total: 5, current: 'x' } }, { input: 12345, output: 4500, cacheRead: 3200 }), '✓ 检查点 · 第 32 步 · 30 次工具调用 · 已写 3 个文件 · 待办 2/5 · 用量 in 12.3k / out 4500 / 缓存读 3200')
  assert.equal(rp.checkpointRowText({ ...sched, writes: 1 }, { input: 0, output: 0 }), '✓ 检查点 · 第 32 步 · 30 次工具调用 · 已写 1 个文件 · 用量 in 0 / out 0')
  const fin = rp.checkpointOf(runChain('finished', 3).events.at(-1)!)!
  assert.equal(rp.checkpointRowText(fin, null), '✓ 连续执行完成 · 第 3 轮 · 96 步 · 90 次工具调用 · 已写 2 个文件 · 待办 5/5 · 1 秒')
  assert.equal(rp.checkpointRowText({ ...fin, toolCalls: 90, elapsedMs: 311_000, writes: 0, todo: null }, null), '✓ 连续执行完成 · 第 3 轮 · 96 步 · 90 次工具调用 · 5 分 11 秒')
  // 源回合用量：从叙事位置向前找该回合自己的收口（中间轮的 max-steps 收口不出失败行——用量由检查点行承接）
  const open2 = runChain('open', 2)
  const at = open2.events.findIndex((e) => e.kind === 'system' && (e.payload as { outcome?: string })?.outcome === 'scheduled')
  assert.deepEqual(rp.sourceTurnUsage(open2.events, at, 'T1'), { input: 3200, output: 320, requests: 32 })
  assert.equal(rp.sourceTurnUsage(open2.events, at + 1, 'T1')!.output, 320, '位置在叙事之后也能找到')
  assert.deepEqual([rp.sourceTurnUsage(open2.events, at, 'T9'), rp.sourceTurnUsage(open2.events, 0, 'T1')], [null, null])
})

test('zb37-5 续轮细分隔线（R2）：只认 meta.source=continuation；文案 = 第 N 轮 · 成因，自动续跑；待执行 / 已让位如实标注', () => {
  const e = runChain('open', 3).events.find((x) => x.kind === 'user' && x.turnId === 'T2')!
  const fact = rp.contFactOf(e)!
  assert.deepEqual([fact.runId, fact.round, fact.reason, fact.prompt], ['T1', 2, 'max-steps', String(e.payload)])
  assert.equal(rp.runDividerText(fact, {}), '第 2 轮 · 达到单回合步数上限，自动续跑')
  assert.equal(rp.runDividerText(fact, { pending: true }), '第 2 轮 · 达到单回合步数上限，自动续跑 · 待执行')
  assert.equal(rp.runDividerText(fact, { retracted: true }), '第 2 轮 · 自动续跑已让位（你新发的消息先执行）')
  const retry = rp.contFactOf({ ...e, meta: { source: 'continuation', runId: 'T1', round: 3, reason: 'retryable-failure' } } as SessionEventDTO)!
  assert.equal(rp.runDividerText(retry, {}), '第 3 轮 · 上一轮请求失败，自动重试')
  assert.equal(rp.runDividerText(retry, { retracted: true, pending: true }), '第 3 轮 · 自动续跑已让位（你新发的消息先执行）')
  // 旧链 user 事件无 meta → null（调用方照常出用户气泡）
  assert.equal(rp.contFactOf(runChain('open', 2).events[0]!), null)
  assert.equal(rp.contFactOf({ ...e, meta: { source: 'user' } } as SessionEventDTO), null)
  assert.equal(rp.contFactOf({ ...e, meta: null } as SessionEventDTO), null)
  assert.equal(rp.continuationReasonLabel('max-tokens'), '输出达到长度上限')
  assert.equal(rp.continuationReasonLabel('whatever'), 'whatever')
})

test('zb37-6 续轮不进导航（T17）：问题地图条目数 = 真实用户消息数', () => {
  const items: ChatItem[] = [
    { kind: 'msg', seq: 0, role: 'user', text: '第一问', turnId: 'T1' },
    { kind: 'msg', seq: 5, role: 'user', text: '[自动续跑 · 第 2 轮] …', turnId: 'T2', cont: { runId: 'T1', round: 2, reason: 'max-steps', prompt: '[自动续跑 · 第 2 轮] …' } },
    { kind: 'msg', seq: 9, role: 'agent', text: '答' },
    { kind: 'msg', seq: 10, role: 'user', text: '第二问', turnId: 'T3' },
    { kind: 'msg', seq: 14, role: 'user', text: '[自动续跑 · 第 3 轮] …', turnId: 'T4', pending: true, cont: { runId: 'T1', round: 3, reason: 'max-steps', prompt: '[自动续跑 · 第 3 轮] …' } },
    { kind: 'msg', seq: 20, role: 'user', text: '已撤回的排队', turnId: 'T5', pending: true, retracted: true },
  ]
  const q = questionMapOf(items)
  assert.deepEqual(q.map((x) => [x.index, x.summary, x.seq]), [[1, '第一问', 0], [2, '第二问', 10]])
  // 无续轮消息的链：口径不变
  assert.equal(questionMapOf(items.filter((it) => !('cont' in it && it.cont))).length, 2)
})

test('zb37-7 预算占比：四维取最大、向下取整；任一维 ≥ 80% 转琥珀（恰 80% 转、79.9% 不转）；无可用上限 = null', () => {
  const b = (rounds: number, steps: number, wall: number, req: number) => ({ rounds: { used: rounds, max: 16 }, steps: { used: steps, max: 512 }, wallClock: { used: wall, max: 1_800_000 }, requests: { used: req, max: 256 } })
  assert.deepEqual([rp.budgetRatio(b(3, 96, 311_000, 60)), rp.budgetPct(b(3, 96, 311_000, 60))], [60 / 256, 23], '请求数维 60/256 最紧')
  assert.equal(rp.budgetPct(b(15, 100, 100, 100)), 93, '轮次维 15/16 = 93.75% → 93')
  assert.equal(rp.budgetPct({ steps: { used: 409, max: 512 } }), 79, '步数维 409/512 = 79.88% → 79（不进位）')
  assert.equal(rp.budgetAmber({ steps: { used: 409, max: 512 } }), false)
  assert.equal(rp.budgetAmber({ steps: { used: 410, max: 512 } }), true, '410/512 = 80.08% ≥ 80%')
  assert.equal(rp.budgetAmber({ steps: { used: 409.6, max: 512 } }), true, '恰 80%')
  assert.equal(rp.budgetAmber({ steps: { used: 409.5, max: 512 } }), false, '79.98%')
  assert.equal(rp.budgetPct({ rounds: { used: 20, max: 16 } }), 125, '超预算如实 >100')
  assert.deepEqual([rp.budgetRatio(null), rp.budgetPct(undefined), rp.budgetAmber({})], [null, null, false])
  assert.deepEqual([rp.budgetRatio({ steps: { used: 5, max: 0 } }), rp.budgetRatio({ steps: { used: 5, max: -1 } })], [null, null])
  assert.equal(rp.BUDGET_AMBER_RATIO, 0.8)
})

test('zb37-8 时长：秒 / 分秒 / 时分；非法 = —', () => {
  assert.deepEqual([0, 999, 1000, 32_000, 311_000, 3_600_000, 3_783_000, 86_400_000].map(rp.formatRunClock), ['0 秒', '0 秒', '1 秒', '32 秒', '5 分 11 秒', '1 小时', '1 小时 3 分', '24 小时'])
  assert.equal(rp.formatRunClock(-5), '—')
  assert.equal(rp.formatRunClock(Number.NaN), '—')
})

test('zb37-9 段头（R1）：执行中取运行时快照、时长随 tick 续走；未在执行取链上末检查点（已完成 / 已止损 / 未收口）', () => {
  const fin = rp.runsOf(runChain('finished', 3).events).values().next().value!
  const done = rp.runHeadView(fin, null, BASE_TS + 9_999_999, null)
  assert.deepEqual([done.state, done.round, done.steps, done.toolCalls, done.elapsedMs, done.pct, done.amber], ['已完成', 3, 96, 90, 1000, 18, false])
  assert.equal(rp.runHeadText(done), '已完成 · 第 3 轮 · 96 步 · 90 次工具调用 · 1 秒 · 预算 18%')
  const stopped = rp.runsOf(runChain('stopped', 2).events).values().next().value!
  assert.equal(rp.runHeadView(stopped, null, BASE_TS, null).state, '已止损')
  assert.equal(rp.runHeadView(rp.runsOf(runChain('open', 2).events).values().next().value!, null, BASE_TS, null).state, '未收口')
  const live: RunProgressState = {
    runId: 'T1', round: 3, step: 12, stepsTotal: 96, toolCalls: 67, writes: 4, todo: { done: 2, total: 5, current: 'x' }, elapsedMs: 300_000,
    budget: { rounds: { used: 3, max: 16 }, steps: { used: 96, max: 512 }, wallClock: { used: 300_000, max: 1_800_000 }, requests: { used: 96, max: 256 } },
    activity: { kind: 'tool', label: 'bash_run', since: 1 }, phase: 'running-tool',
  }
  const now = BASE_TS + 5_000_000
  const runtimeTs = now - 11_000
  const v = rp.runHeadView(fin, live, now, runtimeTs)
  assert.deepEqual([v.state, v.round, v.steps, v.toolCalls, v.elapsedMs, v.pct, v.amber], ['执行中', 3, 96, 67, 311_000, 37, false])
  assert.equal(rp.runHeadText(v), '执行中 · 第 3 轮 · 96 步 · 67 次工具调用 · 5 分 11 秒 · 预算 37%')
  // 两轮之间（续轮排队 / 退避等待）
  assert.equal(rp.runHeadView(fin, { ...live, round: 4, step: 0, activity: null, phase: 'checkpoint' }, now, runtimeTs).state, '续轮排队中')
  // 快照属于别的 Run（切会话 / 旧快照）= 不当作本段的实时态
  assert.equal(rp.runHeadView(fin, { ...live, runId: 'T99' }, now, runtimeTs).state, '已完成')
  // 预算 ≥ 80%：琥珀
  const hot = rp.runHeadView(fin, { ...live, budget: { ...live.budget, rounds: { used: 13, max: 16 } } }, now, runtimeTs)
  assert.deepEqual([hot.pct, hot.amber, rp.runHeadText(hot)], [81, true, '执行中 · 第 3 轮 · 96 步 · 67 次工具调用 · 5 分 11 秒 · 预算 81%'])
  // 快照时刻缺席：时长停在快照值
  assert.equal(rp.runHeadView(fin, live, now, null).elapsedMs, 300_000)
  assert.equal(rp.runHeadView(fin, { ...live, round: 2, phase: 'awaiting-authz' }, now, runtimeTs).state, '等待授权')
  // 链上无检查点（首轮执行中）
  const fresh = { runId: 'T1', seq: 0, startTs: BASE_TS, rounds: ['T1'], last: null, state: 'open' as const }
  assert.equal(rp.runHeadText(rp.runHeadView(fresh, { ...live, round: 1, stepsTotal: 3, toolCalls: 2, elapsedMs: 0 }, BASE_TS + 4000, BASE_TS)), '执行中 · 第 1 轮 · 3 步 · 2 次工具调用 · 4 秒 · 预算 37%')
})

test('zb37-10 当前活动（R5）：动词 + 持续时间；单个工具超 60 秒追加可停止；无活动 = null', () => {
  assert.deepEqual(rp.activityView({ kind: 'tool', label: 'bash_run', since: 1000 }, 13_000), { text: '正在执行 bash_run · 已 12 秒', stoppable: false, kind: 'tool' })
  assert.equal(rp.activityView({ kind: 'tool', label: 'bash_run', since: 0 }, 60_000)!.stoppable, false, '恰 60 秒不提示')
  assert.equal(rp.activityView({ kind: 'tool', label: 'bash_run', since: 0 }, 60_001)!.stoppable, true, '超过 60 秒')
  assert.equal(rp.activityView({ kind: 'tool', label: 'fs_read', since: -5000 }, 1000)!.text, '正在执行 fs_read · 已 6 秒')
  assert.deepEqual(rp.activityView({ kind: 'thinking', label: '思考中', since: 0 }, 8000), { text: '思考中 · 已 8 秒', stoppable: false, kind: 'thinking' })
  assert.equal(rp.activityView({ kind: 'thinking', label: '压缩上下文', since: 0 }, 8000)!.text, '压缩上下文 · 已 8 秒')
  assert.equal(rp.activityView({ kind: 'thinking', label: '思考中', since: 0 }, 70_000)!.stoppable, false, '思考（含旁路摘要请求）再久也不给「可停止」——只有工具卡才给')
  assert.equal(rp.activityView(null, 8000), null)
  assert.equal(rp.ACTIVITY_STOP_HINT_MS, 60_000)
})

test('zb37-11 状态面板摘要（R6）：第 N 轮 · M 步；检查点相 = 即将执行的轮号', () => {
  const base: RunProgressState = {
    runId: 'T1', round: 3, step: 12, stepsTotal: 96, toolCalls: 67, writes: 4, todo: { done: 2, total: 5, current: 'x' }, elapsedMs: 300_000,
    budget: { rounds: { used: 3, max: 16 }, steps: { used: 96, max: 512 }, wallClock: { used: 300_000, max: 1_800_000 }, requests: { used: 96, max: 256 } },
    activity: null, phase: 'checkpoint',
  }
  assert.deepEqual([rp.progressSummary(base), rp.progressSummary({ ...base, phase: 'running-tool' })], ['第 3 轮 · 96 步', '第 3 轮 · 96 步'])
  assert.deepEqual([rp.phaseLabel('thinking'), rp.phaseLabel('running-tool'), rp.phaseLabel('awaiting-authz'), rp.phaseLabel('awaiting-answer'), rp.phaseLabel('checkpoint')], ['执行中', '执行中', '等待授权', '等待作答', '续轮排队中'])
})

test('zb37-11b 分组带 Run 维度（R8）：同一 Run 各轮的工具组各带 runId 与轮号；不传映射 = 无（旧口径不变）；段边界仍在回合边界', () => {
  const card = (seq: number, turnId: string): ChatItem => ({ kind: 'tool', seq, card: { callId: `c${seq}`, tool: 'bash_run', args: null, argsPreview: '', authz: null, result: 'ok', error: null, seq, turnId, callTs: 0, running: false } as ToolCard })
  const items: ChatItem[] = [card(1, 'T1'), card(2, 'T1'), card(3, 'T2'), card(4, 'T2')]
  const plain = groupToolRuns(items) as GroupRow[]
  assert.deepEqual(plain.map((g) => [g.turnId, g.cardCount, g.run]), [['T1', 2, undefined], ['T2', 2, undefined]])
  const heads = rp.runsOf(runChain('open', 3).events)
  const withRun = groupToolRuns(items, { runOf: (t) => rp.runTurnsOf(heads).get(t) }) as GroupRow[]
  assert.deepEqual(withRun.map((g) => [g.turnId, g.run!.runId, g.run!.round]), [['T1', 'T1', 1], ['T2', 'T1', 2]])
  // 映射里没有的回合（Run 之外的普通工具环）不带 Run 维度
  const outsider = groupToolRuns([card(1, 'T7'), card(2, 'T7')], { runOf: (t) => rp.runTurnsOf(heads).get(t) }) as GroupRow[]
  assert.equal(outsider[0]!.run, undefined)
  // 行等值判据带 Run 维度：同一批卡带不带 Run 映射 = 行变化（组头轮次标要重渲）；等值重建不判变化
  const mapped = (t: string) => rp.runTurnsOf(heads).get(t)
  assert.equal(sameRows(groupToolRuns(items, { runOf: mapped }), groupToolRuns(items, { runOf: mapped })), true)
  assert.equal(sameRows(groupToolRuns(items, { runOf: mapped }), plain), false, 'Run 维度有无 = 行变化')
  // 行模型三项新事实按值比较：续轮事实（气泡 ⇄ 细分隔线）/ 段头（收口态）/ 检查点事实
  type Msg = Extract<ChatItem, { kind: 'msg' }>
  type Lin = Extract<ChatItem, { kind: 'line' }>
  const u = (extra: Partial<Msg>): ChatItem => ({ kind: 'msg', seq: 5, role: 'user', text: 'x', turnId: 'T2', ...extra })
  const l = (extra: Partial<Lin>): ChatItem => ({ kind: 'line', seq: 7, tone: 'ok', text: 'x', ...extra })
  const cont = { runId: 'T1', round: 2, reason: 'max-steps', prompt: 'x' }
  assert.deepEqual([sameItem(u({ cont }), u({ cont })), sameItem(u({ cont }), u({})), sameItem(u({ cont }), u({ cont: { ...cont, round: 3 } })), sameItem(u({ cont: { ...cont, prompt: 'y' } }), u({ cont }))], [true, false, false, false])
  const head = rp.runsOf(runChain('open', 2).events).values().next().value!
  assert.deepEqual([sameItem(u({ runHead: head }), u({ runHead: { ...head, rounds: [...head.rounds] } })), sameItem(u({ runHead: head }), u({ runHead: { ...head, state: 'finished' } })), sameItem(u({ runHead: head }), u({ runHead: { ...head, last: null } })), sameItem(u({ runHead: head }), u({ runHead: { ...head, rounds: ['T1', 'T9'] } }))], [true, false, false, false])
  const fact = head.last!
  assert.deepEqual([sameItem(l({ checkpoint: fact }), l({ checkpoint: { ...fact } })), sameItem(l({ checkpoint: fact }), l({})), sameItem(l({ checkpoint: fact }), l({ checkpoint: { ...fact, stepsTotal: fact.stepsTotal + 1 } })), sameItem(l({ checkpoint: fact }), l({ checkpoint: { ...fact, budget: { ...fact.budget, steps: { used: fact.budget.steps.used + 1, max: fact.budget.steps.max } } } }))], [true, false, false, false])
})

// ────────────── 静态门：接线核到调用行 ──────────────

/** 读源并归一行尾：静态门只认源码内容、不认行尾——CI 的 Windows checkout 是 CRLF，本地工作树多为 LF（0.26.0 发版时 CI 抓出的假红） */
const srcText = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('zb37-12 静态门：投影与渲染接线（buildChatItems 三处分支 / 问题地图过滤 / 聊天流三种新行 / 状态面板 / 上下文）', () => {
  const app = srcText('../src/renderer/App.tsx')
  const stream = srcText('../src/renderer/ChatStream.tsx')
  const search = srcText('../src/renderer/chat-search.ts')
  const flow = srcText('../src/renderer/chat-flow.ts')
  const css = srcText('../src/renderer/styles.css')
  // 投影：续轮 user 事件带来源事实；Run 段头挂在首轮首条 user 行；段头表与事件同 memo、投影与分组共用
  assert.match(app, /const cont = contFactOf\(e\)/, 'user 分支派生续轮事实')
  assert.match(app, /runHeads\.get\(e\.seq\)/, 'Run 段头锚到链 seq')
  assert.match(app, /\.\.\.\(cont \? \{ cont \} : \{\}\),\s*\n\s*\.\.\.\(runHead \? \{ runHead \} : \{\}\),/, '两项事实都落到 user 行模型')
  assert.match(app, /const runHeads = useMemo\(\(\) => runsOf\(events\), \[events\]\)/, '段头映射按事件 memo')
  assert.match(app, /const runTurns = useMemo\(\(\) => runTurnsOf\(runHeads\), \[runHeads\]\)/, '回合 → Run 映射')
  assert.match(app, /buildChatItems\(events, [^\n]*, showThinking, runHeads\), \[events, activeTurnId, sendInFlight, showThinking, runHeads\]\)/, '投影吃同一份段头表')
  // 断点改判：紧随续轮的 max-steps 收口不出失败行（检查点行承接用量）——判据在收口行入模型之前
  assert.match(app, /if \(resumedMaxSteps\(events, i\)\) continue\n/)
  assert.ok(app.indexOf('if (resumedMaxSteps(events, i)) continue') < app.indexOf('const failure = turnFailureView(meta)'), '改判先于失败块入模型')
  // 检查点行：CR-1 形态的 scheduled / finished 走新行（排在旧续段分支之前）；旧叙事保持旧文案
  assert.match(app, /else if \(type === 'turn\/continuation' && checkpointRowOf\(e\)\) \{\s*\n\s*const checkpoint = checkpointRowOf\(e\)!/, 'CR-1 形态叙事先出检查点行')
  assert.match(app, /text: checkpointRowText\(checkpoint, checkpoint\.outcome === 'scheduled' \? sourceTurnUsage\(events, i, checkpoint\.sourceTurnId\) : null\)[^\n]*\n\s*checkpoint,/, '检查点行文案（scheduled 带源回合用量）+ 事实随行')
  // CR-3 起续段叙事的文案单点在 run-progress.ts（continuationLineText——止损行与旧叙事分支共用一个源）
  assert.match(srcText('../src/renderer/run-progress.ts'), /已落链排队，继续执行而非等待追问/, '旧版续段叙事仍按现状渲染')
  assert.match(app, /text: continuationLineText\(p\)/, 'App 的续段叙事行消费同一文案源')
  assert.match(app, /else if \(type === 'turn\/continuation'\) \{/, 'stopped / 旧叙事分支仍在')
  // 问题地图：续轮消息不进导航
  assert.match(search, /it\.cont \|\| /, 'questionMapOf 跳过续轮消息')
  // 聊天流：细分隔线取代气泡（先于一切气泡动作条）/ 段头 / 检查点行 + 分组轮次标
  for (const testid of ['run-head', 'run-divider', 'run-checkpoint']) assert.match(stream, new RegExp(`data-testid="${testid}"`), testid)
  assert.match(stream, /if \(item\.cont\) return <RunDivider item=\{item\} cont=\{item\.cont\} \/>/, '续轮 user 事件不出气泡')
  assert.ok(stream.indexOf('if (item.cont) return <RunDivider') < stream.indexOf('data-testid={`fork-at-${item.seq}`}'), '细分隔线先于气泡动作条')
  assert.match(stream, /\{item\.runHead && <RunHeadRow head=\{item\.runHead\} \/>}/, '段头挂在 user 行之前')
  assert.match(stream, /if \(item\.checkpoint\) return <CheckpointRow item=\{item\} \/>/, '检查点行')
  assert.match(stream, /runDividerText\(cont, \{ pending: item\.pending === true, retracted \}\)/, '细分隔线文案走纯函数（待执行 / 已让位如实）')
  assert.match(stream, /const view = runHeadView\(head, isLive \? live\.progress : null, now, live\.ts\)\s*\n\s*return \(/, '段头文案走纯函数（仅本 Run 的快照算实时值）')
  assert.match(stream, /const isLive = live\.progress !== null && live\.progress\.runId === head\.runId/)
  assert.match(stream, /export const RunProgressContext = createContext<RunProgressLive>\(\{ progress: null, ts: null \}\)/)
  assert.match(stream, /\{row\.run && <span className="tg-round">第 \{row\.run\.round\} 轮<\/span>\}/, '工具组带轮次标（R8）')
  // 状态面板：轮次 / 步数 / 预算环 + 当前活动 + 可停止（与输入区停止同一入口）；两轮之间面板不收起
  assert.match(app, /data-testid="run-budget"/)
  assert.match(app, /data-testid="run-progress">\{progressSummary\(runProgress\)\}<\/span>/, '摘要文案走纯函数')
  assert.match(app, /\{runProgress && runPct !== null && \(\s*\n\s*<RunBudgetRing/, '预算环受「有 Run 且有可用上限」双重闸')
  assert.match(app, /\(busy \|\| activeTaskCount > 0 \|\| runProgress != null\) && <span className="sp-spin" \/>/, '两轮之间转圈不停（Run 仍在进行）')
  assert.match(app, /<RunBudgetRing pct=\{runPct\} amber=\{budgetAmber\(runProgress\.budget\)\} \/>/)
  assert.match(app, /strokeDashoffset=\{RING_CIRCUMFERENCE \* \(1 - ratio\)\}/)
  assert.match(app, /const runActivity = runProgress \? activityView\(runProgress\.activity, nowTick\) : null/)
  assert.match(app, /data-testid="run-activity"/)
  assert.match(app, /data-testid="activity-stop"/, '单个工具超时 → 可停止入口')
  assert.match(app, /\{runActivity\.stoppable && \([\s\S]{0,400}?void stop\(\)/, '可停止走既有停止入口')
  assert.match(app, /\(busy \|\| taskRows\.length > 0 \|\| runProgress != null\) && \(/, '两轮之间面板仍在')
  // 0.28（zb45）：展开态不再随忙态自动展开——走纯函数 taskPanelExpandedOf（手动点开 / always 的展开态跨回合保持；判据见 zb45-1）
  assert.match(app, /const taskPanelExpanded = taskPanelExpandedOf\(taskPanelPolicy, taskPanelOpen\)/, '展开态 = 纯函数（手动开合 / 策略）')
  // 运行时进度经上下文进聊天流；实时值按快照引用 memo
  assert.match(app, /const runProgressLive = useMemo\(\(\) => \(\{ progress: runtime\?\.progress \?\? null, ts: runtime\?\.ts \?\? null \}\), \[runtime\]\)/)
  assert.match(app, /<RunProgressContext\.Provider value=\{runProgressLive\}>\s*\n\s*<ChatStream /, '上下文包住聊天流')
  // 0.28：切会话重挂聊天流——逐行 UI 态（工具组展开 / 思考块等）以 seq 为键，不同会话同 seq 会复用实例继承状态
  assert.match(app, /<ChatStream rows=\{flowRows\} key=\{openId \?\? ''\} /, 'key = 会话 id（跨会话不继承工具组展开态）')
  assert.match(stream, /const live = useContext\(RunProgressContext\)/)
  // 分组：Run 维度由 runTurnsOf 的映射供给
  assert.match(app, /groupToolRuns\(windowed, \{ enabled: groupTools, activeTurnId:[^\n]*runOf: \(turnId\) => runTurns\.get\(turnId\) \}\)/)
  assert.match(flow, /run\?: RunSeg/, 'GroupRow 的 Run 维度')
  // 样式：三种新行是列向 flex 容器的直接子元素——显式不收缩；预算环琥珀态
  for (const cls of ['.run-head', '.run-divider', '.line.run-checkpoint']) {
    const rule = css.slice(css.indexOf(`${cls} {`))
    assert.ok(rule.length > 0, cls)
    assert.match(rule.slice(0, rule.indexOf('}')), /flex-shrink: 0;/, `${cls} 不收缩`)
  }
  assert.match(css, /\.run-ring\.amber \.ring-value \{ stroke: #b97d10; \}/)
  for (const cls of ['.run-head.amber', '.subagent-panel .sp-activity', '.tg-round']) assert.ok(css.includes(`${cls} {`) || css.includes(`${cls}.`), cls)
})

test('zb37-12b 宿主接线静态门：service 给句柄接进度推送；链事件落链即进度变更点；请求起止与旁路摘要登记活动（旁路摘要的行为路径需内核 ≥ 1.29——见 zb37-21）', () => {
  const read = srcText
  const service = read('../src/host-core/service.ts')
  const handle = read('../src/host-core/session-handle.ts')
  assert.match(service, /onProgressChange: \(\) => emitRuntimeFor\(sessionId\),/, '进度推送与既有快照推送同一出口')
  assert.match(handle, /this\.deps\.emitEvent\(this\.sessionId, event\)\r?\n\s*this\.onChainEvent\(event\)/, '链事件落链后即进度变更点')
  assert.match(handle, /if \(!this\.busy && this\.queuedContinuation\(\) === null && !this\.acceptanceInFlight && !this\.boundaryHold\) return undefined/, '两轮之间仍出投影（VB 批：验收在途 / 边界 hold 期间同样出投影）')
  assert.match(handle, /if \(!this\.busy && !this\.queuePaused\) void this\.pump\(\)/, '（既有）退避到期起泵不变')
  assert.match(handle, /this\.modelFn = \(\) => \{\r?\n\s*const token = \+\+this\.requestToken\r?\n\s*this\.requestSince = Date\.now\(\)\r?\n\s*this\.requestProgressChange\(\)/, '请求起点登记在模型回调包装里并推进度')
  assert.match(handle, /const clear = \(\): void => this\.clearRequest\(token\)\r?\n\s*pending\.then\(clear, clear\)\r?\n\s*return pending/, '包装只观察：清除挂在 promise 上，返回的仍是模型自己的 promise')
  assert.match(handle, /this\.sideWork = \{ label: SIDE_WORK_COMPACTION, since: Date\.now\(\) \}\r?\n\s*this\.requestProgressChange\(\)/, '旁路摘要开始即登记活动并推进度')
  assert.match(handle, /finally \{\r?\n\s*this\.sideWork = null\r?\n\s*this\.requestProgressChange\(\)/, '旁路摘要结束清活动并推进度')
  assert.match(handle, /queued: this\.busy \? null : this\.queuedContinuation\(\),\r?\n\s*sideWork: this\.sideWork,/, '投影吃到两轮之间与旁路活动')
  assert.match(handle, /\.\.\.\(progress \? \{ progress \} : \{\}\),\r?\n\s*ts:/, '快照只在有 Run 时带 progress')
})

// ────────────── 宿主纯函数：快照投影 ──────────────

test('zb37-13 runProgressOf：执行中（工具在跑 / 请求在途 / 等授权 / 等作答 / 旁路摘要）、两轮之间（checkpoint）、空闲 = undefined；运行中工具卡判定', () => {
  // T2 执行中：去掉合成链里 T2 的收口（真实链上收口之后不会再有该回合的事件——turnEnd 用量一旦在，步数即以它为准）
  const open = runChain('open', 2)
  const cut = open.events.findIndex((e) => e.kind === 'turnEnd' && e.turnId === 'T2')
  const c = chain()
  c.events.push(...open.events.slice(0, cut))
  const landed = c.events.filter((e) => e.turnId === 'T2' && e.kind === 'usage').length
  const t1 = 32
  const budget = run.factoryContinuationSettings().budget
  const base = { events: c.events, budget, now: BASE_TS + 60_000, activeTurnId: 'T2', requestSince: null, pendingAuthz: 0, pendingQuestions: 0, queued: null, sideWork: null }
  // T2 末尾再落一步 + 一张在跑的卡
  const running = chain()
  running.events.push(...c.events)
  running.add('usage', 'T2', { input: 1, output: 1 })
  running.add('toolCall', 'T2', { id: 'live', tool: 'bash_run', args: { cmd: 'npm test' } })
  const steps = landed + 1
  const p = runProgressOf({ ...base, events: running.events })!
  assert.deepEqual([p.runId, p.round, p.step, p.stepsTotal, p.toolCalls, p.phase, p.activity], ['T1', 2, steps, t1 + steps, 32 * 2 + 1, 'running-tool', { kind: 'tool', label: 'bash_run', since: running.events.at(-1)!.ts }])
  assert.deepEqual([p.budget.rounds, p.budget.steps, p.budget.wallClock.used], [{ used: 2, max: budget.maxRounds }, { used: t1 + steps, max: budget.maxSteps }, 60_000])
  assert.equal(p.writes, 0)
  assert.equal(p.elapsedMs, 60_000)
  // 授权中间记录（APPROVED · granted=true）不是最终结果——卡仍在跑
  const mid = chain()
  mid.events.push(...running.events)
  mid.add('toolResult', 'T2', { id: 'live', error: 'authorization-denied', granted: true })
  assert.deepEqual(runningToolOf(mid.events, 'T2'), runningToolOf(running.events, 'T2'))
  assert.equal(runProgressOf({ ...base, events: mid.events, pendingAuthz: 1 })!.phase, 'awaiting-authz')
  // 最终结果落地 = 不在跑
  const done = chain()
  done.events.push(...mid.events)
  done.add('toolResult', 'T2', { id: 'live', result: 'ok' })
  assert.equal(runningToolOf(done.events, 'T2'), null)
  // 别的回合留下的无结果调用不算本回合的活动（被中止的回合常有半截卡）；并行调用里后到的一方结果不清掉仍在途的那张
  const foreign = chain()
  foreign.add('user', 'T0', '旧任务'); foreign.add('usage', 'T0', { input: 1, output: 1 }); foreign.add('toolCall', 'T0', { id: 'half', tool: 'bash_run', args: { cmd: 'sleep 100' } })
  append(foreign, c.events)
  assert.deepEqual([runningToolOf(foreign.events, 'T2'), runProgressOf({ ...base, events: foreign.events })!.phase], [null, 'thinking'])
  const par = chain()
  par.events.push(...c.events)
  par.add('usage', 'T2', { input: 1, output: 1 })
  par.add('toolCall', 'T2', { id: 'a', tool: 'fs_read', args: { path: 'a' } })
  par.add('toolCall', 'T2', { id: 'b', tool: 'bash_run', args: { cmd: 'ls' } })
  par.add('toolResult', 'T2', { id: 'a', result: 'ok' })
  assert.equal(runningToolOf(par.events, 'T2')!.tool, 'bash_run', 'a 已出结果，b 仍在途')
  par.add('toolResult', 'T2', { id: 'b', result: 'ok' })
  assert.equal(runningToolOf(par.events, 'T2'), null)
  // 请求在途：本轮第几步计入在途那一步、活动 = 思考中（起点 = 请求起点）；累计只算已落链的请求
  const think = runProgressOf({ ...base, requestSince: BASE_TS + 59_000 })!
  assert.deepEqual([think.step, think.stepsTotal, think.phase, think.activity], [landed + 1, t1 + landed, 'thinking', { kind: 'thinking', label: '思考中', since: BASE_TS + 59_000 }])
  assert.equal(runProgressOf({ ...base, events: running.events, requestSince: BASE_TS + 59_000 })!.step, steps + 1, '工具在跑且请求在途（并行调用）同样计入在途那一步')
  // 等待卡优先
  assert.equal(runProgressOf({ ...base, events: running.events, pendingQuestions: 1 })!.phase, 'awaiting-answer')
  // 回合内旁路工作（检查点摘要请求）：没有请求也没有工具在跑时的活动
  const side = runProgressOf({ ...base, sideWork: { label: '压缩上下文', since: BASE_TS + 59_500 } })!
  assert.deepEqual([side.phase, side.activity], ['thinking', { kind: 'thinking', label: '压缩上下文', since: BASE_TS + 59_500 }])
  // 两轮之间：续轮排队 / 退避等待——轮号 = 即将执行的轮，本轮步数 0
  const between = runProgressOf({ ...base, activeTurnId: null, queued: { sourceTurnId: 'T2', upcomingRound: 3 } })!
  assert.deepEqual([between.runId, between.round, between.step, between.stepsTotal, between.phase, between.activity], ['T1', 3, 0, t1 + landed, 'checkpoint', null])
  assert.equal(between.budget.rounds.used, 2, '轮次预算已用 = 已执行的轮数')
  // 空闲：无投影（快照不带 progress 键）
  assert.equal(runProgressOf({ ...base, activeTurnId: null }), undefined)
  assert.equal(runProgressOf({ ...base, activeTurnId: null, requestSince: 1, sideWork: { label: 'x', since: 1 } }), undefined)
})

test('zb37-14 runProgressOf 计数与检查点叙事同源：成功写入计 writes、被拒不计；todo 取本 Run 最近一次 todo_write', () => {
  const c = chain()
  c.add('user', 'T1', '做任务')
  const step = (id: string, tool: string, args: unknown, result: unknown) => {
    c.add('usage', 'T1', { input: 10, output: 2 })
    c.add('toolCall', 'T1', { id, tool, args })
    c.add('toolResult', 'T1', { id, ...result })
  }
  step('w1', 'fs_write', { path: 'a.txt' }, { result: { ok: true } })
  step('w2', 'fs_write', { path: 'b.txt' }, { error: 'authorization-denied', granted: false })
  step('w3', 'fs_delete', { path: 'c.txt' }, { error: 'boom' })
  step('t1', 'todo_write', { todos: [{ content: '甲', status: 'done' }, { content: '乙', status: 'in_progress' }, { content: '丙', status: 'pending' }] }, { result: { ok: true } })
  const p = runProgressOf({ events: c.events, budget: run.factoryContinuationSettings().budget, now: BASE_TS + 5_000, activeTurnId: 'T1', requestSince: null, pendingAuthz: 0, pendingQuestions: 0, queued: null, sideWork: null })!
  assert.deepEqual([p.runId, p.round, p.writes, p.toolCalls, p.todo, p.step], ['T1', 1, 1, 4, { done: 1, total: 3, current: '乙' }, 4], '步数 = usage 事件数（一次请求一步）；成功写入 1 次、被拒与出错不计')
})

test('zb37-15 runClosing：多轮 Run 的末检查点事实（run / progress / budget）；单轮 = null（普通回合不落收口叙事）', () => {
  const fin = runChain('finished', 3)
  // 去掉合成链里的 finished 叙事，模拟「刚收口、尚未落叙事」的时刻
  const live = chain()
  live.events.push(...fin.events.slice(0, -1))
  const closing = run.runClosing(live.events, 'T3', run.factoryContinuationSettings().budget, BASE_TS + 500_000)!
  assert.deepEqual([closing.run.runId, closing.run.round, closing.progress.round, closing.progress.stepsInRound, closing.progress.stepsTotal, closing.progress.toolCalls, closing.progress.writes, closing.progress.elapsedMs], ['T1', 3, 3, 32, 96, 96, 0, 500_000 - live.events[0]!.ts + BASE_TS])
  assert.deepEqual(closing.budget, { rounds: { used: 3, max: 16 }, steps: { used: 96, max: 512 }, wallClock: { used: 500_000 - live.events[0]!.ts + BASE_TS, max: 1_800_000 }, requests: { used: 96, max: 256 } })
  const single = chain()
  single.add('user', 'T1', '问'); single.add('assistant', 'T1', '答'); single.add('turnEnd', 'T1', null, { reason: 'completed' })
  assert.equal(run.runClosing(single.events, 'T1', run.factoryContinuationSettings().budget, BASE_TS), null)
})

// ────────────── 句柄级：真实 SessionHandle + 假模型 ──────────────

interface Env {
  h: SessionHandle
  dir: string
  /** 各回合的模型调用序（去重） */
  calls: string[]
  /** 各回合的模型请求数——独立于链派生的步数统计 */
  modelCalls: Record<string, number>
  progressPushes: number
  runtimePushes: number
  /** 每次进度变更推送时的 progress 投影（undefined = 当时无 Run 在跑） */
  trail: Array<RunProgressState | undefined>
  /** 既有快照变更点（onRuntimeChange）推送时的 progress 投影——两轮之间的「续轮已排队、尚未起跑」只在这一路出现 */
  rtTrail: Array<RunProgressState | undefined>
  pendings: unknown[]
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(fn: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 6000
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(10)
  }
}
function makeEnv(
  model: (e: Env) => HostModelFn,
  settings?: run.ContinuationSettings,
  opts: { tools?: HostToolDef[]; authz?: () => Promise<{ response: AuthzResponse }>; extra?: Partial<SessionHandleDeps> } = {},
): Env {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb37-'))
  const env = { calls: [], modelCalls: {}, progressPushes: 0, runtimePushes: 0, trail: [], rtTrail: [], pendings: [] } as unknown as Env & { dir: string }
  env.dir = dir
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: (p) => { env.pendings.push(p) }, emitAuthzResolved: () => {},
    waitAuthzDecision: opts.authz ?? (async () => ({ response: 'deny' as AuthzResponse })), contextWindow: null,
    pendingAuthzFor: () => env.pendings as never[],
    continuationSettings: () => settings ?? run.factoryContinuationSettings(),
    onRuntimeChange: () => { env.runtimePushes++; env.rtTrail.push(env.h.runtimeState(0).progress) },
    onProgressChange: () => { env.progressPushes++; env.trail.push(env.h.runtimeState(env.trail.length).progress) },
    extraTools: opts.tools ?? [],
    ...opts.extra,
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-prog', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  const fn = model(env)
  env.h.attachModelFn(() => {
    const t = env.h.currentTurnId()
    if (env.calls[env.calls.length - 1] !== t) env.calls.push(t)
    env.modelCalls[t] = (env.modelCalls[t] ?? 0) + 1
    return fn()
  })
  return env
}
const say = (env: Env, text: string): HostModelStep => {
  env.h.log.append('model', 'assistant', env.h.currentTurnId(), text)
  return { stopReason: 'stop', text, secretsRedacted: 0 }
}
const todoStep = (env: Env, id: string, statuses: Array<[string, string]>): HostModelStep => ({
  stopReason: 'toolUse',
  toolCalls: [{ id, tool: 'todo_write', args: { todos: statuses.map(([content, status]) => ({ content, status })) } }],
})
const contEvents = (env: Env) => env.h.log.events.filter((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === CONT)
const turnEnded = (env: Env, turnId: string) => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === turnId)
async function settle(env: Env, lastTurnId: string, what: string): Promise<void> {
  await waitUntil(() => !env.h.busy && turnEnded(env, lastTurnId), what)
  await sleep(30)
}
const S = (budget: Record<string, unknown>): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), budget: { ...run.factoryContinuationSettings().budget, ...budget } })

test('zb37-16 进度事实（T13）：链上 progress 与独立统计一致；多轮 Run 正常收口落 finished 叙事；重开后从链上逐点回放一致', async () => {
  // 第 1 轮：每步一次 todo_write → 走满步数上限（3 步）；第 2 轮：先把待办写完，再纯文字收尾 → Run 正常结束
  let n = 0
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t === 'T1') return todoStep(e, `c${++n}`, [['实际执行', 'in_progress'], ['终验', 'pending']])
    if (e.modelCalls[t] === 1) return todoStep(e, `c${++n}`, [['实际执行', 'done'], ['终验', 'done']])
    return say(e, '完成')
  }, S({ checkpointEverySteps: 3 }))
  try {
    env.h.sendTurn('完成任务')
    await settle(env, 'T2', 'Run 正常收口')
    const ev = env.h.log.events as unknown as SessionEventDTO[]
    const conts = contEvents(env).map((e) => e.payload as Record<string, unknown>)
    assert.deepEqual(conts.map((x) => [x.outcome, x.round, x.sourceTurnId]), [['scheduled', 2, 'T1'], ['finished', 2, 'T2']], '末检查点落 finished 叙事')
    assert.equal(contEvents(env).at(-1)!.turnId, 'T2', '叙事挂在末轮名下')
    assert.equal(env.h.log.events.some((e) => e.kind === 'user' && e.turnId === 'T3'), false)
    // 独立统计：步数 = 模型请求次数（测试自己数的，不走链派生）；调用数 = toolCall 事件数；待办 = 最后一次 todo_write 的清单
    const toolCallsOf = (turnId: string) => env.h.log.events.filter((e) => e.kind === 'toolCall' && e.turnId === turnId).length
    assert.deepEqual(env.modelCalls, { T1: 3, T2: 2 })
    assert.deepEqual([toolCallsOf('T1'), toolCallsOf('T2')], [3, 1])
    const sched = conts[0]!
    assert.deepEqual(Object.keys(sched.progress!).sort(), ['elapsedMs', 'round', 'stepsInRound', 'stepsTotal', 'todo', 'toolCalls', 'usage', 'writes'])
    assert.deepEqual([sched.progress!['round'], sched.progress!['stepsInRound'], sched.progress!['stepsTotal'], sched.progress!['toolCalls'], sched.progress!['writes'], sched.progress!['todo']], [1, 3, 3, 3, 0, { done: 0, total: 2, current: '实际执行' }])
    assert.deepEqual(sched.budget!, { rounds: { used: 1, max: 16 }, steps: { used: 3, max: 512 }, wallClock: { used: sched.budget!.wallClock.used, max: 1_800_000 }, requests: { used: 0, max: 256 } })
    const fin = conts[1]!
    assert.deepEqual([fin.progress!['round'], fin.progress!['stepsInRound'], fin.progress!['stepsTotal'], fin.progress!['toolCalls'], fin.progress!['writes'], fin.progress!['todo'], fin.progress!['usage']], [2, 2, 5, 4, 0, { done: 2, total: 2, current: '终验' }, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }])
    assert.deepEqual(fin.budget!.rounds, { used: 2, max: 16 })
    assert.equal(typeof fin.message, 'undefined', 'finished 不带止损原因码 / 说明')
    // 重开回放：从落盘文件重读链——段头 / 各检查点与在链上一致；宿主重算的末检查点 = 叙事里的那一份
    const fileEvents = readFileSync(join(env.dir, 'S-prog.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { seq: number; kind: string }) as never as SessionEventDTO[]
    const heads = rp.runsOf(fileEvents as never[])
    assert.equal(heads.size, 1)
    const head = heads.values().next().value!
    assert.deepEqual([head.runId, head.rounds, head.state, head.last!.outcome, head.last!.stepsTotal, head.last!.toolCalls, head.last!.todo], ['T1', ['T1', 'T2'], 'finished', 'finished', 5, 4, { done: 2, total: 2, current: '终验' }])
    const replay = run.runClosing(ev.slice(0, ev.length - 1), 'T2', run.factoryContinuationSettings().budget, Number(fin.progress!['elapsedMs']) + head.startTs)!
    assert.deepEqual(replay.progress, { ...fin.progress, elapsedMs: replay.progress.elapsedMs })
    // 在跑期间推过的进度投影：都属这个 Run，累计步数单调不减且不超过终值
    const live = env.trail.filter((p): p is RunProgressState => p !== undefined)
    assert.ok(live.length >= 2, `进度投影至少推过两份（实际 ${live.length}）`)
    assert.ok(live.every((p) => p.runId === 'T1' && p.round <= 2 && p.stepsTotal <= 5), JSON.stringify(live.map((p) => [p.round, p.stepsTotal])))
    assert.equal(env.h.runtimeState(999).progress, undefined, '空闲快照不带 progress')
    // 两轮之间（续轮已落链排队、尚未起跑）的快照：Run 仍在——相 = 续轮排队中、轮号 = 即将执行的那一轮、本轮步数 0
    const gap = env.rtTrail.find((p) => p?.phase === 'checkpoint')
    assert.deepEqual([gap?.runId, gap?.round, gap?.step, gap?.stepsTotal, gap?.activity], ['T1', 2, 0, 3, null], JSON.stringify(env.rtTrail.map((p) => p?.phase ?? null)))
  } finally { env.h.close() }
})

test('zb37-17 实时投影：等授权 → 工具在跑 → 请求在途 → 空闲；activity / phase / 本轮步数 / 预算随现场走；进度推送按事件合并、空闲静默', async () => {
  let releaseTool!: () => void
  let releaseAuthz!: () => void
  let toolStarted!: () => void
  const toolGate = new Promise<void>((r) => { releaseTool = r })
  const started = new Promise<void>((r) => { toolStarted = r })
  const slow: HostToolDef = { name: 'slow_probe', declaredSideEffect: 'readonly', run: async () => { toolStarted(); await toolGate; return 'done' } }
  let authzAnswers = 0
  const env = makeEnv((e) => async () => (e.modelCalls[e.h.currentTurnId()] === 1 ? { stopReason: 'toolUse', toolCalls: [{ id: 'p1', tool: 'slow_probe', args: {} }] } : say(e, '完成')), undefined, {
    tools: [slow],
    authz: async () => {
      if (authzAnswers++ === 0) await new Promise<void>((r) => { releaseAuthz = r })
      env.pendings.length = 0 // 注册表口径：决策落定即摘卡
      return { response: 'once' as AuthzResponse }
    },
  })
  try {
    env.h.sendTurn('跑一个慢工具')
    await waitUntil(() => env.pendings.length === 1, '授权卡在途')
    const waiting = env.h.runtimeState(1).progress!
    assert.deepEqual([waiting.runId, waiting.round, waiting.step, waiting.stepsTotal, waiting.phase, waiting.activity?.kind, waiting.activity?.label], ['T1', 1, 1, 1, 'awaiting-authz', 'tool', 'slow_probe'])
    releaseAuthz()
    await started
    const running = env.h.runtimeState(2).progress!
    assert.deepEqual([running.phase, running.activity!.kind, running.activity!.label, running.step, running.stepsTotal, running.toolCalls], ['running-tool', 'tool', 'slow_probe', 1, 1, 1])
    assert.deepEqual(running.budget, { rounds: { used: 1, max: 16 }, steps: { used: 1, max: 512 }, wallClock: { used: running.budget.wallClock.used, max: 1_800_000 }, requests: { used: 0, max: 256 } })
    assert.ok(running.budget.wallClock.used >= 0)
    const pushesWhileTool = env.progressPushes
    assert.ok(pushesWhileTool >= 2, `链事件落链触发进度推送（实际 ${pushesWhileTool} 次）`)
    // 阶段迁移要推得出去：等授权 →（授权落定）→ 工具在跑。后者既无请求在途、测试里也没有 IPC 回包，
    // 只能由「链事件落链即推进度」带出（变异验证抓到：去掉落链推送时这条迁移在推送轨迹里消失）
    await sleep(20)
    assert.ok(env.trail.some((p) => p?.phase === 'running-tool'), `工具起跑的快照被推出去过：${JSON.stringify(env.trail.map((p) => p?.phase ?? null))}`)
    const runningIdx = env.trail.findIndex((p) => p?.phase === 'running-tool')
    const waitingIdx = env.trail.findIndex((p) => p?.phase === 'awaiting-authz')
    assert.ok(waitingIdx >= 0 && runningIdx > waitingIdx, '推送轨迹里先等授权、后工具在跑')
    releaseTool()
    await settle(env, 'T1', '工具完成后的纯文字收口')
    assert.deepEqual(env.calls, ['T1'])
    assert.equal(env.h.runtimeState(3).progress, undefined, '回合结束 = 无 Run 在跑')
    assert.deepEqual(contEvents(env), [], '单轮普通回合不落 turn/continuation 叙事（CR-1 契约不变）')
    assert.equal(env.h.log.events.at(-1)!.kind, 'turnEnd', '链尾仍是内核收口事件')
    // 合并：一次工具环内的多个链事件只推少量快照；空闲后不再推
    const chainEventsInTurn = env.h.log.events.length
    assert.ok(env.progressPushes < chainEventsInTurn, `进度推送按微任务合并（推送 ${env.progressPushes} / 链事件 ${chainEventsInTurn}）`)
    const idlePushes = env.progressPushes
    await sleep(80)
    assert.equal(env.progressPushes, idlePushes, '空闲静默')
    // 既有快照变更点不受链事件推送影响（onRuntimeChange 的挂点不变）
    const before = env.runtimePushes
    env.h.sendTurn('再问一句')
    await settle(env, 'T2', '纯文字回合')
    assert.ok(env.runtimePushes > before && env.progressPushes > idlePushes)
  } finally { env.h.close() }
})

test('zb37-18 请求在途：本轮第几步计入在途请求、活动 = 思考中；旁路摘要请求期间活动 = 压缩上下文', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  let entered!: () => void
  const inRequest = new Promise<void>((r) => { entered = r })
  const env = makeEnv(() => async () => { entered(); await gate; return { stopReason: 'stop', text: '好', secretsRedacted: 0 } })
  try {
    env.h.sendTurn('问')
    await inRequest
    const p = env.h.runtimeState(1).progress!
    assert.deepEqual([p.runId, p.round, p.step, p.stepsTotal, p.phase, p.activity?.kind, typeof p.activity?.since, p.toolCalls], ['T1', 1, 1, 0, 'thinking', 'thinking', 'number', 0])
    assert.ok(p.activity!.since <= Date.now())
    release()
    await settle(env, 'T1', '纯文字回合')
    assert.equal(env.h.runtimeState(2).progress, undefined)
    assert.deepEqual(env.calls, ['T1'])
  } finally { env.h.close() }
})

test('zb37-19 两轮之间（退避等待）：busy=false 而投影仍在——phase=checkpoint、轮号 = 即将执行的那一轮、本轮步数 0；续轮起跑后回到执行中', async () => {
  const WHITELIST = ['CAR-E-TEST-TRANSIENT']
  let failed = false
  const env = makeEnv((e) => async () => {
    if (!failed) { failed = true; throw new Error('CAR-E-TEST-TRANSIENT: 网关抖动') }
    return say(e, '重试成功')
  }, undefined, { extra: { retryableErrorCodes: WHITELIST } })
  try {
    env.h.sendTurn('任务')
    await waitUntil(() => turnEnded(env, 'T1') && !env.h.busy, '失败收口')
    await sleep(20)
    assert.deepEqual(env.calls, ['T1'], '退避等待中：续轮尚未起跑')
    const between = env.h.runtimeState(1).progress!
    assert.deepEqual([between.runId, between.round, between.step, between.stepsTotal, between.phase, between.activity], ['T1', 2, 0, 0, 'checkpoint', null], '累计步数按 CR-1 口径只算有响应的请求——失败的那次没有响应侧事件，不计步')
    assert.deepEqual(between.budget.rounds, { used: 1, max: 16 })
    await settle(env, 'T2', '退避后的重试轮')
    assert.deepEqual(env.calls, ['T1', 'T2'])
    const conts = contEvents(env).map((e) => e.payload as Record<string, unknown>)
    assert.deepEqual(conts.map((x) => [x.outcome, x.reason]), [['scheduled', 'retryable-failure'], ['finished', undefined]], '重试轮纯文字收口 = 多轮 Run 正常结束')
    assert.equal(env.h.runtimeState(2).progress, undefined)
  } finally { env.h.close() }
})

test('zb37-20 预算止损 / 续轮被停止的 Run：stopped 叙事带末检查点 progress（链上末点 = 终态）；收口后无投影', async () => {
  let n = 0
  // wrapup 关掉：本用例看的是止损叙事本身的末检查点（收尾轮另有 zb39-6）
  const noWrap = run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), wrapup: false, budget: { ...run.factoryContinuationSettings().budget, checkpointEverySteps: 3, maxRounds: 2 } })
  const stopped = makeEnv((e) => async () => todoStep(e, `s${++n}`, [['实际执行', 'in_progress']]), noWrap)
  try {
    stopped.h.sendTurn('任务')
    await settle(stopped, 'T2', '轮次预算止损')
    const conts = contEvents(stopped).map((e) => e.payload as Record<string, unknown>)
    assert.deepEqual(conts.map((x) => [x.outcome, x.code, x.round]), [['scheduled', undefined, 2], ['stopped', 'budget-rounds', 2]])
    assert.deepEqual([conts[1]!.progress!['round'], conts[1]!.progress!['stepsTotal'], conts[1]!.progress!['toolCalls'], conts[1]!.budget!.rounds], [2, 6, 6, { used: 2, max: 2 }])
    assert.equal(stopped.h.runtimeState(1).progress, undefined)
    assert.equal(stopped.h.log.events.filter((e) => e.kind === 'system' && (e.payload as { outcome?: string })?.outcome === 'finished').length, 0, '止损不落 finished')
  } finally { stopped.h.close() }
  // 续轮执行中被停止：T1 每步 todo_write（步数上限 3）→ 续轮 T2 第 2 步挂起 → 停止
  let m = 0
  let inT2!: () => void
  let releaseT2!: () => void
  const enteredT2 = new Promise<void>((r) => { inT2 = r })
  const hold = new Promise<void>((r) => { releaseT2 = r })
  let t2Calls = 0
  const killed = makeEnv((e) => async () => {
    if (e.h.currentTurnId() !== 'T2') return todoStep(e, `k${++m}`, [['实际执行', 'in_progress']])
    if (++t2Calls === 1) return todoStep(e, `k${++m}`, [['实际执行', 'in_progress']])
    inT2()
    await hold
    return todoStep(e, `k${++m}`, [['实际执行', 'in_progress']])
  }, S({ checkpointEverySteps: 3 }))
  try {
    killed.h.sendTurn('任务')
    await enteredT2
    const live = killed.h.runtimeState(1).progress!
    assert.deepEqual([live.runId, live.round, live.phase, live.stepsTotal], ['T1', 2, 'thinking', 4], 'T1 三步 + T2 第一步；第二步请求在途 → 本轮第 2 步')
    assert.equal(live.step, 2)
    assert.equal(killed.h.abortTurn(), 'aborted', '请求在途时停止续轮')
    releaseT2()
    await settle(killed, 'T2', '续轮收口')
    const conts = contEvents(killed).map((e) => e.payload as Record<string, unknown>)
    assert.deepEqual(conts.map((x) => [x.outcome, x.code]), [['scheduled', undefined], ['stopped', 'user-stopped']])
    // 停止指令下达时在途的那一步在中止生效前出了结果、照常落链——叙事记的是链上已落链的请求数
    //（假模型不落 usage 事件：独立计数 = 模型调用次数，且每次调用都落了一张工具卡）
    const landed = killed.modelCalls['T1']! + killed.modelCalls['T2']!
    assert.equal(landed, 5, 'T1 三步 + T2 两步')
    assert.equal(killed.h.log.events.filter((e) => (e.turnId === 'T1' || e.turnId === 'T2') && e.kind === 'toolCall').length, landed, '每次调用都落了链')
    assert.equal(conts[1]!.progress!['stepsTotal'], landed, 'stopped 叙事记到停止那一刻已落链的累计步数')
    assert.equal(killed.h.runtimeState(2).progress, undefined)
  } finally { killed.h.close() }
})

// ────────────── 宿主行为：旁路摘要期间的当前活动（需内核 ≥ 1.29 的回合内压缩；钉住态不可达——接线由 zb37-12b 把守） ──────────────

const HAS_KERNEL_129 = kernelPlanCompaction() !== null && kernelPruneToolResults() !== null
const needKernel129 = (): false | string => (HAS_KERNEL_129 ? false : '需内核 ≥ 1.29（覆盖联调态执行；钉住态为降级形态——见 zb35-12）')

test('zb37-21 旁路摘要请求进行中：既无请求也无工具在跑时，当前活动 = 压缩上下文（进度推送带得到）；摘要落地后清除', { skip: needKernel129() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb37-'))
  let entered!: () => void
  let release!: () => void
  const inSummary = new Promise<void>((r) => { entered = r })
  const gate = new Promise<void>((r) => { release = r })
  const seen: Array<RunProgressState | undefined> = []
  const env = { h: null as unknown as SessionHandle }
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' as AuthzResponse }), contextWindow: 100_000,
    compactionCfg: { enabled: true, protectLastTurns: 4 },
    // 只验证旁路摘要期间的进度投影：关闭连续执行，不让驱动器因未完成待办续轮
    continuationSettings: () => ({ ...run.factoryContinuationSettings(), mode: 'off' }),
    onProgressChange: () => { seen.push(env.h.runtimeState(0).progress) },
    checkpointRequest: async () => {
      entered()
      await gate
      return { text: '## 主要请求与意图\n整理发票目录', usage: { input: 100, output: 5 } }
    },
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-zb37c', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  env.h.log.append('user', 'user', 'T0', '旧任务：整理发票')
  env.h.log.append('model', 'assistant', 'T0', '先看一下目录')
  env.h.log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
  let calls = 0
  env.h.attachModelFn(async () => {
    calls++
    const t = env.h.currentTurnId()
    env.h.log.append('runtime', 'usage', t, { model: 'test-model', adapterId: 'openai-compat', input: 85_000, output: 12, cacheRead: 0, cacheCreation: 0, providerRaw: {} })
    if (calls < 3) return { stopReason: 'toolUse', toolCalls: [{ id: `c${calls}`, tool: 'todo_write', args: { todos: [{ content: `第 ${calls} 步`, status: 'in_progress' }] } }] } as HostModelStep
    return { stopReason: 'stop', text: '完成', secretsRedacted: 0 } as HostModelStep
  })
  try {
    env.h.sendTurn('当前任务')
    await inSummary
    const live = env.h.runtimeState(0).progress!
    assert.deepEqual([live.runId, live.phase, live.activity?.kind, live.activity?.label, typeof live.activity?.since], ['T1', 'thinking', 'thinking', '压缩上下文', 'number'])
    assert.deepEqual([live.step, live.stepsTotal, live.toolCalls], [1, 1, 1], '摘要发生在第 2 步请求之前：已落链 1 步、无请求在途')
    release()
    for (let i = 0; i < 600 && env.h.busy; i++) await sleep(10)
    await sleep(30)
    const during = seen.findIndex((p) => p?.activity?.label === '压缩上下文')
    assert.ok(during >= 0, `摘要期间的进度推送带「压缩上下文」（实际 ${JSON.stringify(seen.map((p) => p?.activity?.label ?? null))}）`)
    assert.ok(seen.slice(during + 1).some((p) => p !== undefined && p.activity === null), '摘要结束后活动清除')
    assert.equal(env.h.log.events.filter((e) => e.kind === 'compact' && (e.payload as { mode?: string }).mode === 'in-turn').length, 1, '前提：回合内压缩确实发生（模型摘要经内核缝落链）')
    assert.equal(env.h.runtimeState(0).progress, undefined, '收口后无投影')
  } finally { env.h.close() }
})
