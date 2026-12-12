/**
 * zb24-2（0.23.0 批 C / 2026-12-04 会话交互复核 S-05）：单一异步 FIFO 泵——取代「递归
 * drainPending + 25ms 轮询 busy 翻转」。
 *
 * 旧形态：runTurnFor 是 void 触发，drainPending 以 25ms setInterval 轮询 busy 翻转等待收口；
 * 每个 turn 收口回调再递归起一个 drain——同一队列上可能并存多个 drain，靠 busy 门控 +
 * 「已尝试守卫」才不重复发起（R-v03-1 红条的根源）。
 * 新形态：泵 await 回合 Promise 到收口——结构上不存在「未收口被重复发起」的窗口；
 * 单飞守卫 pumping；相邻回合之间不推空闲快照。
 *
 * 判据：
 *  - T1→T2→T3 链式续跑：每回合恰执行一次、FIFO、相邻回合之间无假 idle 快照（activeTurnId
 *    迁移恰为 T1→T2→T3→null），队列逐条递减；接续发生在同一宏任务内（无轮询间隔）；
 *  - 停止 / 故障后的队列去向——**0.24.0 / ZS-1 语义变更登记**（用户裁决，非无感）：
 *      旧（≤0.23.1）：pending 留链不自续，「下次 sendTurn 收口后恢复消费」= 新回合先跑、遗留 pending 随后；
 *      现：停止 / error 收口 / 故障 = 队列**暂停**；新消息入队尾不插队；只经显式【继续队列】或
 *          「入队并继续」恢复，恢复顺序 = 落链序。
 *    旧顺序正是 0.24.0 修复的缺陷形态：留链的排队消息早于其后新回合的起点，会进入新回合的请求
 *    （D-47 隔离失效）且新回合抢先执行（插队）——复现与判据见 zb28 ZS-1b；
 *  - 收口回调内发起的停止同样暂停队列（回合链仍在途）；
 *  - 内核之外的异常路径（turnEnd 未能落链）→ 泵停止接续、pending 留链、lastFault 快照
 *    （批 B 遗留的「仅代码级保证」路径在此补行为证明）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import type { SessionEventDTO, SessionEventPush, SessionRuntimeState, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb24-2-${label}-`))
}

// ────────────── 服务级 E2E ──────────────

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
  calls: string[]
  /** 宏任务序标记（model:<turn> / timer:<turn>）——接续是否跨宏任务的判据 */
  order: string[]
  /** 放开指定回合的首步闸门 */
  release: (turn: string) => void
}

/** hold：这些回合的首步模型调用挂起在各自闸门上（制造 busy 窗口供排队 / 供停止） */
function makeEnv(opts: { hold: string[]; timers?: boolean } = { hold: ['T1'] }): Env {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const gates = new Map<string, { gate: Promise<void>; release: () => void }>()
  for (const t of opts.hold) {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    gates.set(t, { gate, release })
  }
  const calls: string[] = []
  const order: string[] = []
  const firstStepSeen = new Set<string>()
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: (h: SessionHandle) => async (): Promise<HostModelStep> => {
      const t = h.currentTurnId()
      calls.push(t)
      order.push('model:' + t)
      const firstStep = !firstStepSeen.has(t)
      firstStepSeen.add(t)
      const g = gates.get(t)
      if (firstStep && g) await g.gate
      // 宏任务标记挂在本步返回之前：若收口后的接续跨宏任务，下一个 model: 标记会排在 timer: 之后
      if (opts.timers) setTimeout(() => order.push('timer:' + t), 0)
      const text = `done:${t}`
      h.log.append('model', 'assistant', t, text)
      return { stopReason: 'stop', text, secretsRedacted: 0 }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  return { svc, ws: null!, sess: null!, root, pushes, calls, order, release: (turn) => gates.get(turn)!.release() }
}

async function boot(env: Env): Promise<Env> {
  env.ws = (await env.svc.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
  env.sess = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as { sessionId: string }
  return env
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

function runtimePushes(env: Env): SessionRuntimeState[] {
  return env.pushes.filter((m) => m.topic === 'push:session-runtime').map((m) => m.payload as SessionRuntimeState)
}

/** activeTurnId 迁移序列（连续相同值折叠）——假 idle 会在这里表现为中间的 null */
function transitions(env: Env): Array<string | null> {
  const out: Array<string | null> = []
  for (const r of runtimePushes(env)) {
    if (out.length === 0 || out[out.length - 1] !== r.activeTurnId) out.push(r.activeTurnId)
  }
  return out
}

async function waitForTurnEnd(env: Env, turnId: string, timeoutMs = 6000): Promise<SessionEventDTO> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const e = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (e) return e
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${turnId}）`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function waitForIdle(env: Env, timeoutMs = 6000): Promise<SessionRuntimeState> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const last = runtimePushes(env).at(-1)
    if (last && last.activeTurnId === null) return last
    if (Date.now() > deadline) throw new Error('waitForIdle 超时')
    await new Promise((r) => setTimeout(r, 20))
  }
}

function send(env: Env, text: string): Promise<{ turnId: string; steer?: boolean; runtime?: SessionRuntimeState }> {
  return env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text }) as Promise<{
    turnId: string
    steer?: boolean
    runtime?: SessionRuntimeState
  }>
}

test('S-05 泵：T1→T2→T3 链式续跑——每回合恰一次、FIFO、相邻回合之间无假 idle 快照、同宏任务接续', async () => {
  const env = await boot(makeEnv({ hold: ['T1'], timers: true }))
  try {
    const r1 = await send(env, '一')
    await send(env, '二') // busy → 引导 T2
    const r3 = await send(env, '三') // busy → 引导 T3
    assert.equal(r1.turnId, 'T1')
    assert.equal(r3.steer, true)
    assert.deepEqual(r3.runtime?.queue.map((q) => q.turnId), ['T2', 'T3'], '入队后快照队列 = FIFO')
    env.release('T1')
    const e1 = await waitForTurnEnd(env, 'T1')
    const e2 = await waitForTurnEnd(env, 'T2')
    const e3 = await waitForTurnEnd(env, 'T3')
    assert.ok(e1.seq < e2.seq && e2.seq < e3.seq, '消费顺序 = FIFO')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'], '每回合恰执行一次（无重复发起）')
    assert.ok(env.order.indexOf('model:T2') < env.order.indexOf('timer:T1'), 'T1 收口后同宏任务内接续 T2（无轮询间隔）')
    assert.ok(env.order.indexOf('model:T3') < env.order.indexOf('timer:T2'), 'T2 收口后同宏任务内接续 T3（无轮询间隔）')
    const idle = await waitForIdle(env)
    // 快照迁移：T1 → T2 → T3 → null（中间无 null——T1 的收口不把运行态误报为空闲）
    assert.deepEqual(transitions(env), ['T1', 'T2', 'T3', null], 'activeTurnId 迁移恰为 T1→T2→T3→null（无假 idle）')
    const active = runtimePushes(env).filter((r) => r.activeTurnId !== null)
    const queueAt = (turnId: string) => active.filter((r) => r.activeTurnId === turnId).at(-1)!.queue.map((q) => q.turnId)
    assert.deepEqual(queueAt('T1'), ['T2', 'T3'], 'T1 运行中：队列 T2、T3')
    assert.deepEqual(queueAt('T2'), ['T3'], 'T2 运行中：队列 T3')
    assert.deepEqual(queueAt('T3'), [], 'T3 运行中：队列空')
    assert.deepEqual(idle.queue, [], '空闲快照队列空')
    assert.equal(idle.phase, 'idle')
    // 每个活动回合的起点时刻随快照登记（渲染层秒表数据源——不再取最后一条 user 的时间）
    const t2Active = active.filter((r) => r.activeTurnId === 'T2').at(-1)!
    assert.equal(typeof t2Active.activeSince, 'number')
    assert.ok(t2Active.activeSince! >= e1.ts, 'T2 起点不早于 T1 收口（不是入队时刻）')
  } finally {
    env.svc.dispose()
  }
})

test('S-05 泵（0.24.0 / ZS-1 语义变更登记）：停止 = 中断排队中的 T2 + 队列暂停——T3 留链不自续；新消息入队尾不插队；显式继续后按落链序恢复消费', async () => {
  // 旧断言（≤0.23.1）：停止后 T3 留链，下次 sendTurn 的新回合 T4 先跑、T3 随后——T4 越过排队消息
  // 先跑，其请求里夹着 T3 的文本（见文件头「语义变更登记」）
  const env = await boot(makeEnv({ hold: ['T1', 'T2'] }))
  try {
    await send(env, '一') // T1 挂起
    await send(env, '二')
    await send(env, '三')
    env.release('T1')
    await waitForTurnEnd(env, 'T1')
    // T1 收口后被泵接续，T2 的首步挂起在闸门上——用期望回合锚定停止 T2
    await waitForCondition(() => env.calls.includes('T2'))
    const stopped = (await env.svc.dispatch('turn:abort', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, expectedTurnId: 'T2' })) as {
      settled: string
    }
    assert.equal(stopped.settled, 'aborted')
    // 停止那一刻即推暂停快照：T2 仍在收口途中，队列已是暂停态（渲染层据此对收口前的新消息弹确认条）
    const atStop = runtimePushes(env).at(-1)!
    assert.equal(atStop.activeTurnId, 'T2')
    assert.equal(atStop.queuePaused, true, '停止即暂停——不等收口才可见')
    env.release('T2')
    const e2 = await waitForTurnEnd(env, 'T2')
    // 假模型不检查 abort 旗标——收口形态随模型返回时机（completed / aborted 均合法；真模型
    // chatStep 的零 chunk 取消检查产出 aborted）。核心断言 = 停止续跑
    assert.ok(['completed', 'aborted'].includes(String((e2.meta as Record<string, unknown>)['reason'])), 'T2 已收口')
    const idle = await waitForIdle(env)
    assert.deepEqual(env.calls, ['T1', 'T2'], '停止后 T3 未被接续（pending 留链）')
    assert.deepEqual(idle.queue.map((q) => q.turnId), ['T3'], '空闲快照如实带出留链的 T3')
    assert.equal(idle.queuePaused, true, '队列显式暂停（旧：隐式「留链待下次 sendTurn」）')
    // 新消息不插队：入队尾、保持暂停
    const r4 = await send(env, '四')
    assert.equal(r4.turnId, 'T4')
    assert.equal(r4.steer, true, '有未闭合排队回合 → 入队（不越过 T3 直接开跑）')
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(env.calls, ['T1', 'T2'], '未显式继续：新消息不自跑')
    assert.deepEqual(transitions(env), ['T1', 'T2', null], '停止后无新活动回合')
    // 显式继续：按落链序 T3 → T4
    const resumed = (await env.svc.dispatch('turn:resume', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as {
      ok: boolean
      resumed: number
    }
    assert.deepEqual(resumed, { ok: true, resumed: 2 })
    const e3 = await waitForTurnEnd(env, 'T3')
    const e4 = await waitForTurnEnd(env, 'T4')
    assert.ok(e3.seq < e4.seq, '恢复消费顺序 = 落链序（T3 先于 T4）')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3', 'T4'], '每回合恰执行一次')
    assert.deepEqual(transitions(env), ['T1', 'T2', null, 'T3', 'T4', null], '继续后 T3→T4→空闲（相邻回合之间无假 idle）')
    const done = await waitForIdle(env)
    assert.deepEqual(done.queue, [])
    assert.equal(done.queuePaused, false, '队列排空后暂停位清除')
  } finally {
    env.svc.dispose()
  }
})

async function waitForCondition(fn: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('waitForCondition 超时')
    await new Promise((r) => setTimeout(r, 10))
  }
}

// ────────────── 句柄级（最小 deps——收口回调内停止 / 内核之外异常路径） ──────────────

interface HandleEnv {
  h: SessionHandle
  calls: string[]
  snapshots: SessionRuntimeState[]
  release: () => void
}

function makeHandleEnv(opts: { onTurnClosed?: (h: SessionHandle, n: number) => void } = {}): HandleEnv {
  const dir = tmpDir('h')
  const calls: string[] = []
  const snapshots: SessionRuntimeState[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let closes = 0
  const deps: SessionHandleDeps = {
    workspaceId: 'ws',
    authzTimeoutMs: 120_000,
    sessionsDir: dir,
    emitEvent: () => {},
    emitAuthzPending: () => {},
    emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' as const }),
    contextWindow: null,
    onRuntimeChange: () => { snapshots.push(h.runtimeState(snapshots.length)) },
    onTurnClosed: () => { closes++; opts.onTurnClosed?.(h, closes) },
  }
  const h = SessionHandle.createFresh({ sessionId: 'S-pump', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  // HostModelFn = 步函数本体（宿主 modelFnOverride 工厂形态的产物——句柄级直挂）
  let first = true
  const model: HostModelFn = async () => {
    const t = h.currentTurnId()
    calls.push(t)
    if (first) {
      first = false
      await gate
    }
    h.log.append('model', 'assistant', t, 'done')
    return { stopReason: 'stop', text: 'done', secretsRedacted: 0 }
  }
  h.attachModelFn(model)
  return { h, calls, snapshots, release }
}

async function waitUntil(fn: () => boolean, what: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`waitUntil 超时（${what}）`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('S-05 泵（0.24.0 / ZS-1 语义变更登记）：收口回调内发起的停止同样暂停队列；新消息入队尾保持暂停，「入队并继续」后按落链序消费', async () => {
  // 模拟「用户恰在 T1 收口瞬间点停止」：停止请求落在收口回调里（T1 已结束、T2 尚未开始——busy 已为
  // false 但回合链仍在途）。旧断言：下次 sendTurn 的新回合先跑，遗留 pending 随后
  const env = makeHandleEnv({ onTurnClosed: (h, n) => { if (n === 1) h.abortTurn() } })
  try {
    env.h.sendTurn('一') // T1 挂起
    assert.equal(env.h.sendTurn('二').steer, true)
    assert.equal(env.h.sendTurn('三').steer, true)
    env.release()
    await waitUntil(() => !env.h.busy && env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === 'T1'), 'T1 收口')
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(env.calls, ['T1'], '收口回调内的停止终止了续跑（T2 未被发起）')
    const last = env.snapshots.at(-1)!
    assert.equal(last.activeTurnId, null)
    assert.deepEqual(last.queue.map((q) => q.turnId), ['T2', 'T3'], 'pending 留链')
    assert.equal(last.queuePaused, true, '收口间隙里的停止同样暂停队列（回合链仍在途）')
    // 缺省入队 = 入队尾 + 保持暂停
    const r4 = env.h.sendTurn('四')
    assert.equal(r4.turnId, 'T4')
    assert.equal(r4.steer, true, '有未闭合排队回合 → 入队（不插队）')
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(env.calls, ['T1'], '未显式继续：新消息不自跑')
    // 「入队并继续」：入队尾 + 解除暂停 → 按落链序 T2 → T3 → T4 → T5
    assert.equal(env.h.sendTurn('五', { resumeQueue: true }).steer, true)
    await waitUntil(
      () => ['T2', 'T3', 'T4', 'T5'].every((t) => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === t)),
      '恢复消费',
    )
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3', 'T4', 'T5'], '恢复消费顺序 = 落链序（FIFO）')
    assert.equal(env.h.busy, false)
    const done = env.snapshots.at(-1)!
    assert.equal(done.phase, 'idle')
    assert.deepEqual(done.queue, [])
    assert.equal(done.queuePaused, false)
  } finally {
    env.h.close()
  }
})

test('S-05 泵：收口间隙里先行开始的新回合不被当成排队重复起跑（同一 turnId 禁双跑）', async () => {
  // 回归背景：收口簿记（busy=false）与泵扫描之间隔着 await——该微任务间隙里若有新的普通回合
  // 先行开始，「正在执行的回合」在链上就是一条未闭合 user，泵不得把它当排队重新起跑
  // （实锤形态：同一 turnId 两次收口 + 第二次跑时重复装配——2026-12-06 批 C 全量套件 s5-4 撞出）。
  // 这里以「收口回调里同步发起新回合」作为该间隙的确定性代理
  let reentrant: { turnId: string; steer?: boolean } | null = null
  const env = makeHandleEnv({ onTurnClosed: (h, n) => { if (n === 1) reentrant = h.sendTurn('收口间隙的新回合') } })
  try {
    env.h.sendTurn('一') // T1 挂起
    env.release()
    await waitUntil(() => !env.h.busy && ['T1', 'T2'].every((t) => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === t)), '两回合收口')
    await new Promise((r) => setTimeout(r, 60))
    assert.ok(reentrant, '收口回调里发起了新回合')
    assert.equal(reentrant.turnId, 'T2')
    assert.equal(reentrant.steer, undefined, '收口后 busy=false——新回合走普通路径（非引导）')
    const count = (kind: string, turnId: string) => env.h.log.events.filter((e) => e.kind === kind && e.turnId === turnId).length
    assert.equal(count('turnEnd', 'T1'), 1)
    assert.equal(count('turnEnd', 'T2'), 1, 'T2 恰一次收口（禁被泵重复起跑后二次收口）')
    assert.equal(count('assistant', 'T2'), 1, 'T2 恰一次模型产出')
    assert.deepEqual(env.calls, ['T1', 'T2'], '每回合恰执行一次')
    assert.equal(env.h.busy, false)
    assert.equal(env.snapshots.at(-1)!.phase, 'idle')
  } finally {
    env.h.close()
  }
})

test('S-05 泵（0.24.0 / ZS-1 语义变更登记）：内核之外的异常路径（turnEnd 未能落链）→ 停止接续 + 队列暂停、pending 留链、lastFault 快照；显式继续后按落链序消费', async () => {
  // 旧断言（≤0.23.1）：盘面恢复后 sendTurn 的新回合 T4 先跑，T1/T2/T3 随后（新回合越过未闭合回合先跑）
  const env = makeHandleEnv()
  try {
    env.h.sendTurn('一') // T1 挂起
    env.h.sendTurn('二')
    env.h.sendTurn('三')
    // 模拟盘面故障：T1 的 turnEnd 落链即抛（store 已关 / 磁盘满形态）——内核 closeTurn 两次尝试均失败 → runTurn 拒绝
    const log = env.h.log as unknown as { append: (...a: unknown[]) => unknown }
    const orig = log.append.bind(env.h.log)
    log.append = (...a: unknown[]) => {
      if (a[1] === 'turnEnd' && a[2] === 'T1') throw new Error('CAR-E-STORE: 盘面已关闭（模拟）')
      return orig(...a)
    }
    env.release()
    await waitUntil(() => !env.h.busy, '忙态落定')
    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(env.calls, ['T1'], '内核之外失败后泵停止接续（T2/T3 未发起——禁对未收口回合重复起跑）')
    assert.equal(env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === 'T1'), false, '故障形态：T1 无 turnEnd')
    assert.deepEqual(env.h.lastFault, { turnId: 'T1', code: 'turn-run-failed', message: 'CAR-E-STORE: 盘面已关闭（模拟）' }, 'lastFault 登记（渲染层故障条数据源）')
    const last = env.snapshots.at(-1)!
    assert.equal(last.activeTurnId, null, '故障态不冒充运行中')
    assert.equal(last.phase, 'faulted')
    // 故障回合自身无 turnEnd = 仍是「未闭合 user」→ 如实出现在队列头部（与下方「继续后被
    // 重新消费」同口径——快照不粉饰）；其后是未发起的 T2、T3
    assert.deepEqual(last.queue.map((q) => q.turnId), ['T1', 'T2', 'T3'], 'pending 留链（含未闭合的故障回合）')
    assert.equal(last.queuePaused, true, '0.24.0：故障后队列暂停——不自行重跑')
    assert.ok(env.snapshots.length >= 2, '故障 = 快照变更点（已推送）')
    // 盘面恢复后（0.24.0）：新消息入队尾、保持暂停；显式继续后泵按落链序把 T1 与 T2、T3、T4 一并
    // 重新消费（turnEnd 未落链的 T1 仍是「未闭合 user」——队列头部）。盘面故障下 store 多半已
    // fail-fast，此路径的现实意义是「不悬挂、可续写」
    log.append = orig
    const r4 = env.h.sendTurn('四')
    assert.equal(r4.steer, true, '有未闭合回合 → 入队尾')
    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(env.calls, ['T1'], '故障后不自行重跑')
    assert.deepEqual(env.h.resumeQueue(), { resumed: 4 })
    await waitUntil(() => ['T4', 'T1', 'T2', 'T3'].every((t) => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === t)), '恢复消费')
    assert.deepEqual(env.calls, ['T1', 'T1', 'T2', 'T3', 'T4'], '落链序：故障回合先行重跑，其后 T2、T3、T4')
    assert.equal(env.h.lastFault, null, '下回合开始清除故障')
    assert.equal(env.snapshots.at(-1)!.phase, 'idle')
    assert.deepEqual(env.snapshots.at(-1)!.queue, [], '队列（含重新消费的 T1）排空')
    assert.equal(env.snapshots.at(-1)!.queuePaused, false)
  } finally {
    env.h.close()
  }
})
