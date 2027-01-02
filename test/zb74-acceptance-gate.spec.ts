/**
 * zb74：VB 批 · 验收门与边界 hold 的句柄集成（《桌面端独立验收器与续轮边界守卫-详细设计-2026-12-28》§3.2 / §4.4 / §5.4 / §6）
 *
 * 夹具 = SessionHandle.createFresh + 假主模型 + 真 SubagentManager（假子模型）——验收器走真实子代理通道
 * （subagent/spawn → 子链 runTurn → join），只有模型回调是假的。覆盖设计 §8 的 P0-3~P0-10 与 P1：
 *  - 缺省关回归靶：验收关闭时链上零 acceptance/* / boundary 叙事（与无契约来源的链形态逐项一致）；
 *  - 确定性跳过 / 通过 / 未通过（反馈续轮 → 用尽）/ 无法核实（挂起交人）四条链序；
 *  - R5 hold（本 Run 派生的子代理未汇合）：0 次验收派生、子代理收口叙事唤醒后放行；hold 兜底到期止损；
 *  - 人类优先：验收在途时用户发新消息 → verdict 标 superseded、不驱动任何动作；用户停止同理；
 *  - 幂等重放 + 重启恢复：验收在途时进程退出 → 补 interrupted 挂起，不自动重调模型；
 *  - 人工三键：重试验收 / 按现状收口 / 状态不符 fail-visible。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSessionLog } from '@lqc123qwe/car-runtime'
import * as run from '../src/host-core/continuation-run.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import { SubagentManager, type ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(fn: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(10)
  }
}

const S = (patch: Record<string, unknown> = {}): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), ...patch, acceptance: { enabled: true, retriesMax: 2, holdMaxMs: 10 * 60_000, ...(patch['acceptance'] as object ?? {}) } })

/** 契约：一条自由条款（无 verify——不要求链上测试证据，验收器读文件核对） */
const SPEC = '---\nacceptance:\n  - id: A1\n    text: "out.txt 已生成且内容齐全"\n---\n把 out.txt 做出来。'
const PASS = '{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"out.txt 内容齐全","evidenceRefs":["file:out.txt"]}]}'
const FAIL = '{"verdict":"fail","checks":[{"id":"A1","status":"unmet","evidence":"缺第 3 节","evidenceRefs":[]}],"feedback":"补第 3 节并重新自测"}'
const UNVERIFIABLE = '{"verdict":"unverifiable","checks":[{"id":"A1","status":"unverifiable","evidence":"环境受限读不到","evidenceRefs":[]}],"summary":"需要你本地核对"}'

type Payload = Record<string, unknown> & { type?: string }
const sysOf = (h: SessionHandle, type: string): Payload[] => h.log.events
  .filter((x) => x.kind === 'system' && (x.payload as Payload | null)?.type === type)
  .map((x) => (x.payload ?? {}) as Payload)
const typesAfter = (h: SessionHandle, seq: number): string[] => h.log.events.filter((x) => x.seq > seq && x.kind === 'system').map((x) => String((x.payload as Payload | null)?.type))
const endSeq = (h: SessionHandle, t: string): number => h.log.events.find((x) => x.kind === 'turnEnd' && x.turnId === t)!.seq

interface Env {
  h: SessionHandle
  dir: string
  scripts: Map<string, HostModelStep[]>
  child: (o: ChildModelFnOpts, n: number) => HostModelStep | Promise<HostModelStep>
  childCalls: Record<string, number>
  spec: string | null
  terminal: Array<[string, string, string]>
}
const track = (e: Env): string => e.h.currentTurnId()

function makeEnv(opts: { settings?: run.ContinuationSettings; spec?: string | null; child?: Env['child']; maxCumulative?: number } = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb74-'))
  writeFileSync(join(dir, 'out.txt'), '# 交付物\n第 3 节字段齐全\n', 'utf8')
  const env = { scripts: new Map<string, HostModelStep[]>(), childCalls: {}, spec: opts.spec === undefined ? SPEC : opts.spec, terminal: [] } as unknown as Env
  env.child = opts.child ?? ((): HostModelStep => ({ stopReason: 'stop', text: PASS }))
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir, workspaceRoot: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    // 主链编排工具（subagent_spawn）走人审门——夹具一律批准一次（R5 用例要让 Run 真派出子代理）
    waitAuthzDecision: async () => ({ response: 'once' }), contextWindow: null,
    continuationSettings: () => opts.settings ?? S(),
    pendingAuthzFor: () => [],
    acceptanceSpecText: () => env.spec,
    onRuntimeChange: () => {},
    onRunTerminal: (runId, turnId, outcome) => { env.terminal.push([runId, turnId, outcome]) },
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  env.dir = dir
  env.h.attachModelFn(async () => {
    const t = track(env)
    const step = env.scripts.get(t)?.shift() ?? { stopReason: 'stop', text: `完成 ${t}` }
    if (step.text) env.h.log.append('model', 'assistant', t, step.text)
    return step
  })
  env.h.attachSubagents(new SubagentManager({
    parentSessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: dir, sessionsDir: dir, userDataDir: dir,
    authzTimeoutMs: 100, parentLog: env.h.log, parentPolicy: () => env.h.policy,
    parentCurrentTurnId: () => env.h.currentTurnId(), parentModel: () => 'm', fileSecurity: null,
    ...(opts.maxCumulative !== undefined ? { subagent: { maxCumulative: opts.maxCumulative } } : {}),
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }),
    makeChildModelFn: (o) => async () => {
      env.childCalls[o.sessionId ?? '?'] = (env.childCalls[o.sessionId ?? '?'] ?? 0) + 1
      const step = await env.child(o, env.childCalls[o.sessionId ?? '?']!)
      if (step.text) o.log.append('model', 'assistant', 'T1', step.text)
      return step
    },
    registerChildSession: () => {},
  }))
  return env
}

/** 主模型回合脚本：列一条「已完成」的交付物待办（让 Run 不落确定性跳过），再说完成 */
const deliverTurn = (): HostModelStep[] => [
  { stopReason: 'toolUse', toolCalls: [{ id: 'td1', tool: 'todo_write', args: { todos: [{ content: '交付物：out.txt', status: 'done' }] } }] },
  { stopReason: 'stop', text: '做完了，out.txt 已生成。' },
]
/** 验收器假子模型：先 fs_read 交付物，再输出 verdict */
const readThen = (verdict: string): Env['child'] => (_o, n) => (n === 1
  ? { stopReason: 'toolUse', toolCalls: [{ id: 'r1', tool: 'fs_read', args: { path: 'out.txt' } }] }
  : { stopReason: 'stop', text: verdict })
/** 验收器假子模型：门控——resolve 前不返回 */
function gated(verdict: string): { child: Env['child']; entered: () => Promise<void>; release: () => void } {
  let enter!: () => void
  let go!: () => void
  const enteredP = new Promise<void>((r) => { enter = r })
  const gate = new Promise<void>((r) => { go = r })
  const child: Env['child'] = async (_o, n) => {
    if (n === 1) { enter(); await gate }
    return n === 1 ? { stopReason: 'stop', text: verdict } : { stopReason: 'stop', text: '' }
  }
  return { child, entered: () => enteredP, release: () => go() }
}
/** 验收器假子模型：先 fs_read 取证，第二次调用门控——resolve 前不返回（放行后 verdict 可通过硬校验） */
function gatedRead(verdict: string): { child: Env['child']; entered: () => Promise<void>; release: () => void } {
  let enter!: () => void
  let go!: () => void
  const enteredP = new Promise<void>((r) => { enter = r })
  const gate = new Promise<void>((r) => { go = r })
  const child: Env['child'] = async (_o, n) => {
    if (n === 1) return { stopReason: 'toolUse', toolCalls: [{ id: 'r1', tool: 'fs_read', args: { path: 'out.txt' } }] }
    enter()
    await gate
    return { stopReason: 'stop', text: verdict }
  }
  return { child, entered: () => enteredP, release: () => go() }
}
async function idle(e: Env): Promise<void> {
  await waitUntil(() => !e.h.busy, '回合收口')
  await sleep(60)
}

test('zb74-1 缺省关回归靶：验收关闭时链上零 acceptance/* 与 boundary 叙事——有契约来源也不进验收路径', async () => {
  const off = makeEnv({ settings: run.sanitizeContinuationSettings({ acceptance: { enabled: false } }) })
  off.scripts.set('T1', deliverTurn())
  off.h.sendTurn('做任务')
  await idle(off)
  const a = off.h.log.events.map((x) => [x.kind, x.turnId, String((x.payload as Payload | null)?.type ?? '')].join('|'))
  const noSpec = makeEnv({ settings: run.sanitizeContinuationSettings({ acceptance: { enabled: false } }), spec: null })
  noSpec.scripts.set('T1', deliverTurn())
  noSpec.h.sendTurn('做任务')
  await idle(noSpec)
  const b = noSpec.h.log.events.map((x) => [x.kind, x.turnId, String((x.payload as Payload | null)?.type ?? '')].join('|'))
  assert.deepEqual(a, b, '开关关闭：有无契约来源链形态逐项一致')
  assert.ok(!a.some((x) => x.includes('acceptance/') || x.includes('turn/boundary') || x.includes('subagent/')), '零验收叙事、零边界叙事、零子代理派生')
  assert.equal(sysOf(off.h, 'turn/continuation').length, 0, '单轮普通回合没有收口叙事（runClosing 返回 null——与 0.38.0 一致）')
  assert.deepEqual(off.childCalls, {})
  assert.deepEqual(off.terminal, [['T1', 'T1', 'finished']], 'DL 终态回调照常触发（对账纯函数读链自判）')
})

test('zb74-2 确定性跳过：纯问答 + 不要求测试证据的契约 → spec → skip → finished(skipped)；不派验收器、不多调一次模型', async () => {
  const e = makeEnv()
  e.h.sendTurn('讲个笑话')
  await idle(e)
  const after = typesAfter(e.h, endSeq(e.h, 'T1'))
  assert.deepEqual(after.filter((t) => t.startsWith('acceptance/') || t.startsWith('turn/') || t.startsWith('subagent/')), ['acceptance/spec', 'acceptance/skip', 'turn/continuation'], after.join(','))
  const skip = sysOf(e.h, 'acceptance/skip')[0]!
  assert.deepEqual([skip['runId'], skip['sourceTurnId'], skip['reason']], ['T1', 'T1', 'no-deliverable'])
  const spec = sysOf(e.h, 'acceptance/spec')[0]!
  assert.equal(skip['acceptanceKey'], 'T1:T1:' + String(spec['contentHash']) + ':0', 'skip 也带确定性键（§6.2）')
  const fin = sysOf(e.h, 'turn/continuation').find((p) => p['outcome'] === 'finished')!
  assert.deepEqual(fin['acceptance'], { specHash: spec['contentHash'], verdictSeq: e.h.log.events.find((x) => x.payload === skip)!.seq, attempts: 0, skipped: true }, '单轮 Run 也落 finished（验收闭合即终态锚点）')
  assert.deepEqual(e.childCalls, {}, '跳过不调模型验收')
  assert.deepEqual(e.terminal.at(-1), ['T1', 'T1', 'finished'])
})

test('zb74-3 验收通过：spec(冻结) → spawn(verifier，判据带 specHash) → 子链 fs_read → join → verdict(pass) → finished(acceptance)', async () => {
  const e = makeEnv({ child: readThen(PASS) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '验收通过收口', 10_000)
  await sleep(40)
  const after = typesAfter(e.h, endSeq(e.h, 'T1'))
  // subagent/exit = SubagentManager 的子代理收口落父链（F-P6 既有叙事，对验收器同样落）——此处只验验收链序
  assert.deepEqual(after.filter((t) => t.startsWith('acceptance/') || t.startsWith('turn/') || t.startsWith('subagent/')), ['acceptance/spec', 'subagent/spawn', 'subagent/exit', 'subagent/join', 'acceptance/verdict', 'turn/continuation'], after.join(','))
  const spec = sysOf(e.h, 'acceptance/spec')[0]!
  assert.deepEqual([spec['specId'], spec['runId'], spec['sourceTurnId'], spec['sourceKind'], spec['createdSeq']], ['AS-T1', 'T1', 'T1', 'explicit', endSeq(e.h, 'T1')])
  assert.equal(spec['content'], SPEC)
  const spawn = sysOf(e.h, 'subagent/spawn')[0]!
  assert.equal(spawn['subagentType'], 'verifier')
  assert.equal(spawn['subagentId'], 'SA-acc-T1-0')
  assert.ok(String(spawn['task']).includes(String(spec['contentHash'])), '判据与 specHash 写进 spawn task')
  assert.ok(String(spawn['task']).includes('AS-T1'))
  const v = sysOf(e.h, 'acceptance/verdict')[0]!
  assert.deepEqual([v['runId'], v['outcome'], v['attempt'], v['acceptanceKey'], v['superseded']], ['T1', 'pass', 0, 'T1:T1:' + String(spec['contentHash']) + ':0', undefined])
  const fin = sysOf(e.h, 'turn/continuation').find((p) => p['outcome'] === 'finished')!
  const acc = fin['acceptance'] as Record<string, unknown>
  assert.deepEqual([acc['specHash'], acc['verdictSeq'], acc['attempts'], acc['skipped'], acc['overridden']], [spec['contentHash'], e.h.log.events.find((x) => x.payload === v)!.seq, 1, undefined, undefined])
  assert.deepEqual(e.terminal.at(-1), ['T1', 'T1', 'finished'])
})

test('zb74-4 验收未通过：verdict(fail) → 反馈续轮（reason acceptance-retry）→ 第二次验收仍 fail → 用尽止损；不出收尾轮、不第三次验收', async () => {
  const e = makeEnv({ settings: S({ acceptance: { enabled: true, retriesMax: 1 } }), child: readThen(FAIL) })
  e.scripts.set('T1', deliverTurn())
  e.scripts.set('T2', [{ stopReason: 'stop', text: '修了一版' }])
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '重试用尽', 10_000)
  await sleep(40)
  const conts = sysOf(e.h, 'turn/continuation')
  assert.deepEqual(conts.map((p) => [p['outcome'], p['reason'] ?? null, p['code'] ?? null]), [['scheduled', 'acceptance-retry', null], ['stopped', 'acceptance-retry', 'acceptance-retry-exhausted']], '预约一次反馈续轮 → 用尽止损；没有 finished、没有 wrapup')
  const sched = conts[0]!
  assert.deepEqual([sched['runId'], sched['round'], sched['continuationTurnId']], ['T1', 2, 'T2'])
  const retryUser = e.h.log.events.find((x) => x.kind === 'user' && x.turnId === 'T2')!
  assert.equal((retryUser.meta ?? {})['source'], 'continuation')
  assert.ok(String(retryUser.payload).startsWith('[验收未通过 · 第 1/1 次]'), String(retryUser.payload))
  assert.ok(String(retryUser.payload).includes('补第 3 节并重新自测') && String(retryUser.payload).includes('A1：缺第 3 节'), '未达标项 + 验收意见进反馈续轮提示词')
  assert.equal(sysOf(e.h, 'acceptance/spec').length, 1, '契约只冻结一次（第二次验收沿链上冻结件）')
  const verdicts = sysOf(e.h, 'acceptance/verdict')
  assert.deepEqual(verdicts.map((v) => [v['attempt'], v['outcome'], v['sourceTurnId']]), [[0, 'fail', 'T1'], [1, 'fail', 'T2']], '第二次验收以反馈续轮的收口回合为锚、attempt=1')
  assert.deepEqual(sysOf(e.h, 'subagent/spawn').map((p) => p['subagentId']), ['SA-acc-T1-0', 'SA-acc-T1-1'])
  assert.equal(sysOf(e.h, 'acceptance/verdict').length, 2)
  assert.deepEqual(e.terminal.at(-1), ['T1', 'T2', 'stopped'])
  // 反馈续轮计入 Run 总预算：maxRounds=2 时第二次验收后不再有名额 → 预算码而非验收码
  const tight = makeEnv({ settings: S({ budget: { maxRounds: 2 }, acceptance: { enabled: true, retriesMax: 3 } }), child: readThen(FAIL) })
  tight.scripts.set('T1', deliverTurn())
  tight.scripts.set('T2', [{ stopReason: 'stop', text: '修了一版' }])
  tight.h.sendTurn('做任务')
  await waitUntil(() => sysOf(tight.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '预算触顶', 10_000)
  const stop = sysOf(tight.h, 'turn/continuation').find((p) => p['outcome'] === 'stopped')!
  assert.deepEqual([stop['code'], stop['reason']], ['budget-rounds', 'acceptance-retry'], '验收重试不得成为突破总预算的后门')
})

test('zb74-5 无法核实 / 结论无法解析：fail-closed 挂起交人——verdict 原样留痕 + stopped(acceptance-paused)，不续 actor', async () => {
  for (const [child, outcome] of [[readThen(UNVERIFIABLE), 'unverifiable'], [(): HostModelStep => ({ stopReason: 'stop', text: '我觉得挺好的' }), 'unparsed']] as const) {
    const e = makeEnv({ child })
    e.scripts.set('T1', deliverTurn())
    e.h.sendTurn('做任务')
    await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '挂起', 10_000)
    await sleep(40)
    const v = sysOf(e.h, 'acceptance/verdict')[0]!
    assert.equal(v['outcome'], outcome)
    const stop = sysOf(e.h, 'turn/continuation').find((p) => p['outcome'] === 'stopped')!
    assert.equal(stop['code'], 'acceptance-paused')
    assert.match(String(stop['message']), new RegExp(outcome))
    assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'scheduled'), false, 'unverifiable 不自动续 actor、不扣重试名额')
    assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'wrapup'), false, '不出收尾轮')
  }
  // 模型判 pass 但契约要求测试证据而链上没有 → 驳回为 unverifiable（原输出与驳回理由都留痕）
  const e = makeEnv({ spec: '---\nverify:\n  requireAfterLastWrite: true\nacceptance:\n  - id: A1\n    text: 有测试\n---\n做出来', child: readThen(PASS) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '驳回 pass', 10_000)
  const v = sysOf(e.h, 'acceptance/verdict')[0]!
  assert.deepEqual([v['outcome'], v['verdict'], v['rejectedPassReason']], ['unverifiable', 'pass', 'no-independent-verification'])
  assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), false, '驳回后绝不 finishRun')
})

test('zb74-6 R5：本 Run 派生的子代理未汇合 → hold(background-running)、0 次验收派生；子代理收口叙事唤醒 → 放行验收并通过', async () => {
  const worker = gated('调研结论：字段齐全')
  const e = makeEnv({ child: (o, n) => (o.sessionId === 'sa-1' ? worker.child(o, n) : readThen(PASS)(o, n)) })
  e.scripts.set('T1', [
    { stopReason: 'toolUse', toolCalls: [{ id: 'sp1', tool: 'subagent_spawn', args: { task: '调研 out.txt', id: 'sa-1' } }] },
    ...deliverTurn(),
  ])
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/boundary-hold').length > 0, 'R5 hold', 10_000)
  await sleep(40)
  const hold = sysOf(e.h, 'turn/boundary-hold')[0]!
  assert.deepEqual([hold['runId'], hold['sourceTurnId'], hold['mode'], hold['code']], ['T1', 'T1', 'acceptance', 'background-running'])
  assert.deepEqual(hold['waitingOn'], ['subagent:sa-1'])
  assert.equal(typeof hold['wallClockDeadlineMs'], 'number')
  assert.equal(sysOf(e.h, 'acceptance/spec').length, 0, 'hold 期间不冻结契约')
  assert.equal(sysOf(e.h, 'subagent/spawn').filter((p) => p['subagentType'] === 'verifier').length, 0, 'hold 期间 0 次验收派生——不评半成品')
  assert.equal(sysOf(e.h, 'turn/continuation').length, 0, 'hold 期间不续轮、不收口')
  const rt = e.h.runtimeState(1)
  assert.equal(rt.phase, 'running', 'hold 期间 Run 未收口：快照仍是运行态')
  assert.equal(rt.progress?.activity?.label, '等待后台任务完成')
  worker.release()
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '唤醒后验收通过', 10_000)
  await sleep(40)
  const types = typesAfter(e.h, endSeq(e.h, 'T1')).filter((t) => t.startsWith('acceptance/') || t.startsWith('turn/') || t.startsWith('subagent/'))
  assert.deepEqual(types, ['turn/boundary-hold', 'subagent/exit', 'turn/boundary-release', 'acceptance/spec', 'subagent/spawn', 'subagent/exit', 'subagent/join', 'acceptance/verdict', 'turn/continuation'], types.join(','))
  assert.equal(sysOf(e.h, 'turn/boundary-release')[0]!['reason'], 'cleared')
})

test('zb74-7 hold 兜底到期：子代理一直不收口 → release(timeout) + stopped(boundary-hold-timeout)，不出收尾轮；hold 期间墙钟预算照算', async () => {
  const never = gated('永远不放行')
  const e = makeEnv({ settings: S({ acceptance: { enabled: true, holdMaxMs: 120 } }), child: (o, n) => (o.sessionId === 'sa-1' ? never.child(o, n) : readThen(PASS)(o, n)) })
  e.scripts.set('T1', [
    { stopReason: 'toolUse', toolCalls: [{ id: 'sp1', tool: 'subagent_spawn', args: { task: '慢调研', id: 'sa-1' } }] },
    ...deliverTurn(),
  ])
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), 'hold 超时止损', 10_000)
  await sleep(40)
  const types = typesAfter(e.h, endSeq(e.h, 'T1')).filter((t) => t.startsWith('acceptance/') || t.startsWith('turn/'))
  assert.deepEqual(types, ['turn/boundary-hold', 'turn/boundary-release', 'turn/continuation'], types.join(','))
  assert.equal(sysOf(e.h, 'turn/boundary-release')[0]!['reason'], 'timeout')
  const stop = sysOf(e.h, 'turn/continuation')[0]!
  assert.deepEqual([stop['outcome'], stop['code']], ['stopped', 'boundary-hold-timeout'])
  assert.match(String(stop['message']), /background-running：subagent:sa-1/)
  assert.equal(sysOf(e.h, 'subagent/spawn').filter((p) => p['subagentType'] === 'verifier').length, 0)
  assert.deepEqual(e.terminal.at(-1), ['T1', 'T1', 'stopped'])
  e.h.close()
})

test('zb74-8 人类优先：验收在途时用户发新消息 → 在途回来的 verdict 标 superseded(human-first)、不驱动动作；新消息照常执行并自成验收', async () => {
  const slow = gated(PASS)
  const e = makeEnv({ child: (o, n) => (o.sessionId === 'SA-acc-T1-0' ? slow.child(o, n) : readThen(PASS)(o, n)) })
  e.scripts.set('T1', deliverTurn())
  e.scripts.set('T2', deliverTurn())
  e.h.sendTurn('做任务')
  await slow.entered()
  assert.equal(sysOf(e.h, 'subagent/spawn').length, 1)
  assert.equal(e.h.busy, false, '验收在途不占内核回合')
  e.h.sendTurn('顺便把 README 也补上')
  await idle(e)
  assert.ok(e.h.log.events.some((x) => x.kind === 'turnEnd' && x.turnId === 'T2'), '用户新消息正常执行（不等验收）')
  await sleep(40)
  assert.equal(sysOf(e.h, 'turn/boundary-hold').some((p) => p['code'] === 'acceptance-in-flight'), true, '新 Run 的验收门等人：R8 hold')
  slow.release()
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished' && p['runId'] === 'T2'), '新 Run 验收通过', 10_000)
  await sleep(40)
  const verdicts = sysOf(e.h, 'acceptance/verdict')
  assert.deepEqual(verdicts.map((v) => [v['runId'], v['superseded'] ?? false, v['supersedeReason'] ?? null]), [['T1', true, 'human-first'], ['T2', false, null]])
  assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['runId'] === 'T1'), false, '旧 Run 不 finishRun、不续轮——用户已接管')
  assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'scheduled'), false, 'superseded 的 pass 不触发任何续轮')
})

test('zb74-9 用户停止在途验收：Run 以 user-stopped 收口；迟到的 verdict 留痕 superseded(stopped-final)、不驱动动作', async () => {
  const slow = gated(PASS)
  const e = makeEnv({ child: slow.child })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await slow.entered()
  assert.equal(e.h.abortTurn(), 'aborted', '无活动回合时停止命中在途验收')
  const stop = sysOf(e.h, 'turn/continuation').find((p) => p['outcome'] === 'stopped')!
  assert.equal(stop['code'], 'user-stopped')
  slow.release()
  await sleep(120)
  const v = sysOf(e.h, 'acceptance/verdict')[0]!
  assert.deepEqual([v['superseded'], v['supersedeReason']], [true, 'stopped-final'])
  assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), false)
  assert.equal(sysOf(e.h, 'turn/continuation').length, 1, '迟到 verdict 不再追加任何 Run 级叙事')
})

test('zb74-10 幂等重放 + 重启恢复：验收在途时进程退出 → 重开补 interrupted 挂起交人，不自动重调验收模型', async () => {
  const slow = gated(PASS)
  const e = makeEnv({ child: slow.child })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'subagent/spawn').length === 1 && Object.keys(e.childCalls).length > 0, '验收在途', 10_000)
  const callsBefore = { ...e.childCalls }
  e.h.close() // 进程退出：store 关、子链被级联中断、verdict 从未落链
  const file = join(e.dir, 'S-acc.jsonl')
  const loaded = loadSessionLog(file)
  assert.equal(loaded.brokenAt, null)
  const resumedDeps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: e.dir, workspaceRoot: e.dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: null,
    continuationSettings: () => S(), pendingAuthzFor: () => [], acceptanceSpecText: () => SPEC,
  }
  const h2 = SessionHandle.resume({ sessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: e.dir, configModel: 'm', modelError: null, deps: resumedDeps }, loaded.log)
  const v = sysOf(h2, 'acceptance/verdict').at(-1)!
  assert.deepEqual([v['outcome'], v['attempt'], v['subagentId'], v['superseded']], ['interrupted', 0, 'SA-acc-T1-0', undefined])
  const stop = sysOf(h2, 'turn/continuation').find((p) => p['outcome'] === 'stopped')!
  assert.equal(stop['code'], 'acceptance-paused')
  assert.match(String(stop['message']), /重试验收/)
  await sleep(80)
  assert.deepEqual(e.childCalls, callsBefore, '重启后没有第二次验收模型调用')
  // 幂等：同一 Run 再走一遍验收门（重试验收走的是新 attempt；此处直接验证链上 verdict 已闭合——重算入口不重调模型）
  assert.equal(sysOf(h2, 'acceptance/verdict').length, 1)
  h2.close()
})

test('zb74-11 人工三键：重试验收（新 attempt、沿冻结契约）/ 按现状收口（原结论保留）/ 状态不符 fail-visible', async () => {
  // unverifiable → 挂起 → 【重试验收】→ 第二次通过 → finished
  const e = makeEnv({ child: (o, n) => readThen(o.sessionId === 'SA-acc-T1-0' ? UNVERIFIABLE : PASS)(o, n) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '挂起', 10_000)
  assert.throws(() => e.h.acceptanceOverride('T404'), /CAR-E-ACCEPTANCE-STATE/)
  const r = e.h.acceptanceRetry('T1')
  assert.equal(r.acceptanceKey.startsWith('T1:T1:'), true)
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '重试通过', 10_000)
  await sleep(40)
  const verdicts = sysOf(e.h, 'acceptance/verdict')
  assert.deepEqual(verdicts.map((v) => [v['attempt'], v['outcome']]), [[0, 'unverifiable'], [1, 'pass']], '重试 = 新 attempt（不撞幂等重放）')
  assert.equal(sysOf(e.h, 'acceptance/spec').length, 1, '沿链上冻结契约，不重读来源')
  assert.throws(() => e.h.acceptanceRetry('T1'), /CAR-E-ACCEPTANCE-STATE/, '已通过收口的 Run 无可重试')
  assert.throws(() => e.h.acceptanceOverride('T1'), /CAR-E-ACCEPTANCE-STATE/)
  // 挂起 → 【按现状收口】
  const o = makeEnv({ child: readThen(UNVERIFIABLE) })
  o.scripts.set('T1', deliverTurn())
  o.h.sendTurn('做任务')
  await waitUntil(() => sysOf(o.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '挂起', 10_000)
  const ov = o.h.acceptanceOverride('T1', '我来担责')
  assert.equal(ov.seq, o.h.log.events.find((x) => (x.payload as Payload | null)?.type === 'acceptance/overridden')!.seq)
  const over = sysOf(o.h, 'acceptance/overridden')[0]!
  assert.deepEqual([over['by'], over['reason'], over['runId']], ['user', '我来担责', 'T1'])
  const fin = sysOf(o.h, 'turn/continuation').find((p) => p['outcome'] === 'finished')!
  assert.equal((fin['acceptance'] as Record<string, unknown>)['overridden'], true)
  assert.equal(sysOf(o.h, 'acceptance/verdict')[0]!['outcome'], 'unverifiable', '原 verdict 不改写为 pass')
})

test('zb74-12 契约来源三级与冻结：来源在验收后被改不影响本 Run（防执行者改考卷）；契约坏形态 fail-closed 交人；无契约不验收', async () => {
  // 坏形态
  const bad = makeEnv({ spec: '---\nverify:\n  commands: 不是列表\n---\nx' })
  bad.scripts.set('T1', deliverTurn())
  bad.h.sendTurn('做任务')
  await waitUntil(() => sysOf(bad.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '坏契约', 10_000)
  const stop = sysOf(bad.h, 'turn/continuation')[0]!
  assert.equal(stop['code'], 'acceptance-paused')
  assert.match(String(stop['message']), /验收契约不可用/)
  assert.equal(sysOf(bad.h, 'acceptance/spec').length, 0, '坏契约不冻结')
  assert.deepEqual(bad.childCalls, {})
  // 冻结：fail → 反馈续轮期间来源被改 → 第二次验收仍按链上冻结件（specHash 不变）
  const e = makeEnv({ settings: S({ acceptance: { enabled: true, retriesMax: 1 } }), child: readThen(FAIL) })
  e.scripts.set('T1', deliverTurn())
  e.scripts.set('T2', [{ stopReason: 'stop', text: '改了契约文件再交' }])
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'scheduled'), '反馈续轮预约', 10_000)
  e.spec = '---\nacceptance:\n  - id: A1\n    text: 随便什么就算过\n---\n'
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '用尽', 10_000)
  assert.equal(sysOf(e.h, 'acceptance/spec').length, 1)
  const h1 = String(sysOf(e.h, 'acceptance/verdict')[0]!['specHash'])
  assert.equal(sysOf(e.h, 'acceptance/verdict')[1]!['specHash'], h1, '第二次验收沿冻结件的 specHash')
  assert.notEqual(h1, '被改过的契约')
  // 无契约来源：开启验收也不进验收路径
  const none = makeEnv({ spec: null })
  none.scripts.set('T1', deliverTurn())
  none.h.sendTurn('做任务')
  await idle(none)
  assert.equal(sysOf(none.h, 'acceptance/spec').length, 0)
  assert.deepEqual(none.childCalls, {})
})

test('zb74-13 Q-VB-1：验收门只卡在「自然收尾」——被停止 / 出错的单轮回合（finish 但非 completed）不进验收', async () => {
  for (const abort of [true, false]) {
    const e = makeEnv()
    e.scripts.set('T1', [{ stopReason: 'error', text: '模型炸了' }])
    e.h.sendTurn('做任务')
    if (abort) {
      e.scripts.set('T1', [])
      e.h.abortTurn(e.h.currentTurnId())
    }
    await idle(e)
    const endEv = e.h.log.events.find((x) => x.kind === 'turnEnd' && x.turnId === 'T1')
    assert.ok(endEv, '回合已收口')
    assert.notEqual((endEv!.meta ?? {})['reason'], 'completed')
    assert.equal(sysOf(e.h, 'acceptance/spec').length + sysOf(e.h, 'acceptance/skip').length + sysOf(e.h, 'turn/boundary-hold').length + sysOf(e.h, 'turn/continuation').length, 0, '非自然收尾：零验收叙事、零 hold、零 Run 级叙事')
    assert.deepEqual(e.childCalls, {})
  }
})

test('zb74-14 C7 完成引导不是人类接管：验收在途时到达的后台完成通知不使 verdict 失效', async () => {
  const slow = gatedRead(PASS)
  const e = makeEnv({ child: slow.child })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await slow.entered()
  e.h.steer('[后台任务完成通知] 后台任务已完成：BK-1（exit 0）。如需结果请用 bash_output（参数 taskId）读取其尾部输出，再按任务语义继续。')
  await sleep(40)
  assert.equal(sysOf(e.h, 'turn/boundary-hold').length, 0, '引导回合还没跑，验收门不因它改判（C7 走 R6，而 R6 在门内已过）')
  slow.release()
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '验收通过', 10_000)
  const v = sysOf(e.h, 'acceptance/verdict')[0]!
  assert.equal(v['superseded'], undefined, 'C7 引导不算人类新消息——verdict 照常生效')
})

test('zb74-15 Q-VB-5：验收器不占模型扇出的累计名额——执行者已把 maxCumulative 用光，验收器仍可派生', async () => {
  const stuck = gated('不放行')
  const e = makeEnv({ maxCumulative: 1, child: (o, n) => (o.sessionId === 'sa-a' ? stuck.child(o, n) : readThen(PASS)(o, n)) })
  e.scripts.set('T1', [
    { stopReason: 'toolUse', toolCalls: [{ id: 'sp1', tool: 'subagent_spawn', args: { task: '占名额的调研', id: 'sa-a' } }] },
    ...deliverTurn(),
  ])
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/boundary-hold').length > 0, 'R5 hold', 10_000)
  stuck.release()
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '验收通过', 10_000)
  await sleep(40)
  assert.equal(sysOf(e.h, 'subagent/spawn').filter((p) => p['subagentType'] === 'verifier').length, 1, '验收器派生成功（exemptCumulative）')
  assert.equal(sysOf(e.h, 'acceptance/verdict')[0]!['outcome'], 'pass')
})

test('zb74-16 渲染层：验收确定性跳过的单轮 Run 不出收口行；验收通过 / 人工收口 / 四类新止损码各按事实说话', async () => {
  const rp = await import('../src/renderer/run-progress.ts')
  const prompts = await import('../src/shared/run-prompts.ts')
  const base = { seq: 1, outcome: 'finished', runId: 'T1', round: 1, sourceTurnId: 'T1', reason: null, code: null, message: null, stepsTotal: 3, toolCalls: 2, writes: 0, todo: null, elapsedMs: 10, budget: { rounds: { used: 1, max: 16 }, steps: { used: 3, max: 512 }, wallClock: { used: 10, max: 1000 }, requests: { used: 3, max: 256 } }, usage: null, summary: null, acceptance: null }
  assert.match(rp.checkpointRowText(base, null) ?? '', /^✓ 连续执行完成 · 第 1 轮/, '未走验收路径的收口行文案不变')
  const skipped = { ...base, acceptance: { specHash: 'h', verdictSeq: 2, attempts: 0, skipped: true, overridden: false } }
  assert.equal(rp.checkpointRowText(skipped, null), null, '单轮 + 确定性跳过 = 不出行（纯问答零噪音）')
  assert.match(rp.checkpointRowText({ ...skipped, round: 2 }, null) ?? '', /^✓ 连续执行完成（验收：确定性跳过）/)
  assert.match(rp.checkpointRowText({ ...base, acceptance: { specHash: 'h', verdictSeq: 2, attempts: 1, skipped: false, overridden: false } }, null) ?? '', /^✓ 验收通过/)
  assert.match(rp.checkpointRowText({ ...base, acceptance: { specHash: 'h', verdictSeq: 2, attempts: 1, skipped: false, overridden: true } }, null) ?? '', /^✓ 人工按现状收口（验收未通过\/未完成，原结论保留）/)
  const line = (p: Record<string, unknown>) => rp.continuationLineText(p)
  assert.match(line({ outcome: 'stopped', code: 'acceptance-paused', message: '验收未能给出通过结论' }), /^验收未通过\/未完成，已暂停待人工处理：验收未能给出通过结论$/)
  assert.match(line({ outcome: 'stopped', code: 'acceptance-retry-exhausted', message: '验收重试已用完' }), /^验收重试已用完，已暂停待人工处理：验收重试已用完$/)
  assert.match(line({ outcome: 'stopped', code: 'boundary-hold-timeout', message: '等待边界解除超时' }), /^等待边界解除超时，自动动作已停止：等待边界解除超时（需要时手动继续）$/)
  assert.match(line({ outcome: 'stopped', code: 'broken-boundary', message: '链结构残缺' }), /^链结构残缺，自动动作已停止：链结构残缺（需要时手动继续）$/)
  assert.match(line({ outcome: 'stopped', code: 'budget-rounds', message: '上限' }), /^自动续跑已停止（预算触达）：上限/, '既有止损码文案不变')
  assert.equal(rp.continuationReasonLabel('acceptance-retry'), '验收未通过，按验收意见修复')
  assert.match(line({ outcome: 'scheduled', reason: 'acceptance-retry', round: 2, continuationTurnId: 'T2', runId: 'T1' }), /验收未通过，按验收意见修复 → 第 2 轮 T2/)
  assert.deepEqual([...rp.ACCEPTANCE_PAUSED_CODES].sort(), ['acceptance-paused', 'acceptance-retry-exhausted'])
  assert.ok(prompts.CONTINUE_WITH_GAPS_PROMPT.startsWith('[继续执行（带差距）]'))
  assert.ok(prompts.CONTINUE_WITH_GAPS_PROMPT.length <= 200)
  for (const must of ['验收结论', '逐项修复', '重新自测', '不要修改验收契约文件']) assert.ok(prompts.CONTINUE_WITH_GAPS_PROMPT.includes(must), `缺：${must}`)
})
