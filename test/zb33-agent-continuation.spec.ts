/**
 * zb33：自主 Agent 连续执行 + 过程展示。
 * 续跑是宿主编排的新回合，不改内核 closeTurn；授权拒绝/网关错误/用户停止不自动续。
 *
 * 2026-12-19 用户裁决落地（三条）：
 *  - Q-CR7：输出截断（max-tokens）不再自动续——采 DSH 口径（续轮驱动器遇 max-tokens 即撤权）；
 *  - Q-CR3 人类优先：用户新消息入队时，排在它前面、尚未开跑的自动续段撤回让位；已开跑的不撤回；
 *    检查点之前已入队的用户消息本来就排在续段前面，不触发撤回；
 *  - 待办判据只认本回合写过的 todo_write（旧任务留下的未完成待办不跨回合催动——「至多 1 段」
 *    此前实为「每个用户回合至多 1 段」）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { SessionEventDTO } from '../src/shared/ipc-contract.ts'
import { closeFactOf, continuationFor, incompleteTodoOf } from '../src/host-core/continuation.ts'
import { groupAutoOpen } from '../src/renderer/chat-flow.ts'

const ev = (seq: number, kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>): SessionEventDTO => ({
  seq, ts: seq, actor: kind === 'user' ? 'user' : 'runtime', kind, turnId, payload, ...(meta ? { meta } : {}),
} as SessionEventDTO)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('continuationFor：completed + 本回合未完成 todo 才续；完成 / 无 todo / 别的回合写的 todo 不续', () => {
  const todo = ev(1, 'toolCall', 'T1', { id: 'a', tool: 'todo_write', args: { todos: [{ content: '读代码', status: 'done' }, { content: '跑验证', status: 'in_progress' }] } })
  const fact = incompleteTodoOf([todo], 'T1')!
  assert.deepEqual([fact.total, fact.done, fact.inProgress, fact.next], [2, 1, 1, '跑验证'])
  assert.equal(continuationFor([todo], { turnId: 'T1', reason: 'completed' })?.reason, 'incomplete-todos')
  const done = ev(2, 'toolCall', 'T1', { id: 'b', tool: 'todo_write', args: { todos: [{ content: '读代码', status: 'done' }] } })
  assert.equal(incompleteTodoOf([todo, done], 'T1'), null)
  assert.equal(continuationFor([todo, done], { turnId: 'T1', reason: 'completed' }), null)
  assert.equal(continuationFor([todo], { turnId: 'T1', reason: 'error', detail: 'HTTP 400' }), null)
  // 陈旧待办：这条待办是别的回合写的，本回合（T2）没碰待办 → 不续
  assert.equal(incompleteTodoOf([todo], 'T2'), null, '待办事实按回合取')
  assert.equal(continuationFor([todo], { turnId: 'T2', reason: 'completed' }), null, '旧任务留下的待办不催之后的用户回合')
  // 例外：自动续段整段没动工具（只说不做）→ 回看它要续的源回合待办（止损判据）
  assert.equal(continuationFor([todo], { turnId: 'T2', reason: 'completed' }, 'T1')?.reason, 'incomplete-todos')
  const worked = ev(3, 'toolCall', 'T2', { id: 'c', tool: 'fs_read', args: { path: 'a.txt' } })
  assert.equal(continuationFor([todo, worked], { turnId: 'T2', reason: 'completed' }, 'T1'), null, '续段干过实事 = 不再按源回合的旧待办判止损')
})

test('continuationFor：写待办后本回合还调过别的工具 = 正常工具环，不误续', () => {
  const events = [
    ev(1, 'toolCall', 'T1', { id: 'a', tool: 'todo_write', args: { todos: [{ content: '读文件', status: 'in_progress' }] } }),
    ev(2, 'toolCall', 'T1', { id: 'b', tool: 'fs_read', args: { path: 'a.txt' } }),
  ]
  assert.equal(continuationFor(events, { turnId: 'T1', reason: 'completed' }), null)
})

test('continuationFor：max-steps 可续；max-tokens 不续（Q-CR7）；其它 error / aborted 不续', () => {
  assert.equal(continuationFor([], { turnId: 'T1', reason: 'max-tokens' }), null, '输出截断不再自动续（采 DSH 口径）')
  assert.equal(continuationFor([], { turnId: 'T1', reason: 'error', detail: 'max-steps' })?.reason, 'max-steps')
  assert.equal(continuationFor([], { turnId: 'T1', reason: 'error', detail: 'HTTP 500' }), null)
  assert.equal(continuationFor([], { turnId: 'T1', reason: 'aborted' }), null)
})

test('closeFactOf：只认回合自身的 turnEnd；授权决策回合（authz:）的 turnEnd 不算', () => {
  assert.equal(closeFactOf(ev(1, 'turnEnd', 'authz:s:1', {}, { reason: 'max-steps' })), null)
  assert.deepEqual(closeFactOf(ev(2, 'turnEnd', 'T7', {}, { reason: 'error', detail: 'max-steps' })), { turnId: 'T7', reason: 'error', detail: 'max-steps' })
  assert.equal(closeFactOf(ev(3, 'assistant', 'T7', 'x')), null)
  assert.equal(closeFactOf(undefined), null)
})

interface Env {
  h: SessionHandle
  calls: string[]
  steps: string[]
  seenTodos: number
  releaseFirst?: () => void
  releaseT2?: () => void
  snapshots?: Array<{ activeTurnId: string | null; queue: Array<{ turnId: string }> }>
}

async function waitUntil(fn: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await new Promise((r) => setTimeout(r, 10))
  }
}

function makeEnv(model: (env: Env) => HostModelFn, holdFirst = false): Env {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb33-'))
  const env = { calls: [], steps: [], seenTodos: 0, snapshots: [] } as Env
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: null,
    onRuntimeChange: () => {
      const r = env.h.runtimeState(env.snapshots!.length)
      env.snapshots!.push({ activeTurnId: r.activeTurnId, queue: r.queue.map((q) => ({ turnId: q.turnId })) })
    },
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-auto', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const fn = model(env)
  let first = true
  env.h.attachModelFn(async () => {
    if (holdFirst && first) {
      first = false
      const result = await fn()
      await gate
      return result
    }
    return fn()
  })
  // 仅夹具使用：让首个模型结果已产出、收口微任务未落定，形成真实的在途窗口。
  ;(env as Env & { releaseFirst: () => void }).releaseFirst = release
  return env
}

function planStep(env: Env, remaining: number): void {
  env.steps.push('todo')
  env.h.log.append('model', 'toolCall', env.h.currentTurnId(), {
    id: 'todo-' + env.steps.length, tool: 'todo_write',
    args: { todos: [{ content: '实际执行', status: remaining > 0 ? 'in_progress' : 'done' }, { content: '终验', status: remaining > 0 ? 'pending' : 'done' }] },
  })
  env.h.log.append('plugin', 'toolResult', env.h.currentTurnId(), { id: 'todo-' + env.steps.length, result: { ok: true } })
}

/** 纯文字回合（不调工具）——记调用序 + 落 assistant 事件 */
function say(env: Env, text: string): HostModelStep {
  const t = env.h.currentTurnId()
  if (env.calls[env.calls.length - 1] !== t) env.calls.push(t)
  env.h.log.append('model', 'assistant', t, text)
  return { stopReason: 'stop', text, secretsRedacted: 0 }
}

/** 每步一次 todo_write（只读工具，自动放行）——真走满内核 32 步上限，收口形态 = error/max-steps */
const stepCount = new Map<string, number>()
function loopTodo(env: Env): HostModelStep {
  const t = env.h.currentTurnId()
  if (env.calls[env.calls.length - 1] !== t) env.calls.push(t)
  const n = stepCount.get(t) ?? 0
  stepCount.set(t, n + 1)
  return { stopReason: 'toolUse', toolCalls: [{ id: `c-${t}-${n}`, tool: 'todo_write', args: { todos: [{ content: '实际执行', status: 'in_progress' }, { content: '终验', status: 'pending' }] } }] }
}

interface ContPayload { outcome: string; code?: string | null; message?: string | null; reason?: string | null; cause?: string; sourceTurnId?: string; continuationTurnId?: string; runId?: string; round?: number }
const contsOf = (env: Env): ContPayload[] => env.h.log.events
  .filter((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'turn/continuation')
  .map((e) => e.payload as ContPayload)
const turnEnded = (env: Env, turnId: string) => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === turnId)
const dispatched = (env: Env, turnId: string) =>
  env.h.log.events.some((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'turn/dispatch' && e.turnId === turnId)
/** 等到队列彻底沉降：无活动回合、无排队、收口微任务落定 */
async function settle(env: Env, lastTurnId: string, what: string): Promise<void> {
  await waitUntil(() => !env.h.busy && turnEnded(env, lastTurnId), what)
  await sleep(30)
}

test('自主执行：只列待办的自然收尾 → 自动续一段 → 实际执行并完成；原回合不重跑', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    e.calls.push(t)
    if (t === 'T1') {
      planStep(e, 1)
      return { stopReason: 'stop', text: '计划已经列好', secretsRedacted: 0 }
    }
    assert.equal(t, 'T2', '只自动排一个新回合')
    e.steps.push('actual-work')
    planStep(e, 0)
    e.h.log.append('model', 'assistant', t, '已执行并完成验证')
    return { stopReason: 'stop', text: '已执行并完成验证', secretsRedacted: 0 }
  })
  try {
    env.h.sendTurn('完成任务')
    await settle(env, 'T2', '续段完成')
    assert.deepEqual(env.calls, ['T1', 'T2'])
    assert.ok(env.steps.includes('actual-work'), '续段真实执行，不只是写一段总结')
    const narratives = contsOf(env)
    // CR-2：多轮 Run 正常收口补一条 finished 末检查点（设计 §6.9）——预约 + 收口两条
    assert.deepEqual(narratives.map((x) => x.outcome), ['scheduled', 'finished'], JSON.stringify(narratives))
    assert.equal(narratives[0]!.reason, 'incomplete-todos')
    assert.deepEqual([narratives[1]!.sourceTurnId, narratives[1]!.round, narratives[1]!.runId], ['T2', 2, 'T1'])
    assert.equal(env.h.log.events.filter((e) => e.kind === 'turnEnd' && e.turnId === 'T1').length, 1, '原回合恰收口一次')
  } finally { env.h.close() }
})

test('Q-CR7：用户回合以输出截断收口 → 不自动续，零续段叙事', async () => {
  const env = makeEnv((e) => async () => {
    e.calls.push(e.h.currentTurnId())
    return { stopReason: 'length', text: '半截回答', truncatedTools: [{ id: 'c1', tool: 'fs_write' }], secretsRedacted: 0 }
  })
  try {
    env.h.sendTurn('写一个大文件')
    await settle(env, 'T1', '截断收口')
    assert.deepEqual(env.calls, ['T1'])
    assert.deepEqual(contsOf(env), [], '截断不续段：无 scheduled / stopped（交回失败块的手动动作）')
  } finally { env.h.close() }
})

test('Q-CR7：自动续段自己以输出截断收口 → 落 stopped 交回人工，不再续第二段', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t === 'T1') return loopTodo(e)
    e.calls.push(t)
    return { stopReason: 'length', text: '续跑时又被截断', truncatedTools: [{ id: 'c9', tool: 'fs_write' }], secretsRedacted: 0 }
  })
  try {
    env.h.sendTurn('任务')
    await settle(env, 'T2', '续段截断收口')
    assert.deepEqual(env.calls, ['T1', 'T2'])
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => x.outcome), ['scheduled', 'stopped'])
    assert.deepEqual([c[1]!.reason, c[1]!.cause], [null, 'max-tokens'], 'stopped 叙事如实记：无可续成因、收口事实 = 输出截断')
  } finally { env.h.close() }
})

test('自主执行止损（CR-1 Run 语义）：续轮只有计划、待办没推进 → 连续 3 个检查点无进展 → stopped(no-progress)；CR-3：止损后追加一轮收尾（只交代不续跑）', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    e.calls.push(t)
    planStep(e, 1)
    return { stopReason: 'stop', text: '仍在规划', secretsRedacted: 0 }
  })
  try {
    env.h.sendTurn('完成任务')
    await settle(env, 'T5', '无进展止损与收尾轮收口')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3', 'T4', 'T5'], '首轮列出待办算一次进展；其后 3 轮只是重写同一份没推进的待办 → 第 3 个无进展检查点止损；CR-3：止损后追加一轮收尾 T5')
    const c = contsOf(env)
    assert.deepEqual(c.map((x) => x.outcome), ['scheduled', 'scheduled', 'scheduled', 'wrapup', 'stopped'], '每个检查点留痕，不静默停止；CR-3：止损 → 收尾轮 → stopped')
    const stopped = c[4]!
    assert.deepEqual([stopped.code, stopped.reason, stopped.cause], ['no-progress', 'incomplete-todos', 'completed'], '叙事带原因码、本次检查点的可续成因与收口事实')
    assert.match(String(stopped.message), /没有进展/)
  } finally { env.h.close() }
})

test('自主执行边界：已开跑的自动段不因用户再发消息而撤回（已派发不撤回）', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    e.calls.push(t)
    if (t === 'T1') {
      planStep(e, 1)
      return { stopReason: 'stop', text: '计划已经列好', secretsRedacted: 0 }
    }
    if (t === 'T2') planStep(e, 0)
    return { stopReason: 'stop', text: '新输入的回答', secretsRedacted: 0 }
  }, true)
  try {
    env.h.sendTurn('原任务')
    await waitUntil(() => env.calls.includes('T1'), '首回合模型结果已生成')
    env.releaseFirst?.()
    await waitUntil(() => contsOf(env).some((x) => x.outcome === 'scheduled'), '自动续段落链')
    await waitUntil(() => env.calls.includes('T2'), '自动段已开跑')
    env.h.sendTurn('新的独立问题') // 真实用户新意图：自动段已在执行，新消息排在它后面
    await settle(env, 'T3', '新输入收口')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'])
    const autoUser = env.h.log.events.find((e) => e.kind === 'user' && e.turnId === 'T2')
    assert.ok(autoUser, '自动续轮是链上真实新意图，不是隐藏注入')
    assert.ok(String(autoUser.payload).startsWith('[自动续跑') && String(autoUser.payload).includes('待办 0/2'), '续轮消息 = 固定短模板，带待办状态')
    assert.equal(autoUser.meta?.['source'], 'continuation', '续轮 user 事件带来源标记')
    assert.equal(contsOf(env).some((x) => x.outcome === 'withdrawn'), false, '已开跑的自动段不撤回')
  } finally { env.h.close() }
})

test('自主执行边界：模型/网关 error 不自动续；人工排队消息保持 FIFO', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    e.calls.push(t)
    if (t === 'T1') {
      planStep(e, 1)
      return { stopReason: 'error', error: { code: 'E', message: 'gateway failed', retryable: true }, secretsRedacted: 0 }
    }
    e.h.log.append('model', 'assistant', t, '人工队列继续')
    planStep(e, 0)
    return { stopReason: 'stop', text: '人工队列继续', secretsRedacted: 0 }
  }, true)
  try {
    env.h.sendTurn('原始任务')
    await waitUntil(() => env.calls.includes('T1'), '首个模型结果已生成')
    env.releaseFirst?.()
    await waitUntil(() => !env.h.busy && turnEnded(env, 'T1'), '错误收口')
    await sleep(30)
    assert.deepEqual(env.calls, ['T1'], '网关错误绝不自动重试')
    assert.equal(contsOf(env).length, 0)
    env.h.sendTurn('用户下一条')
    await settle(env, 'T2', '用户消息执行')
    assert.deepEqual(env.calls, ['T1', 'T2'], JSON.stringify(env.h.log.events.filter((e) => e.kind === 'system').map((e) => e.payload)))
  } finally { env.h.close() }
})

test('陈旧待办不跨回合：旧任务留下的未完成待办，不再催之后的纯文字回合', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    e.calls.push(t)
    if (t === 'T1') {
      planStep(e, 1)
      return { stopReason: 'stop', text: '计划已经列好', secretsRedacted: 0 }
    }
    return say(e, '文字回答')
  })
  try {
    env.h.sendTurn('任务一')
    await settle(env, 'T2', '第一轮止损')
    assert.deepEqual(contsOf(env).map((x) => x.outcome), ['scheduled', 'stopped'])
    const asked: string[] = []
    let n = 2
    for (const q of ['不相干的问题一', '不相干的问题二']) {
      const mine = 'T' + String(++n)
      asked.push(mine)
      env.h.sendTurn(q)
      await settle(env, mine, `${mine} 收口`)
      assert.equal(contsOf(env).length, 2, `问「${q}」之后不该再排自动段（旧待办是别的回合写的）`)
      assert.deepEqual(env.calls, ['T1', 'T2', ...asked])
    }
  } finally { env.h.close() }
})

test('运行中插话：插话排在自动段前面；原任务只续一段，插话那条不另带自动段', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t === 'T1') return loopTodo(e)
    e.calls.push(t)
    if (t === 'T3') planStep(e, 0)
    return say(e, t === 'T3' ? '已续完' : '收到')
  }, true)
  try {
    env.h.sendTurn('任务')
    await waitUntil(() => env.calls.includes('T1'), '首步已出')
    env.h.sendTurn('补充：别忘了写测试') // 回合运行中插话 → 入队；随后首回合撞步数上限
    env.releaseFirst?.()
    await settle(env, 'T3', '自动段收口')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'], '插话（T2）先于自动段（T3）——检查点前已入队的消息本就排在续段前面')
    const c = contsOf(env)
    // 只排原任务的一个自动段；插话那条纯文字回答不带出新自动段。finished = CR-2 末检查点（T3 是原任务 Run 的第 2 轮，正常收口）
    assert.deepEqual(c.map((x) => x.outcome), ['scheduled', 'finished'], '只排原任务的一个自动段；插话那条纯文字回答不带出新自动段')
    assert.deepEqual([c[0]!.continuationTurnId, c[0]!.sourceTurnId], ['T3', 'T1'])
    assert.deepEqual([c[1]!.sourceTurnId, c[1]!.runId], ['T3', 'T1'])
  } finally { env.h.close() }
})

test('人类优先：已排队未开跑的自动段，给后到的用户消息让位（撤回 + withdrawn）', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t === 'T1') return loopTodo(e)
    e.calls.push(t)
    if (t === 'T2') await new Promise<void>((resolve) => { e.releaseT2 = resolve }) // 插话回合在跑；自动段 T3 排在它后面
    return say(e, 'ok')
  }, true)
  try {
    env.h.sendTurn('任务')
    await waitUntil(() => env.calls.includes('T1'), '首步已出')
    env.h.sendTurn('第一条插话')
    env.releaseFirst?.()
    await waitUntil(() => contsOf(env).some((x) => x.outcome === 'scheduled' && x.continuationTurnId === 'T3'), '自动段已排队（未开跑）')
    await waitUntil(() => env.calls.includes('T2'), '插话回合开跑')
    env.h.sendTurn('第二条插话') // Q-CR3：后到的用户消息让位对象 = 排在它前面的自动段
    const w = contsOf(env).find((x) => x.outcome === 'withdrawn')
    assert.ok(w, '后到的用户消息让自动段撤回')
    assert.deepEqual([w!.continuationTurnId, w!.cause, w!.runId, w!.round, w!.sourceTurnId], ['T3', 'human-first', 'T1', 2, 'T1'], '撤回叙事带 Run 标识（runId / 轮号 / 源回合）')
    assert.ok(
      env.h.log.events.some((e) => e.kind === 'system' && (e.payload as { type?: string })?.type === 'turn/retract' && e.turnId === 'T3'),
      '撤回走内核 retract 叙事——该输入不执行、不进任何模型请求',
    )
    env.releaseT2?.()
    await settle(env, 'T4', '第二条插话收口')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T4'], '自动段 T3 未执行；用户的两条消息先后执行')
    assert.equal(dispatched(env, 'T3'), false)
  } finally { env.h.close() }
})

test('人类优先：队列暂停、自动段卡在队首时再发消息 → 自动段撤回；继续队列后用户消息先跑', async () => {
  const env = makeEnv((e) => async () => {
    const t = e.h.currentTurnId()
    if (t === 'T1') return loopTodo(e)
    e.calls.push(t)
    if (t === 'T2') return { stopReason: 'error', error: { code: 'E', message: 'gateway 500', retryable: true }, secretsRedacted: 0 }
    return say(e, 'ok')
  }, true)
  try {
    env.h.sendTurn('任务')
    await waitUntil(() => env.calls.includes('T1'), '首步已出')
    env.h.sendTurn('补充')
    env.releaseFirst?.()
    await waitUntil(() => !env.h.busy && turnEnded(env, 'T2'), '插话回合失败 → 队列暂停（自动段 T3 在队首）')
    env.h.sendTurn('新问题') // 暂停态：入队不续跑
    const w = contsOf(env).find((x) => x.outcome === 'withdrawn')
    assert.deepEqual([w?.continuationTurnId, w?.cause], ['T3', 'human-first'])
    env.h.resumeQueue()
    await settle(env, 'T4', '新问题收口')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T4'])
    assert.equal(dispatched(env, 'T3'), false, '继续队列后不再执行已让位的自动段')
  } finally { env.h.close() }
})

test('过程展示：当前回合工具组默认展开；历史组默认收起', () => {
  assert.equal(groupAutoOpen({ running: false, userApproved: false, turnActive: true }), true)
  assert.equal(groupAutoOpen({ running: false, userApproved: false, turnActive: false }), false)
  assert.equal(groupAutoOpen({ running: true, userApproved: false, turnActive: false }), true)
})

test('渲染接线（静态门）：让位叙事有对应行；截断收口的 stopped 行写明「不再自动续」', () => {
  const norm = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
  const src = norm('../src/renderer/App.tsx')
  const rp = norm('../src/renderer/run-progress.ts')
  // CR-3 起续段叙事的文案单点在 run-progress.ts（continuationLineText——App 的止损行与旧叙事分支共用）
  assert.match(rp, /outcome === 'withdrawn'/, 'withdrawn 叙事上屏（让位说明）')
  assert.match(rp, /不再自动续/, 'Q-CR7：续段以截断收口时明示不再自动续')
  assert.match(src, /continuationLineText\(p\)/, 'App 的续段叙事行消费同一文案源')
})
