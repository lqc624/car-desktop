/**
 * zb34：CR-1 续轮驱动器（Run）——《桌面端连续执行与可读进度-详细设计-2026-12-18》§6.1~§6.7、§10 T3~T10 / T16。
 *
 * 一次用户意图 = 一个 Run（runId = 首个回合 turnId），跨 1~N 个内核回合；检查点 = 每轮收口之后。
 * 驱动器是纯函数：输入链上事实 + 设置，输出裁决（续轮 / 止损 / 收尾）。内核回合语义不变。
 *
 * 口径（设计稿 + 2026-12-19 用户裁决）：
 *  - 可续成因：max-steps / 本回合最后一次工具调用是未写完的 todo_write；**max-tokens 不续**（Q-CR7）；
 *    白名单内失败与超窗按重试计（每 Run 至多 maxRetries 次；白名单在错误码映射确认前为空）。
 *  - Run 预算四维：轮次 16 / 步数 512 / 墙钟 30 分钟 / 请求数 256；任一维触达即止损（Q-CR2 缺省档）。
 *  - 无进展 = 连续 3 个检查点区间都没有进展证据；证据 = 成功的写类调用 / todo 完成数增加 / 本 Run 内
 *    首次出现的成功调用签名 / 子代理回合完成。bash 不计；todo_write 改写措辞但完成数不涨不计。
 *  - Run 级拒绝熔断：authorization-denied 累计 ≥ 5。
 *  - 续轮 user 事件带 meta.source='continuation'；提示词为固定短模板（以「[自动续跑」开头——e2e mock 网关
 *    的续轮识别前缀）。
 *  - 步数口径：turnEnd.meta.usage.requests（一次请求 = 一步）→ usage 事件数 → 响应起点数。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as run from '../src/host-core/continuation-run.ts'
import { closeFactOf } from '../src/host-core/continuation.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import { kernelPruneToolResults } from '../src/host-core/turnCompact.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { SessionEventDTO } from '../src/shared/ipc-contract.ts'

// ────────────── 纯函数：合成链 ──────────────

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
const call = (c: Chain, t: string, tool: string, args: unknown, result: unknown = 'ok') => {
  const id = `c${c.events.length}`
  c.add('toolCall', t, { id, tool, args })
  c.add('toolResult', t, { id, result })
}
const denied = (c: Chain, t: string) => {
  const id = `c${c.events.length}`
  c.add('toolCall', t, { id, tool: 'fs_write', args: { path: 'a.txt' } })
  c.add('toolResult', t, { id, error: 'authorization-denied', granted: false, mode: 'confirm' })
}
const todo = (c: Chain, t: string, rows: Array<[string, string]>) => call(c, t, 'todo_write', { todos: rows.map(([content, status]) => ({ content, status })) }, { ok: true })
const closeMax = (c: Chain, t: string) => c.add('turnEnd', t, null, { reason: 'error', detail: 'max-steps' })
const closeWith = (meta: Record<string, unknown>) => (c: Chain, t: string) => c.add('turnEnd', t, null, meta)

const S = (patch: Record<string, unknown> = {}, budget: Record<string, unknown> = {}): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), ...patch, budget: { ...run.factoryContinuationSettings().budget, ...budget } })

/** 逐轮推进一个 Run：每轮落（续轮叙事 + 续轮 user）→ 回合事件 → turnEnd → 检查点裁决 */
function drive(
  rounds: Array<(c: Chain, t: string) => void>,
  settings: run.ContinuationSettings = S(),
  opts: { close?: (c: Chain, t: string) => void; now?: (k: number) => number; codes?: string[]; withUsage?: number } = {},
): run.Verdict[] {
  const c = chain()
  const out: run.Verdict[] = []
  let reason: run.ContinuationReason = 'max-steps'
  rounds.forEach((body, i) => {
    const k = i + 1
    const t = `T${k}`
    if (k === 1) c.add('user', t, '做任务')
    else {
      c.add('system', `T${k - 1}`, { type: 'turn/continuation', outcome: 'scheduled', runId: 'T1', round: k, sourceTurnId: `T${k - 1}`, continuationTurnId: t, reason, attempt: k, maxAttempts: 16 })
      c.add('user', t, '[自动续跑 …', { source: 'continuation', runId: 'T1', round: k, reason })
    }
    body(c, t)
    ;(opts.close ?? closeMax)(c, t)
    const close = closeFactOf(c.events.at(-1))!
    const v = run.checkpointDecide(c.events, close, settings, opts.now?.(k) ?? BASE_TS + 10_000 + k, opts.codes)
    out.push(v)
    if (v.kind === 'continue') reason = v.reason
  })
  return out
}
const kinds = (vs: run.Verdict[]): string[] => vs.map((v) => (v.kind === 'stop' ? `stop:${v.code ?? '-'}` : v.kind))
const read = (path: string) => (c: Chain, t: string) => call(c, t, 'fs_read', { path })

test('zb34-1 设置：缺省档 = 自动 / 16 轮 / 512 步 / 30 分钟 / 256 请求 / 检查点 32 / 无进展 3 / 拒绝 5 / 重试 2；非法值回缺省', () => {
  const d = run.factoryContinuationSettings()
  assert.deepEqual(d, {
    mode: 'auto',
    budget: { maxRounds: 16, maxSteps: 512, maxWallClockMs: 30 * 60_000, maxRequests: 256, checkpointEverySteps: 32 },
    stallCheckpoints: 3, denyBudget: 5, maxRetries: 2,
    wrapup: true, // CR-3（Q-CR5）：收尾轮缺省开
    acceptance: { enabled: false, retriesMax: 2, holdMaxMs: 10 * 60_000 }, // VB 批（Q-VB-4 / Q-VB-6）：验收缺省关
  })
  const s = run.sanitizeContinuationSettings({ mode: 'off', budget: { maxRounds: 0, maxSteps: -5, checkpointEverySteps: 24 }, stallCheckpoints: 0, denyBudget: 'x', maxRetries: 99, bogus: 1 })
  assert.deepEqual(s, { mode: 'off', budget: { maxRounds: 16, maxSteps: 512, maxWallClockMs: 30 * 60_000, maxRequests: 256, checkpointEverySteps: 24 }, stallCheckpoints: 3, denyBudget: 5, maxRetries: 2, wrapup: true, acceptance: { enabled: false, retriesMax: 2, holdMaxMs: 10 * 60_000 } })
  assert.equal(run.sanitizeContinuationSettings(null).mode, 'auto')
})

test('zb34-1b 设置（VB 批）：验收子设置非法值回缺省——retriesMax 超硬顶 3 / holdMaxMs 超 10 分钟一律回缺省（不钳位）、enabled 只认真 true', () => {
  const s = run.sanitizeContinuationSettings({ acceptance: { enabled: 'yes', retriesMax: 99, holdMaxMs: 60 * 60_000 } })
  assert.deepEqual(s.acceptance, { enabled: false, retriesMax: 2, holdMaxMs: run.ACCEPTANCE_HOLD_MAX_MS }, '超上限 = 非法值 → 回缺省 2 / 10 分钟')
  assert.deepEqual(run.sanitizeContinuationSettings({ acceptance: { retriesMax: run.ACCEPTANCE_RETRIES_HARD_CAP } }).acceptance.retriesMax, run.ACCEPTANCE_RETRIES_HARD_CAP, '硬顶本身合法')
  const ok = run.sanitizeContinuationSettings({ acceptance: { enabled: true, retriesMax: 1, holdMaxMs: 30_000 } })
  assert.deepEqual(ok.acceptance, { enabled: true, retriesMax: 1, holdMaxMs: 30_000 }, '只许更短：更短的 hold 上限原样保留')
})

test('zb34-2 Run 派生：用户回合自成一 Run；续轮叙事串成多轮；旧版续段（无 runId / meta）按源回合的第 2 轮计', () => {
  const a = chain()
  a.add('user', 'T1', '做任务')
  assert.deepEqual([run.runOf(a.events, 'T1').runId, run.runOf(a.events, 'T1').round, run.runOf(a.events, 'T1').rounds], ['T1', 1, ['T1']])
  const b = chain()
  b.add('user', 'T1', '做任务')
  call(b, 'T1', 'fs_read', { path: 'a.txt' })
  closeMax(b, 'T1')
  b.add('system', 'T1', { type: 'turn/continuation', outcome: 'scheduled', runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: 'T2', reason: 'max-steps', attempt: 2, maxAttempts: 16 })
  b.add('user', 'T2', '[自动续跑 …', { source: 'continuation', runId: 'T1', round: 2, reason: 'max-steps' })
  call(b, 'T2', 'fs_read', { path: 'b.txt' })
  const r = run.runOf(b.events, 'T2', BASE_TS + 50)
  assert.deepEqual([r.runId, r.round, r.rounds, r.stepsTotal, r.toolCalls], ['T1', 2, ['T1', 'T2'], 2, 2])
  const legacy = chain()
  legacy.add('user', 'T1', '做任务')
  closeMax(legacy, 'T1')
  legacy.add('system', 'T1', { type: 'turn/continuation', outcome: 'scheduled', sourceTurnId: 'T1', continuationTurnId: 'T2', reason: 'max-steps', attempt: 1, maxAttempts: 1 })
  legacy.add('user', 'T2', '[自动续跑] 旧版续段')
  assert.deepEqual([run.runOf(legacy.events, 'T2', BASE_TS).runId, run.runOf(legacy.events, 'T2', BASE_TS).round], ['T1', 2], '旧链续段仍归入源回合的 Run')
  const after = chain()
  after.events.push(...b.events)
  after.add('user', 'T3', '新的独立问题')
  assert.deepEqual([run.runOf(after.events, 'T3', BASE_TS).runId, run.runOf(after.events, 'T3', BASE_TS).round], ['T3', 1], '续轮之后的新用户消息开启新 Run')
})

test('zb34-3 步数口径：turnEnd.meta.usage.requests 优先 → usage 事件数（摘要请求除外）→ 响应起点数', () => {
  const a = chain()
  a.add('user', 'T1', 'x')
  a.add('usage', 'T1', { input: 1, output: 1 })
  a.add('usage', 'T1', { input: 1, output: 1 })
  a.add('turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps', usage: { input: 9, output: 9, cacheRead: 0, cacheCreation: 0, requests: 7 } })
  assert.equal(run.turnStepsOf(a.events, 'T1'), 7, '内核聚合的请求数即步数')
  const b = chain()
  b.add('user', 'T1', 'x')
  b.add('usage', 'T1', { input: 1, output: 1, purpose: 'compaction' })
  b.add('usage', 'T1', { input: 1, output: 1 })
  b.add('usage', 'T1', { input: 1, output: 1 })
  b.add('turnEnd', 'T1', null, { reason: 'completed' })
  assert.equal(run.turnStepsOf(b.events, 'T1'), 2, '无聚合时数 usage 事件；摘要请求不算')
  const c = chain()
  c.add('user', 'T1', 'x')
  call(c, 'T1', 'fs_read', { path: 'a' })
  call(c, 'T1', 'fs_read', { path: 'b' })
  call(c, 'T1', 'fs_read', { path: 'c' })
  c.add('turnEnd', 'T1', null, { reason: 'completed' })
  assert.equal(run.turnStepsOf(c.events, 'T1'), 3, '无用量事实（假模型 / 不回用量的网关）：每次响应的起点计一步')
})

test('zb34-4 预算四维（T3）：各维在边界准确止损、原因码正确；多维同时触达按 轮次 → 步数 → 墙钟 → 请求数 取先', () => {
  const fourReads = (c: Chain, t: string) => ['a.txt', 'b.txt', 'c.txt', 'd.txt'].forEach((path) => read(path)(c, t))
  assert.deepEqual(kinds(drive([fourReads, fourReads, fourReads], S({}, { maxRounds: 2 }))), ['continue', 'stop:budget-rounds', 'stop:budget-rounds'], '轮次含用户回合：第 2 轮收口后不再续')
  assert.deepEqual(kinds(drive([fourReads, fourReads], S({}, { maxSteps: 8 }))), ['continue', 'stop:budget-steps'], '步数跨轮求和：8 ≥ 8')
  assert.deepEqual(kinds(drive([fourReads, fourReads], S({}, { maxSteps: 9 }))), ['continue', 'continue'], '差一步不停')
  const closeUsage = (requests: number) => (c: Chain, t: string) => c.add('turnEnd', t, null, { reason: 'error', detail: 'max-steps', usage: { input: 100, output: 10, cacheRead: 0, cacheCreation: 0, requests } })
  const reads40 = (c: Chain, t: string) => Array.from({ length: 40 }, (_, i) => read(`f${i}.txt`)(c, t))
  assert.deepEqual(kinds(drive([reads40, reads40], S(), { close: closeUsage(40) })), ['continue', 'continue'], '缺省预算：两轮各 40 步 / 40 请求，远未触达')
  assert.deepEqual(kinds(drive([reads40, reads40], S({}, { maxRequests: 80 }), { close: closeUsage(40) })), ['continue', 'stop:budget-requests'], '请求数取各回合 turnEnd.meta.usage.requests 之和')
  assert.deepEqual(kinds(drive([reads40, reads40], S({}, { maxRequests: 81 }), { close: closeUsage(40) })), ['continue', 'continue'])
  const w = drive([fourReads, fourReads], S({}, { maxWallClockMs: 5_000 }), { now: (k) => BASE_TS + (k === 1 ? 4_999 : 5_000) })
  assert.deepEqual(kinds(w), ['continue', 'stop:budget-wall-clock'], '墙钟自 Run 起点起；恰触达即止损')
  assert.deepEqual(kinds(drive([reads40, reads40], S({}, { maxRounds: 2, maxSteps: 80, maxRequests: 80 }), { close: closeUsage(40) })), ['continue', 'stop:budget-rounds'], '多维同时触达：轮次优先')
})

test('zb34-5 无进展（T4）：连续 3 个检查点只有重复的只读调用 → no-progress；任一进展证据把连击清零', () => {
  const same = (c: Chain, t: string) => { for (let i = 0; i < 3; i++) read('a.txt')(c, t) }
  assert.deepEqual(kinds(drive([same, same, same, same])), ['continue', 'continue', 'continue', 'stop:no-progress'], '首轮签名首次出现 = 有进展；其后 3 个区间无进展')
  const wrote = (c: Chain, t: string) => { same(c, t); call(c, t, 'fs_write', { path: 'out.txt', content: 'x' }) }
  assert.deepEqual(kinds(drive([same, wrote, same, same, same])), ['continue', 'continue', 'continue', 'continue', 'stop:no-progress'], '第 2 个检查点出现写入 → 连击清零，重新数 3 个')
  const plan = (c: Chain, t: string) => todo(c, t, [['读', 'done'], ['写', 'in_progress']])
  const moreDone = (c: Chain, t: string) => todo(c, t, [['读', 'done'], ['写', 'done'], ['验', 'in_progress']])
  assert.deepEqual(kinds(drive([plan, plan, plan, moreDone, same, same, same, same])), ['continue', 'continue', 'continue', 'continue', 'continue', 'continue', 'continue', 'stop:no-progress'], 'todo 完成数增加 = 有进展（完成数不涨的改写不算）')
  assert.deepEqual(kinds(drive([same, same, read('b.txt'), same, same, same])), ['continue', 'continue', 'continue', 'continue', 'continue', 'stop:no-progress'], '本 Run 首次出现的成功调用签名 = 有进展')
  let n = 0
  assert.deepEqual(kinds(drive([() => void 0, () => void 0, () => void 0, () => void 0].map(() => (c: Chain, t: string) => call(c, t, 'bash_run', { cmd: `echo ${++n}` })))), ['continue', 'continue', 'continue', 'continue'], 'bash 不算写类证据，但每轮新命令 = 新签名（保守：多续几轮的代价低于误判止损）')
  const sameBash = (c: Chain, t: string) => call(c, t, 'bash_run', { cmd: 'npm test' })
  assert.deepEqual(kinds(drive([sameBash, sameBash, sameBash, sameBash])), ['continue', 'continue', 'continue', 'stop:no-progress'], '重复同一条 bash 不算进展')
  const reword = (c: Chain, t: string) => todo(c, t, [[`措辞 ${t}`, 'in_progress'], ['终验', 'pending']])
  assert.deepEqual(kinds(drive([reword, reword, reword, reword])), ['continue', 'continue', 'continue', 'stop:no-progress'], 'todo_write 只改措辞、完成数不涨 = 无进展（本 Run 首次列待办算一次进展）')
  const joined = (reason: string) => (c: Chain, t: string) => { same(c, t); c.add('system', t, { type: 'subagent/join', subagentId: 'sa1', reason, steps: 3, summaryChars: 10 }) }
  assert.deepEqual(kinds(drive([same, joined('completed'), same, same, same])), ['continue', 'continue', 'continue', 'continue', 'stop:no-progress'], '子代理回合完成 = 有进展')
  assert.deepEqual(kinds(drive([same, joined('error'), same, same])), ['continue', 'continue', 'continue', 'stop:no-progress'], '子代理回合失败不算完成')
})

test('zb34-6 Run 级拒绝熔断（T7）：每轮被拒 2 次，累计 5 次 → deny-budget；累计 4 次不停', () => {
  const twoDenied = (c: Chain, t: string) => { denied(c, t); denied(c, t); call(c, t, `fs_read`, { path: t }) }
  assert.deepEqual(kinds(drive([twoDenied, twoDenied, twoDenied])), ['continue', 'continue', 'stop:deny-budget'])
  assert.deepEqual(kinds(drive([twoDenied, twoDenied, twoDenied, twoDenied], S({ denyBudget: 7 }))), ['continue', 'continue', 'continue', 'stop:deny-budget'], '跨轮累计（内核回合级熔断每回合重置，续轮会绕过）')
  const five = (c: Chain, t: string) => { for (let i = 0; i < (t === 'T3' ? 1 : 2); i++) denied(c, t); call(c, t, 'fs_read', { path: t }) }
  assert.deepEqual(kinds(drive([five, five, five])), ['continue', 'continue', 'stop:deny-budget'], '恰达 5 次即止损（含等号）')
})

test('zb34-7 不可续成因（T8）：aborted / blocked / 装配错误 / 白名单外 error / max-tokens 在第 1 轮 → 静默收尾；续轮中途 → stopped', () => {
  const one = (c: Chain, t: string) => read('a.txt')(c, t)
  for (const meta of [{ reason: 'aborted' }, { reason: 'blocked', denies: 1 }, { reason: 'error', detail: 'boom', stage: 'prepare' }, { reason: 'error', detail: 'CAR-E-LLM-UNREACHABLE: HTTP 500' }, { reason: 'max-tokens' }]) {
    assert.deepEqual(drive([one], S(), { close: closeWith(meta) }), [{ kind: 'finish' }], JSON.stringify(meta))
  }
  // 第 1 轮撞步数上限（可续）→ 第 2 轮以各种不可续成因收口
  const closes = (...list: Array<(c: Chain, t: string) => void>) => (c: Chain, t: string) => list[Number(t.slice(1)) - 1]!(c, t)
  const stopped = drive([one, one], S(), { close: closes(closeMax, closeWith({ reason: 'aborted' })) })
  assert.deepEqual([kinds(stopped), (stopped[1] as { code: string }).code], [['continue', 'stop:user-stopped'], 'user-stopped'], '续轮被用户停止 → stopped(user-stopped)')
  const blocked = drive([one, one], S(), { close: closes(closeMax, closeWith({ reason: 'blocked', gate: 'denyBreaker' })) })
  assert.deepEqual([kinds(blocked), (blocked[1] as { code: string | null; cause: string }).code, (blocked[1] as { cause: string }).cause], [['continue', 'stop:-'], null, 'blocked'], 'blocked → stopped 只记收口事实（无原因码）')
  const prep = drive([one, one], S(), { close: closes(closeMax, closeWith({ reason: 'error', detail: '装配失败', stage: 'prepare' })) })
  assert.equal((prep[1] as { cause: string }).cause, '装配失败')
  const trunc = drive([one, one], S(), { close: closes(closeMax, closeWith({ reason: 'max-tokens' })) })
  assert.deepEqual([(trunc[1] as { code: string | null }).code, (trunc[1] as { cause: string }).cause, (trunc[1] as { reason: string | null }).reason], [null, 'max-tokens', null], 'Q-CR7：续轮以输出截断收口 → stopped，不再续')
})

test('zb34-8 可续失败重试（T9）：白名单内失败自动重试至多 2 次并计入预算；第 3 次止损 retry-exhausted；缺省白名单为空', () => {
  const fail = closeWith({ reason: 'error', detail: 'CAR-E-LLM-TIMEOUT: 单请求时限到点', code: 'B080001', kind: 'deadline-exceeded' })
  const vs = drive([read('a.txt'), read('a.txt'), read('a.txt')], S(), { close: fail, codes: ['CAR-E-LLM-TIMEOUT'] })
  assert.deepEqual(kinds(vs), ['continue', 'continue', 'stop:retry-exhausted'])
  assert.deepEqual(vs.slice(0, 2).map((v) => (v as { reason: string }).reason), ['retryable-failure', 'retryable-failure'])
  assert.deepEqual(vs.slice(0, 2).map((v) => (v as { backoffMs: number }).backoffMs), [2000, 8000], '重试退避：首次 2 秒、再次 8 秒')
  assert.deepEqual(kinds(drive([read('a.txt')], S(), { close: fail })), ['finish'], '缺省白名单为空：任何 error 都不自动续')
  assert.equal(run.RETRYABLE_ERROR_CODES.length, 0, '错误码映射确认前白名单为空（Q-CR4）')
  // 内核对模型回调抛出的普通 Error 落 detail「Error: CAR-E-…」；对 CarM8Error 落「CAR-E-…: …」——slug 两种形态都取得到
  for (const detail of ['Error: CAR-E-LLM-TIMEOUT: 单请求时限到点', 'CAR-E-LLM-UNREACHABLE: provider HTTP 400（B080001）']) {
    assert.equal(closeFactOf({ kind: 'turnEnd', turnId: 'T1', payload: null, meta: { reason: 'error', detail } } as unknown as SessionEventDTO)?.slug, detail.startsWith('Error') ? 'CAR-E-LLM-TIMEOUT' : 'CAR-E-LLM-UNREACHABLE', detail)
  }
  assert.equal(closeFactOf({ kind: 'turnEnd', turnId: 'T1', payload: null, meta: { reason: 'error', detail: 'gateway 500' } } as unknown as SessionEventDTO)?.slug, undefined, '无 slug 的 detail 不乱取')
})

test('zb34-9 超窗降级（旧内核无 K-4）：context-limit-suspect 视为可续失败，按重试计、至多 2 次', () => {
  const over = closeWith({ reason: 'error', detail: 'CAR-E-LLM-UNREACHABLE: context length exceeded', kind: 'context-limit-suspect' })
  const vs = drive([read('a.txt'), read('a.txt'), read('a.txt')], S(), { close: over })
  assert.deepEqual(kinds(vs), ['continue', 'continue', 'stop:retry-exhausted'])
  assert.equal((vs[0] as { reason: string; forcedCompaction: boolean }).forcedCompaction, true, '续轮前先做一次强制压缩')
})

test('zb34-10 连续执行关闭（off）：撞限即停并落 stopped(continuation-off)，不排续轮', () => {
  assert.deepEqual(kinds(drive([read('a.txt')], S({ mode: 'off' }))), ['stop:continuation-off'])
  assert.deepEqual(kinds(drive([read('a.txt'), read('a.txt')], S({ mode: 'off' }))), ['stop:continuation-off', 'stop:continuation-off'])
})

test('zb34-11 续轮消息：固定短模板，以「[自动续跑」开头，含三条指令；待办状态作为变量填入', () => {
  const p = run.continuationPrompt('max-steps', 3, null)
  assert.ok(p.startsWith('[自动续跑'), p)
  assert.ok(p.length <= 200, `模板长度 ${p.length}`)
  for (const must of ['不要假设', '先核对已完成的工作', '仅当确实需要用户裁决']) assert.ok(p.includes(must), `缺指令：${must}`)
  const withTodo = run.continuationPrompt('incomplete-todos', 2, { total: 5, done: 2, current: '写测试' })
  assert.ok(withTodo.includes('2/5') && withTodo.includes('写测试'), withTodo)
  assert.ok(run.continuationPrompt('retryable-failure', 2, null).includes('失败'), '重试轮说明上一轮是请求失败')
})

test('zb34-20 只说不做：续轮整轮没动工具而 Run 的待办仍未完成 → 止损（无原因码；reason 标注待办、cause 记收口事实）', () => {
  const closes = (...list: Array<(c: Chain, t: string) => void>) => (c: Chain, t: string) => list[Number(t.slice(1)) - 1]!(c, t)
  const plan = (c: Chain, t: string) => todo(c, t, [['读', 'done'], ['写', 'in_progress']])
  const vs = drive([plan, () => void 0, () => void 0], S(), { close: closes(closeMax, closeWith({ reason: 'completed' }), closeWith({ reason: 'completed' })) })
  assert.deepEqual(kinds(vs).slice(0, 2), ['continue', 'stop:-'], '第 2 轮纯文字收口：Run 的待办还有未完成项 → 止损，不再排第 3 轮')
  const s = vs[1] as Extract<run.Verdict, { kind: 'stop' }>
  assert.deepEqual([s.code, s.message, s.reason, s.cause, s.runId, s.round], [null, null, 'incomplete-todos', 'completed', 'T1', 2])
  const done = (c: Chain, t: string) => todo(c, t, [['读', 'done']])
  assert.deepEqual(kinds(drive([done, () => void 0], S(), { close: closes(closeMax, closeWith({ reason: 'completed' })) })), ['continue', 'finish'], '待办已清空后的纯文字收口 = 正常收尾')
})

// ────────────── 句柄级：真实 SessionHandle + 假模型 ──────────────

interface Env { h: SessionHandle; calls: string[] }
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
  holdFirst = false,
  extra: Partial<SessionHandleDeps> = {},
): Env & { releaseFirst: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb34-'))
  const env = { calls: [] } as Env
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: null,
    continuationSettings: () => settings ?? run.factoryContinuationSettings(),
    ...extra,
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-run', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const fn = model(env)
  let first = true
  env.h.attachModelFn(async () => {
    if (holdFirst && first) {
      first = false
      const r = await fn()
      await gate
      return r
    }
    return fn()
  })
  return Object.assign(env, { releaseFirst: release })
}
const stepCount = new Map<string, number>()
/** 每步一次 todo_write——真走满内核步数上限，收口形态 = error/max-steps */
function loopTodo(env: Env): HostModelStep {
  const t = env.h.currentTurnId()
  if (env.calls[env.calls.length - 1] !== t) env.calls.push(t)
  const n = stepCount.get(t) ?? 0
  stepCount.set(t, n + 1)
  return { stopReason: 'toolUse', toolCalls: [{ id: `c-${t}-${n}`, tool: 'todo_write', args: { todos: [{ content: '实际执行', status: 'in_progress' }, { content: '终验', status: 'pending' }] } }] }
}
function say(env: Env, text: string): HostModelStep {
  const t = env.h.currentTurnId()
  if (env.calls[env.calls.length - 1] !== t) env.calls.push(t)
  env.h.log.append('model', 'assistant', t, text)
  return { stopReason: 'stop', text, secretsRedacted: 0 }
}
interface ContPayload { outcome: string; code?: string | null; cause?: string; reason?: string | null; runId?: string; round?: number; continuationTurnId?: string | null; attempt?: number; maxAttempts?: number; progress?: Record<string, unknown>; budget?: Record<string, { used: number; max: number }> }
const contsOf = (env: Env): ContPayload[] => env.h.log.events
  .filter((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'turn/continuation')
  .map((e) => e.payload as ContPayload)
const turnEnded = (env: Env, turnId: string) => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === turnId)
async function settle(env: Env, lastTurnId: string, what: string): Promise<void> {
  await waitUntil(() => !env.h.busy && turnEnded(env, lastTurnId), what)
  await sleep(30)
}

test('zb34-12 检查点叙事（T1/T13）：scheduled 带 runId / round / progress / budget；续轮 user 事件带来源标记；检查点间隔即内核步数上限', async () => {
  stepCount.clear()
  // wrapup 关掉：本用例看的是检查点叙事与预算止损本身（收尾轮另有 zb39-6）
  const env = makeEnv((e) => async () => loopTodo(e), S({ wrapup: false }, { checkpointEverySteps: 3, maxRounds: 2 }))
  try {
    env.h.sendTurn('完成任务')
    await settle(env, 'T2', '预算止损')
    assert.deepEqual(env.calls, ['T1', 'T2'], '第 2 轮收口后轮次预算触达——不再续')
    const t1Calls = env.h.log.events.filter((e) => e.kind === 'toolCall' && e.turnId === 'T1')
    assert.equal(t1Calls.length, 3, 'checkpointEverySteps=3 即传给内核的 preset.maxSteps')
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => x.outcome), ['scheduled', 'stopped'])
    const s = c[0]!
    assert.deepEqual([s.runId, s.round, s.attempt, s.maxAttempts, s.reason], ['T1', 2, 2, 2, 'max-steps'])
    assert.deepEqual(Object.keys(s.progress!).sort(), ['elapsedMs', 'round', 'stepsInRound', 'stepsTotal', 'todo', 'toolCalls', 'usage', 'writes'])
    assert.deepEqual([s.progress!['round'], s.progress!['stepsInRound'], s.progress!['stepsTotal'], s.progress!['toolCalls'], s.progress!['writes']], [1, 3, 3, 3, 0])
    assert.deepEqual(s.progress!['todo'], { done: 0, total: 2, current: '实际执行' })
    assert.deepEqual(s.progress!['usage'], { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 })
    assert.equal(typeof s.progress!['elapsedMs'], 'number')
    assert.deepEqual([s.budget!.rounds, s.budget!.steps, s.budget!.requests], [{ used: 1, max: 2 }, { used: 3, max: 512 }, { used: 0, max: 256 }])
    const u = env.h.log.events.find((e) => e.kind === 'user' && e.turnId === 'T2')!
    assert.deepEqual(u.meta, { source: 'continuation', runId: 'T1', round: 2, reason: 'max-steps' })
    assert.ok(String(u.payload).startsWith('[自动续跑'), String(u.payload))
    const st = c[1]!
    assert.deepEqual([st.code, st.cause, st.round, st.runId, typeof st.message], ['budget-rounds', 'max-steps', 2, 'T1', 'string'])
    assert.deepEqual([st.progress!.stepsTotal, st.progress!.round, st.budget!.rounds], [6, 2, { used: 2, max: 2 }])
  } finally { env.h.close() }
})

test('zb34-13 停止终结（T16）：续轮执行中被用户停止 → stopped(user-stopped)；其后不再出现该 Run 的续轮叙事', async () => {
  stepCount.clear()
  let inT2!: () => void
  let releaseT2!: () => void
  const entered = new Promise<void>((r) => { inT2 = r })
  const gate = new Promise<void>((r) => { releaseT2 = r })
  let t2Calls = 0
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t !== 'T2') return loopTodo(e)
    if (++t2Calls === 1) return loopTodo(e)
    inT2()
    await gate
    return loopTodo(e) // 再走一步工具环 → 回到循环头时停止旗标生效 → aborted 收口
  })
  try {
    env.h.sendTurn('任务')
    await entered
    assert.equal(env.h.abortTurn(), 'aborted')
    releaseT2()
    await settle(env, 'T2', '续轮被停止')
    assert.deepEqual(env.calls, ['T1', 'T2'])
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => x.outcome), ['scheduled', 'stopped'])
    assert.deepEqual([c[1]!.code, c[1]!.cause, c[1]!.round], ['user-stopped', 'aborted', 2])
    assert.equal(env.h.log.events.some((e) => e.kind === 'user' && e.turnId === 'T3'), false, '不再排下一轮')
  } finally { env.h.close() }
})

test('zb34-14 连续执行关闭：撞限即停、落 stopped(continuation-off)，不排续轮', async () => {
  stepCount.clear()
  const env = makeEnv((e) => async () => loopTodo(e), S({ mode: 'off' }))
  try {
    env.h.sendTurn('任务')
    await settle(env, 'T1', '撞限')
    assert.deepEqual(env.calls, ['T1'])
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => [x.outcome, x.code, x.cause]), [['stopped', 'continuation-off', 'max-steps']])
    assert.equal(env.h.log.events.some((e) => e.kind === 'user' && e.meta?.['source'] === 'continuation'), false)
  } finally { env.h.close() }
})

test('zb34-15 预算止损不暂停队列：检查点前排队的用户消息照常执行', async () => {
  stepCount.clear()
  const env = makeEnv((e) => async () => (e.h.currentTurnId() === 'T1' ? loopTodo(e) : say(e, '插话的回答')), S({}, { maxRounds: 1 }), true)
  try {
    env.h.sendTurn('任务')
    await waitUntil(() => env.calls.includes('T1'), '首回合起跑')
    env.h.sendTurn('运行中补充的一句')
    env.releaseFirst()
    await settle(env, 'T2', '插话执行')
    assert.deepEqual(env.calls, ['T1', 'T2'], '止损只终结 Run；队列里的用户消息不被暂停位扣住')
    assert.equal(contsOf(env).at(-1)!.code, 'budget-rounds')
    assert.equal(env.h.runtimeState(0).queuePaused, false)
  } finally { env.h.close() }
})

test('zb34-16 设置存储：userData/continuation.json；缺省出厂值；写入持久；损坏回退出厂值', () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb34-ud-'))
  const file = join(dir, 'continuation.json')
  const a = run.createContinuationStore(dir)
  assert.equal(a.get().mode, 'auto')
  a.set({ mode: 'off', budget: { ...a.get().budget, maxRounds: 5 } })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).budget.maxRounds, 5)
  assert.equal(run.createContinuationStore(dir).get().budget.maxRounds, 5, '重开进程读回')
  assert.equal(run.createContinuationStore(dir).get().mode, 'off')
  writeFileSync(file, '{ not json', 'utf8')
  assert.deepEqual(run.createContinuationStore(dir).get(), run.factoryContinuationSettings(), '损坏不 fail-open')
  a.set({ mode: 'auto' })
  assert.equal(a.get().mode, 'auto', '设置即时生效（下一次检查点读到）')
})

test('zb34-17 接线静态门：设置面有开关；止损行按原因码说话；IPC 通道三处登记', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
  const settings = read('../src/renderer/views/SettingsView.tsx')
  assert.match(settings, /连续执行/, '设置页有「连续执行」开关')
  assert.match(settings, /continuationSettingsSet/, '经 IPC 写入')
  const app = read('../src/renderer/App.tsx')
  // CR-3 起止损文案的单点在 run-progress.ts（continuationLineText——App 的止损行与旧叙事分支共用一个源）
  const rp = read('../src/renderer/run-progress.ts')
  assert.match(rp, /continuation-off/, '止损行区分「连续执行已关闭」')
  // VB 批起关闭档与预算触达之间多了四个验收类原因码（各有说法）——两句既有文案仍在、且按原因码分支
  assert.match(rp, /\? '连续执行已关闭'\s*\n\s*: code === 'acceptance-paused'[\s\S]*?: code\.startsWith\('budget-'\) \? '自动续跑已停止（预算触达）'/, '止损行按原因码说话：关闭档 / 预算触达两句文案')
  assert.match(app, /text: continuationLineText\(p\)/, 'App 的续段叙事行消费同一文案源')
  assert.match(read('../src/shared/ipc-contract.ts'), /ContinuationSettingsGet/, 'IPC 契约')
  assert.match(read('../src/main/preload.ts'), /continuationSettingsGet/, 'preload 桥')
  assert.match(read('../src/main/main.ts'), /IpcChannel\.ContinuationSettingsGet/, '主进程 handler')
  assert.match(read('../src/host-core/service.ts'), /createContinuationStore/, '服务装配存储')
})

// ────────────── 宿主路径：超窗降级 / 重试退避 / 让位与停止（生产调用点核到） ──────────────

/** 内核 ≥ 1.29（含 K-4 超窗重试）时，超窗在回合内由恢复回调重试——不再走「续轮前强制压缩」的降级路径 */
const IN_TURN_CAPABLE = kernelPruneToolResults() !== null
/** 内核的疑似超窗错误（类实例取自内核 dist，保证 instanceof 成立） */
async function overWindowError(): Promise<Error> {
  const file = join(fileURLToPath(new URL('..', import.meta.url)), 'node_modules', '@lqc123qwe', 'car-runtime', 'dist', 'runtime-core', 'errors.js')
  const mod = (await import(pathToFileURL(file).href)) as { CarM8Error: new (...a: unknown[]) => Error }
  return new mod.CarM8Error('B080001', 'CAR-E-LLM-UNREACHABLE', 'provider HTTP 400：context length exceeded', undefined, true, 'context-limit-suspect')
}
const contEvents = (env: Env) => env.h.log.events.filter((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'turn/continuation')
const conts = (env: Env) => contEvents(env).map((e) => e.payload as ContPayload)
const userEvents = (env: Env) => env.h.log.events.filter((e) => e.kind === 'user' && e.turnId !== 'T0')

test('zb34-18 超窗且无可折叠历史 → retry-exhausted 止损，不排重试轮（任何内核：无 K-4 = 续轮前强制压缩 NORANGE；≥ 1.29 = 恢复回调未缩小 → error 收口 → 同一止损）', async () => {
  const bare = makeEnv(() => async () => { throw await overWindowError() })
  try {
    bare.h.sendTurn('任务')
    await settle(bare, 'T1', '超窗收口')
    assert.deepEqual(conts(bare).map((x) => [x.outcome, x.code, x.cause]), [['stopped', 'retry-exhausted', 'context-limit']], 'T1 是唯一回合：强制压缩 NORANGE → 止损，不排重试轮')
    assert.deepEqual(userEvents(bare).map((e) => e.turnId), ['T1'], '没有续轮 user 事件')
  } finally { bare.h.close() }
})

test('zb34-18b 旧内核降级（无 K-4，宿主层）：有更早回合 → 续轮前强制压缩，折叠后排入重试轮', { skip: IN_TURN_CAPABLE ? '当前内核含 K-4（内核 ≥ 1.29）——更早回合可折叠时由恢复回调在回合内重试（见 zb35-11）' : false }, async () => {
  let failed = false
  const hist = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (e.calls[e.calls.length - 1] !== t) e.calls.push(t)
    if (!failed) { failed = true; throw await overWindowError() }
    return say(e, '重试后完成')
  })
  try {
    hist.h.log.append('user', 'user', 'T0', '旧任务')
    hist.h.log.append('model', 'assistant', 'T0', '旧回答')
    hist.h.log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
    hist.h.sendTurn('任务')
    await settle(hist, 'T2', '重试轮收口')
    assert.deepEqual(hist.calls, ['T1', 'T2'], '强制压缩折叠 T0 后排入重试轮')
    const compact = hist.h.log.events.find((e) => e.kind === 'compact')!
    assert.ok(compact, '续轮前落了压缩事件')
    assert.equal((compact.payload as { mode?: unknown }).mode, undefined, '回合开始前的常规压缩（非回合内模式）')
    assert.ok(compact.seq < userEvents(hist).find((e) => e.turnId === 'T2')!.seq, '先压缩、后排续轮')
    // 末条 = CR-2 末检查点：重试轮正常收口（多轮 Run 落 finished；无 reason 键）
    assert.deepEqual(conts(hist).map((x) => [x.outcome, x.reason, x.round, x.runId]), [['scheduled', 'context-limit', 2, 'T1'], ['finished', undefined, 2, 'T1']], '重试轮不再止损')
    assert.deepEqual(userEvents(hist).find((e) => e.turnId === 'T2')!.meta, { source: 'continuation', runId: 'T1', round: 2, reason: 'context-limit' })
  } finally { hist.h.close() }
})
test('zb34-19 重试轮的宿主路径（白名单注入）：失败后退避 2 秒再排入；退避期间用户停止 → stopped(user-stopped)；退避期间用户新消息 → 重试轮让位撤回', async () => {
  const WHITELIST = ['CAR-E-LLM-TIMEOUT']
  const failing = (tag: string) => {
    let failed = false
    return makeEnv((e) => async () => {
      const t = e.h.currentTurnId()
      if (e.calls[e.calls.length - 1] !== t) e.calls.push(t)
      if (!failed) { failed = true; throw new Error(`CAR-E-LLM-TIMEOUT: ${tag}`) }
      return say(e, 'ok')
    }, undefined, false, { retryableErrorCodes: WHITELIST })
  }
  const a = failing('a')
  const b = failing('b')
  const c = failing('c')
  try {
    for (const env of [a, b, c]) env.h.sendTurn('任务')
    for (const env of [a, b, c]) await settle(env, 'T1', '失败收口')
    for (const env of [a, b, c]) {
      assert.deepEqual(env.calls, ['T1'], '收口后重试轮尚未落链（退避等待中）')
      assert.deepEqual(conts(env), [], '退避期间没有 scheduled 叙事')
    }
    assert.equal(b.h.abortTurn('T1'), 'aborted', '退避等待中的重试轮可被停止（期望回合 = 发起重试的那一轮）')
    c.h.sendTurn('用户新消息') // 退避等待中的重试轮给用户新消息让位
    const t1End = a.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!.ts
    await settle(a, 'T2', '退避后的重试轮')
    const t2User = userEvents(a).find((e) => e.turnId === 'T2')!
    assert.ok(t2User.ts - t1End >= 1900, `重试轮在退避之后才落链（实际间隔 ${t2User.ts - t1End}ms）`)
    // finished = CR-2 末检查点（重试轮正常收口）
    assert.deepEqual([a.calls, conts(a).map((x) => [x.outcome, x.reason, x.round])], [['T1', 'T2'], [['scheduled', 'retryable-failure', 2], ['finished', undefined, 2]]])
    assert.equal(userEvents(a).find((e) => e.turnId === 'T2')!.meta?.['source'], 'continuation')
    await settle(c, 'T2', '用户消息执行')
    await sleep(2300) // 超过退避时长：b / c 的重试轮都不得再出现
    assert.deepEqual([c.calls, conts(c).map((x) => [x.outcome, x.continuationTurnId, x.cause, x.round])], [['T1', 'T2'], [['withdrawn', null, 'human-first', 2]]], '让位：重试轮撤回（尚无输入可撤——continuationTurnId 为 null），用户消息照常执行')
    assert.deepEqual([b.calls, conts(b).map((x) => [x.outcome, x.code, x.cause])], [['T1'], [['stopped', 'user-stopped', 'retryable-failure']]], '停止：重试轮终结，其后不再出现该 Run 的续轮')
    for (const env of [b, c]) assert.equal(userEvents(env).some((e) => e.meta?.['source'] === 'continuation'), false)
  } finally {
    for (const env of [a, b, c]) env.h.close()
  }
})

test('zb34-21 超窗时队列里有用户消息（任何内核）：续轮前的强制压缩折叠刚失败的回合 → 排入重试轮；用户消息不被暂停位扣住、先于重试轮执行', async () => {
  let failed = false
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (e.calls[e.calls.length - 1] !== t) e.calls.push(t)
    if (!failed) { failed = true; throw await overWindowError() }
    return say(e, 'ok')
  }, undefined, true)
  try {
    env.h.sendTurn('任务')
    env.h.sendTurn('排队消息')
    env.releaseFirst()
    // 队列里的用户消息落链在失败的回合之后：恢复回调（≥ 1.29）缩不动时，驱动器的常规压缩仍能把刚失败的回合折叠
    // （保护段 = 最近 1 回合 = 排队消息那一轮）——降级重试路径在任何内核上都可达
    const retry = () => userEvents(env).find((e) => e.meta?.['source'] === 'continuation')
    await waitUntil(() => turnEnded(env, 'T1') && retry() !== undefined, '续轮排入')
    const compact = env.h.log.events.find((e) => e.kind === 'compact')!
    assert.ok(compact, '续轮前落了压缩事件')
    assert.equal((compact.payload as { mode?: unknown }).mode, undefined, '回合开始前的常规压缩（非回合内模式）')
    assert.ok(compact.seq < retry()!.seq, '先压缩、后排续轮')
    await settle(env, retry()!.turnId, '重试轮收口')
    assert.deepEqual(env.calls, ['T1', 'T2', retry()!.turnId], '用户消息先执行、重试轮在后（都没有等手动恢复）')
    assert.deepEqual(userEvents(env).map((e) => [e.turnId, e.meta?.['source'] ?? 'user']), [['T1', 'user'], ['T2', 'user'], [retry()!.turnId, 'continuation']], '重试轮排在用户消息之后')
    // finished = CR-2 末检查点（重试轮正常收口）
    assert.deepEqual(conts(env).map((x) => [x.outcome, x.reason, x.round, x.runId]), [['scheduled', 'context-limit', 2, 'T1'], ['finished', undefined, 2, 'T1']], '重试轮不再止损')
    assert.equal(env.h.runtimeState(0).queuePaused, false, '裁决续轮的 error 收口全程不暂停队列')
  } finally { env.h.close() }
})

test('zb34-22 白名单重试收口时队列里已有用户消息：不暂停，用户消息自动执行；退避后重试轮排在它之后照常执行', async () => {
  let failed = false
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (e.calls[e.calls.length - 1] !== t) e.calls.push(t)
    if (!failed) { failed = true; throw new Error('CAR-E-LLM-TIMEOUT: a') }
    return say(e, 'ok')
  }, undefined, true, { retryableErrorCodes: ['CAR-E-LLM-TIMEOUT'] })
  try {
    env.h.sendTurn('任务')
    env.h.sendTurn('排队消息')
    env.releaseFirst()
    await settle(env, 'T1', '失败收口')
    await waitUntil(() => turnEnded(env, 'T2'), '用户消息执行')
    assert.deepEqual(env.calls, ['T1', 'T2'], '驱动器已裁决重试的 error 收口不暂停队列——排队的用户消息自动执行')
    assert.equal(env.h.runtimeState(0).queuePaused, false, '暂停位未置')
    await settle(env, 'T3', '退避后的重试轮')
    // finished = CR-2 末检查点（重试轮正常收口）
    assert.deepEqual([env.calls, conts(env).map((x) => [x.outcome, x.reason, x.round])], [['T1', 'T2', 'T3'], [['scheduled', 'retryable-failure', 2], ['finished', undefined, 2]]], '退避到点后排入重试轮并执行')
  } finally { env.h.close() }
})
