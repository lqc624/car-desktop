/**
 * zb75：VB2 批二 · 验收门扩展的句柄集成（2027-01-02 用户令「契约来源第 2 级技能 GOALS.md、工作区独立验收开关、
 * 影子副本执行器（批二）、非验收 Run 入口守卫 R3/R4」）。
 *
 * 夹具 = SessionHandle.createFresh + 假主模型 + 真 SubagentManager（假子模型）；验证命令走真 verify-runner
 * （真起系统 shell、真拷副本、真落证据）——只有模型回调是假的。目录布局贴近生产：工作区 ws/、会话链
 * 另置 sessions/、userData 另置 ud/（默认档会话链在工作区 .car/sessions/ 下——副本排除 .car 见 zb76）。
 *
 *  - 件 4：非验收 Run 的自动续轮也过入口守卫——R3 等人 hold（授权结算唤醒放行）/ R4 链残缺止损；对照组零漂移；
 *  - 件 2：工作区独立验收开关——文件类来源（技能随附 / 工作区默认）须开关开启；会话显式契约不受约束；
 *  - 件 1：第 2 级契约来源 = 活跃技能的 GOALS.md（capabilityRefAdd 真路径落链 → 链派生）；单技能原样冻结、
 *    多技能并集、撤销的技能不进；显式 > 技能 > 工作区；读取失败 fail-closed；
 *  - 件 3：影子副本验证阶段——链序 / 授权三档 / 硬驳回三码 / 只读跳过 / 用户停止 / 重启恢复 / 人类优先 /
 *    重试验收 / verify_read / 副本失败 / 计划护栏 / 验证期间工作区改动。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSessionLog } from '@lqc123qwe/car-runtime'
import * as run from '../src/host-core/continuation-run.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import { SubagentManager, type ChildModelFnOpts } from '../src/host-core/subagent.ts'
import { createCommandSecurityEngine, type CommandRule } from '../src/host-core/commandSecurity.ts'
import { ASK_WHY } from '../src/shared/authzCardRules.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import type { CapabilityEntry } from '../src/host-core/capabilities.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(fn: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(10)
  }
}

const S = (patch: Record<string, unknown> = {}): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), ...patch, acceptance: { enabled: true, retriesMax: 2, holdMaxMs: 10 * 60_000, ...(patch['acceptance'] as object ?? {}) } })

/** 契约：一条自由条款（无 verify——验收器读文件核对） */
const SPEC = '---\nacceptance:\n  - id: A1\n    text: "out.txt 已生成且内容齐全"\n---\n把 out.txt 做出来。'
const PASS = '{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"out.txt 内容齐全","evidenceRefs":["file:out.txt"] }]}'
const UNVERIFIABLE = '{"verdict":"unverifiable","checks":[{"id":"A1","status":"unverifiable","evidence":"环境受限读不到","evidenceRefs":[]}],"summary":"需要你本地核对"}'
/** 带验证命令的契约：check.js 在副本里跑（读到 out.txt 即 0） */
const vspec = (cmd: string, extra = ''): string =>
  '---\nverify:\n  commands:\n    - id: check\n      run: ' + cmd + '\n' + extra + 'acceptance:\n  - id: A1\n    text: "out.txt 已生成"\n---\n把 out.txt 做出来。'
const NODE_OK = "'node check.js'"
const NODE_FAIL = "'node check.js fail'"
const NODE_HANG = "'node hang.js'"

type Payload = Record<string, unknown> & { type?: string }
const sysOf = (h: SessionHandle, type: string): Payload[] => h.log.events
  .filter((x) => x.kind === 'system' && (x.payload as Payload | null)?.type === type)
  .map((x) => (x.payload ?? {}) as Payload)
const typesAfter = (h: SessionHandle, seq: number): string[] => h.log.events.filter((x) => x.seq > seq && x.kind === 'system').map((x) => String((x.payload as Payload | null)?.type))
const endSeq = (h: SessionHandle, t: string): number => h.log.events.find((x) => x.kind === 'turnEnd' && x.turnId === t)!.seq

interface Env {
  h: SessionHandle
  dir: string
  ws: string
  ud: string
  sessions: string
  scripts: Map<string, HostModelStep[]>
  child: (o: ChildModelFnOpts, n: number) => HostModelStep | Promise<HostModelStep>
  childCalls: Record<string, number>
  spec: string | null
  skillGoals: Record<string, string | null>
  wsEnabled: boolean
  wsGoals: string | null
  pendingAuthz: number
  authzAsks: Array<{ requestId: string; note?: string }>
  authzPending: Array<{ requestId: string; tool: string; capability: string; resource: string; reason: string | null; commandRules?: unknown[] }>
  authzResponse: 'once' | 'deny' | 'session'
  terminal: Array<[string, string, string]>
  caps: CapabilityEntry[]
}
const track = (e: Env): string => e.h.currentTurnId()

function makeEnv(opts: { settings?: run.ContinuationSettings; spec?: string | null; child?: Env['child']; verifyRunner?: boolean; commandRules?: CommandRule[] } = {}): Env {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb75-'))
  const ws = join(dir, 'ws')
  const ud = join(dir, 'ud')
  const sessions = join(dir, 'sessions')
  mkdirSync(ws)
  mkdirSync(ud)
  mkdirSync(sessions)
  writeFileSync(join(ws, 'out.txt'), '# 交付物\n第 3 节字段齐全\n', 'utf8')
  writeFileSync(join(ws, 'check.js'), "process.exit(require('fs').existsSync('out.txt') && process.argv[2] !== 'fail' ? 0 : 3)\n", 'utf8')
  writeFileSync(join(ws, 'hang.js'), 'setTimeout(() => {}, 20000)\n', 'utf8')
  writeFileSync(join(ws, 'slow.js'), 'console.log("slow start"); setTimeout(() => { console.log("slow done"); }, 1500)\n', 'utf8')
  const env = {
    scripts: new Map<string, HostModelStep[]>(), childCalls: {}, spec: opts.spec === undefined ? SPEC : opts.spec,
    skillGoals: {}, wsEnabled: false, wsGoals: null, pendingAuthz: 0, authzAsks: [], authzPending: [], authzResponse: 'once', terminal: [], caps: [],
  } as unknown as Env
  env.child = opts.child ?? readThen(PASS)
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: sessions, workspaceRoot: ws,
    emitEvent: () => {}, emitAuthzResolved: () => {},
    emitAuthzPending: (p) => { env.authzPending.push({ requestId: p.requestId, tool: p.tool, capability: p.capability, resource: p.resource, reason: p.reason ?? null, ...((p as { commandRules?: unknown[] }).commandRules ? { commandRules: (p as { commandRules?: unknown[] }).commandRules } : {}) }) },
    // 主链编排工具（subagent_spawn）与验证命令人审门共用——夹具按 env.authzResponse 应答（缺省批准一次）
    waitAuthzDecision: async (_sid: string, requestId: string) => { env.authzAsks.push({ requestId: requestId }); return { response: env.authzResponse } },
    contextWindow: null,
    continuationSettings: () => opts.settings ?? S(),
    pendingAuthzFor: () => Array.from({ length: env.pendingAuthz }, (_, i) => ({ requestId: 'pending-' + i })),
    acceptanceSpecText: () => env.spec,
    workspaceGoals: () => env.wsGoals,
    workspaceAcceptanceEnabled: () => env.wsEnabled,
    skillGoals: (id) => env.skillGoals[id] ?? null,
    ...(opts.verifyRunner === false ? {} : { verifyRunner: { evidenceRoot: join(ud, 'acceptance-evidence'), shadowRoot: join(ud, 'acceptance-shadow') } }),
    loadCapabilities: () => env.caps,
    // 命令安全规则（生产 = service 装配的同一引擎；缺省不装配 = verify 命令直接落人审门）
    ...(opts.commandRules ? { commandSecurity: createCommandSecurityEngine({ get: () => ({ version: 1, updatedAt: 1, rules: opts.commandRules! }) }) } : {}),
    onRuntimeChange: () => {},
    onRunTerminal: (runId, turnId, outcome) => { env.terminal.push([runId, turnId, outcome]) },
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: ws, configModel: 'm', modelError: null, deps })
  env.dir = dir
  env.ws = ws
  env.ud = ud
  env.sessions = sessions
  env.h.attachModelFn(async () => {
    const t = track(env)
    const step = env.scripts.get(t)?.shift() ?? { stopReason: 'stop', text: `完成 ${t}` }
    if (step.text) env.h.log.append('model', 'assistant', t, step.text)
    return step
  })
  env.h.attachSubagents(new SubagentManager({
    parentSessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: ws, sessionsDir: sessions, userDataDir: ud,
    authzTimeoutMs: 100, parentLog: env.h.log, parentPolicy: () => env.h.policy,
    parentCurrentTurnId: () => env.h.currentTurnId(), parentModel: () => 'm', fileSecurity: null,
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
async function idle(e: Env): Promise<void> {
  await waitUntil(() => !e.h.busy, '回合收口')
  await sleep(80)
}
const cap = (id: string): CapabilityEntry => ({ id, kind: 'skill', name: '技能 ' + id, spec: '技能 ' + id + ' 的规范', status: 'active', createdAt: 1, updatedAt: 1 })

// ────────────── 件 4：非验收 Run 的入口守卫 R3 / R4 ──────────────

test('zb75-1 件 4 · R3：验收关闭的普通 Run 自动续轮前等人边界（授权在途）→ hold(awaiting-human-input)，不塞自动回合；授权结算唤醒 → release(cleared) → 续轮照常', async () => {
  const steps = new Map<string, number>()
  const todoLoop = (e: Env): HostModelStep => {
    const t = track(e)
    const n = steps.get(t) ?? 0
    steps.set(t, n + 1)
    return { stopReason: 'toolUse', toolCalls: [{ id: 'c-' + t + '-' + n, tool: 'todo_write', args: { todos: [{ content: '实际执行', status: 'in_progress' }] } }] }
  }
  const off = run.sanitizeContinuationSettings({ acceptance: { enabled: false }, budget: { checkpointEverySteps: 2 } })
  // 对照组：无人在途——收口即续轮，零 hold 叙事（与 0.38.0 一致）
  const ctl = makeEnv({ settings: off, spec: null })
  ctl.h.attachModelFn(async () => todoLoop(ctl))
  ctl.h.sendTurn('做任务')
  await waitUntil(() => ctl.h.log.events.some((x) => x.kind === 'user' && x.turnId === 'T2'), '对照组续轮入队')
  assert.equal(sysOf(ctl.h, 'turn/boundary-hold').length, 0, '对照组零 hold')
  ctl.h.abortTurn(ctl.h.currentTurnId())
  await sleep(40)
  // 实验组：收口时有一张授权卡在途
  const e = makeEnv({ settings: off, spec: null })
  e.pendingAuthz = 1
  e.h.attachModelFn(async () => todoLoop(e))
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/boundary-hold').length === 1, 'R3 hold')
  await sleep(60)
  const hold = sysOf(e.h, 'turn/boundary-hold')[0]!
  assert.deepEqual([hold['runId'], hold['sourceTurnId'], hold['mode'], hold['code']], ['T1', 'T1', 'continuation', 'awaiting-human-input'])
  assert.deepEqual(hold['waitingOn'], ['authz-waiters:1'])
  assert.equal(e.h.log.events.some((x) => x.kind === 'user' && x.turnId === 'T2'), false, '等人边界不塞自动回合')
  assert.equal(sysOf(e.h, 'turn/continuation').length, 0, 'hold 期间不落 Run 级叙事')
  assert.equal(sysOf(e.h, 'acceptance/spec').length + sysOf(e.h, 'acceptance/skip').length, 0, '验收关闭：零验收叙事（守卫与验收开关解耦）')
  const rt = e.h.runtimeState(1)
  assert.deepEqual([rt.phase, rt.progress?.activity?.label], ['waiting-authz', '等待用户答复 / 授权'], 'hold 期间 Run 未收口：快照是等人态（phase 随在途授权卡如实为 waiting-authz）')
  // 授权结算 → 服务层调 noteAuthzSettled → 重算 → proceed → 续轮入队
  e.pendingAuthz = 0
  e.h.noteAuthzSettled()
  await waitUntil(() => e.h.log.events.some((x) => x.kind === 'user' && x.turnId === 'T2'), '唤醒后续轮入队')
  await sleep(40)
  assert.deepEqual(typesAfter(e.h, endSeq(e.h, 'T1')).filter((t) => t.startsWith('turn/')).slice(0, 3), ['turn/boundary-hold', 'turn/boundary-release', 'turn/continuation'], 'hold → release(cleared) → scheduled（其后是 T2 自己的回合链）')
  assert.equal(sysOf(e.h, 'turn/boundary-release')[0]!['reason'], 'cleared')
  assert.equal(sysOf(e.h, 'turn/continuation')[0]!['outcome'], 'scheduled')
  e.h.abortTurn(e.h.currentTurnId())
  await sleep(40)
})

test('zb75-2 件 4 · R4：验收关闭的普通 Run 收口时链上有未配对工具调用 → stopped(broken-boundary)，不续轮、不出收尾轮', async () => {
  const off = run.sanitizeContinuationSettings({ acceptance: { enabled: false }, budget: { checkpointEverySteps: 2 } })
  // 对照组：链完整——收口即续轮
  const ctl = makeEnv({ settings: off, spec: null })
  const loop = (e: Env): HostModelStep => {
    const t = track(e)
    return { stopReason: 'toolUse', toolCalls: [{ id: 'c-' + t + '-' + e.h.log.events.length, tool: 'todo_write', args: { todos: [{ content: '实际执行', status: 'in_progress' }] } }] }
  }
  ctl.h.attachModelFn(async () => loop(ctl))
  ctl.h.sendTurn('做任务')
  await waitUntil(() => ctl.h.log.events.some((x) => x.kind === 'user' && x.turnId === 'T2'), '对照组续轮入队', 15_000)
  assert.equal(sysOf(ctl.h, 'turn/continuation').some((p) => p['code'] === 'broken-boundary'), false, '对照组不止损')
  ctl.h.abortTurn(ctl.h.currentTurnId())
  await sleep(40)
  // 实验组：最后一步之后链上留下一条没有结果的 toolCall（进程崩溃 / 链写入中断的残缺形态）
  const e = makeEnv({ settings: off, spec: null })
  let m = 0
  e.h.attachModelFn(async () => {
    const t = track(e)
    m++
    if (m === 2) e.h.log.append('model', 'toolCall', t, { id: 'ghost-1', tool: 'fs_read', args: { path: 'out.txt' } })
    return loop(e)
  })
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').length > 0, 'broken-boundary 止损', 15_000)
  await sleep(60)
  const stop = sysOf(e.h, 'turn/continuation')[0]!
  assert.deepEqual([stop['outcome'], stop['code']], ['stopped', 'broken-boundary'])
  assert.match(String(stop['message']), /链结构残缺/)
  assert.equal(e.h.log.events.some((x) => x.kind === 'user' && x.turnId === 'T2'), false, '不续轮')
  assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'wrapup'), false, '不出收尾轮')
  assert.deepEqual(e.terminal.at(-1), ['T1', 'T1', 'stopped'])
  assert.equal(sysOf(e.h, 'turn/boundary-hold').length, 0, 'R4 是止损不是 hold')
})

// ────────────── 件 2：工作区独立验收开关 ──────────────

test('zb75-3 件 2 · 工作区开关关：工作区默认 GOALS.md 不作契约来源（链形态与无契约一致）；开关开：sourceKind=workspace；会话显式契约不受开关约束', async () => {
  const goals = '---\nacceptance:\n  - id: A1\n    text: "out.txt 已生成"\n---\n按工作区目标做。'
  const off = makeEnv({ spec: null })
  off.wsGoals = goals
  off.wsEnabled = false
  off.scripts.set('T1', deliverTurn())
  off.h.sendTurn('做任务')
  await idle(off)
  assert.equal(sysOf(off.h, 'acceptance/spec').length + sysOf(off.h, 'acceptance/skip').length, 0, '开关关：工作区文件不能自己决定要不要跑验收')
  assert.deepEqual(off.childCalls, {})
  assert.equal(sysOf(off.h, 'turn/continuation').length, 0, '单轮普通回合与无契约链形态一致')
  const on = makeEnv({ spec: null })
  on.wsGoals = goals
  on.wsEnabled = true
  on.scripts.set('T1', deliverTurn())
  on.h.sendTurn('做任务')
  await waitUntil(() => sysOf(on.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '开关开验收通过', 15_000)
  const spec = sysOf(on.h, 'acceptance/spec')[0]!
  assert.deepEqual([spec['sourceKind'], spec['content'], spec['sourceRef']], ['workspace', goals, undefined])
  const ex = makeEnv({ spec: SPEC })
  ex.wsGoals = goals
  ex.wsEnabled = false
  ex.scripts.set('T1', deliverTurn())
  ex.h.sendTurn('做任务')
  await waitUntil(() => sysOf(ex.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '显式契约验收通过', 15_000)
  assert.deepEqual([sysOf(ex.h, 'acceptance/spec')[0]!['sourceKind'], sysOf(ex.h, 'acceptance/spec')[0]!['content']], ['explicit', SPEC], '会话显式契约不受工作区开关约束')
})

// ────────────── 件 1：第 2 级契约来源 = 技能随附 GOALS.md ──────────────

test('zb75-4 件 1 · 活跃技能随附 GOALS.md 作契约（capabilityRefAdd 真路径落链 → 链派生）：sourceKind=skill + sourceRef；撤销的技能不进；开关关则不生效', async () => {
  const goalsA = '---\nacceptance:\n  - id: A1\n    text: "out.txt 已生成"\n---\n技能 A 的目标正文。'
  const e = makeEnv({ spec: null })
  e.wsEnabled = true
  e.caps = [cap('skill-a'), cap('skill-b')]
  e.skillGoals = { 'skill-a': goalsA }
  e.h.capabilityRefAdd('skill-a')
  e.h.capabilityRefAdd('skill-b')
  e.h.capabilityRefRemove('skill-a')
  e.h.capabilityRefAdd('skill-a')
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '技能契约验收通过', 15_000)
  const spec = sysOf(e.h, 'acceptance/spec')[0]!
  assert.deepEqual([spec['sourceKind'], spec['sourceRef'], spec['content']], ['skill', 'skill-a', goalsA], '单技能原文原样冻结；sourceRef 只列带契约的活跃技能（skill-b 无 GOALS.md 不进）')
  assert.equal(sysOf(e.h, 'acceptance/verdict')[0]!['outcome'], 'pass')
  const off = makeEnv({ spec: null })
  off.caps = [cap('skill-a')]
  off.skillGoals = { 'skill-a': goalsA }
  off.h.capabilityRefAdd('skill-a')
  off.scripts.set('T1', deliverTurn())
  off.h.sendTurn('做任务')
  await idle(off)
  assert.equal(sysOf(off.h, 'acceptance/spec').length, 0, '开关关：技能随附 GOALS.md 同属文件类来源，不生效')
})

test('zb75-5 件 1 · 多技能取并集（id 加技能前缀、正文带标题）；优先级 显式 > 技能 > 工作区默认', async () => {
  const e = makeEnv({ spec: null })
  e.wsEnabled = true
  e.wsGoals = '---\nacceptance:\n  - id: W1\n    text: 工作区条款\n---\n工作区正文'
  e.caps = [cap('skill-a'), cap('skill-b')]
  e.skillGoals = {
    'skill-a': '---\nacceptance:\n  - id: A1\n    text: 技能甲条款\n---\n甲正文',
    'skill-b': '---\nacceptance:\n  - id: B1\n    text: 技能乙条款\n---\n乙正文',
  }
  e.h.capabilityRefAdd('skill-a')
  e.h.capabilityRefAdd('skill-b')
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'acceptance/spec').length === 1, '冻结', 15_000)
  const spec = sysOf(e.h, 'acceptance/spec')[0]!
  assert.equal(spec['sourceRef'], 'skill-a,skill-b', '技能来源优先于工作区默认')
  const content = String(spec['content'])
  assert.match(content, /- id: skill-a\/A1\n    text: 技能甲条款/)
  assert.match(content, /- id: skill-b\/B1\n    text: 技能乙条款/)
  assert.match(content, /## 技能 skill-a\n\n甲正文\n\n## 技能 skill-b\n\n乙正文$/)
  assert.doesNotMatch(content, /工作区条款/, '有技能契约时不回落工作区默认')
  const { parseAcceptanceSpec } = await import('../src/host-core/acceptance-verdict.ts')
  const parsed = parseAcceptanceSpec(content)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.ok ? parsed.spec.acceptance.map((a) => a.id) : [], ['skill-a/A1', 'skill-b/B1'], '合并件可被受限解析器解析回并集')
  // 显式契约最高
  const ex = makeEnv({ spec: SPEC })
  ex.wsEnabled = true
  ex.caps = [cap('skill-a')]
  ex.skillGoals = { 'skill-a': e.skillGoals['skill-a']! }
  ex.h.capabilityRefAdd('skill-a')
  ex.scripts.set('T1', deliverTurn())
  ex.h.sendTurn('做任务')
  await waitUntil(() => sysOf(ex.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '显式契约验收通过', 15_000)
  assert.deepEqual([sysOf(ex.h, 'acceptance/spec')[0]!['sourceKind'], sysOf(ex.h, 'acceptance/spec')[0]!['sourceRef']], ['explicit', undefined])
})

test('zb75-6 件 1 · 技能 GOALS.md 读取失败 / 坏形态 = 来源不可用，fail-closed 交人（不按无契约放行、不冻结）', async () => {
  const e = makeEnv({ spec: null })
  e.wsEnabled = true
  e.caps = [cap('skill-a')]
  e.skillGoals = {}
  Object.defineProperty(e.skillGoals, 'skill-a', { get() { throw new Error('EACCES: 权限不够') } })
  e.h.capabilityRefAdd('skill-a')
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '读取失败挂起', 15_000)
  const stop = sysOf(e.h, 'turn/continuation')[0]!
  assert.equal(stop['code'], 'acceptance-paused')
  assert.match(String(stop['message']), /契约来源读取失败：EACCES/)
  assert.equal(sysOf(e.h, 'acceptance/spec').length, 0, '坏来源不冻结')
  assert.deepEqual(e.childCalls, {})
  const bad = makeEnv({ spec: null })
  bad.wsEnabled = true
  bad.caps = [cap('skill-a'), cap('skill-b')]
  bad.skillGoals = { 'skill-a': '---\nacceptance:\n  - id: A1\n    text: 甲\n---\n甲', 'skill-b': '---\nverify:\n  commands: 不是列表\n---\n乙' }
  bad.h.capabilityRefAdd('skill-a')
  bad.h.capabilityRefAdd('skill-b')
  bad.scripts.set('T1', deliverTurn())
  bad.h.sendTurn('做任务')
  await waitUntil(() => sysOf(bad.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '多技能合并坏形态挂起', 15_000)
  assert.match(String(sysOf(bad.h, 'turn/continuation')[0]!['message']), /skill-b 的 GOALS.md 无法解析/)
  assert.equal(sysOf(bad.h, 'acceptance/spec').length, 0)
})

// ────────────── 件 3：影子副本验证阶段 ──────────────

const NODE_SLOW = "'node slow.js'"
const passWith = (refs: string): string => '{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"副本里 check.js 退出 0，out.txt 读得到","evidenceRefs":[' + refs + ']}]}'
const runsOf = (h: SessionHandle): Payload[] => sysOf(h, 'acceptance/run')
const shadowLeft = (e: Env): string[] => { try { return readdirSync(join(e.ud, 'acceptance-shadow')) } catch { return [] } }
const RESUMED = (e: Env, spec: string | null, runner: boolean): SessionHandleDeps => ({
  workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: e.sessions, workspaceRoot: e.ws,
  emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
  waitAuthzDecision: async () => ({ response: 'once' }), contextWindow: null,
  continuationSettings: () => S(), pendingAuthzFor: () => [], acceptanceSpecText: () => spec,
  ...(runner ? { verifyRunner: { evidenceRoot: join(e.ud, 'acceptance-evidence'), shadowRoot: join(e.ud, 'acceptance-shadow') } } : {}),
})

test('zb75-7 件 3 · 验证通过：spec → run(start) → [副本 + 授权 + 执行 + 指纹复核] → run(end, passed) → 验收器（证据包带 verify）→ pass → finished；副本清理、证据落盘、输出不进链', async () => {
  const e = makeEnv({ spec: vspec(NODE_OK), child: readThen(passWith('"file:out.txt","verify:check"')) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '验证通过收口', 15_000)
  await sleep(80)
  assert.deepEqual(typesAfter(e.h, endSeq(e.h, 'T1')).filter((t) => t.startsWith('acceptance/') || t.startsWith('turn/') || t.startsWith('subagent/')),
    ['acceptance/spec', 'acceptance/run', 'acceptance/run', 'subagent/spawn', 'subagent/exit', 'subagent/join', 'acceptance/verdict', 'turn/continuation'], '验证阶段在验收器派生之前')
  const [start, end] = runsOf(e.h) as [Payload, Payload]
  const spec = sysOf(e.h, 'acceptance/spec')[0]!
  assert.deepEqual([start['phase'], start['runId'], start['sourceTurnId'], start['specHash'], start['commands']], ['start', 'T1', 'T1', spec['contentHash'], [{ id: 'check', command: 'node check.js' }]])
  assert.equal(typeof start['startedAt'], 'number')
  const r = end['run'] as Record<string, unknown>
  const c = (r['commands'] as Array<Record<string, unknown>>)[0]!
  assert.deepEqual([end['phase'], end['outcome'], end['acceptanceKey'], end['evidenceDir'], end['superseded']], ['end', 'passed', 'T1:T1:' + spec['contentHash'] + ':0', 'acceptance-evidence/T1/' + spec['contentHash'], undefined])
  assert.deepEqual([c['id'], c['command'], c['outcome'], c['exitCode'], c['logFile'], typeof c['durationMs']], ['check', 'node check.js', 'passed', 0, '01-check.log', 'number'])
  assert.equal(r['workspaceUnchanged'], true, '验证前后工作区指纹一致')
  assert.deepEqual(r['changedPaths'], [])
  assert.equal((r['shadow'] as Record<string, unknown>)['files'], 4, '副本含工作区 4 个文件（out.txt / check.js / hang.js / slow.js）——证据 / 副本根在 ud 下不入副本')
  assert.match(String((r['shadow'] as Record<string, unknown>)['snapshotHash']), /^[0-9a-f]{64}$/)
  assert.equal((end['finishedAt'] as number) >= (end['startedAt'] as number), true)
  const task = String(sysOf(e.h, 'subagent/spawn')[0]!['task'])
  assert.match(task, /"ran": true/, '证据包 verify.ran')
  assert.match(task, /verify:<证据包 verify.commands 里 outcome 为 passed 的命令 id>/, 'verify:<id> 锚点口径进判据')
  assert.match(task, /verify_read/)
  const v = sysOf(e.h, 'acceptance/verdict')[0]!
  assert.deepEqual([v['outcome'], v['superseded'], (v['checks'] as Array<Record<string, unknown>>)[0]!['evidenceRefs']], ['pass', undefined, ['file:out.txt', 'verify:check']])
  assert.deepEqual(e.terminal.at(-1), ['T1', 'T1', 'finished'])
  const evDir = join(e.ud, 'acceptance-evidence', 'T1', String(spec['contentHash']))
  await waitUntil(() => existsSync(join(evDir, 'manifest.json')), 'manifest 落盘')
  const log = readFileSync(join(evDir, '01-check.log'), 'utf8')
  assert.match(log, /^# verify-runner · id=check · outcome=passed · exitCode=0 · durationMs=\d+\n# command: node check\.js\n/)
  const manifest = JSON.parse(readFileSync(join(evDir, 'manifest.json'), 'utf8')) as Record<string, unknown>
  assert.deepEqual([manifest['runId'], manifest['outcome'], (manifest['commands'] as unknown[]).length], ['T1', 'passed', 1])
  assert.deepEqual(shadowLeft(e), [], '副本在执行器 finally 里清理')
  assert.equal(e.authzAsks.length, 1, '验证命令逐条过人审门（夹具无命令规则引擎 → ask 档）')
  assert.deepEqual(e.authzPending[0], { requestId: 'S-acc:T1:verify-command:ask:0', tool: 'bash_run', capability: 'fs-write', resource: 'node check.js', reason: ASK_WHY.verifyCommand }, '人审卡标明是验收器的影子副本验证命令')
  assert.equal(e.h.log.events.some((x) => x.kind === 'system' && JSON.stringify(x.payload).includes('# verify-runner')), false, '日志头不进链')
})

test('zb75-8 件 3 · 命令失败 / 超时：宿主确定性事实先于模型意见——验收器判 pass 也驳回（verify-command-failed / verify-command-timeout），挂起交人、不续 actor', async () => {
  for (const [cmd, extra, runOutcome, cmdOutcome, reason] of [
    [NODE_FAIL, '', 'failed', 'failed', 'verify-command-failed'],
    [NODE_HANG, '      timeoutMs: 400\n', 'timed-out', 'timed-out', 'verify-command-timeout'],
  ] as const) {
    const e = makeEnv({ spec: vspec(cmd, extra), child: readThen(passWith('"verify:check"')) })
    e.scripts.set('T1', deliverTurn())
    e.h.sendTurn('做任务')
    await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '驳回挂起 ' + reason, 15_000)
    const end = runsOf(e.h).at(-1)!
    const r = end['run'] as Record<string, unknown>
    assert.equal(end['outcome'], runOutcome)
    const c = (r['commands'] as Array<Record<string, unknown>>)[0]!
    assert.equal(c['outcome'], cmdOutcome)
    if (cmdOutcome === 'failed') assert.equal(c['exitCode'], 3)
    else assert.ok((c['durationMs'] as number) < 5000, '超时命令被树杀，不等满 20s')
    const v = sysOf(e.h, 'acceptance/verdict')[0]!
    assert.deepEqual([v['outcome'], v['verdict'], v['rejectedPassReason']], ['unverifiable', 'pass', reason])
    assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), false)
    assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'scheduled'), false, '驳回不扣重试名额、不续 actor')
    assert.equal(sysOf(e.h, 'turn/continuation')[0]!['code'], 'acceptance-paused')
    assert.deepEqual(shadowLeft(e), [])
  }
})

test('zb75-9 件 3 · 会话只读策略：验证命令一条不跑（不出人审卡）、run 如实 error；执行器未装配：零 run 叙事、批一口径驳回', async () => {
  const ro = makeEnv({ spec: vspec(NODE_OK), child: readThen(passWith('"file:out.txt"')) })
  ro.h.setPolicy('readonly')
  ro.scripts.set('T1', [{ stopReason: 'stop', text: '做完了，out.txt 已生成。' }])
  ro.h.sendTurn('做任务')
  await waitUntil(() => sysOf(ro.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '只读挂起', 15_000)
  const end = runsOf(ro.h).at(-1)!
  assert.deepEqual([end['outcome'], (end['run'] as Record<string, unknown>)['workspaceUnchanged']], ['error', true])
  const c = ((end['run'] as Record<string, unknown>)['commands'] as Array<Record<string, unknown>>)[0]!
  assert.deepEqual([c['outcome'], c['logFile']], ['denied', null])
  assert.match(String((end['run'] as Record<string, unknown>)['note']), /未执行：check/)
  assert.deepEqual([ro.authzAsks.length, ro.authzPending.length], [0, 0], '只读策略不出人审卡')
  assert.equal(sysOf(ro.h, 'acceptance/verdict')[0]!['rejectedPassReason'], 'no-independent-verification')
  const none = makeEnv({ spec: vspec(NODE_OK), child: readThen(passWith('"file:out.txt"')), verifyRunner: false })
  none.scripts.set('T1', deliverTurn())
  none.h.sendTurn('做任务')
  await waitUntil(() => sysOf(none.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '未装配挂起', 15_000)
  assert.deepEqual(runsOf(none.h), [], '执行器未装配 = 零 acceptance/run 叙事')
  assert.equal(sysOf(none.h, 'acceptance/verdict')[0]!['rejectedPassReason'], 'no-independent-verification')
  assert.match(String(sysOf(none.h, 'subagent/spawn')[0]!['task']), /宿主影子副本验证没有产出记录/, '证据包如实说明没有产出')
})

test('zb75-10 件 3 · 人审门：拒绝 → 命令 denied、run error（逐条问）；「会话内放行」→ 同命令本会话免问（两条同文命令只问一次）', async () => {
  const two = '---\nverify:\n  commands:\n    - id: c1\n      run: ' + NODE_OK + '\n    - id: c2\n      run: ' + NODE_OK + '\nacceptance:\n  - id: A1\n    text: "out.txt 已生成"\n---\n做出来'
  const deny = makeEnv({ spec: two, child: readThen(passWith('"file:out.txt"')) })
  deny.authzResponse = 'deny'
  deny.scripts.set('T1', deliverTurn())
  deny.h.sendTurn('做任务')
  await waitUntil(() => runsOf(deny.h).length === 2, '拒绝后收尾', 15_000)
  const end = runsOf(deny.h).at(-1)!
  assert.equal(end['outcome'], 'error', '人审拒绝 = 一条没跑')
  assert.deepEqual(((end['run'] as Record<string, unknown>)['commands'] as Array<Record<string, unknown>>).map((c) => c['outcome']), ['denied', 'denied'])
  assert.deepEqual(deny.authzAsks.map((a) => a.requestId), ['S-acc:T1:verify-command:ask:0', 'S-acc:T1:verify-command:ask:1'], '逐条问')
  const sess = makeEnv({ spec: two, child: readThen(passWith('"verify:c1","verify:c2"')) })
  sess.authzResponse = 'session'
  sess.scripts.set('T1', deliverTurn())
  sess.h.sendTurn('做任务')
  await waitUntil(() => sysOf(sess.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '会话放行验收通过', 15_000)
  assert.deepEqual(sess.authzAsks.map((a) => a.requestId), ['S-acc:T1:verify-command:ask:0'], '「会话内放行」= 该命令本会话免问')
  assert.equal(runsOf(sess.h).at(-1)!['outcome'], 'passed')
})

test('zb75-11 件 3 · 用户停止在途验证：Run 立即 user-stopped 收口；树杀在跑命令、清副本；迟到的 run(end) 标 superseded(stopped-final)、不落 verdict、不驱动动作', async () => {
  const e = makeEnv({ spec: vspec(NODE_HANG), child: readThen(passWith('"verify:check"')) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => runsOf(e.h).length === 1, '验证开始')
  await sleep(150)
  assert.equal(e.h.abortTurn(), 'aborted', '无活动回合时停止命中在途验证')
  const stop = sysOf(e.h, 'turn/continuation').find((p) => p['outcome'] === 'stopped')!
  assert.equal(stop['code'], 'user-stopped')
  await waitUntil(() => runsOf(e.h).length === 2, '验证收尾')
  await sleep(120)
  const end = runsOf(e.h)[1]!
  assert.deepEqual([end['outcome'], end['superseded'], end['supersedeReason']], ['aborted', true, 'stopped-final'])
  assert.equal(((end['run'] as Record<string, unknown>)['commands'] as Array<Record<string, unknown>>)[0]!['outcome'], 'aborted')
  assert.deepEqual(sysOf(e.h, 'acceptance/verdict'), [], '不落 verdict')
  assert.equal(sysOf(e.h, 'turn/continuation').length, 1, '迟到收尾不追加 Run 级叙事')
  assert.equal(sysOf(e.h, 'subagent/spawn').length, 0, '不派验收器')
  assert.deepEqual(shadowLeft(e), [], '中止后副本清理')
  assert.deepEqual(e.terminal.at(-1), ['T1', 'T1', 'stopped'])
})

test('zb75-12 件 3 · 重启恢复：验证在途时会话关闭 → 补 run(end, aborted) + verdict(interrupted) + stopped(acceptance-paused，可重试验收)；不自动重跑；二次重开幂等', async () => {
  const e = makeEnv({ spec: vspec(NODE_HANG), child: readThen(passWith('"verify:check"')) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => runsOf(e.h).length === 1, '验证开始')
  await sleep(150)
  e.h.close() // 进程退出：命令随进程消失、verdict 从未落链
  await waitUntil(() => shadowLeft(e).length === 0, '中止后副本清理', 8000)
  const loaded = loadSessionLog(join(e.sessions, 'S-acc.jsonl'))
  assert.equal(loaded.brokenAt, null)
  const h2 = SessionHandle.resume({ sessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: e.ws, configModel: 'm', modelError: null, deps: RESUMED(e, vspec(NODE_HANG), true) }, loaded.log)
  const runs = runsOf(h2)
  assert.equal(runs.length, 2)
  assert.deepEqual([runs[1]!['phase'], runs[1]!['outcome'], runs[1]!['superseded'], runs[1]!['supersedeReason']], ['end', 'aborted', true, 'closed'])
  assert.equal((runs[1]!['run'] as Record<string, unknown>)['workspaceUnchanged'], false, '验证后指纹未复核——不谎报「未改动」')
  const v = sysOf(h2, 'acceptance/verdict').at(-1)!
  assert.deepEqual([v['outcome'], v['superseded'], v['supersedeReason'], v['acceptanceKey']], ['interrupted', true, 'closed', runs[1]!['acceptanceKey']])
  const stop = sysOf(h2, 'turn/continuation').find((p) => p['outcome'] === 'stopped')!
  assert.equal(stop['code'], 'acceptance-paused')
  assert.match(String(stop['message']), /影子副本验证在途.*重试验收/)
  const n = h2.log.events.length
  h2.close()
  const h3 = SessionHandle.resume({ sessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: e.ws, configModel: 'm', modelError: null, deps: RESUMED(e, vspec(NODE_HANG), true) }, loadSessionLog(join(e.sessions, 'S-acc.jsonl')).log)
  await sleep(80)
  assert.equal(h3.log.events.length, n, '二次重开零落链（幂等）')
  h3.close()
})

test('zb75-13 件 3 · 人类优先：验证在途时用户发新消息 → 新回合照常执行、其验收门 R8 等在途验证；旧 Run 的 run(end) 标 superseded(human-first)、不派验收器、不留终态', async () => {
  const e = makeEnv({ spec: vspec(NODE_SLOW), child: readThen(passWith('"verify:check"')) })
  e.scripts.set('T1', deliverTurn())
  e.scripts.set('T2', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => runsOf(e.h).length === 1, '验证开始')
  e.h.sendTurn('顺便把 README 也补上')
  await waitUntil(() => e.h.log.events.some((x) => x.kind === 'turnEnd' && x.turnId === 'T2'), '新消息照常执行', 15_000)
  await waitUntil(() => sysOf(e.h, 'turn/boundary-hold').some((p) => p['code'] === 'acceptance-in-flight'), '新 Run 的验收门 R8 等人', 15_000)
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished' && p['runId'] === 'T2'), '新 Run 验证通过收口', 20_000)
  await sleep(80)
  const byRun = (id: string): Payload[] => runsOf(e.h).filter((p) => p['runId'] === id)
  assert.deepEqual([byRun('T1').length, byRun('T1')[1]!['superseded'], byRun('T1')[1]!['supersedeReason']], [2, true, 'human-first'])
  assert.equal(sysOf(e.h, 'acceptance/verdict').some((p) => p['runId'] === 'T1'), false, '旧 Run 不派验收器、不落 verdict')
  assert.equal(sysOf(e.h, 'turn/continuation').some((p) => p['runId'] === 'T1'), false, '旧 Run 不留终态（用户已接管）')
  assert.deepEqual(sysOf(e.h, 'acceptance/verdict').map((p) => [p['runId'], p['outcome'], p['superseded'] ?? false]), [['T2', 'pass', false]])
})

test('zb75-14 件 3 · 重试验收：挂起后用户先发过消息再点【重试验收】→ 新 key 重跑影子副本验证并通过（挂起前的人类消息不算接管）', async () => {
  // 重试验收沿链上冻结契约（不重读来源）——故首跑用慢命令制造「验证在途」、重试时同一命令会跑完
  const e = makeEnv({ spec: vspec(NODE_SLOW), child: readThen(passWith('"verify:check"')) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => runsOf(e.h).length === 1, '验证开始')
  await sleep(100)
  e.h.close()
  await waitUntil(() => shadowLeft(e).length === 0, '中止后副本清理', 8000)
  const h2 = SessionHandle.resume({ sessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: e.ws, configModel: 'm', modelError: null, deps: RESUMED(e, vspec(NODE_SLOW), true) }, loadSessionLog(join(e.sessions, 'S-acc.jsonl')).log)
  const counts: Record<string, number> = {}
  h2.attachSubagents(new SubagentManager({
    parentSessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: e.ws, sessionsDir: e.sessions, userDataDir: e.ud,
    authzTimeoutMs: 100, parentLog: h2.log, parentPolicy: () => h2.policy, parentCurrentTurnId: () => h2.currentTurnId(), parentModel: () => 'm', fileSecurity: null,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {}, waitAuthzDecision: async () => ({ response: 'deny' }),
    makeChildModelFn: (o) => async () => { const k = o.sessionId ?? '?'; counts[k] = (counts[k] ?? 0) + 1; const s = await readThen(passWith('"verify:check"'))(o, counts[k]!); if (s.text) o.log.append('model', 'assistant', 'T1', s.text); return s },
    registerChildSession: () => {},
  }))
  let n = 0
  h2.attachModelFn(async () => {
    n++
    const step: HostModelStep = n % 2 === 1
      ? { stopReason: 'toolUse', toolCalls: [{ id: 'td' + n, tool: 'todo_write', args: { todos: [{ content: '交付物：out.txt', status: 'done' }] } }] }
      : { stopReason: 'stop', text: '做完了，out.txt 已生成。' }
    if (step.text) h2.log.append('model', 'assistant', h2.currentTurnId(), step.text)
    return step
  })
  // 挂起期间用户发了一条消息（自成 Run、走完验收）——这是人类消息，但不是对旧 Run 的接管
  h2.sendTurn('先看看进度')
  await waitUntil(() => sysOf(h2, 'turn/continuation').some((p) => p['outcome'] === 'finished' && p['runId'] === 'T2'), '新消息收口', 20_000)
  const key = h2.acceptanceRetry('T1')
  assert.equal(key.acceptanceKey.startsWith('T1:T1:'), true)
  await waitUntil(() => sysOf(h2, 'turn/continuation').some((p) => p['outcome'] === 'finished' && p['runId'] === 'T1'), '重试验证通过', 20_000)
  await sleep(80)
  const t1 = runsOf(h2).filter((p) => p['runId'] === 'T1')
  assert.equal(t1.filter((p) => p['phase'] === 'start').length, 2, '重试 = 新 key 再跑一次验证')
  assert.deepEqual([t1.at(-1)!['outcome'], t1.at(-1)!['superseded'], t1.at(-1)!['acceptanceKey']], ['passed', undefined, key.acceptanceKey], '挂起前的人类消息不算接管——验证结果照常生效')
  assert.deepEqual(sysOf(h2, 'acceptance/verdict').filter((p) => p['runId'] === 'T1').map((p) => [p['outcome'], p['attempt']]), [['interrupted', 0], ['pass', 1]], 'interrupted 占 attempt 0，重试 = attempt 1（新 key）')
  h2.close()
})

test('zb75-15 件 3 · verify_read 受管读面：验收器按 logFile 分页读日志全文（已脱敏）；没有影子副本验证证据 / 路径轴 / 不存在的日志名 → 调用即报错', async () => {
  const seen: string[] = []
  const mkChild = (final: string): Env['child'] => (o, n) => (n === 1
    ? { stopReason: 'toolUse', toolCalls: [{ id: 'v1', tool: 'verify_read', args: { file: '01-check.log' } }, { id: 'v2', tool: 'verify_read', args: { file: '../manifest.json' } }, { id: 'v3', tool: 'verify_read', args: { file: '09-nope.log' } }] }
    : { stopReason: 'stop', text: final })
  const attachSeen = (h: SessionHandle, e: Env, child: Env['child'], count: () => number): void => {
    h.attachSubagents(new SubagentManager({
      parentSessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: e.ws, sessionsDir: e.sessions, userDataDir: e.ud,
      authzTimeoutMs: 100, parentLog: h.log, parentPolicy: () => h.policy, parentCurrentTurnId: () => h.currentTurnId(), parentModel: () => 'm', fileSecurity: null,
      emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {}, waitAuthzDecision: async () => ({ response: 'deny' }),
      makeChildModelFn: (o) => async () => {
        const s = await child(o, count() + 1)
        if (s.text) o.log.append('model', 'assistant', 'T1', s.text)
        for (const x of o.log.events) if (x.kind === 'toolResult') seen.push(JSON.stringify(x.payload))
        return s
      },
      registerChildSession: () => {},
    }))
  }
  const e = makeEnv({ spec: vspec(NODE_SLOW) })
  let calls = 0
  attachSeen(e.h, e, mkChild(passWith('"verify:check"')), () => calls++)
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), '验收通过', 20_000)
  await sleep(80)
  const ok = seen.find((s) => s.includes('nextOffset'))!
  assert.ok(ok, 'verify_read 有成功返回：' + seen.join('\n'))
  assert.match(ok, /slow start/)
  assert.match(ok, /# verify-runner · id=check/)
  assert.ok(seen.some((s) => s.includes('CAR-E-VERIFY-READ') && s.includes('非法的证据文件名')), '路径轴被拒')
  assert.ok(seen.some((s) => s.includes('CAR-E-VERIFY-READ') && s.includes('不存在')), '不存在的日志名报错')
  seen.length = 0
  const none = makeEnv({ spec: SPEC })
  let calls2 = 0
  attachSeen(none.h, none, mkChild(PASS), () => calls2++)
  none.scripts.set('T1', deliverTurn())
  none.h.sendTurn('做任务')
  await waitUntil(() => sysOf(none.h, 'acceptance/verdict').length === 1, '无验证证据的验收照常出结论', 15_000)
  assert.ok(seen.some((s) => s.includes('CAR-E-VERIFY-READ') && s.includes('没有影子副本验证证据')), '没有验证证据时调用即报错（不静默返回空）')
})

test('zb75-16 件 3 · 副本创建失败（copy-failed，零执行）/ 计划护栏违规（一条不跑，如实 error）→ 验收器照常派生、pass 无独立证据驳回', async () => {
  const cf = makeEnv({ spec: vspec(NODE_OK), child: readThen(passWith('"file:out.txt"')) })
  writeFileSync(join(cf.ud, 'acceptance-shadow'), 'not a dir', 'utf8') // 副本根被文件占位 → mkdir 失败
  cf.scripts.set('T1', deliverTurn())
  cf.h.sendTurn('做任务')
  await waitUntil(() => sysOf(cf.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '副本失败挂起', 15_000)
  const end = runsOf(cf.h).at(-1)!
  assert.deepEqual([end['outcome'], (end['run'] as Record<string, unknown>)['commands'], cf.authzAsks.length], ['copy-failed', [], 0], '副本失败 = 零命令执行、零授权询问')
  assert.equal(typeof (end['run'] as Record<string, unknown>)['note'], 'string')
  assert.equal(sysOf(cf.h, 'acceptance/verdict')[0]!['rejectedPassReason'], 'no-independent-verification')
  const many = '---\nverify:\n  commands:\n' + Array.from({ length: 9 }, (_, i) => '    - id: c' + i + '\n      run: ' + NODE_OK).join('\n') + '\nacceptance:\n  - id: A1\n    text: "out.txt 已生成"\n---\n做出来'
  const pl = makeEnv({ spec: many, child: readThen(passWith('"file:out.txt"')) })
  pl.scripts.set('T1', deliverTurn())
  pl.h.sendTurn('做任务')
  await waitUntil(() => sysOf(pl.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '护栏挂起', 15_000)
  const end2 = runsOf(pl.h).at(-1)!
  assert.deepEqual([end2['outcome'], pl.authzAsks.length], ['error', 0])
  assert.match(String((end2['run'] as Record<string, unknown>)['note']), /CAR-E-VERIFY-PLAN/)
  assert.equal(existsSync(join(pl.ud, 'acceptance-shadow')), false, '计划违规 = 连副本都不建')
})

test('zb75-17 件 3 · 验证期间工作区有改动 → workspaceUnchanged=false + changedPaths 点名；验收器 pass 驳回（workspace-changed-during-verify）', async () => {
  const e = makeEnv({ spec: vspec(NODE_SLOW), child: readThen(passWith('"verify:check"')) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => runsOf(e.h).length === 1, '验证开始')
  await sleep(300)
  writeFileSync(join(e.ws, 'new.txt'), '验证期间新写的文件', 'utf8')
  await waitUntil(() => sysOf(e.h, 'turn/continuation').some((p) => p['outcome'] === 'stopped'), '改动驳回', 15_000)
  const end = runsOf(e.h).at(-1)!
  const r = end['run'] as Record<string, unknown>
  assert.equal(r['workspaceUnchanged'], false)
  assert.deepEqual(r['changedPaths'], ['new.txt'])
  assert.deepEqual([end['outcome'], sysOf(e.h, 'acceptance/verdict')[0]!['rejectedPassReason']], ['passed', 'workspace-changed-during-verify'])
})

test('zb75-18 件 3 · 命令安全规则（与模型 bash_run 同口径）：deny 档命中 → 问都不问、一条不跑（审计落父链）；allow 档 → 不问直接跑；ask 档 → 卡面逐条列规则，「会话内放行」后同规则的另一条命令免问', async () => {
  const two = '---\nverify:\n  commands:\n    - id: c1\n      run: ' + NODE_OK + '\n    - id: c2\n      run: node check.js extra\nacceptance:\n  - id: A1\n    text: "out.txt 已生成"\n---\n做出来'
  const rule = (tier: 'allow' | 'ask' | 'deny'): CommandRule => ({ id: tier + '-node-check', pattern: 'node check', kind: 'prefix', tier, note: '脚本门' })
  /** 授权留痕（内核 AuthzService 落链：kind=turnEnd、turnId=authz:<authorizationId>） */
  const traces = (e: Env): Array<[string, string]> => e.h.log.events
    .filter((x) => x.turnId.startsWith('authz:S-acc:T1:verify-command:'))
    .map((x) => [x.turnId.slice('authz:S-acc:T1:verify-command:'.length), String((x.payload as Record<string, unknown>)['decision']) + ' ' + JSON.stringify(x.payload) + ' ' + JSON.stringify(x.meta)])
  const deny = makeEnv({ spec: two, child: readThen(passWith('"file:out.txt"')), commandRules: [rule('deny')] })
  deny.scripts.set('T1', deliverTurn())
  deny.h.sendTurn('做任务')
  await waitUntil(() => runsOf(deny.h).length === 2, 'deny 收尾', 15_000)
  const de = runsOf(deny.h).at(-1)!
  assert.deepEqual([de['outcome'], ((de['run'] as Record<string, unknown>)['commands'] as Array<Record<string, unknown>>).map((c) => c['outcome'])], ['error', ['denied', 'denied']], 'deny 档：一条不跑')
  assert.deepEqual([deny.authzAsks.length, deny.authzPending.length], [0, 0], 'deny 档不出人审卡')
  assert.deepEqual(traces(deny).map(([tag, d]) => [tag, d.split(' ')[0]]), [['rule:deny-node-check:0', 'DENIED'], ['rule:deny-node-check:1', 'DENIED']], 'deny 落审计（规则 id 在 authorizationId 里）')
  assert.ok(traces(deny).every(([, d]) => d.includes('command-rule:deny-node-check deny（verify-runner 影子副本验证）')), '审计原因（meta.reason）点名规则与影子副本验证：' + JSON.stringify(traces(deny)))
  const allow = makeEnv({ spec: two, child: readThen(passWith('"verify:c1","verify:c2"')), commandRules: [rule('allow')] })
  allow.scripts.set('T1', deliverTurn())
  allow.h.sendTurn('做任务')
  await waitUntil(() => sysOf(allow.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), 'allow 验收通过', 15_000)
  assert.deepEqual([allow.authzAsks.length, traces(allow).map(([tag, d]) => [tag, d.split(' ')[0]])], [0, [['rule:allow-node-check:0', 'APPROVED'], ['rule:allow-node-check:1', 'APPROVED']]], 'allow 档：不出卡直接跑、落审计')
  const ask = makeEnv({ spec: two, child: readThen(passWith('"verify:c1","verify:c2"')), commandRules: [rule('ask')] })
  ask.authzResponse = 'session'
  ask.scripts.set('T1', deliverTurn())
  ask.h.sendTurn('做任务')
  await waitUntil(() => sysOf(ask.h, 'turn/continuation').some((p) => p['outcome'] === 'finished'), 'ask 验收通过', 15_000)
  assert.deepEqual(ask.authzAsks.map((a) => a.requestId), ['S-acc:T1:verify-command:ask:0'], 'ask 档：首条出卡；「会话内放行」后同规则的另一条命令（文本不同）不再问')
  assert.deepEqual(ask.authzPending[0]!.commandRules, [{ id: 'ask-node-check', note: '脚本门' }], '卡面逐条列出命中的 ask 规则（首问无 granted）')
  assert.deepEqual(traces(ask).map(([tag, d]) => [tag, d.split(' ')[0], d.includes('"decidedBy":"user"')]), [['ask:0', 'APPROVED', true], ['policy:1', 'APPROVED', false]], '首条 = 人审批准留痕（decidedBy=user）；第二条 = 会话策略放行留痕（decidedBy=policy）')
  assert.equal(runsOf(ask.h).at(-1)!['outcome'], 'passed')
})

test('zb75-19 件 3 · 重启恢复不翻旧账：验证 start 落链、end 未落链但 Run 已被用户停止 → 重开零落链（不补 interrupted、不再止损）', async () => {
  const e = makeEnv({ spec: vspec(NODE_HANG), child: readThen(passWith('"verify:check"')) })
  e.scripts.set('T1', deliverTurn())
  e.h.sendTurn('做任务')
  await waitUntil(() => runsOf(e.h).length === 1, '验证开始')
  await sleep(150)
  assert.equal(e.h.abortTurn(), 'aborted')
  await waitUntil(() => runsOf(e.h).length === 2, '验证收尾')
  await sleep(120)
  e.h.close()
  // 模拟「停止已落链、执行器的 end 叙事还没落盘进程就退出」：会话链是哈希链，摘中间行会断链——截掉链尾的 run(end)（截尾不破链）
  const lines = readFileSync(join(e.sessions, 'S-acc.jsonl'), 'utf8').split('\n').filter((l) => l.trim())
  const last = JSON.parse(lines.at(-1)!) as { kind: string; payload: { type?: string; phase?: string } }
  assert.deepEqual([last.kind, last.payload.type, last.payload.phase], ['system', 'acceptance/run', 'end'], '夹具前提：链尾就是 run(end)')
  const truncated = join(e.dir, 'truncated.jsonl')
  writeFileSync(truncated, lines.slice(0, -1).join('\n') + '\n', 'utf8')
  const loaded = loadSessionLog(truncated)
  assert.equal(loaded.brokenAt, null, '截尾不破链')
  const h2 = SessionHandle.resume({ sessionId: 'S-acc', workspaceId: 'ws', workspaceRoot: e.ws, configModel: 'm', modelError: null, deps: RESUMED(e, vspec(NODE_HANG), true) }, loaded.log)
  await sleep(80)
  assert.equal(h2.log.events.length, loaded.log.events.length, 'Run 已终态（user-stopped）——不补 run(end) / verdict(interrupted)，零落链')
  assert.equal(sysOf(h2, 'turn/continuation').filter((p) => p['outcome'] === 'stopped').length, 1, '不追第二条止损叙事')
  h2.close()
})
