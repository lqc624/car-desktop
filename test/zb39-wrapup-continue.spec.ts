/**
 * zb39：CR-3 收尾与恢复——《桌面端连续执行与可读进度-详细设计-2026-12-18》§6.8 收尾轮、§6.2.2【继续】资格、
 * §6.11 R7 收口汇总 / R9 止损动作条、§7 不变量 4、§10 T8 / T10 / T11 / T15。
 *
 * 口径（设计稿 + 2026-12-19 用户裁决 Q-CR5：收尾轮默认开启、可关）：
 *  - 收尾轮：自动止损（预算四维 / 无进展 / 拒绝熔断 / 重试用尽——有原因码的止损）之后、落 stopped 之前追加一轮
 *    （round + 1），叙事 outcome = 'wrapup'，user 事件 meta.source = 'wrapup'，提示词以「[收尾说明」开头；
 *  - 不出收尾轮：用户停止、连续执行关闭、续轮中途的不可续成因（无原因码的 stopped）、内核外故障（无 turnEnd）；
 *  - 止损时队列里有别的排队回合 → 不追加（排队的用户消息先执行，不在它后面补一个迟到的收尾）；
 *  - 收尾轮收口后不再续轮（不变量 4）；收尾轮被用户停止 → stopped(user-stopped)；
 *  - stopped / finished 叙事带收口汇总 summary（R7）：工具调用按类别 / 失败 / 被拒 / 写入文件数 / 重试 / 验证证据；
 *    「完成」标注为模型自报，仅当最后一次写入之后有测试命令成功退出才标已验证；
 *  - 【继续执行】= 用户动作，发一条固定短消息开启新 Run（预算重新计算）；只挂在链尾的 CR-1 形态止损行上。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as run from '../src/host-core/continuation-run.ts'
import { closeFactOf } from '../src/host-core/continuation.ts'
import { runProgressOf } from '../src/host-core/runProgress.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import * as rp from '../src/renderer/run-progress.ts'
import { sameItem } from '../src/renderer/chat-flow.ts'
import { questionMapOf } from '../src/renderer/chat-search.ts'
import { CONTINUE_RUN_PROMPT } from '../src/shared/run-prompts.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { RunProgressState, SessionEventDTO } from '../src/shared/ipc-contract.ts'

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
/** 失败的调用：工具结果顶层带 error（内核形态——不是 result 里的对象） */
const failCall = (c: Chain, t: string, tool: string, args: unknown, error: string) => {
  const id = `c${c.events.length}`
  c.add('toolCall', t, { id, tool, args })
  c.add('toolResult', t, { id, error })
}
const denied = (c: Chain, t: string) => {
  const id = `c${c.events.length}`
  c.add('toolCall', t, { id, tool: 'fs_write', args: { path: 'a.txt' } })
  c.add('toolResult', t, { id, error: 'authorization-denied', granted: false, mode: 'confirm' })
}
const todo = (c: Chain, t: string, rows: Array<[string, string]>) => call(c, t, 'todo_write', { todos: rows.map(([content, status]) => ({ content, status })) }, { ok: true })
const closeMax = (c: Chain, t: string) => c.add('turnEnd', t, null, { reason: 'error', detail: 'max-steps' })
const closeWith = (meta: Record<string, unknown>) => (c: Chain, t: string) => c.add('turnEnd', t, null, meta)
const closes = (...list: Array<(c: Chain, t: string) => void>) => (c: Chain, t: string) => list[Number(t.slice(1)) - 1]!(c, t)
const read = (path: string) => (c: Chain, t: string) => call(c, t, 'fs_read', { path })
const r4 = (c: Chain, t: string) => ['a.txt', 'b.txt', 'c.txt', 'd.txt'].forEach((path) => read(path)(c, t))

const S = (patch: Record<string, unknown> = {}, budget: Record<string, unknown> = {}): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), ...patch, budget: { ...run.factoryContinuationSettings().budget, ...budget } })

/** 逐轮推进一个 Run：每轮落（续轮叙事 + 续轮 user）→ 回合事件 → turnEnd → 检查点裁决 */
function drive(
  rounds: Array<(c: Chain, t: string) => void>,
  settings: run.ContinuationSettings = S(),
  opts: { close?: (c: Chain, t: string) => void; now?: (k: number) => number; codes?: string[] } = {},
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
const lastStop = (vs: run.Verdict[]) => vs.at(-1) as run.StopVerdict

/** 宿主 enqueueWrapup 落链的收尾叙事形态 */
const wrapNarrative = (t: string, extra: Record<string, unknown> = {}) => ({
  type: 'turn/continuation', outcome: 'wrapup', runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: t,
  reason: 'max-steps', code: 'budget-steps', message: '已达到连续执行的步数预算（8/8 步）', cause: 'max-steps', attempt: 2, maxAttempts: 16, ...extra,
})

test('zb39-1 设置：收尾轮缺省开；非布尔回缺省；写入持久；重开进程读回', () => {
  assert.equal(run.factoryContinuationSettings().wrapup, true, 'Q-CR5：默认开启')
  assert.equal(run.sanitizeContinuationSettings({ wrapup: false }).wrapup, false)
  assert.equal(run.sanitizeContinuationSettings({ wrapup: 'no' }).wrapup, true, '非法值回缺省（不 fail-open）')
  assert.equal(run.sanitizeContinuationSettings(null).wrapup, true)
  const dir = mkdtempSync(join(tmpdir(), 'car-zb39-ud-'))
  const store = run.createContinuationStore(dir)
  store.set({ wrapup: false })
  assert.equal(JSON.parse(readFileSync(join(dir, 'continuation.json'), 'utf8')).wrapup, false)
  assert.equal(run.createContinuationStore(dir).get().wrapup, false, '重开进程读回')
  store.set({ wrapup: true })
  assert.equal(store.get().wrapup, true)
})

test('zb39-2 裁决的收尾标记（T8 / T10）：有原因码的自动止损 → wrapup；用户停止 / 连续执行关闭 / 无原因码 → 不带；关掉开关一律不带', () => {
  const same = (c: Chain, t: string) => { for (let i = 0; i < 3; i++) read('a.txt')(c, t) }
  const twoDenied = (c: Chain, t: string) => { denied(c, t); denied(c, t); call(c, t, 'fs_read', { path: t }) }
  const one = (c: Chain, t: string) => read('a.txt')(c, t)
  const fail = closeWith({ reason: 'error', detail: 'CAR-E-LLM-TIMEOUT: 单请求时限到点', code: 'B080001', kind: 'deadline-exceeded' })
  const closeUsage = (requests: number) => (c: Chain, t: string) => c.add('turnEnd', t, null, { reason: 'error', detail: 'max-steps', usage: { input: 100, output: 10, cacheRead: 0, cacheCreation: 0, requests } })
  const reads40 = (c: Chain, t: string) => Array.from({ length: 40 }, (_, i) => read(`f${i}.txt`)(c, t))
  const nowWall = () => ({ now: (k: number) => BASE_TS + (k === 1 ? 4_999 : 5_000) })
  const codes = ['CAR-E-LLM-TIMEOUT']
  const OFF = { wrapup: false }
  type Case = { what: string; code: string; on: () => run.Verdict[]; off: () => run.Verdict[] }
  const auto: Case[] = [
    { what: '轮次预算', code: 'budget-rounds', on: () => drive([r4, r4], S({}, { maxRounds: 2 })), off: () => drive([r4, r4], S(OFF, { maxRounds: 2 })) },
    { what: '步数预算', code: 'budget-steps', on: () => drive([r4, r4], S({}, { maxSteps: 8 })), off: () => drive([r4, r4], S(OFF, { maxSteps: 8 })) },
    { what: '墙钟预算', code: 'budget-wall-clock', on: () => drive([r4, r4], S({}, { maxWallClockMs: 5_000 }), nowWall()), off: () => drive([r4, r4], S(OFF, { maxWallClockMs: 5_000 }), nowWall()) },
    { what: '请求预算', code: 'budget-requests', on: () => drive([reads40, reads40], S({}, { maxRequests: 80 }), { close: closeUsage(40) }), off: () => drive([reads40, reads40], S(OFF, { maxRequests: 80 }), { close: closeUsage(40) }) },
    { what: '无进展', code: 'no-progress', on: () => drive([same, same, same, same]), off: () => drive([same, same, same, same], S(OFF)) },
    { what: '拒绝熔断', code: 'deny-budget', on: () => drive([twoDenied, twoDenied, twoDenied]), off: () => drive([twoDenied, twoDenied, twoDenied], S(OFF)) },
    { what: '重试用尽', code: 'retry-exhausted', on: () => drive([one, one, one], S(), { close: fail, codes }), off: () => drive([one, one, one], S(OFF), { close: fail, codes }) },
  ]
  assert.deepEqual([...run.WRAPUP_CODES].sort(), auto.map((k) => k.code).sort(), '收尾的原因码全集 = 有原因码的自动止损')
  for (const k of auto) {
    const s = lastStop(k.on())
    assert.deepEqual([s.kind, s.code, s.wrapup, typeof s.message], ['stop', k.code, true, 'string'], `${k.what}：自动止损追加收尾轮`)
    const o = lastStop(k.off())
    assert.deepEqual([o.code, o.wrapup], [k.code, false], `${k.what}：关掉开关就不带`)
  }
  // 不出收尾轮的止损
  const offMode = lastStop(drive([read('a.txt')], S({ mode: 'off' })))
  assert.deepEqual([offMode.code, offMode.wrapup], ['continuation-off', false], '连续执行关闭 = 手动逐步，不追加收尾轮')
  const killed = lastStop(drive([one, one], S(), { close: closes(closeMax, closeWith({ reason: 'aborted' })) }))
  assert.deepEqual([killed.code, killed.wrapup], ['user-stopped', false], '用户停止')
  const trunc = lastStop(drive([one, one], S(), { close: closes(closeMax, closeWith({ reason: 'max-tokens' })) }))
  assert.deepEqual([trunc.code, trunc.wrapup], [null, false], '续轮中途的不可续成因（无原因码）')
  const plan = (c: Chain, t: string) => todo(c, t, [['读', 'done'], ['写', 'in_progress']])
  const talkOnly = lastStop(drive([plan, () => void 0], S(), { close: closes(closeMax, closeWith({ reason: 'completed' })) }))
  assert.deepEqual([talkOnly.code, talkOnly.reason, talkOnly.wrapup], [null, 'incomplete-todos', false], '只说不做的止损（无原因码）')
  // 续轮裁决没有收尾标记
  assert.equal('wrapup' in drive([r4], S())[0]!, false)
})

test('zb39-3 收尾轮收口（纯函数）：不再续轮（不变量 4）；stopped 取收尾叙事里记下的原因码 / 说明 / 成因；被用户停止 → user-stopped', () => {
  const build = (wrap: Record<string, unknown>, body: (c: Chain, t: string) => void, close: (c: Chain, t: string) => void) => {
    const c = chain()
    c.add('user', 'T1', '做任务')
    read('a.txt')(c, 'T1')
    read('b.txt')(c, 'T1')
    closeMax(c, 'T1')
    c.add('system', 'T1', wrapNarrative('T2', wrap))
    c.add('user', 'T2', '[收尾说明] …', { source: 'wrapup', runId: 'T1', round: 2 })
    body(c, 'T2')
    close(c, 'T2')
    const v = run.checkpointDecide(c.events, closeFactOf(c.events.at(-1))!, S({}, { maxRounds: 1 }), BASE_TS + 20_000)
    return { c, v: v as run.StopVerdict }
  }
  const MSG = '已达到连续执行的步数预算（8/8 步）'
  const ok = build({}, (c, t) => c.add('assistant', t, '收尾说明：做了一半'), closeWith({ reason: 'completed' }))
  assert.deepEqual([ok.v.kind, ok.v.code, ok.v.message, ok.v.cause, ok.v.reason, ok.v.wrapup, ok.v.runId, ok.v.round, ok.v.sourceTurnId], ['stop', 'budget-steps', MSG, 'max-steps', 'max-steps', false, 'T1', 2, 'T2'], '收尾轮正常收口：原原因码 / 说明 / 成因原样落 stopped，不再出收尾轮')
  assert.deepEqual([ok.v.progress.stepsTotal, ok.v.progress.round, ok.v.budget.rounds], [3, 2, { used: 2, max: 1 }], '进度与预算把收尾轮算进去（T1 两步 + 收尾一步）')
  const loops = build({}, (c, t) => { read('x')(c, t); read('y')(c, t) }, closeMax)
  assert.deepEqual([loops.v.kind, loops.v.code, loops.v.wrapup], ['stop', 'budget-steps', false], '收尾轮自己撞了步数上限（模型不听指令继续干活）→ 仍落原原因码，不出第二个收尾轮')
  const killed = build({}, () => void 0, closeWith({ reason: 'aborted' }))
  assert.deepEqual([killed.v.code, killed.v.message, killed.v.cause, killed.v.wrapup], ['user-stopped', '已按你的停止指令结束', 'aborted', false], '收尾轮被用户停止')
  const tampered = build({ code: 'bogus-code', message: 7 }, () => void 0, closeWith({ reason: 'completed' }))
  assert.deepEqual([tampered.v.code, tampered.v.message, tampered.v.wrapup], [null, null, false], '收尾叙事里的原因码 / 说明被改坏 → 无原因码的 stopped，不抛')
  const noCode = build({ code: undefined }, () => void 0, closeWith({ reason: 'completed' }))
  assert.equal(noCode.v.code, null, '收尾叙事缺原因码键 = 无原因码')
  // 收尾轮算进 Run：轮次链、轮号、重试数不受收尾叙事的 reason 影响
  assert.deepEqual(run.runOf(ok.c.events, 'T2').rounds, ['T1', 'T2'])
  assert.equal(run.runOf(ok.c.events, 'T2').round, 2)
  const retried = build({ reason: 'retryable-failure' }, () => void 0, closeWith({ reason: 'completed' }))
  assert.equal(run.runOf(retried.c.events, 'T2').retries, 0, '收尾叙事的 reason 是重试类也不多计一次重试')
})

test('zb39-4 收口汇总（R7 事实）：工具调用按类别 / 失败 / 被拒 / 写入文件数 / 重试 / 验证证据（最后一次写入之后成功退出的测试命令）', () => {
  const c = chain()
  c.add('user', 'T1', '做任务')
  const bash = (t: string, command: string, taskId: string, exit: number | null) => {
    call(c, t, 'bash_run', { command }, { ok: true, taskId, state: 'running' })
    if (exit !== null) c.add('system', 'session', { type: 'bash/exit', taskId, exitCode: exit, durationMs: 10, outputBytes: 5 })
  }
  bash('T1', 'npm test', 'BK-1', 0) // 最后一次写入之前 → 不算证据
  call(c, 'T1', 'fs_write', { path: 'a.txt', content: '1' })
  call(c, 'T1', 'fs_write', { path: 'a.txt', content: '2' }) // 同一文件写两次
  call(c, 'T1', 'fs_write', { path: 'b.txt', content: '3' })
  failCall(c, 'T1', 'fs_write', { path: 'c.txt', content: 'x' }, 'EACCES') // 失败的写：不计文件、计失败
  bash('T1', 'npm test', 'BK-2', 1) // 测试命令失败 → 不算
  bash('T1', 'npm run build', 'BK-3', 0) // 非测试命令 → 不算
  bash('T1', 'node --test test/', 'BK-4', 0) // 成功，但其后还有写入 → 不算
  bash('T1', 'pytest', 'BK-5', null) // 收口时仍在运行 → 不算
  denied(c, 'T1')
  denied(c, 'T1')
  call(c, 'T1', 'fs_write', { path: 'd.txt', content: '4' })
  bash('T1', 'cargo test', 'BK-6', 0) // 最后一次写入之后 → 算
  todo(c, 'T1', [['读', 'done'], ['写', 'in_progress']])
  closeMax(c, 'T1')
  assert.deepEqual(run.runOf(c.events, 'T1').summary, {
    byTool: { bash_run: 6, fs_write: 7, todo_write: 1 },
    failed: { total: 1, byTool: { fs_write: 1 } },
    denied: 2,
    files: 3,
    retries: 0,
    verified: 1,
  })
  // 没有写入：任何成功退出的测试命令都是证据
  const d = chain()
  d.add('user', 'T1', '做任务')
  call(d, 'T1', 'bash_run', { command: 'npm test' }, { ok: true, taskId: 'BK-9', state: 'running' })
  d.add('system', 'session', { type: 'bash/exit', taskId: 'BK-9', exitCode: 0, durationMs: 1, outputBytes: 1 })
  closeMax(d, 'T1')
  assert.equal(run.runOf(d.events, 'T1').summary.verified, 1)
  // 测试命令被用户终止（stopped）不算；命令被脱敏改写不影响判据（判的是调用参数）
  d.add('user', 'T2', '继续')
  call(d, 'T2', 'bash_run', { command: 'go test ./...' }, { ok: true, taskId: 'BK-10', state: 'running' })
  d.add('system', 'session', { type: 'bash/exit', taskId: 'BK-10', exitCode: 0, stopped: true, durationMs: 1, outputBytes: 1 })
  assert.equal(run.runOf(d.events, 'T2').summary.verified, 0, '被终止的命令不是证据')
  // 重试轮数进汇总；多轮 Run 的末检查点（finished）带汇总；止损裁决带汇总
  const e = chain()
  e.add('user', 'T1', '做任务')
  call(e, 'T1', 'fs_write', { path: 'x.txt', content: '1' })
  closeMax(e, 'T1')
  e.add('system', 'T1', { type: 'turn/continuation', outcome: 'scheduled', runId: 'T1', round: 2, sourceTurnId: 'T1', continuationTurnId: 'T2', reason: 'retryable-failure', attempt: 2, maxAttempts: 16 })
  e.add('user', 'T2', '[自动续跑 …', { source: 'continuation', runId: 'T1', round: 2, reason: 'retryable-failure' })
  e.add('assistant', 'T2', '好了')
  const closing = run.runClosing(e.events, 'T2', S().budget, BASE_TS + 99_000)!
  assert.deepEqual([closing.run.summary.retries, closing.run.summary.files, closing.run.summary.byTool], [1, 1, { fs_write: 1 }])
  const stopped = lastStop(drive([r4, r4], S({}, { maxRounds: 2 })))
  assert.deepEqual(stopped.summary, { byTool: { fs_read: 8 }, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 })
  assert.equal('summary' in (drive([r4], S())[0]!), false, '续轮裁决不带汇总（收口才有）')
  // 测试命令的退出码必须属于测试本身：接控制符 / 管道的（`|| true` 永远成功、`| tail` 拿 tail 的码）不算证据；`cd x && npm test` 算
  const f = chain()
  f.add('user', 'T1', '做任务')
  call(f, 'T1', 'bash_run', { command: 'npm test || true' }, { ok: true, taskId: 'BK-11', state: 'running' })
  f.add('system', 'session', { type: 'bash/exit', taskId: 'BK-11', exitCode: 0, durationMs: 1, outputBytes: 1 })
  call(f, 'T1', 'bash_run', { command: 'npm test | tail -20' }, { ok: true, taskId: 'BK-12', state: 'running' })
  f.add('system', 'session', { type: 'bash/exit', taskId: 'BK-12', exitCode: 0, durationMs: 1, outputBytes: 1 })
  assert.equal(run.runOf(f.events, 'T1').summary.verified, 0, '控制符 / 管道之后的退出码不算测试的退出码')
  assert.deepEqual([run.isTestCommand('cd repo && npm test'), run.isTestCommand('npm test || true'), run.isTestCommand('npm test | tail -20'), run.isTestCommand('npm run build')], [true, false, false, false])
  call(f, 'T1', 'bash_run', { command: 'cd repo && npm test' }, { ok: true, taskId: 'BK-13', state: 'running' })
  f.add('system', 'session', { type: 'bash/exit', taskId: 'BK-13', exitCode: 0, durationMs: 1, outputBytes: 1 })
  assert.equal(run.runOf(f.events, 'T1').summary.verified, 1)
})

test('zb39-5 提示词：收尾提示词带停止原因与四项交代、以「[收尾说明」开头；【继续执行】是固定短消息、以「[继续执行」开头', () => {
  const p = run.wrapupPrompt('已达到连续执行的步数预算（512/512 步）')
  assert.ok(p.startsWith('[收尾说明]'), p)
  assert.ok(p.includes('已达到连续执行的步数预算（512/512 步）'), '停止原因原样带入')
  for (const must of ['不要调用工具', '已完成什么', '未完成什么', '如何验证', '需要用户做什么', '不要编造']) assert.ok(p.includes(must), `缺：${must}`)
  assert.ok(p.length <= 260, `收尾提示词长度 ${p.length}`)
  assert.ok(CONTINUE_RUN_PROMPT.startsWith('[继续执行]'), CONTINUE_RUN_PROMPT)
  for (const must of ['先核对已完成的工作', '不要重复已完成的操作']) assert.ok(CONTINUE_RUN_PROMPT.includes(must), `缺：${must}`)
  assert.ok(CONTINUE_RUN_PROMPT.length <= 200, `继续执行消息长度 ${CONTINUE_RUN_PROMPT.length}`)
  assert.equal(run.continuationPrompt('max-steps', 2, null).includes('[收尾说明'), false, '续轮提示词与收尾提示词是两个模板')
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
  const dir = mkdtempSync(join(tmpdir(), 'car-zb39-'))
  const env = { calls: [] } as Env
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: null,
    continuationSettings: () => settings ?? run.factoryContinuationSettings(),
    ...extra,
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-wrap', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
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
interface ContPayload { outcome: string; code?: string | null; cause?: string; reason?: string | null; runId?: string; round?: number; continuationTurnId?: string | null; attempt?: number; maxAttempts?: number; progress?: Record<string, unknown>; budget?: Record<string, { used: number; max: number }>; message?: string | null; summary?: run.ClosingSummary }
const contEvents = (env: Env) => env.h.log.events.filter((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'turn/continuation')
const contsOf = (env: Env): ContPayload[] => contEvents(env).map((e) => e.payload as ContPayload)
const userEvents = (env: Env) => env.h.log.events.filter((e) => e.kind === 'user')
const wrapupUsers = (env: Env) => userEvents(env).filter((e) => e.meta?.['source'] === 'wrapup')
const turnEnded = (env: Env, turnId: string) => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === turnId)
async function settle(env: Env, lastTurnId: string, what: string): Promise<void> {
  await waitUntil(() => !env.h.busy && turnEnded(env, lastTurnId), what)
  await sleep(30)
}
const BUDGET2 = { checkpointEverySteps: 2, maxRounds: 1 }

test('zb39-6 收尾轮（T10，宿主）：预算止损且队列为空 → 追加收尾轮 → 收口后落 stopped（原因码 / 说明同收尾叙事）；其后不再续轮', async () => {
  stepCount.clear()
  const seen: string[] = []
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t !== 'T2') return loopTodo(e)
    const lastUser = [...e.h.log.events].reverse().find((x) => x.kind === 'user')!
    seen.push(`${lastUser.turnId}:${String(lastUser.payload).slice(0, 6)}:${String(lastUser.meta?.['source'])}`)
    return say(e, '收尾说明：已完成一部分，其余未完成；核对后可点继续执行。')
  }, S({}, BUDGET2))
  try {
    env.h.sendTurn('任务')
    await settle(env, 'T2', '收尾轮收口')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2'], '一轮任务 + 一轮收尾，其后不再续')
    assert.deepEqual(seen, ['T2:[收尾说明]:wrapup'], '收尾轮首个请求之前，链上最后一条 user 事件就是收尾提示词（来源 wrapup）')
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => [x.outcome, x.code, x.runId, x.round, x.sourceTurnId]), [['wrapup', 'budget-rounds', 'T1', 2, 'T1'], ['stopped', 'budget-rounds', 'T1', 2, 'T2']])
    const w = c[0]!
    assert.deepEqual([w.continuationTurnId, w.cause, w.reason, w.attempt, w.maxAttempts], ['T2', 'max-steps', 'max-steps', 2, 1])
    assert.equal(w.message, '已达到连续执行的轮次上限（1/1 轮）')
    assert.deepEqual([w.progress!['round'], w.progress!['stepsInRound'], w.progress!['stepsTotal'], w.progress!['toolCalls'], w.budget!.rounds], [1, 2, 2, 2, { used: 1, max: 1 }])
    const u = wrapupUsers(env)
    assert.equal(u.length, 1)
    assert.deepEqual(u[0]!.meta, { source: 'wrapup', runId: 'T1', round: 2 })
    assert.ok(String(u[0]!.payload).startsWith('[收尾说明]') && String(u[0]!.payload).includes(w.message!), 'user 事件 = 收尾提示词')
    // 链序：T1 收口 → 收尾叙事 → 收尾 user → 收尾回答 → T2 收口 → stopped
    const ev = env.h.log.events
    const at = (pred: (e: SessionEventDTO) => boolean) => ev.find(pred)!.seq
    assert.ok(at((e) => e.kind === 'turnEnd' && e.turnId === 'T1') < contEvents(env)[0]!.seq, '收尾叙事在 T1 收口之后')
    assert.ok(contEvents(env)[0]!.seq < u[0]!.seq && u[0]!.seq < at((e) => e.kind === 'assistant' && e.turnId === 'T2'), '叙事 → user → 回答')
    assert.ok(at((e) => e.kind === 'assistant' && e.turnId === 'T2') < at((e) => e.kind === 'turnEnd' && e.turnId === 'T2') && at((e) => e.kind === 'turnEnd' && e.turnId === 'T2') < contEvents(env)[1]!.seq, '回答 → T2 收口 → stopped（stopped 落在收尾轮之后）')
    const st = c[1]!
    assert.deepEqual([st.message, st.cause, st.reason, st.continuationTurnId], [w.message, 'max-steps', 'max-steps', undefined])
    assert.deepEqual([st.progress!['stepsTotal'], st.progress!['round'], st.budget!.rounds], [3, 2, { used: 2, max: 1 }], 'stopped 的进度含收尾轮（2 步 + 1 步）')
    assert.equal(env.h.runtimeState(0).queuePaused, false)
    assert.equal(env.h.runtimeState(0).progress, undefined, '收口后无投影')
    assert.deepEqual([w.summary, st.summary], [{ byTool: { todo_write: 2 }, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 }, { byTool: { todo_write: 2 }, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 }], '收尾叙事与 stopped 都带收口汇总')
  } finally { env.h.close() }
})

test('zb39-7 关掉收尾轮（设置）：止损即落 stopped，不出收尾叙事与收尾 user 事件', async () => {
  stepCount.clear()
  const env = makeEnv((e) => async () => loopTodo(e), S({ wrapup: false }, BUDGET2))
  try {
    env.h.sendTurn('任务')
    await settle(env, 'T1', '预算止损')
    assert.deepEqual(env.calls, ['T1'])
    assert.deepEqual(contsOf(env).map((x) => [x.outcome, x.code, x.cause, x.round]), [['stopped', 'budget-rounds', 'max-steps', 1]], 'stopped 的轮号不含收尾轮')
    assert.equal(wrapupUsers(env).length, 0)
  } finally { env.h.close() }
})

test('zb39-8 止损时队列里有排队消息：不追加收尾轮；排队的用户消息照常执行', async () => {
  stepCount.clear()
  const env = makeEnv((e) => async () => (e.h.currentTurnId() === 'T1' ? loopTodo(e) : say(e, '插话的回答')), S({}, BUDGET2), true)
  try {
    env.h.sendTurn('任务')
    await waitUntil(() => env.calls.includes('T1'), '首回合起跑')
    env.h.sendTurn('运行中补充的一句')
    env.releaseFirst()
    await settle(env, 'T2', '插话执行')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2'], '只有任务回合与用户排队的消息——没有收尾轮')
    assert.deepEqual(contsOf(env).map((x) => [x.outcome, x.code]), [['stopped', 'budget-rounds']])
    assert.equal(wrapupUsers(env).length, 0, '不在用户消息后面补一个迟到的收尾')
    assert.equal(env.h.runtimeState(0).queuePaused, false)
  } finally { env.h.close() }
})

test('zb39-9 收尾轮执行中被用户停止 → stopped(user-stopped)；其后不再出现该 Run 的叙事', async () => {
  stepCount.clear()
  let inT2!: () => void
  let releaseT2!: () => void
  const entered = new Promise<void>((r) => { inT2 = r })
  const gate = new Promise<void>((r) => { releaseT2 = r })
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t !== 'T2') return loopTodo(e)
    inT2()
    await gate
    return loopTodo(e) // 再走一步工具环 → 回到循环头时停止旗标生效 → aborted 收口
  }, S({}, BUDGET2))
  try {
    env.h.sendTurn('任务')
    await entered
    assert.equal(env.h.abortTurn(), 'aborted')
    releaseT2()
    await settle(env, 'T2', '收尾轮被停止')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2'])
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => [x.outcome, x.code, x.cause]), [['wrapup', 'budget-rounds', 'max-steps'], ['stopped', 'user-stopped', 'aborted']])
    assert.equal(c[1]!.message, '已按你的停止指令结束')
    assert.equal(userEvents(env).some((e) => e.turnId === 'T3'), false, '不再排下一轮')
  } finally { env.h.close() }
})

test('zb39-10 收尾轮自己撞步数上限：仍落原原因码的 stopped；只出一个收尾轮', async () => {
  stepCount.clear()
  const env = makeEnv((e) => async () => loopTodo(e), S({}, BUDGET2))
  try {
    env.h.sendTurn('任务')
    await settle(env, 'T2', '收尾轮撞限')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2'], '收尾轮不再触发续轮，也不再出第二个收尾轮')
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => [x.outcome, x.code, x.cause, x.message]), [['wrapup', 'budget-rounds', 'max-steps', '已达到连续执行的轮次上限（1/1 轮）'], ['stopped', 'budget-rounds', 'max-steps', '已达到连续执行的轮次上限（1/1 轮）']])
    assert.equal(c[1]!.cause, 'max-steps', '说明取收尾叙事记下的那一份，不按收尾轮的步数重算')
    assert.equal(wrapupUsers(env).length, 1)
  } finally { env.h.close() }
})

test('zb39-11 不出收尾轮的止损（T8）：连续执行关闭 / 续轮被用户停止 / 续轮以输出截断收口', async () => {
  stepCount.clear()
  const a = makeEnv((e) => async () => loopTodo(e), S({ mode: 'off' }, BUDGET2))
  try {
    a.h.sendTurn('任务')
    await settle(a, 'T1', '撞限')
    assert.deepEqual([a.calls, contsOf(a).map((x) => [x.outcome, x.code])], [['T1'], [['stopped', 'continuation-off']]])
    assert.equal(wrapupUsers(a).length, 0, '连续执行关闭 = 手动逐步，不追加收尾轮')
  } finally { a.h.close() }
  let inT2!: () => void
  let releaseT2!: () => void
  const entered = new Promise<void>((r) => { inT2 = r })
  const gate = new Promise<void>((r) => { releaseT2 = r })
  let t2Calls = 0
  // 检查点间隔 3：停止落在续轮第 2 步（未到步数边界）——落在边界上的停止由内核按 max-steps 收口，是另一种形态
  const b = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t !== 'T2') return loopTodo(e)
    if (++t2Calls === 1) return loopTodo(e)
    inT2()
    await gate
    return loopTodo(e)
  }, S({}, { checkpointEverySteps: 3, maxRounds: 16 }))
  try {
    b.h.sendTurn('任务')
    await entered
    assert.equal(b.h.abortTurn(), 'aborted')
    releaseT2()
    await settle(b, 'T2', '续轮被停止')
    assert.deepEqual(contsOf(b).map((x) => [x.outcome, x.code]), [['scheduled', undefined], ['stopped', 'user-stopped']], '用户停止不出收尾轮')
    assert.equal(wrapupUsers(b).length, 0)
  } finally { b.h.close() }
  const c = makeEnv((e) => async () => {
    if (e.h.currentTurnId() !== 'T2') return loopTodo(e)
    e.calls.push('T2')
    return { stopReason: 'length', text: '半截回答' }
  }, S({}, { checkpointEverySteps: 2, maxRounds: 16 }))
  try {
    c.h.sendTurn('任务')
    await settle(c, 'T2', '续轮截断')
    await sleep(60)
    assert.deepEqual(c.calls, ['T1', 'T2'], '输出截断（Q-CR7）：续轮不再续，也不出收尾轮')
    assert.deepEqual(contsOf(c).map((x) => [x.outcome, x.code, x.cause]), [['scheduled', undefined, undefined], ['stopped', undefined, 'max-tokens']])
    assert.equal(wrapupUsers(c).length, 0)
  } finally { c.h.close() }
})

test('zb39-12 error 收口后的自动止损（重试用尽）且队列为空：收尾轮照跑，不被队列暂停位扣住', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (e.calls[e.calls.length - 1] !== t) e.calls.push(t)
    if (t === 'T1') throw new Error('CAR-E-LLM-TIMEOUT: boom')
    return say(e, '收尾说明：请求连续失败，已完成的部分见上。')
  }, { ...S(), maxRetries: 0 }, false, { retryableErrorCodes: ['CAR-E-LLM-TIMEOUT'] })
  try {
    env.h.sendTurn('任务')
    await settle(env, 'T2', '收尾轮收口')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2'])
    assert.deepEqual(contsOf(env).map((x) => [x.outcome, x.code]), [['wrapup', 'retry-exhausted'], ['stopped', 'retry-exhausted']])
    assert.equal(contsOf(env)[0]!.message, '自动重试已用完（0 次）')
    assert.equal(env.h.runtimeState(0).queuePaused, false, 'error 收口的止损不因收尾轮入队而置暂停位（否则收尾轮被扣在队首）')
    assert.equal(wrapupUsers(env).length, 1)
  } finally { env.h.close() }
})

test('zb39-13 【继续执行】（T11）：发一条固定短消息 → 开新 Run（新 runId、预算重新计算）；原 Run 的叙事不改写', async () => {
  stepCount.clear()
  const env = makeEnv((e) => async () => (['T3', 'T6'].includes(e.h.currentTurnId()) ? say(e, '收尾说明') : loopTodo(e)), S({}, { checkpointEverySteps: 2, maxRounds: 2 }))
  try {
    env.h.sendTurn('任务')
    await settle(env, 'T3', '首个 Run 止损 + 收尾')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'], 'T1 → 续轮 T2 → 轮次预算触达 → 收尾 T3')
    const before = JSON.parse(JSON.stringify(contsOf(env))) as ContPayload[]
    assert.deepEqual(before.map((x) => [x.outcome, x.code, x.runId, x.round]), [['scheduled', undefined, 'T1', 2], ['wrapup', 'budget-rounds', 'T1', 3], ['stopped', 'budget-rounds', 'T1', 3]])
    env.h.sendTurn(CONTINUE_RUN_PROMPT)
    await settle(env, 'T6', '新 Run 跑完')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'], '新 Run：T4 → 续轮 T5（预算重置，第 1 轮之后照续）→ 止损 → 收尾 T6')
    const conts = contsOf(env)
    assert.deepEqual(JSON.parse(JSON.stringify(conts.slice(0, 3))), before, '原 Run 的叙事逐字段不变（append-only）')
    assert.deepEqual(conts.slice(3).map((x) => [x.outcome, x.code, x.runId, x.round]), [['scheduled', undefined, 'T4', 2], ['wrapup', 'budget-rounds', 'T4', 3], ['stopped', 'budget-rounds', 'T4', 3]], '新 Run 的 runId = 这条消息的回合')
    assert.deepEqual(conts[3]!.budget!.rounds, { used: 1, max: 2 }, '预算从新 Run 起点重新计算（原 Run 第 1 轮就已触达 1/1）')
    const u = userEvents(env).find((e) => e.turnId === 'T4')!
    assert.deepEqual([String(u.payload), u.meta?.['source']], [CONTINUE_RUN_PROMPT, undefined], '【继续执行】是一条真实的用户消息（气泡、进问题地图），不是驱动器的自动续轮')
    assert.equal(wrapupUsers(env).filter((e) => e.meta?.['runId'] === 'T4').length, 1, '新 Run 止损后同样出一次收尾轮')
  } finally { env.h.close() }
})

test('zb39-21 用户点停止恰好落在步数边界上（内核按 max-steps 收口、暂停位已置）：预算止损照落 stopped，不把收尾轮排进暂停队列', async () => {
  stepCount.clear()
  let inLast!: () => void
  let release!: () => void
  const entered = new Promise<void>((r) => { inLast = r })
  const gate = new Promise<void>((r) => { release = r })
  let n = 0
  const env = makeEnv((e) => async () => {
    if (++n === 2) {
      inLast()
      await gate
    }
    return loopTodo(e)
  }, S({}, BUDGET2))
  try {
    env.h.sendTurn('任务')
    await entered
    assert.equal(env.h.abortTurn(), 'aborted')
    release()
    await settle(env, 'T1', '步数边界上的停止')
    await sleep(80)
    assert.deepEqual(env.calls, ['T1'], '收尾轮没有排进暂停队列')
    assert.deepEqual(contsOf(env).map((x) => [x.outcome, x.code]), [['stopped', 'budget-rounds']])
    assert.equal(wrapupUsers(env).length, 0)
    assert.equal(env.h.runtimeState(0).queuePaused, false, '队列已空，暂停位自清')
  } finally { env.h.close() }
})

test('zb39-22（防御路径）收尾轮已排队、尚未开跑时用户新消息到达：收尾轮让位撤回，止损照常落账（收尾叙事之后必有终态叙事）', async () => {
  stepCount.clear()
  let hook: (() => void) | null = null
  const env = makeEnv((e) => async () => (e.h.currentTurnId() === 'T3' ? say(e, '插话的回答') : loopTodo(e)), S({}, BUDGET2), false, {
    // 收尾叙事落链后的第一个变更点 = 收尾轮已排队、泵尚未起跑；此刻到达的新消息走人类优先让位
    onRuntimeChange: () => { const f = hook; if (f && wrapupUsers(env).length === 1) { hook = null; f() } },
  })
  try {
    env.h.sendTurn('任务')
    hook = () => { void env.h.sendTurn('运行中补充的一句') }
    await settle(env, 'T3', '插话执行')
    await sleep(80)
    assert.deepEqual(env.calls, ['T1', 'T3'], '收尾轮 T2 没有执行（已撤回），用户消息 T3 照常执行')
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => [x.outcome, x.code, x.sourceTurnId]), [['wrapup', 'budget-rounds', 'T1'], ['withdrawn', undefined, 'T1'], ['stopped', 'budget-rounds', 'T1']], 'wrapup → withdrawn → stopped（原因码原样落账）')
    assert.equal(c[2]!.message, c[0]!.message)
    const ev = env.h.log.events
    const at = (pred: (e: SessionEventDTO) => boolean) => ev.find(pred)!.seq
    const wrapSeq = contEvents(env)[0]!.seq
    const retractSeq = at((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'turn/retract')
    const userT3 = at((e) => e.kind === 'user' && e.turnId === 'T3')
    // 链序 = 既有让位形态：新消息先入队（user 事件在前），再撤回它前面的自动段并落让位 / 止损叙事
    assert.ok(wrapSeq < userT3 && userT3 < retractSeq && retractSeq < contEvents(env)[1]!.seq && contEvents(env)[1]!.seq < contEvents(env)[2]!.seq, '链序：收尾叙事 → 用户新消息 → 撤回 → 让位叙事 → stopped')
    assert.equal(env.h.runtimeState(0).queuePaused, false)
  } finally { env.h.close() }
})

test('zb39-23 正常收口（finished）叙事带收口汇总（R7）', async () => {
  stepCount.clear()
  let calls2 = 0
  const todoStep = (e: Env, rows: Array<[string, string]>): HostModelStep => {
    const t = e.h.currentTurnId()
    if (e.calls[e.calls.length - 1] !== t) e.calls.push(t)
    const n = stepCount.get(t) ?? 0
    stepCount.set(t, n + 1)
    return { stopReason: 'toolUse', toolCalls: [{ id: `c-${t}-${n}`, tool: 'todo_write', args: { todos: rows.map(([content, status]) => ({ content, status })) } }] }
  }
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t === 'T1') return todoStep(e, [['实际执行', 'in_progress'], ['终验', 'pending']])
    if (++calls2 === 1) return todoStep(e, [['实际执行', 'done'], ['终验', 'done']])
    return say(e, '完成')
  }, S({}, { checkpointEverySteps: 3, maxRounds: 16 }))
  try {
    env.h.sendTurn('完成任务')
    await settle(env, 'T2', '正常收口')
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => [x.outcome, x.round, x.sourceTurnId]), [['scheduled', 2, 'T1'], ['finished', 2, 'T2']], '多轮 Run 正常收口落 finished 叙事（不出收尾轮）')
    assert.deepEqual(c[1]!.summary, { byTool: { todo_write: 4 }, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 }, 'finished 叙事带收口汇总（R7——渲染层的「完成：模型自报」据此）')
    assert.equal(wrapupUsers(env).length, 0)
  } finally { env.h.close() }
})

test('zb39-14 运行时快照：收尾轮在途 / 排队时仍属于同一个 Run（段头与面板不消失）', () => {
  const c = chain()
  c.add('user', 'T1', '做任务')
  read('a.txt')(c, 'T1')
  closeMax(c, 'T1')
  c.add('system', 'T1', wrapNarrative('T2'))
  c.add('user', 'T2', '[收尾说明] …', { source: 'wrapup', runId: 'T1', round: 2 })
  const base = { events: c.events, budget: run.factoryContinuationSettings().budget, now: BASE_TS + 5000, pendingAuthz: 0, pendingQuestions: 0, sideWork: null }
  const active = runProgressOf({ ...base, activeTurnId: 'T2', requestSince: BASE_TS + 4000, queued: null })!
  assert.deepEqual([active.runId, active.round, active.step, active.stepsTotal, active.phase], ['T1', 2, 1, 1, 'thinking'])
  const queued = runProgressOf({ ...base, activeTurnId: null, requestSince: null, queued: { sourceTurnId: 'T1', upcomingRound: 2 } })!
  assert.deepEqual([queued.runId, queued.round, queued.phase], ['T1', 2, 'checkpoint'])
  assert.equal(runProgressOf({ ...base, activeTurnId: null, requestSince: null, queued: null }), undefined, '空闲不带投影')
})

// ────────────── 渲染层纯函数 ──────────────

type Ev = rp.ChainEvent
const ev = (seq: number, kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>): Ev => ({ seq, ts: BASE_TS + seq, actor: 'runtime', kind, turnId, payload, ...(meta ? { meta } : {}) })
const BUDGET = { rounds: { used: 1, max: 1 }, steps: { used: 2, max: 512 }, wallClock: { used: 10, max: 1_800_000 }, requests: { used: 0, max: 256 } }
const PROGRESS = { round: 1, stepsInRound: 2, stepsTotal: 2, toolCalls: 2, writes: 0, todo: null, elapsedMs: 10, usage: { input: 120, output: 30, cacheRead: 0, cacheCreation: 0, requests: 0 } }
const SUMMARY0 = { byTool: { todo_write: 2 }, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 }
const wrapEv = ev(10, 'system', 'T1', wrapNarrative('T2', { progress: PROGRESS, budget: BUDGET, summary: SUMMARY0 }))
/** 止损叙事；给出 round 时是三轮链的末检查点（T1 → T2 → 收尾 T3） */
const stopEv = (seq: number, round = 2, from = 'T2') => ev(seq, 'system', from, {
  type: 'turn/continuation', outcome: 'stopped', runId: 'T1', round, sourceTurnId: from, reason: 'max-steps', cause: 'max-steps', code: 'budget-rounds',
  message: `已达到连续执行的轮次上限（${round - 1}/${round - 1} 轮）`, attempt: round, maxAttempts: round - 1,
  progress: { ...PROGRESS, round, stepsInRound: 1, stepsTotal: round + 1 }, budget: { ...BUDGET, rounds: { used: round - 1, max: round - 1 } },
})
const wrapEv3 = ev(10, 'system', 'T2', wrapNarrative('T3', { round: 3, sourceTurnId: 'T2', attempt: 3, maxAttempts: 2, progress: PROGRESS, budget: BUDGET, summary: SUMMARY0 }))
const schedEv = (seq: number, from: string, to: string, round: number) => ev(seq, 'system', from, { type: 'turn/continuation', outcome: 'scheduled', runId: 'T1', round, sourceTurnId: from, continuationTurnId: to, reason: 'max-steps', attempt: round, maxAttempts: 2, progress: PROGRESS, budget: BUDGET })

test('zb39-15 渲染事实：收尾叙事成事实但不出检查点行；收尾轮算进 Run 段（已止损）；止损行文案与旧分支同源', () => {
  const f = rp.wrapupFactOf(wrapEv)!
  assert.deepEqual([f.outcome, f.runId, f.round, f.code, f.message, f.sourceTurnId, f.stepsTotal], ['wrapup', 'T1', 2, 'budget-steps', '已达到连续执行的步数预算（8/8 步）', 'T1', 2])
  assert.equal(rp.checkpointRowOf(wrapEv), null, '收尾叙事不出检查点行')
  assert.equal(rp.stopFactOf(wrapEv), null)
  assert.equal(rp.wrapupFactOf(stopEv(11)), null, '止损叙事不是收尾叙事')
  assert.equal(rp.wrapupFactOf(ev(1, 'system', 'T1', { type: 'turn/continuation', outcome: 'wrapup' })), null, '无 runId / progress 的残缺叙事不成事实')
  const text = rp.wrapupRowText(f)
  assert.match(text, /^收尾轮 · 第 2 轮：连续执行已自动停止——已达到连续执行的步数预算（8\/8 步）。/)
  assert.match(text, /不再自动续轮/)
  for (const must of ['已完成', '未完成', '如何验证', '需要用户做什么']) assert.ok(text.includes(must), `缺：${must}`)
  // Run 段：收尾轮是 Run 的最后一轮；状态 = 已止损；末检查点 = stopped
  const full: Ev[] = [ev(0, 'user', 'T1', '做任务'), schedEv(1, 'T1', 'T2', 2), ev(2, 'user', 'T2', '[自动续跑 …', { source: 'continuation', runId: 'T1', round: 2 }), wrapEv3, ev(11, 'user', 'T3', '[收尾说明] …', { source: 'wrapup', runId: 'T1', round: 3 }), stopEv(12, 3, 'T3')]
  const heads = rp.runsOf(full)
  const head = heads.get(0)!
  assert.deepEqual([head.rounds, head.state, head.last?.outcome, head.last?.seq], [['T1', 'T2', 'T3'], 'stopped', 'stopped', 12])
  assert.deepEqual(rp.runTurnsOf(heads).get('T3'), { runId: 'T1', round: 3 }, '收尾轮归同一 Run（分组 Run 维度）')
  assert.equal(rp.runHeadView(head, null, 0, null).state, '已止损')
  // 收尾轮还没收口（或重开后链上只有收尾叙事）：Run 已止损——收尾轮之后不会再有续轮
  const half = rp.runsOf(full.slice(0, 4)).get(0)!
  assert.deepEqual([half.rounds, half.state, half.last?.outcome], [['T1', 'T2', 'T3'], 'stopped', 'wrapup'])
  // 止损行文案（App 的 CR-1 止损分支与旧叙事分支共用）
  assert.equal(rp.continuationLineText({ outcome: 'stopped', code: 'budget-steps', message: '已达到连续执行的步数预算（8/8 步）', cause: 'max-steps' }), '自动续跑已停止（预算触达）：已达到连续执行的步数预算（8/8 步）（需要时手动继续）')
  assert.equal(rp.continuationLineText({ outcome: 'stopped', code: 'continuation-off', message: '连续执行已关闭——需要时手动继续', cause: 'max-steps' }), '连续执行已关闭：连续执行已关闭——需要时手动继续（需要时手动继续）')
  assert.equal(rp.continuationLineText({ outcome: 'stopped', code: 'deny-budget', message: '连续执行期间累计 5 次授权被拒', cause: 'max-steps' }), '自动续跑已停止：连续执行期间累计 5 次授权被拒（需要时手动继续）')
  assert.equal(rp.continuationLineText({ outcome: 'stopped', cause: 'max-tokens', round: 2 }), '自动续跑已停止：续跑的输出达到长度上限——不再自动续（可手动继续）')
  assert.equal(rp.continuationLineText({ outcome: 'stopped', cause: 'completed', round: 2, reason: 'incomplete-todos' }), '自动续跑已停止：续跑后自然收尾，但待办仍有未完成项（已自动续跑 1 次，可手动继续）')
  assert.equal(rp.continuationLineText({ outcome: 'withdrawn', reason: 'max-steps' }), '自动续跑已让位：你新发的消息先执行（原任务停在「达到单回合步数上限」处，需要时手动继续）')
  assert.equal(rp.continuationLineText({ outcome: 'scheduled', reason: 'max-steps', round: 2, continuationTurnId: 'T12' }), '自动续跑：达到单回合步数上限 → T12（已落链排队，继续执行而非等待追问）', '旧链预约（无 runId）不带轮号')
  assert.equal(rp.continuationLineText({ outcome: 'scheduled', reason: 'max-steps', runId: 'T1', round: 2, continuationTurnId: 'T12' }), '自动续跑：达到单回合步数上限 → 第 2 轮 T12（已落链排队，继续执行而非等待追问）')
  // 行等值判据（回合段 memo 的前提）：来源 / 链尾判定 / 收口汇总不同的两行不相等
  const msgOf = (cont: rp.ContFact) => ({ kind: 'msg' as const, seq: 1, role: 'user' as const, text: 'x', cont })
  assert.equal(sameItem(msgOf({ source: 'continuation', runId: 'T1', round: 2, reason: 'max-steps', prompt: 'p' }), msgOf({ source: 'wrapup', runId: 'T1', round: 2, reason: 'max-steps', prompt: 'p' })), false, '续轮事实来源不同 → 不相等')
  assert.equal(sameItem(msgOf({ source: 'wrapup', runId: 'T1', round: 2, reason: 'max-steps', prompt: 'p' }), msgOf({ source: 'wrapup', runId: 'T1', round: 2, reason: 'max-steps', prompt: 'p' })), true)
  const stopLine = (atTail: boolean) => ({ kind: 'line' as const, seq: 2, tone: 'warn' as const, text: 't', stop: { ...rp.stopFactOf(stopEv(4))!, atTail } })
  assert.equal(sameItem(stopLine(true), stopLine(false)), false, '止损行链尾判定不同 → 不相等')
  assert.equal(sameItem(stopLine(true), stopLine(true)), true)
  const wrapLine = (verified: number) => ({ kind: 'line' as const, seq: 3, tone: 'dim' as const, text: 't', wrapup: { ...f, summary: { ...f.summary!, verified } } })
  assert.equal(sameItem(wrapLine(0), wrapLine(1)), false, '收口汇总按值比较（验证证据不同 → 不相等）')
  assert.equal(sameItem(wrapLine(0), wrapLine(0)), true)
})

test('zb39-16 续轮细分隔线（收尾形态）：不出气泡、不进问题地图', () => {
  const e = ev(11, 'user', 'T3', '[收尾说明] 连续执行已自动停止……', { source: 'wrapup', runId: 'T1', round: 3, reason: 'max-steps' })
  const fact = rp.contFactOf(e)!
  assert.deepEqual([fact.source, fact.runId, fact.round], ['wrapup', 'T1', 3])
  assert.equal(rp.contFactOf(ev(1, 'user', 'T2', 'x', { source: 'continuation', runId: 'T1', round: 2 })).source, 'continuation')
  assert.equal(rp.contFactOf(ev(1, 'user', 'T2', 'x')), null, '旧链续段 / 普通消息无来源')
  assert.equal(rp.runDividerText(fact, {}), '第 3 轮 · 收尾说明（连续执行已自动停止，其后不再自动续轮）')
  assert.equal(rp.runDividerText(fact, { pending: true }), '第 3 轮 · 收尾说明（连续执行已自动停止，其后不再自动续轮） · 待执行')
  assert.deepEqual(questionMapOf([{ kind: 'msg', role: 'user', seq: 11, text: '[收尾说明] …', turnId: 'T3', cont: fact }]), [], '收尾消息不是人问的')
})

test('zb39-17 收口汇总文案（R7）与完成标注：模型自报 / 已验证', () => {
  const summary = { byTool: { bash_run: 4, fs_write: 3, fs_read: 2 }, failed: { total: 1, byTool: { bash_run: 1 } }, denied: 2, files: 3, retries: 1, verified: 1 }
  const usage = { input: 1_200_000, output: 45_000, cacheRead: 900_000, cacheCreation: 12_000, requests: 96 }
  const fin: rp.CheckpointFact = { seq: 30, outcome: 'finished', runId: 'T1', round: 3, sourceTurnId: 'T3', reason: null, code: null, message: null, stepsTotal: 96, toolCalls: 9, writes: 3, todo: { done: 5, total: 5, current: '' }, elapsedMs: 311_000, budget: BUDGET, usage, summary }
  assert.deepEqual(rp.closingSummaryLines(fin), [
    '工具调用 9：bash_run 4 · fs_write 3 · fs_read 2',
    '写入文件 3 · 待办 5/5 · 自动重试 1 轮',
    '用量 in 1200.0k / out 45.0k / 缓存读 900.0k / 缓存写 12.0k（96 次请求）',
    '失败汇总：工具失败 1（bash_run 1） · 授权被拒 2',
    '验证证据：最后一次写入之后有 1 条测试命令成功退出',
  ])
  assert.deepEqual(rp.closingSummaryLines({ ...fin, writes: 0, todo: null, elapsedMs: 0, summary: { ...summary, retries: 0, failed: { total: 0, byTool: {} }, denied: 0, verified: 0 } }), [
    '工具调用 9：bash_run 4 · fs_write 3 · fs_read 2',
    '写入文件 3',
    '用量 in 1200.0k / out 45.0k / 缓存读 900.0k / 缓存写 12.0k（96 次请求）',
    '失败汇总：无工具失败、无授权被拒',
    '验证证据：链上没有独立验证证据（最后一次写入之后没有成功退出的测试命令）',
  ])
  assert.deepEqual(rp.closingSummaryLines({ ...fin, summary: null }), [], '旧链叙事（无 summary）不出汇总')
  assert.deepEqual(rp.completionLabel(fin), { kind: 'verified', text: '已验证（测试命令成功退出）' })
  assert.deepEqual(rp.completionLabel({ ...fin, summary: { ...summary, verified: 0 } }), { kind: 'self-reported', text: '完成：模型自报' })
  assert.deepEqual(rp.completionLabel({ ...fin, summary: null }), { kind: 'none', text: '' }, '没有汇总事实就不下结论（0.26.0 已落的 finished 叙事）')
  assert.deepEqual(rp.completionLabel({ ...fin, outcome: 'stopped', code: 'budget-rounds' }), { kind: 'none', text: '' }, '止损行不出完成标注（证据在汇总里）')
  // 叙事里的 summary / usage 解析：非法即 null（不猜）
  const parsed = rp.checkpointOf(ev(1, 'system', 'T1', { type: 'turn/continuation', outcome: 'finished', runId: 'T1', round: 2, progress: { stepsTotal: 3 }, summary: { byTool: 'x' } }))!
  assert.equal(parsed.summary, null)
  assert.equal(parsed.usage, null)
})

test('zb39-18 止损动作条资格（§6.2.2 / T11）：只挂链尾的 CR-1 形态止损行；本 Run 仍在执行时不出', () => {
  const tail: Ev[] = [ev(0, 'user', 'T1', '做任务'), schedEv(1, 'T1', 'T2', 2), ev(2, 'user', 'T2', '[自动续跑 …', { source: 'continuation', runId: 'T1', round: 2 }), stopEv(4)]
  assert.equal(rp.stopAtTail(tail, 3), true)
  assert.equal(rp.stopAtTail([...tail, ev(5, 'system', 'session', { type: 'bash/exit', taskId: 'BK-1', exitCode: 0 })], 3), true, '后台任务退出叙事（对象形态 system）不算链尾后移')
  assert.equal(rp.stopAtTail([...tail, ev(5, 'turnEnd', 'authz:abc', null, { decision: 'DENIED' })], 3), true, '授权决策记录不算')
  assert.equal(rp.stopAtTail([...tail, ev(5, 'user', 'T3', '新消息')], 3), false, '其后有新的用户消息')
  assert.equal(rp.stopAtTail([...tail, ev(5, 'user', 'T3', 'x'), ev(6, 'turnEnd', 'T3', null, { reason: 'completed' })], 3), false)
  assert.equal(rp.stopAtTail([...tail, ev(5, 'turnEnd', 'T3', null, { reason: 'completed' })], 3), false, '其后有回合真正收口（防御——正常运行必先有该回合的 user 事件）')
  assert.equal(rp.stopAtTail([...tail, ev(5, 'system', 'T1', { type: 'turn/continuation', outcome: 'scheduled', runId: 'T1' })], 3), false, '同一 Run 之后又有叙事（不该发生，防御）')
  assert.equal(rp.stopAtTail(tail, 2), false, '非止损行恒 false')
  assert.equal(rp.stopAtTail(tail, 99), false, '越界恒 false')
  assert.equal(rp.stopFactOf(ev(4, 'system', 'T2', { type: 'turn/continuation', outcome: 'stopped', code: 'budget-rounds', reason: 'max-steps' })), null, '旧链止损叙事（无 runId / progress）不成止损事实')
  // 渲染期：同一 Run 的实时投影在 = 收尾轮 / 后续轮还在跑 → 不出；别的 Run 在跑 → 照出
  const stop = { ...rp.stopFactOf(stopEv(4))!, atTail: true }
  assert.deepEqual([stop.code, stop.message, stop.stepsTotal], ['budget-rounds', '已达到连续执行的轮次上限（1/1 轮）', 3])
  assert.equal(rp.stopBarVisible(stop, null), true)
  assert.equal(rp.stopBarVisible(stop, { runId: 'T1' }), false)
  assert.equal(rp.stopBarVisible(stop, { runId: 'T9' }), true)
  assert.equal(rp.stopBarVisible({ ...stop, atTail: false }, null), false)
})

test('zb39-19 断点改判（R4）含收尾：中间轮的 max-steps 紧随同源收尾叙事 → 不出失败块', () => {
  const events: Ev[] = [ev(0, 'user', 'T1', '做任务'), ev(1, 'turnEnd', 'T1', null, { reason: 'error', detail: 'max-steps' }), ev(2, 'system', 'T1', { type: 'settlement', x: 1 }), wrapEv]
  assert.equal(rp.resumedMaxSteps(events, 1), true)
  assert.equal(rp.resumedMaxSteps([...events.slice(0, 2), ev(2, 'system', 'T9', wrapNarrative('T2', { sourceTurnId: 'T9' }))], 1), false, '非同源的收尾叙事不改判')
})

test('zb39-20 静态门：宿主接线 / 渲染接线 / 设置面 / IPC / 等值判据', () => {
  const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
  const handle = src('../src/host-core/session-handle.ts')
  const app = src('../src/renderer/App.tsx')
  const stream = src('../src/renderer/ChatStream.tsx')
  const flow = src('../src/renderer/chat-flow.ts')
  // 宿主：裁决带收尾标记且队列为空才追加；其余照落 stopped
  assert.match(handle, /const pendingBefore = pendingSteerTurns\(this\.log\)\.length/, '裁决之前先数排队回合（收尾轮自己入队后会多算一条）')
  assert.ok(handle.indexOf('const pendingBefore = pendingSteerTurns(this.log).length') < handle.indexOf('checkpointDecide(this.log.events'), '排队数取在裁决之前')
  assert.match(handle, /if \(verdict\.wrapup && pendingBefore === 0 && !this\.queuePaused\) \{\s*\n\s*this\.enqueueWrapup\(verdict\)\s*\n\s*\} else \{\s*\n\s*this\.stopRun\(verdict\)/, '带收尾标记、队列为空且未暂停 → 追加收尾轮；否则照落 stopped')
  assert.match(handle, /&& pendingBefore > 0\) \{\s*\n\s*this\.queuePaused = true/, 'error 收口的暂停判定用裁决之前的排队数（收尾轮不算）')
  assert.match(handle, /outcome: 'wrapup',[\s\S]{0,400}continuationTurnId: continuationId,[\s\S]{0,200}code: verdict\.code,\s*\n\s*message: verdict\.message,\s*\n\s*cause: verdict\.cause,/, '收尾叙事带原因码 / 说明 / 成因（收口后原样落 stopped）')
  assert.match(handle, /this\.log\.append\('user', 'user', continuationId, wrapupPrompt\(/, '收尾提示词落 user 事件')
  assert.match(handle, /source: 'wrapup', runId: verdict\.runId, round/, '收尾 user 事件带来源标记')
  assert.match(handle, /outcome: 'stopped',[\s\S]{0,500}summary: verdict\.summary,/, 'stopped 叙事带收口汇总')
  assert.match(handle, /outcome: 'finished',[\s\S]{0,500}summary: closing\.run\.summary,/, 'finished 叙事带收口汇总')
  assert.match(handle, /kind: 'stop', code: 'retry-exhausted',\s*\n\s*message: '上下文疑似超出窗口，且已无可折叠的历史——不再自动重试',\s*\n\s*cause: verdict\.reason, reason: verdict\.reason,\s*\n\s*wrapup: false,/, '强制压缩失败的那条止损不出收尾轮（上下文缩不下去，收尾请求只会再超窗）')
  // 渲染：收尾行 / 止损行两个分支排在旧叙事分支之前；止损行模型带事实
  assert.match(app, /else if \(type === 'turn\/continuation' && wrapupFactOf\(e\)\) \{/, '收尾叙事分支')
  assert.match(app, /else if \(type === 'turn\/continuation' && stopFactOf\(e\)\) \{/, 'CR-1 形态止损行分支')
  assert.match(app, /text: continuationLineText\(p\),\s*\n\s*stop: \{ \.\.\.fact, atTail: stopAtTail\(events, i\) \}/, '止损行文案与旧分支同源，并带链尾判定')
  assert.ok(app.indexOf("type === 'turn/continuation' && stopFactOf(e)") < app.indexOf("else if (type === 'turn/continuation') {"), '止损行分支先于旧叙事分支')
  assert.match(app, /\.\.\.\(fact \? \{ stop: \{ \.\.\.fact, atTail: stopAtTail\(events, i\) \} \} : \{\}\)|stop: \{ \.\.\.fact, atTail: stopAtTail\(events, i\) \}/, '止损事实进行模型')
  assert.match(app, /continueRun: \(\) => actionsRef\.current\.continueRun\(\)/, '【继续执行】动作面恒稳')
  assert.match(app, /openContinuationSettings: \(\) => actionsRef\.current\.openContinuationSettings\(\)/, '【调整预算】动作面恒稳')
  assert.match(app, /sendText\(CONTINUE_RUN_PROMPT, undefined, \{ resumeQueue: true \}\)/, '【继续执行】= 发一条固定短消息（与手打同形态；队列暂停时一并解除）')
  assert.match(app, /setView\('settings'\)/, '【调整预算】去设置页')
  assert.match(stream, /if \(item\.wrapup\) return <WrapupRow item=\{item\} \/>/, '收尾行组件')
  assert.match(stream, /if \(item\.stop\) return <StopRow item=\{item\} \/>/, '止损行组件')
  assert.match(stream, /data-testid="run-stop-actions"/, '止损动作条')
  assert.match(stream, /data-testid="run-stop-continue"[\s\S]{0,400}继续执行/, '【继续执行】')
  assert.match(stream, /data-testid="run-stop-budget"[\s\S]{0,400}调整预算/, '【调整预算】')
  assert.match(stream, /data-testid="run-stop-dismiss"[\s\S]{0,400}停止/, '【停止】')
  assert.match(stream, /stopBarVisible\(stop, live\.progress/, '动作条显隐 = 链尾 + 本 Run 没在执行')
  assert.match(stream, /completionLabel\(fact\)[\s\S]{0,600}data-testid="run-close-label"/, '完成标注（模型自报 / 已验证）')
  assert.match(stream, /closingSummaryLines\(fact\)[\s\S]{0,500}data-testid="run-summary"/, '收口汇总')
  assert.match(stream, /cont\.source === 'wrapup' \? '收尾提示词' : '续轮提示词'\}（链上 user 事件 · 来源 = 连续执行驱动器，审计页可查）：/, '收尾分隔线的悬停说明')
  assert.match(flow, /sameCheckpoint\(a\.stop, c\.stop\) && a\.stop\?\.atTail === c\.stop\?\.atTail && sameCheckpoint\(a\.wrapup, c\.wrapup\)/, '行等值判据含止损 / 收尾事实')
  assert.match(flow, /a\.reason === b\.reason && a\.prompt === b\.prompt && a\.source === b\.source/, '续轮事实等值含来源')
  assert.match(src('../src/renderer/views/SettingsView.tsx'), /saveContinuation\(\{ wrapup: [^}]+\}\)[\s\S]{0,200}收尾/, '设置面有收尾轮开关')
  const ipc = src('../src/shared/ipc-contract.ts')
  assert.match(ipc, /export interface ContinuationSettingsDTO \{[\s\S]{0,600}wrapup: boolean/, '设置 DTO 带收尾轮开关')
  assert.match(ipc, /export interface ContinuationSettingsPatch \{[\s\S]{0,400}wrapup\?: boolean/, '设置补丁带收尾轮开关')
  assert.match(src('../src/host-core/service.ts'), /patch\['wrapup'\] !== undefined && typeof patch\['wrapup'\] !== 'boolean'[\s\S]{0,200}throw new Error/, '收尾轮开关的校验 fail-visible')
})
