/**
 * zb72：VB 批 · 续轮边界守卫（L0 纯函数）——《桌面端独立验收器与续轮边界守卫-详细设计-2026-12-28》§4
 *
 * 覆盖设计 §8 的 P0-1 / P0-5 与规则矩阵 §4.3 的每一行：
 *  - 类型隔离：裁决只会是 proceed | hold | stop，任何探针组合都出不了 'pass'（边界未就绪 ≠ 验收通过）；
 *  - R1~R8 逐行 + 判定顺序 + 三种 mode 的严格度差；
 *  - 关键边界：只统计**本 Run 内启动**的后台任务（会话更早遗留的常驻 dev server 不阻断验收——反例靶）；
 *    detachTasks 声明生效；宿主派生的验收器不算 Run 的后台任务；
 *  - hold 兜底上限 = min(now + holdMaxMs, Run 起点 + 墙钟预算)——hold 期间预算照算。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as gate from '../src/host-core/boundary-gate.ts'

interface E { seq: number; ts: number; kind: string; turnId: string; payload: unknown; meta?: Record<string, unknown> }
const BASE_TS = 1_700_000_000_000
class Chain {
  events: E[] = []
  add(kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>): E {
    const e: E = { seq: this.events.length + 1, ts: BASE_TS + this.events.length, kind, turnId, payload, ...(meta ? { meta } : {}) }
    this.events.push(e)
    return e
  }
}
const user = (c: Chain, t: string, text = '做任务', meta?: Record<string, unknown>) => c.add('user', t, text, meta)
const end = (c: Chain, t: string, reason = 'completed') => c.add('turnEnd', t, null, { reason })
const call = (c: Chain, t: string, id: string, tool: string, args: Record<string, unknown>) => c.add('toolCall', t, { id, tool, args })
const result = (c: Chain, t: string, id: string, r: unknown, error?: string) => c.add('toolResult', t, error === undefined ? { id, result: r } : { id, result: r, error })
const sys = (c: Chain, t: string, type: string, extra: Record<string, unknown> = {}) => c.add('system', t, { type, ...extra })
const closeTurn = (t: string, reason = 'completed') => ({ turnId: t, reason })
const hl = (w: string[]): string => w.join(',')

const probes = (over: Partial<gate.BoundaryProbes> = {}): gate.BoundaryProbes => ({
  queuedTurns: [], abortSignalAborted: false, queuePaused: false, chainActive: true,
  questionWaiterCount: 0, authzWaiterCount: 0, pendingWakeCount: 0, lastEventSeq: 0, acceptanceInFlightToken: null, ...over,
})
const policy = (mode: gate.BoundaryMode, over: Partial<gate.BoundaryPolicy> = {}): gate.BoundaryPolicy => ({ mode, holdMaxMs: 60_000, detachTasks: false, ...over })

/** 本 Run 内起了一个后台任务（bash_run 结果带 taskId），可选退出 */
function runWithTask(c: Chain, opt: { exit?: boolean; stopped?: boolean; exitCode?: number } = {}): void {
  user(c, 'T1')
  call(c, 'T1', 'c1', 'bash_run', { command: 'npm run build' })
  result(c, 'T1', 'c1', { taskId: 'BK-1' })
  end(c, 'T1')
  if (opt.exit) sys(c, 'session', 'bash/exit', { taskId: 'BK-1', exitCode: opt.exitCode ?? 0, ...(opt.stopped ? { stopped: true } : {}) })
}

test('zb72-1 类型隔离：任何探针组合的裁决只在 proceed | hold | stop 之内——没有 pass 字面量', () => {
  const c = new Chain()
  user(c, 'T1'); end(c, 'T1')
  const close = closeTurn('T1')
  const kinds = new Set<string>()
  const codes = new Set<string>()
  const modes: gate.BoundaryMode[] = ['continuation', 'acceptance', 'resume-after-verify']
  const bools = [false, true]
  for (const mode of modes) for (const qp of bools) for (const ab of bools) for (const q of bools) for (const tok of [null, 7]) {
    const d = gate.boundaryGate(c.events, close, probes({ queuePaused: qp, abortSignalAborted: ab, questionWaiterCount: q ? 1 : 0, acceptanceInFlightToken: tok }), policy(mode))
    kinds.add(d.kind)
    assert.ok('kind' in d && (d.kind === 'proceed' || d.kind === 'hold' || d.kind === 'stop'), `非法裁决形态：${JSON.stringify(d)}`)
    assert.ok(!JSON.stringify(d).includes('"pass"'), `裁决里出现 pass：${JSON.stringify(d)}`)
    if (d.kind === 'hold') codes.add(d.code)
    if (d.kind === 'stop') assert.ok(['user-stopped', 'queue-paused', 'broken-boundary'].includes(d.code))
  }
  assert.deepEqual([...kinds].sort(), ['hold', 'proceed', 'stop'])
  assert.deepEqual([...codes].sort(), ['acceptance-in-flight', 'awaiting-human-input', 'queue-paused'])
})

test('zb72-2 R1：回合被中断 / 回合链在途时的停止旗标 → stop(user-stopped)（三种 mode 同判）；空闲后的残留旗标不算停止', () => {
  const c = new Chain()
  user(c, 'T1'); end(c, 'T1', 'aborted')
  for (const mode of ['continuation', 'acceptance', 'resume-after-verify'] as const) {
    assert.deepEqual(gate.boundaryGate(c.events, closeTurn('T1', 'aborted'), probes(), policy(mode)), { kind: 'stop', code: 'user-stopped', message: '已按你的停止指令结束' }, `${mode}：aborted`)
  }
  const ok = new Chain()
  user(ok, 'T1'); end(ok, 'T1')
  const close = closeTurn('T1')
  assert.equal(gate.boundaryGate(ok.events, close, probes({ abortSignalAborted: true, chainActive: true }), policy('acceptance')).kind, 'stop', '链在途时读到停止旗标 = 用户停过')
  assert.deepEqual(gate.boundaryGate(ok.events, close, probes({ abortSignalAborted: true, chainActive: false }), policy('acceptance')), { kind: 'proceed' }, '空闲后旗标残留（人工重试 / hold 兜底到期重算）不拿它当停止')
})

test('zb72-3 R2：暂停位已置——验收 hold(queue-paused) 等用户继续；续轮 stop(queue-paused) 不排续轮', () => {
  const c = new Chain()
  user(c, 'T1'); end(c, 'T1')
  const close = closeTurn('T1')
  const h = gate.boundaryGate(c.events, close, probes({ queuePaused: true }), policy('acceptance'))
  assert.equal(h.kind, 'hold')
  if (h.kind === 'hold') {
    assert.equal(h.code, 'queue-paused')
    assert.equal(h.wake, 'resume-queue')
    assert.deepEqual(h.waitingOn, ['queue-paused'])
  }
  const s = gate.boundaryGate(c.events, close, probes({ queuePaused: true }), policy('continuation'))
  assert.equal(s.kind, 'stop')
  if (s.kind === 'stop') assert.equal(s.code, 'queue-paused')
})

test('zb72-4 R3：等人边界（提问 / 授权在途）→ hold(awaiting-human-input)，先于后台任务判定；authzWaiterCount=null 不武断拦', () => {
  const c = new Chain()
  runWithTask(c)
  const close = closeTurn('T1')
  for (const p of [{ questionWaiterCount: 1 }, { authzWaiterCount: 2 }]) {
    const d = gate.boundaryGate(c.events, close, probes(p), policy('acceptance'))
    assert.equal(d.kind, 'hold')
    if (d.kind === 'hold') {
      assert.equal(d.code, 'awaiting-human-input', 'R3 先于 R5：等人优先于后台任务')
      assert.equal(d.wake, 'respond-question')
      assert.equal(hl(d.waitingOn), p.questionWaiterCount ? 'question-waiters:1' : 'authz-waiters:2')
    }
  }
  assert.equal(gate.boundaryGate(c.events, close, probes({ authzWaiterCount: null }), policy('continuation')).kind, 'proceed', '续轮入口不因后台任务拦；authz 无只读口也不拦')
})

test('zb72-5 R4：链结构残缺（本 Run 内 toolCall 无配对 toolResult）→ stop(broken-boundary)，fail-closed', () => {
  const c = new Chain()
  user(c, 'T1')
  call(c, 'T1', 'c1', 'fs_read', { path: 'a.txt' })
  end(c, 'T1')
  for (const mode of ['continuation', 'acceptance', 'resume-after-verify'] as const) {
    const d = gate.boundaryGate(c.events, closeTurn('T1'), probes(), policy(mode))
    assert.equal(d.kind, 'stop', mode)
    if (d.kind === 'stop') {
      assert.equal(d.code, 'broken-boundary')
      assert.match(d.message, /1 个工具调用没有配对结果/)
    }
  }
  // 授权中间记录（error=authorization-denied 且 granted=true）不是最终结果——之后有真结果 = 已配对
  const paired = new Chain()
  user(paired, 'T1')
  call(paired, 'T1', 'c1', 'fs_write', { path: 'a.txt', content: 'x' })
  paired.add('toolResult', 'T1', { id: 'c1', result: null, error: 'authorization-denied', granted: true })
  result(paired, 'T1', 'c1', { ok: true })
  end(paired, 'T1')
  assert.equal(gate.boundaryGate(paired.events, closeTurn('T1'), probes(), policy('acceptance')).kind, 'proceed')
})

test('zb72-6 R5：本 Run 的后台任务仍在跑 → 验收 hold(background-running)、续轮不拦；子代理未汇合同判', () => {
  const running = new Chain()
  runWithTask(running)
  const close = closeTurn('T1')
  const h = gate.boundaryGate(running.events, close, probes(), policy('acceptance'))
  assert.equal(h.kind, 'hold')
  if (h.kind === 'hold') {
    assert.equal(h.code, 'background-running')
    assert.equal(h.wake, 'bash-exit')
    assert.deepEqual(h.waitingOn, ['task:BK-1'])
  }
  assert.equal(gate.boundaryGate(running.events, close, probes(), policy('continuation')).kind, 'proceed', '续轮入口维持 CR-1：边跑边等')
  const exited = new Chain()
  runWithTask(exited, { exit: true })
  assert.notEqual(gate.boundaryGate(exited.events, close, probes(), policy('acceptance')).code, 'background-running', '任务已退出 = 不再是 R5')
  // 本 Run 派生、未汇合的子代理
  const sub = new Chain()
  user(sub, 'T1'); end(sub, 'T1')
  sys(sub, 'T1', 'subagent/spawn', { subagentId: 'SA-1', parentTurnId: 'T1' })
  const d = gate.boundaryGate(sub.events, close, probes(), policy('acceptance'))
  assert.equal(d.kind === 'hold' && d.code === 'background-running', true, '未汇合子代理 = 后台任务在跑')
  sys(sub, 'T1', 'subagent/join', { subagentId: 'SA-1' })
  assert.equal(gate.boundaryGate(sub.events, close, probes(), policy('acceptance')).kind, 'proceed', '汇合后放行')
})

test('zb72-7 R5 反例靶：Run 起点**之前**遗留的常驻任务（dev server）在跑 → 不触发验收 hold；detachTasks 声明生效', () => {
  const c = new Chain()
  // 会话早先的回合起了一个常驻 dev server（从未退出）
  user(c, 'T0', '起个开发服务器')
  call(c, 'T0', 'c0', 'bash_run', { command: 'npm run dev' })
  result(c, 'T0', 'c0', { taskId: 'BK-DEV' })
  end(c, 'T0')
  // 之后的新任务（新 Run）
  user(c, 'T1', '写文档')
  end(c, 'T1')
  const facts = gate.runBackgroundFacts(c.events, { runId: 'T1', round: 1, rounds: ['T1'], startSeq: 5, startTs: BASE_TS + 4, stepsTotal: 0, requests: 0, toolCalls: 0, writes: 0, denies: 0, retries: 0, todo: null, deliverable: { state: 'none', path: null }, stall: 0, stale: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }, summary: { byTool: {}, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 } })
  assert.deepEqual([facts.bash.length, facts.openSubagentIds.length, facts.unpairedToolCalls], [0, 0, 0], '更早遗留的任务不归本 Run')
  assert.deepEqual(gate.boundaryGate(c.events, closeTurn('T1'), probes(), policy('acceptance')), { kind: 'proceed' }, '常驻 dev server 不阻断验收')
  // detachTasks: true——本 Run 的任务在跑也不阻断
  const own = new Chain()
  runWithTask(own)
  assert.equal(gate.boundaryGate(own.events, closeTurn('T1'), probes(), policy('acceptance', { detachTasks: true })).kind, 'proceed')
})

test('zb72-8 R6：后台结果未送达对话（已退出但无完成引导 / 引导仍在队列 / 缓冲未 flush）→ 验收 hold；已送达、被停止的任务、detachTasks 不拦', () => {
  const base = new Chain()
  runWithTask(base, { exit: true })
  const close = closeTurn('T1')
  const h = gate.boundaryGate(base.events, close, probes(), policy('acceptance'))
  assert.equal(h.kind, 'hold')
  if (h.kind === 'hold') {
    assert.equal(h.code, 'background-result-undelivered')
    assert.equal(h.wake, 'queue-drain')
    assert.deepEqual(h.waitingOn, ['task:BK-1'])
  }
  // 退出之后落了点名该 taskId 的 C7 引导且已被消费 → 送达
  const notified = new Chain()
  runWithTask(notified, { exit: true })
  user(notified, 'T2', '[后台任务完成通知] 后台任务已完成：BK-1（exit 0）。')
  end(notified, 'T2')
  assert.deepEqual(gate.boundaryGate(notified.events, close, probes(), policy('acceptance')), { kind: 'proceed' })
  // 引导在队列里还没被模型消费 → 仍未送达（waitingOn 点名引导回合）
  const queued = new Chain()
  runWithTask(queued, { exit: true })
  user(queued, 'T2', '[后台任务完成通知] 后台任务已完成：BK-1（exit 0）。')
  const q = gate.boundaryGate(queued.events, close, probes({ queuedTurns: [{ turnId: 'T2', seq: 99, text: '[后台任务完成通知] 后台任务已完成：BK-1（exit 0）。' }] }), policy('acceptance'))
  assert.equal(q.kind === 'hold' && q.code === 'background-result-undelivered', true)
  if (q.kind === 'hold') assert.ok(q.waitingOn.includes('turn:T2'), JSON.stringify(q.waitingOn))
  assert.equal(gate.boundaryGate(base.events, close, probes({ pendingWakeCount: 2 }), policy('acceptance')).kind, 'hold', '缓冲里还有没 flush 的完成通知')
  // 被停止收口的任务没有「结果要送达」
  const stopped = new Chain()
  runWithTask(stopped, { exit: true, stopped: true })
  assert.equal(gate.boundaryGate(stopped.events, close, probes(), policy('acceptance')).kind, 'proceed')
  assert.equal(gate.boundaryGate(base.events, close, probes(), policy('acceptance', { detachTasks: true })).kind, 'proceed', 'detachTasks 对 R6 同样生效')
  assert.equal(gate.boundaryGate(base.events, close, probes(), policy('continuation')).kind, 'proceed', '续轮入口：R6 由 PG-2 的提前 flush 根治，守卫不拦')
})

test('zb72-9 R7：队列里有人类新消息 → 验收 / 反馈落地 hold(human-message-queued)；续轮入口维持 Q-CR3 FIFO 不拦；自动续轮与 C7 引导不算人类消息', () => {
  const c = new Chain()
  user(c, 'T1'); end(c, 'T1')
  const close = closeTurn('T1')
  const human = probes({ queuedTurns: [{ turnId: 'T2', seq: 99, text: '顺便把 B 也改了' }] })
  for (const mode of ['acceptance', 'resume-after-verify'] as const) {
    const d = gate.boundaryGate(c.events, close, human, policy(mode))
    assert.equal(d.kind, 'hold', mode)
    if (d.kind === 'hold') {
      assert.equal(d.code, 'human-message-queued')
      assert.deepEqual(d.waitingOn, ['turn:T2'])
      assert.equal(d.wake, 'queue-drain')
    }
  }
  assert.equal(gate.boundaryGate(c.events, close, human, policy('continuation')).kind, 'proceed', '续轮排在用户消息后面是已拍板行为')
  const auto = probes({ queuedTurns: [
    { turnId: 'T2', seq: 99, source: 'continuation', text: '[自动续跑 · 第 2 轮]' },
    { turnId: 'T3', seq: 100, text: '[后台任务完成通知] 后台任务已完成' },
  ] })
  assert.equal(gate.boundaryGate(c.events, close, auto, policy('acceptance')).kind, 'hold', '队列里的 C7 引导走 R6（未送达），不是 R7')
  if (gate.boundaryGate(c.events, close, auto, policy('acceptance')).kind === 'hold') {
    const d = gate.boundaryGate(c.events, close, auto, policy('acceptance')) as Extract<gate.BoundaryGateDecision, { kind: 'hold' }>
    assert.notEqual(d.code, 'human-message-queued')
  }
  const onlyAuto = probes({ queuedTurns: [{ turnId: 'T2', seq: 99, source: 'continuation', text: '[自动续跑]' }] })
  assert.equal(gate.boundaryGate(c.events, close, onlyAuto, policy('acceptance')).kind, 'proceed')
  // C7 引导在 R6 不遮蔽的形态下（resume-after-verify / detachTasks）也不得被算成人类消息——否则反馈落地会被自己的完成通知挡住
  const c7only = probes({ queuedTurns: [{ turnId: 'T3', seq: 100, text: '[后台任务完成通知] 后台任务已完成：BK-1（exit 0）。' }] })
  assert.equal(gate.boundaryGate(c.events, close, c7only, policy('resume-after-verify')).kind, 'proceed', 'C7 引导不是人类消息（R6 只在 acceptance 生效，此 mode 下不遮蔽 R7）')
  assert.equal(gate.boundaryGate(c.events, close, c7only, policy('acceptance', { detachTasks: true })).kind, 'proceed', 'detachTasks 下 R6 不拦，C7 引导仍不算人类消息')
})

test('zb72-10 R8：验收在途 → hold(acceptance-in-flight) 重入保护，唤醒源 = 在途验收结算；仅验收 mode', () => {
  const c = new Chain()
  user(c, 'T1'); end(c, 'T1')
  const close = closeTurn('T1')
  const inflight = probes({ acceptanceInFlightToken: 7 })
  const d = gate.boundaryGate(c.events, close, inflight, policy('acceptance'))
  assert.equal(d.kind, 'hold')
  if (d.kind === 'hold') {
    assert.equal(d.code, 'acceptance-in-flight')
    assert.equal(d.wake, 'subagent-settle')
    assert.deepEqual(d.waitingOn, ['acceptance-token:7'])
  }
  assert.equal(gate.boundaryGate(c.events, close, inflight, policy('continuation')).kind, 'proceed')
  assert.equal(gate.boundaryGate(c.events, close, inflight, policy('resume-after-verify')).kind, 'proceed')
})

test('zb72-11 判定顺序：R1 > R2 > R3 > R4 > R5 > R6 > R7 > R8（先命中先出）', () => {
  const c = new Chain()
  user(c, 'T1')
  call(c, 'T1', 'c1', 'fs_read', { path: 'a' })
  end(c, 'T1')
  const everything = probes({ queuePaused: true, questionWaiterCount: 1, acceptanceInFlightToken: 1, queuedTurns: [{ turnId: 'T9', seq: 99, text: '人' }] })
  const a = gate.boundaryGate(c.events, closeTurn('T1'), everything, policy('acceptance'))
  assert.equal(a.kind === 'hold' && a.code === 'queue-paused', true, 'R2 先于 R3 / R4 / R7 / R8')
  const b = gate.boundaryGate(c.events, closeTurn('T1'), { ...everything, queuePaused: false }, policy('acceptance'))
  assert.equal(b.kind === 'hold' && b.code === 'awaiting-human-input', true, 'R3 先于 R4')
  const d = gate.boundaryGate(c.events, closeTurn('T1'), { ...everything, queuePaused: false, questionWaiterCount: 0 }, policy('acceptance'))
  assert.equal(d.kind === 'stop' && d.code === 'broken-boundary', true, 'R4 先于 R7 / R8')
  const aborted = gate.boundaryGate(c.events, closeTurn('T1'), { ...everything, abortSignalAborted: true }, policy('acceptance'))
  assert.equal(aborted.kind === 'stop' && aborted.code === 'user-stopped', true, 'R1 最先')
})

test('zb72-12 验收器不是 Run 的后台任务；hold 兜底上限不突破 Run 墙钟预算；标签 / 唤醒源全集', () => {
  const c = new Chain()
  user(c, 'T1'); end(c, 'T1')
  sys(c, 'T1', 'subagent/spawn', { subagentId: 'SA-acc-T1-0', parentTurnId: 'T1', subagentType: 'verifier' })
  const facts = gate.runBackgroundFacts(c.events, { runId: 'T1', round: 1, rounds: ['T1'], startSeq: 1, startTs: BASE_TS, stepsTotal: 0, requests: 0, toolCalls: 0, writes: 0, denies: 0, retries: 0, todo: null, deliverable: { state: 'none', path: null }, stall: 0, stale: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }, summary: { byTool: {}, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 } })
  assert.deepEqual(facts.openSubagentIds, [], '宿主派生的验收器不进 openSubagentIds（否则验收在途时自己把自己判成后台任务在跑）')
  const run = { runId: 'T1', round: 1, rounds: ['T1'], startSeq: 1, startTs: 1_000, stepsTotal: 0, requests: 0, toolCalls: 0, writes: 0, denies: 0, retries: 0, todo: null, deliverable: { state: 'none', path: null }, stall: 0, stale: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }, summary: { byTool: {}, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 } }
  assert.equal(gate.holdDeadlineMs(run, 10 * 60_000, 30 * 60_000, 1_000 + 60_000), 1_000 + 60_000 + 10 * 60_000, '预算充裕 = now + holdMaxMs')
  assert.equal(gate.holdDeadlineMs(run, 10 * 60_000, 5 * 60_000, 1_000 + 60_000), 1_000 + 5 * 60_000, 'Run 墙钟预算更紧 = 以预算为界（hold 期间预算照算）')
  for (const code of ['queue-paused', 'awaiting-human-input', 'background-running', 'background-result-undelivered', 'human-message-queued', 'acceptance-in-flight'] as const) {
    assert.ok(gate.HOLD_LABELS[code].length > 0, `缺活动标签：${code}`)
  }
  assert.equal(gate.BOUNDARY_HOLD_MAX_MS, 10 * 60_000)
  assert.equal(gate.C7_NOTICE_PREFIX, '[后台任务完成通知]')
})

test('zb72-13 runBackgroundFacts：本 Run 的 bash 任务归属（bash_run 结果 taskId）、退出事实、完成引导是否落链', () => {
  const c = new Chain()
  user(c, 'T1')
  call(c, 'T1', 'c1', 'bash_run', { command: 'npm test' })
  result(c, 'T1', 'c1', { taskId: 'BK-A' })
  call(c, 'T1', 'c2', 'bash_run', { command: 'npm run dev' })
  result(c, 'T1', 'c2', { taskId: 'BK-B' })
  end(c, 'T1')
  sys(c, 'session', 'bash/exit', { taskId: 'BK-A', exitCode: 0 })
  user(c, 'T2', '[后台任务完成通知] 后台任务已完成：BK-A（exit 0）。')
  end(c, 'T2')
  const f = gate.runBackgroundFacts(c.events, { runId: 'T1', round: 1, rounds: ['T1'], startSeq: 1, startTs: BASE_TS, stepsTotal: 0, requests: 0, toolCalls: 2, writes: 0, denies: 0, retries: 0, todo: null, deliverable: { state: 'none', path: null }, stall: 0, stale: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }, summary: { byTool: {}, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 } })
  const a = f.bash.find((b) => b.taskId === 'BK-A')!
  const b = f.bash.find((x) => x.taskId === 'BK-B')!
  assert.deepEqual([a.exitSeq !== null, a.exitCode, a.stopped, a.notified], [true, 0, false, true], 'BK-A 已退出且引导已落链')
  assert.deepEqual([b.exitSeq, b.exitCode, b.notified], [null, null, false], 'BK-B 仍在跑')
  assert.equal(f.unpairedToolCalls, 0)
})
