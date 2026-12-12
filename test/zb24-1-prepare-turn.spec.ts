/**
 * zb24-1（0.23.0 批 C / 2026-12-04 会话交互复核 S-05）：回合装配单点 prepareTurn——
 * 普通回合与排队回合注入等价。
 *
 * 旧形态（复核复现实锤）：busy 中 sendTurn 只 append user 即返回，排队消费直接 runTurn——
 * 记忆召回 / 引用 / 附件 / 压缩 / persona 对账全部绕过（`queued-turn-memory-recall` 探针：
 * 排队 T2 召回 0，随后普通 T3 召回 1）。装配又不能提前到入队时写：注入行是 kind='system'，
 * 内核投影隔离只滤他回合 user 事件——现在写会进当前回合后续请求（D-47 排队隔离红线）。
 *
 * 新形态：enqueueIntent（只落 user + 冻结发送选项）→ 轮到执行时经内核 runTurn.prepare 钩子
 * 调 prepareTurn（与普通回合同一函数）→ 抛错由内核收口为 turnEnd error + stage:'prepare'。
 *
 * 判据：
 *  - 排队回合召回 / persona / 附件在「当前回合收口之后、本回合首个请求之前」落链，内容与
 *    普通回合逐键等价；入队时刻零装配；
 *  - 当前回合不受后续排队污染：入队之后的后续请求体不含排队 user / 任何新注入行；
 *  - 发送选项冻结：逐条按入队时刻的 memoryInject 消费；
 *  - 装配失败 = 正常 error 收口（零模型调用、settlement 在场）。后续排队的去向 0.24.0 / ZS-1 起为
 *    **队列暂停**（语义变更登记：旧 = 后续排队照常接续逐条烧完）；显式继续后下一条各自装配、各自成败。
 *
 * 内核面依赖 runTurn.prepare（1.27.4）——发布内核 1.27.3 上「装配失败收口」等断言内核侧
 * 行为的用例为红，dep 钉新版后转绿。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { MemoryEntryDTO, SessionEventDTO, SessionEventPush, SessionRuntimeState, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb24-1-${label}-`))
}

interface CapturedRequest {
  turn: string
  /** 模型调用时刻的链长（= 内核刚落的请求快照 atSeq 口径） */
  atSeq: number
  /** 模型调用时刻的请求投影（与内核快照同参 deriveMessages——N1） */
  messages: Array<{ role: string; content?: unknown }>
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
  /** 模型调用序（turnId） */
  calls: string[]
  /** 每次模型调用捕获的请求投影 */
  reqs: CapturedRequest[]
  /** 放开被挂起的回合（holdTurn 的首步在闸门上等待） */
  release: () => void
}

function makeEnv(opts: { holdTurn?: string; carConfig?: string; extraLinesWhileHeld?: number } = {}): Env {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(
    join(root, 'car.config.ts'),
    opts.carConfig ?? "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n",
    'utf8',
  )
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const calls: string[] = []
  const reqs: CapturedRequest[] = []
  const steps = new Map<string, number>()
  const holdTurn = opts.holdTurn
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: (h: SessionHandle) => async (): Promise<HostModelStep> => {
      const t = h.currentTurnId()
      const step = (steps.get(t) ?? 0) + 1
      steps.set(t, step)
      calls.push(t)
      reqs.push({ turn: t, atSeq: h.log.events.length, messages: h.log.deriveMessages(h.log.events.length, { activeTurnId: t }) })
      if (t === holdTurn && step === 1) {
        // 挂起窗口：测试在此期间入队 / 改设置；放开后走一次 todo_write（自动放行）续轮——
        // 造出「入队之后的后续请求」作为当前回合零污染的断言载体
        await gate
        for (let i = 0; i < (opts.extraLinesWhileHeld ?? 0); i++) h.log.append('model', 'assistant', t, `行 ${i}`)
        return { stopReason: 'toolUse', toolCalls: [{ id: `c-${t}`, tool: 'todo_write', args: { todos: [] } }] }
      }
      const text = `done:${t}`
      h.log.append('model', 'assistant', t, text)
      return { stopReason: 'stop', text, secretsRedacted: 0 }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  return { svc, ws: null!, sess: null!, root, userData, pushes, calls, reqs, release }
}

async function boot(env: Env): Promise<Env> {
  env.ws = (await env.svc.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
  env.sess = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as { sessionId: string }
  return env
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

function injectionsOf(env: Env, kind: string): SessionEventDTO[] {
  return eventsOf(env).filter((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === kind)
}

function runtimePushes(env: Env): SessionRuntimeState[] {
  return env.pushes.filter((m) => m.topic === 'push:session-runtime').map((m) => m.payload as SessionRuntimeState)
}

function reqsOf(env: Env, turn: string): CapturedRequest[] {
  return env.reqs.filter((r) => r.turn === turn)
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

/** 等到某回合的模型首次被调用（atSeq 之后的装配已落链） */
async function waitForRequest(env: Env, turn: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!reqsOf(env, turn).length) {
    if (Date.now() > deadline) throw new Error(`waitForRequest 超时（${turn}）`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function send(env: Env, text: string, memoryInject?: boolean): Promise<{ turnId: string; steer?: boolean; runtime?: SessionRuntimeState }> {
  return (await env.svc.dispatch('turn:send', {
    workspaceId: env.ws.id,
    sessionId: env.sess.sessionId,
    text,
    ...(memoryInject !== undefined ? { memoryInject } : {}),
  })) as { turnId: string; steer?: boolean; runtime?: SessionRuntimeState }
}

async function seedMemory(env: Env): Promise<MemoryEntryDTO> {
  return (await env.svc.dispatch('memory:write', {
    workspaceId: env.ws.id,
    sessionId: env.sess.sessionId,
    text: '回归测试偏好先跑 smoke',
    tags: [],
    type: 'feedback',
    keywords: ['回归'],
  })) as MemoryEntryDTO
}

test('S-05-1 排队回合记忆召回等价：T1 收口后、T2 首个请求前落链；当前回合后续请求零污染', async () => {
  const env = await boot(makeEnv({ holdTurn: 'T1' }))
  try {
    await seedMemory(env)
    const r1 = await send(env, '第一问', true)
    assert.equal(r1.turnId, 'T1')
    // 批 C（S-06）：回包自带权威快照（普通回合 = beginActiveTurn 之后）
    assert.equal(r1.runtime?.activeTurnId, 'T1', 'turn:send 回包携带运行时快照（活动回合 = 本回合）')
    await waitForRequest(env, 'T1') // T1 首步已发出并挂起
    const s2 = await send(env, '请帮我安排回归测试', true)
    assert.equal(s2.steer, true, 'busy 中发送 = 引导分流')
    assert.equal(s2.turnId, 'T2')
    assert.equal(s2.runtime?.activeTurnId, 'T1', '引导回包快照：活动回合仍是 T1')
    assert.deepEqual((s2.runtime?.queue ?? []).map((q) => q.turnId), ['T2'], '引导回包快照：队列含 T2')
    // 入队时刻零装配：T2 的 user 事件之后没有任何新注入行
    const evsAtEnqueue = eventsOf(env)
    const t2User = evsAtEnqueue.find((e) => e.kind === 'user' && e.turnId === 'T2')!
    assert.ok(t2User, '引导 user 事件发出时刻落链')
    assert.deepEqual(
      evsAtEnqueue.filter((e) => e.seq > t2User.seq).map((e) => e.kind),
      [],
      '入队只落 user——其后零事件（注入行是 kind=system，现在写会进 T1 后续请求）',
    )
    env.release()
    const t1End = await waitForTurnEnd(env, 'T1')
    const t2End = await waitForTurnEnd(env, 'T2')
    // 召回行：恰一条，落在 T1 收口之后
    const recalls = injectionsOf(env, 'memory-recall')
    assert.equal(recalls.length, 1, '排队回合有召回（旧形态：排队 T2 召回 0）')
    assert.ok(recalls[0]!.seq > t1End.seq, '召回在当前回合收口之后落链（不污染 T1）')
    assert.equal(recalls[0]!.turnId, 'system')
    const hits = (recalls[0]!.meta as Record<string, unknown>)['hits'] as Array<{ matchedKeys: string[] }>
    assert.deepEqual(hits.map((h) => h.matchedKeys[0]), ['回归'], '命中入队文本的关键词（按 T2 正文召回，非 T1）')
    // 当前回合零污染：入队之后的 T1 后续请求体不含排队 user / T2 的召回行
    //（T1 自己的首轮索引行本就列出全部记忆正文——按「召回行原文整条」与「注入行条数」比对，不按子串）
    const t1Reqs = reqsOf(env, 'T1')
    assert.equal(t1Reqs.length, 2, 'T1 两步请求（挂起续轮）')
    const t1First = t1Reqs[0]!.messages
    const t1Second = t1Reqs[1]!.messages
    assert.ok(!t1Second.some((m) => m.role === 'user' && m.content === '请帮我安排回归测试'), 'T1 后续请求不含排队 user（D-47 投影隔离）')
    assert.ok(!t1Second.some((m) => m.content === recalls[0]!.payload), 'T1 后续请求不含 T2 的召回行')
    assert.equal(t1Second.filter((m) => m.role === 'system').length, t1First.filter((m) => m.role === 'system').length, '入队前后 T1 的 system 行数不变（零新注入）')
    // 排队回合自己的首个请求：user 正文 + 召回行都在
    const t2First = reqsOf(env, 'T2')[0]!
    assert.ok(t2First.messages.some((m) => m.role === 'user' && m.content === '请帮我安排回归测试'), 'T2 首个请求含其 user 正文')
    assert.ok(t2First.messages.some((m) => m.role === 'system' && String(m.content).includes('回归测试偏好先跑 smoke')), 'T2 首个请求含召回行')
    assert.ok(t2First.atSeq > recalls[0]!.seq, '装配先于 T2 首个请求')
    // 与普通回合逐键等价：随后一个普通回合的召回行，meta 键集与计数口径一致
    const t3 = await send(env, '再聊聊回归', true)
    const t3End = await waitForTurnEnd(env, t3.turnId)
    assert.ok(t3End.seq > t2End.seq)
    const all = injectionsOf(env, 'memory-recall')
    assert.equal(all.length, 2)
    assert.deepEqual(Object.keys(all[0]!.meta as Record<string, unknown>).sort(), Object.keys(all[1]!.meta as Record<string, unknown>).sort(), '排队回合与普通回合的召回行 meta 键集一致')
    assert.equal((all[0]!.meta as Record<string, unknown>)['count'], (all[1]!.meta as Record<string, unknown>)['count'])
    assert.equal(injectionsOf(env, 'memory-index').length, 1, '索引仍首轮常驻（排队回合不重注）')
  } finally {
    env.svc.dispose()
  }
})

test('S-05-2 persona 实时跟随覆盖排队回合：T2 执行中改设置 → 排队 T3 带最新指令，T2 后续请求不带', async () => {
  const env = await boot(makeEnv({ holdTurn: 'T2' }))
  try {
    // 预热回合 T1：旧指令作为首轮 persona 注入落链
    await env.svc.dispatch('personalization:set', { customPrompt: '旧指令：回答保持简洁' })
    const t0 = await send(env, '预热')
    assert.equal(t0.turnId, 'T1')
    await waitForTurnEnd(env, 'T1')
    const t1 = await send(env, '第二问')
    assert.equal(t1.turnId, 'T2')
    await waitForRequest(env, 'T2')
    const personaBefore = injectionsOf(env, 'persona')
    assert.equal(personaBefore.length, 1, '预热回合注入了旧指令')
    await env.svc.dispatch('personalization:set', { customPrompt: '新指令：回答前先给一行结论' })
    const s2 = await send(env, '排队的问题')
    assert.equal(s2.steer, true)
    assert.equal(s2.turnId, 'T3')
    // 入队时刻不写 persona（改设置 + 入队都不落注入行）
    assert.equal(injectionsOf(env, 'persona').length, 1, '入队不提前写 persona 注入')
    env.release()
    const t2End = await waitForTurnEnd(env, 'T2')
    await waitForTurnEnd(env, 'T3')
    const personas = injectionsOf(env, 'persona')
    assert.equal(personas.length, 2, '排队回合对账出设置变更 → 追加新注入')
    assert.ok(String(personas[1]!.payload).includes('新指令：回答前先给一行结论'), '排队回合带最新指令')
    assert.ok(personas[1]!.seq > t2End.seq, '新注入落在当前回合收口之后')
    const t2Second = reqsOf(env, 'T2')[1]!.messages
    assert.ok(!t2Second.some((m) => m.content === personas[1]!.payload), '当前回合后续请求不受后续排队/设置变更污染')
    assert.ok(JSON.stringify(reqsOf(env, 'T3')[0]!.messages).includes('新指令：回答前先给一行结论'), 'T3 首个请求带最新指令')
  } finally {
    env.svc.dispose()
  }
})

test('S-05-3 发送选项冻结：逐条按入队时刻的 memoryInject 消费（false 不召回、true 召回，互不串）', async () => {
  const env = await boot(makeEnv({ holdTurn: 'T1' }))
  try {
    await seedMemory(env)
    await send(env, '第一问', false) // T1 关记忆注入（首轮索引也不注入）
    await waitForRequest(env, 'T1')
    const s2 = await send(env, '回归相关但入队时关闭', false)
    const s3 = await send(env, '回归相关且入队时开启', true)
    assert.ok(s2.steer && s3.steer)
    env.release()
    const t1End = await waitForTurnEnd(env, 'T1')
    const t2End = await waitForTurnEnd(env, 'T2')
    await waitForTurnEnd(env, 'T3')
    const recalls = injectionsOf(env, 'memory-recall')
    assert.equal(recalls.length, 1, '恰一条召回——属 T3（入队时 memoryInject=true）')
    assert.ok(recalls[0]!.seq > t2End.seq, '召回在 T2 收口之后（T2 按冻结的 false 不召回）')
    assert.ok(!JSON.stringify(reqsOf(env, 'T2')[0]!.messages).includes('回归测试偏好先跑 smoke'), 'T2 请求无召回')
    assert.ok(JSON.stringify(reqsOf(env, 'T3')[0]!.messages).includes('回归测试偏好先跑 smoke'), 'T3 请求有召回')
    // 首轮索引挂在首个 memoryInject=true 的回合（T3）——同在 T2 收口之后，T2 请求不带
    const idx = injectionsOf(env, 'memory-index')
    assert.equal(idx.length, 1)
    assert.ok(idx[0]!.seq > t2End.seq)
    assert.ok(!JSON.stringify(reqsOf(env, 'T2')[0]!.messages).includes('回归测试偏好先跑 smoke'), 'T2 请求无索引/召回行')
    assert.ok(t1End.seq < t2End.seq)
  } finally {
    env.svc.dispose()
  }
})

test('S-05-4 装配失败 = 正常 error 收口：排队回合附件读取失败 → turnEnd error + stage prepare，队列暂停；显式继续后下一条各自装配', async () => {
  // 0.24.0 / ZS-1 语义变更登记：旧断言 = T2 失败后 T3「照常接续」、同样 error 收口（队列逐条烧完）；
  // 现 = error 收口即暂停队列，T3 留待显式【继续队列】——续跑后仍各自装配、各自成败（原判据保留）
  const env = await boot(makeEnv({ holdTurn: 'T1' }))
  try {
    const notes = join(env.root, 'notes.txt')
    writeFileSync(notes, '附件全文内容 XYZ-ATTACH', 'utf8')
    await send(env, '第一问')
    await waitForRequest(env, 'T1')
    // T1 装配之后才登记的附件：T1 不注入（未赶上装配），留给下一个装配点
    await env.svc.dispatch('attachment:add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, paths: [notes] })
    const s2 = await send(env, '排队二')
    const s3 = await send(env, '排队三')
    assert.ok(s2.steer && s3.steer)
    assert.equal(injectionsOf(env, 'attachment').length, 0, 'T1 执行中不注入（未到装配点）')
    // 轮到 T2 之前附件文件消失 → T2 的装配读取失败
    rmSync(notes)
    assert.equal(existsSync(notes), false)
    env.release()
    const t1End = await waitForTurnEnd(env, 'T1')
    const t2End = await waitForTurnEnd(env, 'T2')
    const meta = t2End.meta as Record<string, unknown>
    assert.equal(meta['reason'], 'error', '装配失败由内核收口为 error（桌面不私补 turnEnd）')
    assert.match(String(meta['detail']), /CAR-E-DESKTOP: 附件读取失败/, '错误原文进 turnEnd detail')
    assert.equal(meta['stage'], 'prepare', '装配失败可分型（内核 1.27.4 stage=prepare）')
    assert.equal(env.calls.includes('T2'), false, '装配失败 = 零模型调用')
    assert.ok(t2End.seq > t1End.seq)
    assert.ok(
      eventsOf(env).some((e) => e.turnId === 'T2' && e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'settlement'),
      'settlement 回执在场（正常收口序）',
    )
    // 0.24.0：error 收口 = 队列暂停——T3 留链不接续（同一故障多半复现，不逐条烧完）
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(eventsOf(env).some((e) => e.kind === 'turnEnd' && e.turnId === 'T3'), false, 'T2 失败后 T3 未被接续')
    assert.equal(env.calls.includes('T3'), false)
    const paused = runtimePushes(env).at(-1)!
    assert.equal(paused.activeTurnId, null, '队列暂停——空闲（非运行中）')
    assert.equal(paused.queuePaused, true, '暂停显式下发')
    assert.deepEqual(paused.queue.map((q) => q.turnId), ['T3'], 'T3 留链')
    assert.equal(paused.phase, 'idle', '内核可落链的 error 不进 lastFault（故障态不冒充）')
    // 显式继续：T3 各自装配——附件仍在册且文件仍缺失 → 同样 fail-visible 收口（每条排队各自成败）
    const resumed = (await env.svc.dispatch('turn:resume', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as { ok: boolean; resumed: number }
    assert.deepEqual(resumed, { ok: true, resumed: 1 })
    const t3End = await waitForTurnEnd(env, 'T3')
    assert.equal((t3End.meta as Record<string, unknown>)['reason'], 'error')
    assert.equal((t3End.meta as Record<string, unknown>)['stage'], 'prepare')
    assert.equal(env.calls.includes('T3'), false, 'T3 同样零模型调用')
    assert.ok(t3End.seq > t2End.seq, 'T3 在 T2 之后经显式继续被泵接续')
    const last = runtimePushes(env).at(-1)!
    assert.equal(last.activeTurnId, null, '队列排空后空闲')
    assert.equal(last.phase, 'idle')
    assert.equal(last.queuePaused, false, '队列已空 = 无可暂停之物')
    // 撤销失效附件后恢复：新回合正常装配执行
    await env.svc.dispatch('attachment:remove', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, path: notes })
    const t4 = await send(env, '撤销附件后再问')
    assert.equal(t4.steer, undefined, '队列已空 → 普通路径直接开跑')
    const t4End = await waitForTurnEnd(env, t4.turnId)
    assert.equal((t4End.meta as Record<string, unknown>)['reason'], 'completed', '失效附件撤销后装配恢复正常')
    assert.equal(env.calls.includes(t4.turnId), true)
  } finally {
    env.svc.dispose()
  }
})

test('S-05-5 附件全文：登记于当前回合装配之后 → 不进当前回合，排队回合执行时注入', async () => {
  const env = await boot(makeEnv({ holdTurn: 'T1' }))
  try {
    const notes = join(env.root, 'guide.txt')
    writeFileSync(notes, '附件全文内容 ABC-GUIDE', 'utf8')
    await send(env, '第一问')
    await waitForRequest(env, 'T1')
    await env.svc.dispatch('attachment:add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, paths: [notes] })
    const s2 = await send(env, '排队读附件')
    assert.equal(s2.steer, true)
    assert.equal(injectionsOf(env, 'attachment').length, 0, '入队/登记时刻不注入')
    env.release()
    const t1End = await waitForTurnEnd(env, 'T1')
    await waitForTurnEnd(env, 'T2')
    const att = injectionsOf(env, 'attachment')
    assert.equal(att.length, 1, '排队回合装配注入附件全文')
    assert.ok(att[0]!.seq > t1End.seq, '注入落在 T1 收口之后')
    assert.ok(!JSON.stringify(reqsOf(env, 'T1')[1]!.messages).includes('ABC-GUIDE'), 'T1 后续请求不含附件')
    assert.ok(JSON.stringify(reqsOf(env, 'T2')[0]!.messages).includes('ABC-GUIDE'), 'T2 首个请求含附件全文')
  } finally {
    env.svc.dispose()
  }
})

test('S-05-6 自动压缩覆盖排队回合：compact 落在当前回合收口之后、本回合首个请求之前；排队 user 在保护段内不被折叠', async () => {
  const env = await boot(
    makeEnv({
      holdTurn: 'T2',
      extraLinesWhileHeld: 30, // T2 执行期间链增长越过事件阈值——压缩只能在 T3 轮到执行时触发
      carConfig:
        "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { enabled: true, thresholdEvents: 20, protectLastTurns: 2 } } }\n",
    }),
  )
  try {
    const t1 = await send(env, '预热') // T1：无可折叠区间之外的历史——使后续压缩区间非空
    assert.equal(t1.turnId, 'T1')
    await waitForTurnEnd(env, 'T1')
    const t2 = await send(env, '第二问')
    assert.equal(t2.turnId, 'T2')
    await waitForRequest(env, 'T2')
    const s3 = await send(env, '排队三')
    assert.equal(s3.steer, true)
    assert.equal(s3.turnId, 'T3')
    env.release()
    const t2End = await waitForTurnEnd(env, 'T2')
    await waitForTurnEnd(env, 'T3')
    const compacts = eventsOf(env).filter((e) => e.kind === 'compact')
    assert.equal(compacts.length, 1, '恰一次压缩')
    assert.ok(compacts[0]!.seq > t2End.seq, '压缩落在当前回合收口之后（不在 T2 执行期间）')
    const t3First = reqsOf(env, 'T3')[0]!
    assert.ok(t3First.atSeq > compacts[0]!.seq, '压缩先于 T3 首个请求')
    const summary = String((compacts[0]!.payload as { summary: string }).summary)
    assert.deepEqual(t3First.messages[0], { role: 'system', content: summary }, 'T3 请求以折叠摘要开头')
    assert.ok(t3First.messages.some((m) => m.role === 'user' && m.content === '排队三'), '排队回合自身的 user 在保护段内（先于压缩落链也不被折叠）')
    // 当前回合的请求不含压缩（T2 收口前没有任何 compact）
    assert.ok(!reqsOf(env, 'T2').some((r) => r.messages.some((m) => m.content === summary)), 'T2 的请求不含该摘要')
  } finally {
    env.svc.dispose()
  }
})
