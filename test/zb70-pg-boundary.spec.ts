/**
 * zb70：PG-1 / PG-2 前置小修——《桌面端独立验收器与续轮边界守卫-详细设计-2026-12-28》§4.5
 * （2026-12-31 用户令「先做 PG-1/PG-2 那两个小修」；与验收器开关解耦，非验收 Run 同样生效）。
 *
 * 两个现态缺口（设计稿 §2.4 直读源码坐实，本文件以集成测试复现 + 修复后断言）：
 *  - PG-1：普通续轮分支漏查 `!queuePaused`（CR-3 收尾轮有查）——用户在收口间隙点【停止】而本回合仍以
 *    completed 收口时，自动续轮被排进暂停队列悬挂，未来某次【继续队列】才引爆一条过期续轮。
 *    修复 = 改判止损（复用 user-stopped 原因码与说明，不新增 StopCode、不出收尾轮）。
 *  - PG-2：C7 完成引导原只在 afterTurnClosed（裁决之后）flush——FIFO 下续轮 user 事件排在完成通知前面
 *    （模型先续跑后读结果），且 pendingBefore 数不到引导（CR-3 收尾轮插在它前面）。
 *    修复 = 裁决之前先 flush（close 事实先取定），引导 seq < 续轮 seq、pendingBefore 如实计数。
 *
 * 零漂移纪律：无暂停位、无唤醒缓冲时，链形态与 0.38.0 逐字节一致（zb70-2 / zb70-5 / zb70-6 对照组）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as run from '../src/host-core/continuation-run.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { SessionEventDTO, SessionEventPush, SessionRuntimeState, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle as HandleT } from '../src/host-core/session-handle.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
async function waitUntil(fn: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(10)
  }
}

const S = (patch: Record<string, unknown> = {}, budget: Record<string, unknown> = {}): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), ...patch, budget: { ...run.factoryContinuationSettings().budget, ...budget } })

// ────────────── 句柄级夹具 ──────────────

interface Env { h: SessionHandle; calls: string[]; flushes: number; snapshots: SessionRuntimeState[] }

function makeEnv(opts: { model: (e: Env) => HostModelFn; settings?: run.ContinuationSettings; flush?: (e: Env) => void }): Env {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb70-'))
  const env = { calls: [], flushes: 0, snapshots: [] } as Env
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: null,
    continuationSettings: () => opts.settings ?? run.factoryContinuationSettings(),
    onRuntimeChange: () => { env.snapshots.push(env.h.runtimeState(env.snapshots.length)) },
    ...(opts.flush ? { flushWakesBeforeDecision: () => { env.flushes++; opts.flush!(env) } } : {}),
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-pg', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  env.h.attachModelFn(opts.model(env))
  return env
}

const track = (e: Env): string => {
  const t = e.h.currentTurnId()
  if (e.calls.at(-1) !== t) e.calls.push(t)
  return t
}
const say = (e: Env, text: string): HostModelStep => {
  const t = track(e)
  e.h.log.append('model', 'assistant', t, text)
  return { stopReason: 'stop', text }
}
const todoStep = (t: string, n: number): HostModelStep => ({
  stopReason: 'toolUse',
  toolCalls: [{ id: `c-${t}-${n}`, tool: 'todo_write', args: { todos: [{ content: '实际执行', status: 'in_progress' }, { content: '终验', status: 'pending' }] } }],
})
/** 每步一次 todo_write——真走满内核步数上限（收口 = error/max-steps → 可续成因 max-steps） */
const steps = new Map<string, number>()
function loopTodo(e: Env): HostModelStep {
  const t = track(e)
  const n = steps.get(t) ?? 0
  steps.set(t, n + 1)
  return todoStep(t, n)
}

interface ContPayload { outcome: string; code?: string | null; cause?: string; reason?: string | null; sourceTurnId?: string; continuationTurnId?: string | null; round?: number }
const contsOf = (e: Env): ContPayload[] => e.h.log.events
  .filter((x) => x.kind === 'system' && (x.payload as { type?: string } | null)?.type === 'turn/continuation')
  .map((x) => x.payload as ContPayload)
const usersOf = (e: Env): SessionEventDTO[] => e.h.log.events.filter((x) => x.kind === 'user') as unknown as SessionEventDTO[]
const ended = (e: Env, t: string): boolean => e.h.log.events.some((x) => x.kind === 'turnEnd' && x.turnId === t)
async function settle(e: Env, lastTurnId: string, what: string): Promise<void> {
  await waitUntil(() => !e.h.busy && ended(e, lastTurnId), what)
  await sleep(40)
}
/** 链形态指纹（零漂移对拍：kind / turnId / 来源标记 / 叙事类型与结局） */
const shapeOf = (e: Env): string[] => e.h.log.events.map((x) => {
  const p = x.payload as { type?: string; outcome?: string } | null
  return [x.kind, x.turnId, String(x.meta?.['source'] ?? ''), String(p?.type ?? ''), String(p?.outcome ?? '')].join('|')
})

const NOTICE = '[后台任务完成通知] 后台任务已完成：BK-1（exit 0 · 输出 5B）。如需结果请用 bash_output（参数 taskId）读取其尾部输出，再按任务语义继续。'

/** T1 首步列待办、次步停在闸门上（制造「收口间隙点停止」窗口）；其后回合纯文本收口 */
function gatedEnv(settings: run.ContinuationSettings, flush?: (e: Env) => void) {
  let entered!: () => void
  let release!: () => void
  const atGate = new Promise<void>((r) => { entered = r })
  const gate = new Promise<void>((r) => { release = r })
  let n = 0
  const env = makeEnv({
    settings,
    ...(flush ? { flush } : {}),
    model: (e) => async () => {
      const t = track(e)
      if (t !== 'T1') return say(e, '收到')
      if (++n === 1) return todoStep(t, 1)
      entered()
      await gate
      return say(e, '做完了') // 停止旗标已置，但模型自然完成 → 内核以 completed 收口（PG-1 现场）
    },
  })
  return { env, atGate, release: () => release() }
}

// ────────────── PG-1 ──────────────

test('zb70-1 PG-1：收口间隙点【停止】而回合仍 completed 收口 → 不排自动续轮，改判 stopped(user-stopped)；【继续队列】不引爆过期续轮', async () => {
  steps.clear()
  const { env, atGate, release } = gatedEnv(S({ wrapup: false }))
  try {
    env.h.sendTurn('完成任务')
    await atGate
    assert.equal(env.h.abortTurn(), 'aborted')
    // 暂停位此刻已置，但快照的 queuePaused 按「有排队回合」显示（队列空 = 不上屏，见 runtimeState）——
    // 故这里不断言快照，只断言行为：不排续轮 + 改判止损 + 【继续队列】无可续之物
    release()
    await settle(env, 'T1', 'T1 收口')
    assert.deepEqual(env.calls, ['T1'], '不自动起续轮烧 token')
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => [x.outcome, x.code, x.cause]), [['stopped', 'user-stopped', 'completed']], 'PG-1：续轮改判止损，成因记收口事实')
    assert.equal(usersOf(env).some((u) => u.meta?.['source'] === 'continuation'), false, '链上没有续轮 user 事件（修复前此处为 scheduled + T2）')
    assert.equal(usersOf(env).some((u) => u.meta?.['source'] === 'wrapup'), false, '用户的决定不出收尾轮')
    assert.deepEqual(env.h.resumeQueue(), { resumed: 0 }, '暂停队列里没有自动续轮可续')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1'], '【继续队列】之后也没有过期续轮跑出')
    assert.equal(env.h.runtimeState(0).queuePaused, false, '空队列上的暂停位已沉降')
  } finally { env.h.close() }
})

test('zb70-2 PG-1 兼容线：未点停止 → 续轮照常 scheduled 并执行（零漂移）', async () => {
  steps.clear()
  let entered!: () => void
  let release!: () => void
  const atGate = new Promise<void>((r) => { entered = r })
  const gate = new Promise<void>((r) => { release = r })
  let n = 0
  const env = makeEnv({
    settings: S({ wrapup: false }),
    model: (e) => async () => {
      const t = track(e)
      if (t !== 'T1') return say(e, '收到')
      if (++n === 1) return todoStep(t, 1)
      entered()
      await gate
      return say(e, '做完了')
    },
  })
  try {
    env.h.sendTurn('完成任务')
    await atGate
    release()
    await settle(env, 'T2', '续轮收口')
    assert.deepEqual(env.calls, ['T1', 'T2'])
    assert.deepEqual(contsOf(env)[0]!.outcome, 'scheduled', '未暂停 = 原续轮形态不变')
    assert.equal(usersOf(env).find((u) => u.turnId === 'T2')!.meta?.['source'], 'continuation')
  } finally { env.h.close() }
})

// ────────────── PG-2 ──────────────

test('zb70-3 PG-2：后台完成引导先于续轮落链（seq 严格更小）且先被消费——模型先读结果再续跑', async () => {
  steps.clear()
  let flushed = false
  const env = makeEnv({
    settings: S({ wrapup: false }, { checkpointEverySteps: 3, maxRounds: 2 }),
    flush: (e) => { if (!flushed) { flushed = true; e.h.steer(NOTICE) } },
    model: (e) => async () => (e.h.currentTurnId() === 'T1' || e.h.currentTurnId() === 'T3' ? loopTodo(e) : say(e, '读到结果了')),
  })
  try {
    env.h.sendTurn('完成任务')
    await settle(env, 'T3', '续轮收口')
    const users = usersOf(env)
    const notice = users.find((u) => String(u.payload).startsWith('[后台任务完成通知]'))!
    const cont = users.find((u) => u.meta?.['source'] === 'continuation')!
    assert.ok(notice && cont, '引导与续轮都在链上')
    assert.ok(notice.seq < cont.seq, `引导 seq(${notice.seq}) 必须严格小于续轮 seq(${cont.seq})——修复前相反`)
    assert.deepEqual([notice.turnId, cont.turnId], ['T2', 'T3'], 'FIFO：引导是队头，续轮排其后')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'], '引导回合先执行（模型先 bash_output 读结果），续轮后执行')
    assert.equal(env.flushes >= 1, true, '裁决前的 flush 钩子确被调用')
    const sched = contsOf(env).find((x) => x.outcome === 'scheduled')!
    assert.deepEqual([sched.sourceTurnId, sched.continuationTurnId], ['T1', 'T3'], '续轮叙事仍挂在源回合名下')
  } finally { env.h.close() }
})

test('zb70-4 PG-2 零漂移：无唤醒缓冲（flush 为 no-op）与未装配钩子，链形态逐条一致', async () => {
  const drive = async (flush?: (e: Env) => void): Promise<{ shape: string[]; conts: string[] }> => {
    steps.clear()
    const env = makeEnv({
      settings: S({ wrapup: false }, { checkpointEverySteps: 3, maxRounds: 2 }),
      ...(flush ? { flush } : {}),
      model: (e) => async () => loopTodo(e),
    })
    try {
      env.h.sendTurn('完成任务')
      await settle(env, 'T2', '预算止损')
      return { shape: shapeOf(env), conts: contsOf(env).map((x) => x.outcome) }
    } finally { env.h.close() }
  }
  const baseline = await drive()
  const withNoop = await drive(() => {})
  assert.deepEqual(withNoop.shape, baseline.shape, '钩子在场但无缓冲 = 与 0.38.0 基线逐条一致')
  assert.deepEqual(baseline.conts, ['scheduled', 'stopped'], '基线续轮形态：预约 → 预算止损')
  assert.deepEqual(withNoop.conts, baseline.conts)
})

test('zb70-5 PG-2 × CR-3：引导在队 → 不追加收尾轮（pendingBefore 如实计数）；无引导时收尾轮照常', async () => {
  let flushed = false
  const drive = async (flush?: (e: Env) => void) => {
    steps.clear()
    flushed = false
    const env = makeEnv({
      settings: S({ wrapup: true }, { checkpointEverySteps: 3, maxRounds: 1 }),
      ...(flush ? { flush } : {}),
      model: (e) => async () => (e.h.currentTurnId() === 'T1' ? loopTodo(e) : say(e, '交代')),
    })
    try {
      env.h.sendTurn('完成任务')
      await waitUntil(() => !env.h.busy && contsOf(env).some((x) => x.outcome === 'stopped'), '止损')
      await sleep(60)
      return { env, conts: contsOf(env), users: usersOf(env) }
    } finally { env.h.close() }
  }
  const withNotice = await drive((e) => { if (!flushed) { flushed = true; e.h.steer(NOTICE) } })
  assert.deepEqual(withNotice.conts.map((x) => x.outcome), ['stopped'], '队列里有引导 = 不补一个插在它前面的收尾轮')
  assert.equal(withNotice.users.some((u) => u.meta?.['source'] === 'wrapup'), false)
  assert.deepEqual(withNotice.env.calls, ['T1', 'T2'], '引导先跑')
  const control = await drive()
  assert.deepEqual(control.conts.map((x) => x.outcome), ['wrapup', 'stopped'], '对照组：无引导时收尾轮形态不变')
  assert.equal(control.users.some((u) => u.meta?.['source'] === 'wrapup'), true)
})

test('zb70-6 PG-2 收口不被回调异常破坏：flush 抛错仍照常裁决与续轮', async () => {
  steps.clear()
  const env = makeEnv({
    settings: S({ wrapup: false }, { checkpointEverySteps: 3, maxRounds: 2 }),
    flush: () => { throw new Error('模拟 flush 故障') },
    model: (e) => async () => loopTodo(e),
  })
  try {
    env.h.sendTurn('完成任务')
    await settle(env, 'T2', '续轮后止损')
    assert.deepEqual(env.calls, ['T1', 'T2'])
    assert.deepEqual(contsOf(env).map((x) => x.outcome), ['scheduled', 'stopped'])
    assert.equal(env.h.busy, false)
  } finally { env.h.close() }
})

test('zb70-7 PG-1 × PG-2 合流：停止 + 有缓冲引导 → 引导留链待【继续队列】，无自动续轮；显式继续只跑引导', async () => {
  steps.clear()
  let flushed = false
  const { env, atGate, release } = gatedEnv(S({ wrapup: false }), (e) => { if (!flushed) { flushed = true; e.h.steer(NOTICE) } })
  try {
    env.h.sendTurn('完成任务')
    await atGate
    env.h.abortTurn()
    release()
    await settle(env, 'T1', 'T1 收口')
    assert.deepEqual(env.calls, ['T1'], '停止即停止：引导与续轮都不自跑')
    assert.deepEqual(contsOf(env).map((x) => [x.outcome, x.code]), [['stopped', 'user-stopped']])
    const last = env.snapshots.at(-1)!
    assert.deepEqual(last.queue.map((q) => q.turnId), ['T2'], '引导留链（不静默吞）')
    assert.equal(last.queuePaused, true, '以暂停态上屏——有【继续队列】入口')
    assert.deepEqual(env.h.resumeQueue(), { resumed: 1 })
    await waitUntil(() => ended(env, 'T2'), '显式后续跑引导')
    await sleep(60)
    assert.deepEqual(env.calls, ['T1', 'T2'], '只跑引导，没有过期续轮')
  } finally { env.h.close() }
})

// ────────────── 接线静态门（防未来重排） ──────────────

test('zb70-8 接线静态门：close 事实先取 → flush → pendingBefore → 裁决；service 注入 flushBashWakeup；user-stopped 说明单一事实源', () => {
  const handle = read('../src/host-core/session-handle.ts')
  const iClose = handle.indexOf('const close = closeFactOf(')
  const iFlush = handle.indexOf('this.deps.flushWakesBeforeDecision?.()')
  const iPending = handle.indexOf('const pendingBefore = pendingSteerTurns(this.log).length')
  const iDecide = handle.indexOf('? checkpointDecide(')
  assert.ok(iClose > 0 && iFlush > iClose && iPending > iFlush && iDecide > iPending, '顺序：close → flush → pendingBefore → checkpointDecide（flush 会 append 引导，链尾不再是 turnEnd）')
  assert.match(handle, /if \(verdict\?\.kind === 'continue'\) \{[\s\S]{0,900}?if \(this\.queuePaused\) \{[\s\S]{0,600}?code: 'user-stopped'/, 'PG-1：续轮分支带暂停位守卫并改判 user-stopped')
  assert.match(handle, /if \(verdict\.wrapup && pendingBefore === 0 && !this\.queuePaused\)/, 'CR-3 收尾轮既有守卫不动')
  const service = read('../src/host-core/service.ts')
  assert.match(service, /flushWakesBeforeDecision: \(\) => \{\n        const h = handles\.get\(key\(workspaceId, sessionId\)\)\n        if \(h\) flushBashWakeup\(h\)\n      \},/, 'service 接线 = 同一 flushBashWakeup（不另写一份）')
  assert.equal((service.match(/flushBashWakeup\(/g) ?? []).length, 4, 'flush 调用点：queueBashWakeup 即时 / onTurnClosed 兜底 / PG-2 裁决前 / 定义处各一')
  const cr = read('../src/host-core/continuation-run.ts')
  assert.match(cr, /case 'user-stopped': return USER_STOPPED_MESSAGE/, '止损说明单一事实源（裁决面与宿主 PG-1 共用）')
})

// ────────────── 宿主 E2E：真 bash 后台任务 + 真 service 接线 ──────────────

interface SvcEnv { svc: HostService; ws: WorkspaceInfo; sess: { sessionId: string }; root: string; pushes: PushMessage[] }

function makeSvcEnv(script: (h: HandleT) => () => Promise<HostModelStep>): SvcEnv {
  const userData = mkdtempSync(join(tmpdir(), 'car-zb70-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb70-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: script })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  return { svc, ws: null!, sess: null!, root, pushes }
}
const svcEvents = (env: SvcEnv): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)

async function approveBash(env: SvcEnv): Promise<void> {
  const done = new Set<string>()
  const deadline = Date.now() + 8000
  for (;;) {
    const ids = env.pushes.filter((m) => m.topic === 'push:authz-pending').map((m) => String((m.payload as Record<string, unknown>)['requestId'])).filter((id) => !done.has(id))
    for (const requestId of ids) {
      done.add(requestId)
      await env.svc.dispatch('authz:respond', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, requestId, decision: 'once' })
    }
    if (done.size >= 1) return
    if (Date.now() > deadline) throw new Error('bash_run 授权卡未出现')
    await sleep(15)
  }
}

test('zb70-9 PG-2 宿主 E2E：busy 期完成的后台任务，其引导 seq 先于续轮（真 service 接线 + 真 bash 子进程）', async () => {
  let step = 0
  const env = makeSvcEnv((h) => async () => {
    step++
    const t = h.currentTurnId()
    if (step === 1) {
      return { stopReason: 'toolUse', toolCalls: [{ id: 'cb-1', tool: 'bash_run', args: { command: 'node -e "setTimeout(()=>process.exit(0),30)"' } }] }
    }
    if (step === 2) {
      // 等后台任务在 busy 期退出（唤醒入缓冲、即时 flush 被 busy 挡住）——PG-2 的确定性现场
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (h.log.events.some((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === 'bash/exit')) break
        await sleep(20)
      }
      return todoStep(t, 1)
    }
    if (step === 3) return todoStep(t, 2) // 第 3 步撞 checkpointEverySteps=3 → error/max-steps → 续轮
    return { stopReason: 'stop', text: 'done' }
  })
  try {
    env.ws = (await env.svc.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
    env.sess = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as { sessionId: string }
    await env.svc.dispatch('bashWakeup:set', { autoWakeup: true })
    await env.svc.dispatch('continuationSettings:set', { patch: { wrapup: false, budget: { checkpointEverySteps: 3, maxRounds: 2 } } })
    await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '跑任务' })
    await approveBash(env)
    await waitUntil(() => svcEvents(env).some((e) => e.kind === 'user' && e.meta?.['source'] === 'continuation'), '续轮落链', 15_000)
    await sleep(120)
    const users = svcEvents(env).filter((e) => e.kind === 'user')
    const notice = users.find((u) => String(u.payload).startsWith('[后台任务完成通知]'))!
    const cont = users.find((u) => u.meta?.['source'] === 'continuation')!
    assert.ok(notice, '自动唤醒档：完成引导落链')
    assert.ok(notice.seq < cont.seq, `引导 seq(${notice.seq}) < 续轮 seq(${cont.seq})`)
    assert.deepEqual([notice.turnId, cont.turnId], ['T2', 'T3'])
    const exit = svcEvents(env).find((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === 'bash/exit')!
    const t1End = svcEvents(env).find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!
    assert.ok(exit.seq < t1End.seq, '任务确在 T1 收口前退出（缓冲攒住的现场，而非收口后即时 flush）')
  } finally { env.svc.dispose() }
})