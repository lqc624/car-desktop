/**
 * zb28（0.24.0 批 A / 2026-12-08《ZCode会话交互借鉴与CAR桌面优化方案》ZS-1 / ZS-2 / ZS-3——
 * 用户逐项裁决全量立项）：队列可管——FIFO 收口 + 显式暂停/继续 + 排队消息撤回 + 失败回合动作。
 *
 * 背景（方案 §2.1 内核纯投影复现，s91b′ 回归登记）：停止回合后仍留在链上的排队消息——
 *   P1 泄漏进下一条新消息的请求（D-47 只隔离活跃 turn 之后的他 turn user）；
 *   P2 新消息抢在旧队列前执行（sendTurn 只看 busy）；
 *   P3 旧队列随后被泵消费，其上下文里「排队B」后紧跟的是新回合的回答——问答错位。
 *
 * 判据：
 *  - ZS-1a 停止 = 中断当前回合 + **队列显式暂停**（queuePaused 随快照下发；不再隐式「留链待下次」）；
 *  - ZS-1b 新消息不插队：凡有未闭合排队回合即入队尾——任何回合执行时它之前的排队要么已闭合要么已撤回
 *          （未执行输入泄漏在结构上消失）；空闲期后台引导（C7 唤醒）同口径；
 *  - ZS-1c 暂停的队列只有两条路：显式【继续队列】（turn:resume）/ 发送时选择「入队并继续」（resumeQueue）；
 *  - ZS-1d 内核 error 收口同样暂停（连续失败不逐条烧完队列）；正常收口照常续跑；
 *  - ZS-1f 接续闸门 = 暂停位，且仅此一个：停止后、当前回合收口前点【继续】/「入队并继续」只解除
 *          暂停，收口后照常续跑（内核停止旗标只属被停止的那个回合——不拿来当队列闸门，否则悬挂）；
 *  - ZS-1g 停止即停止：停止时队列已空，收口回调里到达的后台引导（C7）不自续——落进暂停队列，
 *          有【继续队列】入口；队列始终为空则暂停位随回合沉降自清（不残留无处可点的陈旧暂停）；
 *  - ZS-1h 空闲期后台引导 = 队列头（FIFO）：新消息排其后入队并立即续跑；
 *  - ZS-1i 「停止时队列已空、收口前」发来新消息 = 续聊意图：暂停横幅未上屏、确认条无从弹出，
 *          不得把消息落进一条用户没确认过的暂停队列；
 *  - ZS-2  撤回 = 内核 retractQueuedTurn（1.27.6 seam 出面——唯一写入点）：出队 + 投影零残留；校验
 *          错误经宿主透传且零落链；钉旧内核 = 入口显式不可用 + doctor 红行；
 *  - ZS-3  error / max-tokens / max-steps 收口的回合可重发为新回合（retryOf 校验扩展）；completed 仍拒。
 *
 * 语义变更登记（显式，非无感）：zb24-2 三条 + s6-steer S6S-2 + redbar R-v03-1 + zb24-1 S-05-4 +
 * zb24-3 宿主静态门原锁定「停止 / error 收口后新回合先跑、遗留 pending 随后（或逐条烧完）」
 * ——即 P1/P2/P3 缺陷形态，本批按 ZS-1 裁决改写为「入队尾 + 暂停 + 显式继续」。
 *
 * 内核依赖：ZS-2 各条断言内核侧行为——发布内核 1.27.5 上 red，dep 钉 1.27.6 后转绿（s91 配对）。

0.25.0 批 B（ZS-17②）改写登记：文末「ZS 静态门」里失败块动作区的可寻址断言原读 App.tsx——批 B 把消息流的
行渲染迁到 ChatStream.tsx（App 经恒稳动作面转发同一批实现），该断言改读 ChatStream.tsx 并补三条转发判据；
其余断言与判据不变。
 *
 * 登记事实（验收反转探针抓出，非本批裁决范围）：排队回合的首个请求里，自身 user 输入排在上一回合的回答
 * 之前、请求以 assistant 结尾——排队输入在发出时刻落链，内核投影按链序出消息；普通排队（无停止 / 无失败）
 * 即成立，本批的 FIFO 收口与撤回面都不触及它。可执行证据在内核 s91h；本文件只锁 user 输入的可见集合。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import type { SessionEventDTO, SessionEventPush, SessionRuntimeState, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb28-${label}-`))
}

/** 新模块按需装载：其余用例在落码前因**行为**而红（红证），不因模块缺席整体失败 */
const queueRows = (): Promise<typeof import('../src/renderer/queue-rows.ts')> => import('../src/renderer/queue-rows.ts')
const turnRetract = (): Promise<typeof import('../src/host-core/turnRetract.ts')> => import('../src/host-core/turnRetract.ts')

// ────────────── 服务级 E2E ──────────────

interface TurnSpec {
  /** 首步模型调用挂起在闸门上（制造 busy 窗口） */
  hold?: boolean
  /** 模型调用抛错（内核 error 收口） */
  fail?: string
  /** 模型返回截断（内核 max-tokens 收口） */
  length?: boolean
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
  calls: string[]
  release: (turn: string) => void
}

function makeEnv(specs: Record<string, TurnSpec> = {}): Env {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const gates = new Map<string, { gate: Promise<void>; release: () => void }>()
  for (const [t, s] of Object.entries(specs)) {
    if (!s.hold) continue
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    gates.set(t, { gate, release })
  }
  const calls: string[] = []
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: (h: SessionHandle): HostModelFn => async (): Promise<HostModelStep> => {
      const t = h.currentTurnId()
      calls.push(t)
      const s = specs[t]
      const g = gates.get(t)
      if (g) await g.gate
      if (s?.fail) throw new Error(s.fail)
      if (s?.length) {
        h.log.append('model', 'assistant', t, '半截')
        return { stopReason: 'length', text: '半截', secretsRedacted: 0 }
      }
      const text = `done:${t}`
      h.log.append('model', 'assistant', t, text)
      return { stopReason: 'stop', text, secretsRedacted: 0 }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  return { svc, ws: null!, sess: null!, root, pushes, calls, release: (turn) => gates.get(turn)!.release() }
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

const tick = (ms = 80): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface SendOpts {
  resumeQueue?: boolean
  retryOf?: { turnId: string; seq: number }
}
function send(env: Env, text: string, opts: SendOpts = {}): Promise<{ turnId: string; steer?: boolean; runtime?: SessionRuntimeState }> {
  return env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text, ...opts }) as Promise<{
    turnId: string
    steer?: boolean
    runtime?: SessionRuntimeState
  }>
}
const abort = (env: Env, expectedTurnId: string): Promise<{ ok: boolean; settled: string }> =>
  env.svc.dispatch('turn:abort', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, expectedTurnId }) as Promise<{ ok: boolean; settled: string }>
const resume = (env: Env): Promise<{ ok: boolean; resumed: number }> =>
  env.svc.dispatch('turn:resume', { workspaceId: env.ws.id, sessionId: env.sess.sessionId }) as Promise<{ ok: boolean; resumed: number }>
const retract = (env: Env, turnId: string): Promise<{ ok: true; retracted: true; seq: number }> =>
  env.svc.dispatch('turn:retract', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, turnId }) as Promise<{ ok: true; retracted: true; seq: number }>

/** 审计载入面全量事件（落盘即最新——只读取证用） */
async function auditEvents(env: Env): Promise<SessionEventDTO[]> {
  const rep = (await env.svc.dispatch('audit:report', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as { events: SessionEventDTO[] }
  return rep.events
}

/**
 * 回合 X 首个请求之前的链前缀投影里可见的 user 输入（activeTurnId 口径——X 启动时刻模型看到的输入集合）。
 * 取 turnId 的办法：拷贝事件并把 user 载荷改写为 `turnId\0原文` 再交内核投影（不在此重实现 D-47 / 撤回
 * 规则——投影永远走内核那一个函数）。只看 user 输入：排队回合「自身输入先于上一回合回答」的消息序是
 * 既有形态（内核 s91h 登记事实，非本批裁决范围），本文件对输入与回答的相对顺序不作声明。
 */
function visibleInputsBeforeTurn(events: readonly SessionEventDTO[], turnId: string): Array<{ turnId: string; text: string }> {
  const dispatch = events.find((e) => e.kind === 'system' && e.turnId === turnId && (e.payload as { type?: string } | null)?.type === 'turn/dispatch')
  assert.ok(dispatch, `链上缺 ${turnId} 的 turn/dispatch 叙事`)
  const tagged = events.slice(0, dispatch.seq + 1).map((e) => (e.kind === 'user' && typeof e.payload === 'string' ? { ...e, payload: `${e.turnId}\u0000${e.payload}` } : e))
  const prefix = SessionLog.fromEvents('zb28-proj', tagged as never)
  return prefix
    .deriveMessages(undefined, { activeTurnId: turnId })
    .filter((m) => m.role === 'user')
    .map((m) => {
      const [owner, ...rest] = String(m.content).split('\u0000')
      return { turnId: owner!, text: rest.join('\u0000') }
    })
}

function userInputsBeforeTurn(events: readonly SessionEventDTO[], turnId: string): unknown[] {
  return visibleInputsBeforeTurn(events, turnId).map((i) => i.text)
}

/** P1「未执行输入泄漏」的精确判据：X 请求里可见、且不属于 X、但在 X 派发时尚未收口的回合的输入 */
function unexecutedInputsBeforeTurn(events: readonly SessionEventDTO[], turnId: string): string[] {
  const dispatch = events.find((e) => e.kind === 'system' && e.turnId === turnId && (e.payload as { type?: string } | null)?.type === 'turn/dispatch')!
  const closedBefore = new Set(events.filter((e) => e.kind === 'turnEnd' && e.seq < dispatch.seq).map((e) => e.turnId))
  return visibleInputsBeforeTurn(events, turnId)
    .filter((i) => i.turnId !== turnId && !closedBefore.has(i.turnId))
    .map((i) => `${i.turnId}:${i.text}`)
}

/** 停止 T1 并等其收口（假模型不查 abort 旗标——completed / aborted 均合法；核心断言 = 停止续跑） */
async function stopT1(env: Env): Promise<SessionRuntimeState> {
  assert.equal((await abort(env, 'T1')).settled, 'aborted')
  env.release('T1')
  await waitForTurnEnd(env, 'T1')
  const idle = await waitForIdle(env)
  await tick()
  return idle
}

// ────────────── ZS-1：FIFO 收口 + 显式暂停 / 继续 ──────────────

test('ZS-1a 停止 = 中断当前回合 + 队列显式暂停——T2/T3 不续跑，快照 queuePaused=true 带出留链队列', async () => {
  const env = await boot(makeEnv({ T1: { hold: true } }))
  try {
    await send(env, '一')
    assert.equal((await send(env, '二')).steer, true)
    assert.equal((await send(env, '三')).steer, true)
    const idle = await stopT1(env)
    assert.deepEqual(env.calls, ['T1'], '停止后未续跑')
    assert.deepEqual(idle.queue.map((q) => q.turnId), ['T2', 'T3'])
    assert.equal(idle.queuePaused, true, '暂停显式下发（旧语义：隐式「留链待下次 sendTurn」）')
    assert.equal(idle.activeTurnId, null)
    // 暂停态稳定：不因时间推移自行续跑
    await tick(120)
    assert.deepEqual(env.calls, ['T1'], '暂停的队列不自续')
  } finally {
    env.svc.dispose()
  }
})

test('ZS-1b 停止后再发新消息不插队（P0 复现反转）：入队尾 + 保持暂停；继续后按落链序执行、未执行输入零泄漏', async () => {
  const env = await boot(makeEnv({ T1: { hold: true } }))
  try {
    await send(env, '一')
    await send(env, '二')
    await send(env, '三')
    await stopT1(env)
    const r4 = await send(env, '四')
    assert.equal(r4.turnId, 'T4')
    assert.equal(r4.steer, true, '有未闭合排队回合 → 新消息入队（不越过 T2/T3 直接开跑）')
    await tick()
    assert.deepEqual(env.calls, ['T1'], '未显式继续：入队后仍暂停')
    const idle = await waitForIdle(env)
    assert.deepEqual(idle.queue.map((q) => q.turnId), ['T2', 'T3', 'T4'], '队尾')
    assert.equal(idle.queuePaused, true)
    const r = await resume(env)
    assert.equal(r.resumed, 3, '继续队列 = 按落链序续跑全部排队回合')
    const e2 = await waitForTurnEnd(env, 'T2')
    const e3 = await waitForTurnEnd(env, 'T3')
    const e4 = await waitForTurnEnd(env, 'T4')
    assert.ok(e2.seq < e3.seq && e3.seq < e4.seq, '执行顺序 = 落链序（FIFO）')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3', 'T4'], '每回合恰执行一次')
    const done = await waitForIdle(env)
    assert.equal(done.queuePaused, false, '队列排空后暂停位清除')
    assert.deepEqual(done.queue, [])
    // 输入可见集合（P1/P2 反转）：任何回合执行时，它之前的排队回合要么已闭合、要么已撤回——
    // 请求里不存在「未执行输入」（旧形态：留链的 T2 文本进入 T3 请求）。只锁 user 输入；回答与输入的
    // 相对顺序不在声明范围（见 visibleInputsBeforeTurn 头注）
    const events = await auditEvents(env)
    assert.deepEqual(userInputsBeforeTurn(events, 'T2'), ['一', '二'], 'T2 的请求不含其后的「三」「四」')
    assert.deepEqual(userInputsBeforeTurn(events, 'T3'), ['一', '二', '三'])
    assert.deepEqual(userInputsBeforeTurn(events, 'T4'), ['一', '二', '三', '四'])
    for (const t of ['T2', 'T3', 'T4']) {
      assert.deepEqual(unexecutedInputsBeforeTurn(events, t), [], `${t} 的请求零未执行输入`)
    }
  } finally {
    env.svc.dispose()
  }
})

test('ZS-1c 入队并继续（resumeQueue）：暂停态下发送即解除暂停并续跑，无需另点继续', async () => {
  const env = await boot(makeEnv({ T1: { hold: true } }))
  try {
    await send(env, '一')
    await send(env, '二')
    await stopT1(env)
    const r = await send(env, '三', { resumeQueue: true })
    assert.equal(r.steer, true)
    assert.equal(r.runtime?.queuePaused, false, '回包快照：暂停已解除')
    await waitForTurnEnd(env, 'T2')
    await waitForTurnEnd(env, 'T3')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'])
    assert.equal((await waitForIdle(env)).queuePaused, false)
  } finally {
    env.svc.dispose()
  }
})

test('ZS-1d 内核 error 收口同样暂停队列（连续失败不逐条烧完队列）；resume 后照常续跑', async () => {
  const env = await boot(makeEnv({ T1: { fail: 'provider HTTP 400（模拟）' } }))
  try {
    await send(env, '一')
    await send(env, '二')
    await send(env, '三')
    const e1 = await waitForTurnEnd(env, 'T1')
    assert.equal((e1.meta as Record<string, unknown>)['reason'], 'error')
    const idle = await waitForIdle(env)
    await tick()
    assert.deepEqual(env.calls, ['T1'], '失败后队列未自动续跑')
    assert.deepEqual(idle.queue.map((q) => q.turnId), ['T2', 'T3'])
    assert.equal(idle.queuePaused, true)
    await resume(env)
    await waitForTurnEnd(env, 'T2')
    await waitForTurnEnd(env, 'T3')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'])
    assert.equal((await waitForIdle(env)).queuePaused, false)
  } finally {
    env.svc.dispose()
  }
})

test('ZS-1d′ 正常收口照常续跑、全程不暂停（兼容线）', async () => {
  const env = await boot(makeEnv())
  try {
    await send(env, '一')
    await send(env, '二')
    await waitForTurnEnd(env, 'T1')
    await waitForTurnEnd(env, 'T2')
    const idle = await waitForIdle(env)
    assert.deepEqual(env.calls, ['T1', 'T2'])
    assert.equal(idle.queuePaused, false)
    assert.equal(runtimePushes(env).some((r) => r.queuePaused === true), false, '无任何暂停快照')
  } finally {
    env.svc.dispose()
  }
})

// ────────────── ZS-1 句柄级（最小 deps——收口窗口内的继续 / 后台引导 / 句柄收口） ──────────────

interface HandleEnv {
  h: SessionHandle
  calls: string[]
  snapshots: SessionRuntimeState[]
  release: () => void
}

/** 首个模型调用挂起在闸门上（制造 busy 窗口）；其后回合即答 */
function makeHandleEnv(opts: { onTurnClosed?: (h: SessionHandle, n: number) => void } = {}): HandleEnv {
  const dir = tmpDir('h')
  const calls: string[] = []
  const snapshots: SessionRuntimeState[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let first = true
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
  const h = SessionHandle.createFresh({ sessionId: 'S-zb28', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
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

const ended = (env: HandleEnv, turnId: string): boolean => env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === turnId)

async function waitUntil(fn: () => boolean, what: string, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`waitUntil 超时（${what}）`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** 让 T1 起跑并停在闸门上（busy 窗口确定到位） */
async function holdAtT1(env: HandleEnv): Promise<void> {
  env.h.sendTurn('一')
  await waitUntil(() => env.calls.includes('T1'), 'T1 起跑')
}

const queueOf = (s: SessionRuntimeState): string[] => s.queue.map((q) => q.turnId)

test('ZS-1f 停止后、当前回合收口前点【继续队列】：只解除暂停，收口后照常续跑——不悬挂在不显示【继续】的假续跑上', async () => {
  const env = makeHandleEnv()
  try {
    await holdAtT1(env)
    assert.equal(env.h.sendTurn('二').steer, true)
    assert.equal(env.h.sendTurn('三').steer, true)
    assert.equal(env.h.abortTurn(), 'aborted')
    assert.equal(env.snapshots.at(-1)!.queuePaused, true, '停止即推暂停快照（收口前渲染层已见暂停态——新消息走确认条）')
    assert.deepEqual(env.h.resumeQueue(), { resumed: 2 }, '执行中：排队数不含被停止的当前回合')
    assert.equal(env.snapshots.at(-1)!.queuePaused, false, '暂停已解除（横幅不再给继续入口——故收口后必须真的续跑）')
    assert.equal(env.h.busy, true, 'T1 仍在收口途中——不另起泵（防同回合双跑）')
    env.release()
    await waitUntil(() => ['T1', 'T2', 'T3'].every((t) => ended(env, t)), '续跑')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'], '收口后按落链序续跑——每回合恰执行一次')
    const last = env.snapshots.at(-1)!
    assert.equal(last.phase, 'idle')
    assert.equal(last.queuePaused, false)
    assert.deepEqual(last.queue, [])
  } finally {
    env.h.close()
  }
})

test('ZS-1f′ 收口前「入队并继续」（resumeQueue）：新消息入队尾 + 解除暂停，收口后一并按落链序续跑', async () => {
  const env = makeHandleEnv()
  try {
    await holdAtT1(env)
    env.h.sendTurn('二')
    env.h.abortTurn()
    const r3 = env.h.sendTurn('三', { resumeQueue: true })
    assert.equal(r3.steer, true)
    assert.equal(r3.turnId, 'T3', '入队尾（不插到 T2 前）')
    assert.equal(env.snapshots.at(-1)!.queuePaused, false)
    env.release()
    await waitUntil(() => ['T1', 'T2', 'T3'].every((t) => ended(env, t)), '续跑')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'])
    assert.equal(env.snapshots.at(-1)!.phase, 'idle')
  } finally {
    env.h.close()
  }
})

test('ZS-1g 停止即停止：停止时队列已空，收口回调里到达的后台引导（C7）不自续——落进暂停队列待显式继续', async () => {
  // 后台任务恰在被停止的回合收口时完成：唤醒引导 append 在收口回调里（zb17-c7 的 flush 挂点）
  const env = makeHandleEnv({ onTurnClosed: (h, n) => { if (n === 1) h.steer('后台任务完成') } })
  try {
    await holdAtT1(env)
    env.h.abortTurn()
    env.release()
    await waitUntil(() => !env.h.busy && ended(env, 'T1'), 'T1 收口')
    await tick(60)
    assert.deepEqual(env.calls, ['T1'], '被停止的回合收口后不自动起新回合烧 token')
    const last = env.snapshots.at(-1)!
    assert.deepEqual(queueOf(last), ['T2'], '引导留链（不静默吞）')
    assert.equal(last.queuePaused, true, '以暂停态上屏——有【继续队列】入口，而非无处可点的待取回')
    assert.deepEqual(env.h.resumeQueue(), { resumed: 1 })
    await waitUntil(() => ended(env, 'T2'), '显式后续跑')
    assert.deepEqual(env.calls, ['T1', 'T2'])
  } finally {
    env.h.close()
  }
})

test('ZS-1h 停止时队列已空：暂停位随回合沉降自清；其后空闲期到达的后台引导 = 队列头（FIFO），新消息排其后入队即续跑', async () => {
  const env = makeHandleEnv()
  try {
    await holdAtT1(env)
    env.h.abortTurn()
    env.release()
    await waitUntil(() => !env.h.busy && ended(env, 'T1'), 'T1 收口')
    await tick(60)
    assert.deepEqual(env.calls, ['T1'])
    // 空闲期后台引导（C7 唤醒——非本句柄入队，无冻结选项）：不自跑（不即时烧 token），是暂停位不得残留
    assert.deepEqual(env.h.steer('后台任务完成'), { turnId: 'T2' })
    const idle = env.h.runtimeState(0)
    assert.deepEqual(queueOf(idle), ['T2'])
    assert.equal(idle.queuePaused, false, '上一次停止时队列已空——暂停位已沉降清除（不残留陈旧暂停）')
    assert.deepEqual(env.calls, ['T1'], '空闲期引导不自跑')
    const r3 = env.h.sendTurn('三')
    assert.equal(r3.turnId, 'T3')
    assert.equal(r3.steer, true, '有未闭合引导 → 新消息入队尾（旧：新回合先跑、其请求里夹着这条未答引导）')
    await waitUntil(() => ended(env, 'T2') && ended(env, 'T3'), '逐条消费')
    assert.deepEqual(env.calls, ['T1', 'T2', 'T3'], '引导先、新消息后（FIFO）；入队即起泵，无需另点继续')
    const last = env.snapshots.at(-1)!
    assert.equal(last.phase, 'idle')
    assert.equal(last.queuePaused, false)
    assert.deepEqual(last.queue, [])
  } finally {
    env.h.close()
  }
})

test('ZS-1i 停止时队列已空、收口前发来新消息 = 续聊意图：不落进用户没确认过的暂停队列', async () => {
  const env = makeHandleEnv()
  try {
    await holdAtT1(env)
    env.h.abortTurn()
    // 暂停横幅只在有排队回合时显示——此刻队列为空，渲染层无横幅亦无确认条，这条消息是直接发出的
    const r2 = env.h.sendTurn('二')
    assert.equal(r2.steer, true, 'T1 仍在收口途中 → 入队')
    assert.equal(env.h.runtimeState(0).queuePaused, false, '暂停位解除（队列非空却不上屏暂停 = 等于一条无处确认的暂停队列）')
    env.release()
    await waitUntil(() => ended(env, 'T1') && ended(env, 'T2'), '续聊')
    assert.deepEqual(env.calls, ['T1', 'T2'], '收口后新消息照常执行')
    assert.equal(env.snapshots.at(-1)!.phase, 'idle')
  } finally {
    env.h.close()
  }
})

test('ZS-1j 句柄收口后泵不再起跑排队回合（store 已关——不在已关闭句柄上续跑，也不抛未处理拒绝）', async () => {
  const env = makeHandleEnv()
  env.h.sendTurn('一')
  assert.equal(env.h.sendTurn('二').steer, true)
  env.h.close()
  env.release()
  await waitUntil(() => !env.h.busy, '忙态落定')
  // 已关闭句柄上的显式续跑（纵深防线：宿主侧 requireAliveHandle 之外，泵自己的最后一道——
  // 旧实现靠 close() 置停止旗标 + 泵首行 while(!aborted) 挡下；闸门改单一暂停位后由 closed 承接）。
  // resumed=2：T1 收口途中 store 已关 → 无 turnEnd（故障回合仍是未闭合 user，如实排在队首）+ T2
  assert.deepEqual(env.h.resumeQueue(), { resumed: 2 })
  await tick(60)
  assert.deepEqual(env.calls, ['T1'], 'T1 不重跑、T2 未在已关闭句柄上起跑（无未处理拒绝）')
})

// ────────────── ZS-2：排队消息撤回（内核 1.27.6 retractQueuedTurn） ──────────────

test('ZS-2a 撤回排队消息：turn/retract 叙事落链 + 出队 + 不再执行 + 其后回合请求零残留', async () => {
  const env = await boot(makeEnv({ T1: { hold: true } }))
  try {
    await send(env, '一')
    const t2 = await send(env, '二')
    await send(env, '三')
    const before = eventsOf(env).length
    const r = await retract(env, 'T2')
    assert.equal(r.retracted, true)
    const events = eventsOf(env)
    assert.equal(events.length, before + 1, '撤回 = 恰追加一条叙事（user 事件本体不改写）')
    const narrative = events.at(-1)!
    assert.equal(narrative.kind, 'system')
    assert.equal(narrative.turnId, 'T2')
    assert.deepEqual(narrative.payload, { type: 'turn/retract', turnId: 'T2', seq: r.seq })
    assert.equal(events.some((e) => e.kind === 'user' && e.turnId === 'T2' && e.seq === r.seq), true, 'seq 锚定被撤回的 user 事件')
    assert.deepEqual(runtimePushes(env).at(-1)!.queue.map((q) => q.turnId), ['T3'], '运行时队列即时出队（T1 仍在执行——取最新快照）')
    env.release('T1')
    await waitForTurnEnd(env, 'T1')
    await waitForTurnEnd(env, 'T3')
    assert.deepEqual(env.calls, ['T1', 'T3'], 'T2 永不执行')
    const all = await auditEvents(env)
    assert.equal(all.some((e) => e.kind === 'turnEnd' && e.turnId === 'T2'), false, '撤回回合永不闭合（不伪造 turnEnd）')
    assert.equal(all.some((e) => e.kind === 'system' && e.turnId === 'T2' && (e.payload as { type?: string })?.type === 'turn/dispatch'), false, '撤回回合无派发叙事')
    assert.deepEqual(userInputsBeforeTurn(all, 'T3'), ['一', '三'], 'T3 的请求不含已撤回的「二」')
    assert.deepEqual(unexecutedInputsBeforeTurn(all, 'T3'), [], '撤回后 T3 请求零未执行输入（撤回的 T2 也不算「未执行」——已作废）')
  } finally {
    env.svc.dispose()
  }
})

test('ZS-2b 撤回校验经宿主透传 fail-visible 且零落链：运行中 / 不存在 / 重复 / 已收口', async () => {
  const env = await boot(makeEnv({ T1: { hold: true } }))
  try {
    await send(env, '一')
    await send(env, '二')
    await send(env, '三')
    const count = (): number => eventsOf(env).length
    const n0 = count()
    await assert.rejects(() => retract(env, 'T1'), /CAR-E-RETRACT-DISPATCHED/, '运行中的回合不可撤回（已派发）')
    await assert.rejects(() => retract(env, 'T9'), /CAR-E-RETRACT-NOTFOUND/)
    await retract(env, 'T2')
    const n1 = count()
    await assert.rejects(() => retract(env, 'T2'), /CAR-E-RETRACT-DUPLICATE/)
    assert.equal(count(), n1, '重复撤回零落链')
    assert.equal(n1, n0 + 1, '仅成功那次落链')
    env.release('T1')
    await waitForTurnEnd(env, 'T1')
    await waitForTurnEnd(env, 'T3')
    const n2 = count()
    await assert.rejects(() => retract(env, 'T3'), /CAR-E-RETRACT-CLOSED/, '已执行收口的回合不可撤回')
    assert.equal(count(), n2)
  } finally {
    env.svc.dispose()
  }
})

test('ZS-2c 暂停队列逐条撤回至空 → 队列清空后新消息走普通路径直接开跑', async () => {
  const env = await boot(makeEnv({ T1: { hold: true } }))
  try {
    await send(env, '一')
    await send(env, '二')
    await send(env, '三')
    await stopT1(env)
    await retract(env, 'T2')
    await retract(env, 'T3')
    const idle = await waitForIdle(env)
    assert.deepEqual(idle.queue, [], '队列已清空')
    const r4 = await send(env, '四')
    assert.equal(r4.steer, undefined, '无未闭合排队回合 → 普通路径直接开跑')
    await waitForTurnEnd(env, 'T4')
    assert.deepEqual(env.calls, ['T1', 'T4'])
    assert.equal((await waitForIdle(env)).queuePaused, false)
  } finally {
    env.svc.dispose()
  }
})

test('ZS-2d 钉旧内核（无 retractQueuedTurn）：入口显式不可用 + doctor 红行——禁自写叙事、禁静默可用', async () => {
  const { kernelRetractQueuedTurn, RETRACT_NEEDS_KERNEL, retractDoctorRow } = await turnRetract()
  const legacyNs = { SessionLog: SessionLog } // 1.27.5 形态：无 retractQueuedTurn
  assert.equal(kernelRetractQueuedTurn(legacyNs as never), null, '缺席 = null（命名空间取用——模块链不断）')
  assert.match(RETRACT_NEEDS_KERNEL, /1\.27\.6/)
  const red = retractDoctorRow(legacyNs as never)
  assert.equal(red.ok, false, '钉旧内核 = 红行如实陈述')
  assert.match(red.detail, /retractQueuedTurn/)
  assert.equal(retractDoctorRow(await import('@lqc123qwe/car-runtime')).ok, true, '当前内核在位 = 绿行')
  assert.equal(typeof kernelRetractQueuedTurn(await import('@lqc123qwe/car-runtime')), 'function')
})

// ────────────── ZS-3：失败 / 截断回合的动作 ──────────────

test('ZS-3a error 收口的回合可重发为新回合（retryOf 校验扩展）：turn/retry 叙事锚定来源、原链不改写', async () => {
  const env = await boot(makeEnv({ T1: { fail: 'provider HTTP 400（模拟）' } }))
  try {
    const t1 = await send(env, '一')
    const e1 = await waitForTurnEnd(env, 'T1')
    assert.equal((e1.meta as Record<string, unknown>)['reason'], 'error')
    const src = eventsOf(env).find((e) => e.kind === 'user' && e.turnId === 'T1')!
    const r = await send(env, '一', { retryOf: { turnId: t1.turnId, seq: src.seq } })
    assert.equal(r.turnId, 'T2')
    await waitForTurnEnd(env, 'T2')
    const all = await auditEvents(env)
    const retry = all.find((e) => e.kind === 'system' && e.turnId === 'T2' && (e.payload as { type?: string })?.type === 'turn/retry')
    assert.ok(retry, 'turn/retry 叙事在链')
    assert.deepEqual((retry!.payload as Record<string, unknown>).retryOfTurnId, 'T1')
    assert.equal(all.some((e) => e.kind === 'turnEnd' && e.turnId === 'T1' && (e.meta as Record<string, unknown>)['reason'] === 'error'), true, '原失败收口不改写')
    assert.deepEqual(env.calls, ['T1', 'T2'])
  } finally {
    env.svc.dispose()
  }
})

test('ZS-3b max-tokens 截断收口的回合可直接重发为 T2（2026-12-19 Q-CR7：截断不再自动续，回到 0.24 语义）；completed 回合仍拒', async () => {
  const env = await boot(makeEnv({ T1: { length: true } }))
  try {
    const t1 = await send(env, '一')
    const e1 = await waitForTurnEnd(env, 'T1')
    assert.equal((e1.meta as Record<string, unknown>)['reason'], 'max-tokens')
    const seq = eventsOf(env).find((e) => e.kind === 'user' && e.turnId === 'T1')!.seq
    // 2026-12-19 Q-CR7（采 DSH 口径）：输出截断不再自动续——用户的重发就是下一个回合（T2），
    // 不再有「自动段先行、重发变 T3」的叠加
    assert.equal((await send(env, '一', { retryOf: { turnId: 'T1', seq } })).turnId, 'T2')
    await waitForTurnEnd(env, 'T2')
    const n = eventsOf(env).length
    const t2User = eventsOf(env).find((e) => e.kind === 'user' && e.turnId === 'T2')!
    await assert.rejects(() => send(env, '二', { retryOf: { turnId: 'T2', seq: t2User.seq } }), /不可重发（T2 reason=completed）/, 'completed 回合不可重发')
    assert.equal(eventsOf(env).length, n, '拒绝零落链')
    assert.equal(t1.turnId, 'T1')
  } finally {
    env.svc.dispose()
  }
})

// ────────────── 渲染层纯函数（buildChatItems 数据源——零运行时依赖） ──────────────

interface Ev {
  kind: string
  turnId: string
  seq: number
  payload: unknown
  meta?: Record<string, unknown> | null
}
const user = (turnId: string, seq: number, text: string): Ev => ({ kind: 'user', turnId, seq, payload: text })
const end = (turnId: string, seq: number, meta: Record<string, unknown>): Ev => ({ kind: 'turnEnd', turnId, seq, payload: null, meta })
const narrative = (turnId: string, seq: number, type: string, extra: Record<string, unknown> = {}): Ev => ({ kind: 'system', turnId, seq, payload: { type, turnId, ...extra } })

test('ZS-2e retractedTurnsOf：渲染层已撤回回合派生——与内核单点规则同形（叙事归属回合 + payload.type）', async () => {
  const { retractedTurnsOf } = await queueRows()
  const events: Ev[] = [user('T1', 0, '一'), end('T1', 1, { reason: 'completed' }), user('T2', 2, '二'), narrative('T2', 3, 'turn/retract', { seq: 2 }), user('T3', 4, '三')]
  assert.deepEqual([...retractedTurnsOf(events)], ['T2'])
  assert.deepEqual([...retractedTurnsOf(events.slice(0, 3))], [], '前缀派生（叙事之前 = 尚未撤回）')
  assert.deepEqual([...retractedTurnsOf([user('T1', 0, '一'), narrative('T1', 1, 'turn/dispatch')])], [], '其它叙事不误判')
  assert.deepEqual([...retractedTurnsOf([])], [])
})

test('ZS-3c failedTurnRetryOf：error / max-tokens 收口回合 → 重发数据源（turnId / seq / 原文）；其它收口不进', async () => {
  const { failedTurnRetryOf } = await queueRows()
  const events: Ev[] = [
    user('T1', 0, '第一问'), end('T1', 1, { reason: 'completed' }),
    user('T2', 2, '第二问'), end('T2', 3, { reason: 'error', detail: 'max-steps' }),
    user('T3', 4, '第三问'), end('T3', 5, { reason: 'max-tokens' }),
    user('T4', 6, '第四问'), end('T4', 7, { reason: 'aborted' }),
    user('T5', 8, '半截'),
  ]
  assert.deepEqual(failedTurnRetryOf(events, 'T1'), null, 'completed 不进重发面')
  assert.deepEqual(failedTurnRetryOf(events, 'T2'), { turnId: 'T2', seq: 2, text: '第二问' })
  assert.deepEqual(failedTurnRetryOf(events, 'T3'), { turnId: 'T3', seq: 4, text: '第三问' })
  assert.equal(failedTurnRetryOf(events, 'T4'), null, '用户主动停止不是失败——走恢复重发/直接续聊')
  assert.equal(failedTurnRetryOf(events, 'T9'), null)
})

test('ZS-1e queueBannerOf：暂停 / 续跑中 / 无队列三态（渲染层横幅显隐数据源——纯派生）', async () => {
  const { queueBannerOf } = await queueRows()
  const rt = (activeTurnId: string | null, queue: string[], queuePaused?: boolean): SessionRuntimeState =>
    ({ workspaceId: 'ws', sessionId: 's', hostEpoch: 1, rev: 1, phase: activeTurnId ? 'running' : 'idle', activeTurnId, activeSince: null, queue: queue.map((turnId) => ({ turnId, seq: 0, enqueuedAt: 0 })), pendingAuthz: [], pendingQuestions: [], ...(queuePaused !== undefined ? { queuePaused } : {}), ts: 0 }) as SessionRuntimeState
  assert.deepEqual(queueBannerOf(null), { show: false, paused: false, count: 0 })
  assert.deepEqual(queueBannerOf(rt(null, [])), { show: false, paused: false, count: 0 }, '无队列不显横幅（暂停位残留也不显）')
  assert.deepEqual(queueBannerOf(rt('T1', ['T2', 'T3'])), { show: true, paused: false, count: 2 }, '执行中排队 = 续跑提示（既有口径）')
  assert.deepEqual(queueBannerOf(rt(null, ['T2'], true)), { show: true, paused: true, count: 1 }, '暂停队列')
  assert.deepEqual(queueBannerOf(rt(null, ['T2'], undefined)), { show: true, paused: false, count: 1 }, '旧宿主无 queuePaused 键 = 不暂停（向后兼容）')
})

test('ZS 静态门：App.tsx 接线——暂停横幅继续钮 / 待执行气泡撤回编辑 / 发送确认条 / 失败块三动作 / 已撤回置灰', async () => {
  const { readFileSync } = await import('node:fs')
  const { dirname, join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const renderer = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'renderer')
  const src = readFileSync(join(renderer, 'App.tsx'), 'utf8')
  assert.match(src, /turnResume\(/, '【继续队列】接线 turn:resume')
  assert.match(src, /turnRetract\(/, '【撤回】接线 turn:retract')
  assert.match(src, /resumeQueue:\s*true/, '「入队并继续」接线')
  assert.match(src, /queueBannerOf\(/, '横幅显隐走纯函数（禁散落推断）')
  assert.match(src, /retractedTurnsOf\(/, '已撤回态走纯函数派生')
  assert.match(src, /failedTurnRetryOf\(/, '失败块重发数据源走纯函数')
  assert.match(src, /data-testid="queue-paused-banner"/, '暂停横幅可寻址')
  assert.match(src, /data-testid="send-queue-confirm"/, '发送确认条可寻址')
  // 0.25.0 批 B（ZS-17②）登记（显式语义变更，非无感）：消息流的行渲染自 App.tsx 迁 ChatStream.tsx——App 经
  // 恒稳的 ChatStreamActions 转发同一批实现（turnRetract / resumeQueue / sendText 接线点不变）；失败块动作区
  // 的可寻址标记随迁，判据不变（原断言读 App.tsx）
  const stream = readFileSync(join(renderer, 'ChatStream.tsx'), 'utf8')
  assert.match(src, /<ChatStream\s/, 'App 挂载 ChatStream（消息流行渲染唯一入口）')
  assert.match(stream, /data-testid="turn-failed-actions"/, '失败块动作区可寻址（0.25.0 起在 ChatStream.tsx）')
  assert.match(stream, /actions\.sendText\('继续'\)/, '【继续】仍走 sendText（与手打「继续」同形态）')
  assert.match(stream, /actions\.retryFailedTurn\(item\.failActions!\.retry\)/, '【重发为新回合】仍走 retryFailedTurn')
  assert.match(stream, /actions\.retractQueued\(item\.turnId\)/, '【撤回】仍走 retractQueued')
  // 忙态唯一写权不变（批 C 静态门延续）：本批不引入任何本地忙态推断
  assert.doesNotMatch(src, /setBusy\(/)
})
