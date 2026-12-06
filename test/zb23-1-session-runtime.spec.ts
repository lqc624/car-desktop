/**
 * zb23-1（0.23.0 批 B / 2026-12-04 会话交互复核 S-03 + S-04）：可恢复交互——宿主级行为。
 *
 * 宿主公共 API 驱动；内核 runTurn 真跑，仅模型回调注入假脚本（ask-user.spec 同款挂具）。
 *
 * 判据（复核 §4 批 B / §5 矩阵）：
 *  - 提问 × 重载：ask_user 挂起后 session:open → runtime 返回同一张卡；作答只完成原 waiter 一次
 *  - 授权 × 重载：授权卡随 open 重建；镜像超时后卡从快照消失
 *  - 队列快照：引导排队逐条可见；T1→T2 续跑无假 idle
 *  - 子链卡归父快照
 *  - 宿主重启：提问挂起中进程消失 → 新代次重开 = 空闲零卡 + interrupted 补记；不自动重放副作用
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { IpcPushTopic, type AuthzPendingPush, type QuestionPendingPush, type QuestionResolvedPush, type SessionEventDTO, type SessionEventPush, type SessionOpenResult, type SessionRuntimeState, type WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb23-${label}-`))
}

/** 复刻 chatStep 落链行为：assistant 文本非空即 append */
function emitAssistant(h: SessionHandle, s: HostModelStep): HostModelStep {
  if (typeof s.text === 'string' && s.text.length > 0) h.log.append('model', 'assistant', h.currentTurnId(), s.text)
  return s
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
}

interface EnvOpts {
  authzTimeoutMs?: number
  hostEpoch?: number
  childModelFnOverride?: (o: ChildModelFnOpts) => HostModelFn
  /** 宿主重启场景：复用上一代次的目录 */
  userData?: string
  root?: string
}

async function makeEnv(script: (h: SessionHandle) => HostModelFn, opts: EnvOpts = {}): Promise<Env> {
  const userData = opts.userData ?? tmpDir('ud')
  const root = opts.root ?? tmpDir('ws')
  if (!opts.root) {
    writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  }
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: opts.authzTimeoutMs ?? 120_000,
    modelFnOverride: script,
    ...(opts.hostEpoch !== undefined ? { hostEpoch: opts.hostEpoch } : {}),
    ...(opts.childModelFnOverride ? { childModelFnOverride: opts.childModelFnOverride } : {}),
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes }
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === IpcPushTopic.SessionEvent).map((m) => (m.payload as SessionEventPush).event)
}

function runtimeOf(env: Env): SessionRuntimeState[] {
  return env.pushes.filter((m) => m.topic === IpcPushTopic.SessionRuntime).map((m) => m.payload as SessionRuntimeState)
}

function questionResolvedOf(env: Env): QuestionResolvedPush[] {
  return env.pushes.filter((m) => m.topic === IpcPushTopic.QuestionResolved).map((m) => m.payload as QuestionResolvedPush)
}

const reasonOf = (e: SessionEventDTO | undefined): unknown => (e?.meta as Record<string, unknown> | null)?.['reason']

async function waitFor<T>(get: () => T | undefined | null, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = get()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

const waitForTurnEnd = (env: Env, turnId: string) => waitFor(() => eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === turnId), `turnEnd ${turnId}`)
const waitForQuestion = (env: Env) => waitFor(() => env.pushes.filter((m) => m.topic === IpcPushTopic.QuestionPending).map((m) => m.payload as QuestionPendingPush).at(-1), '提问 pending')
const waitForAuthz = (env: Env) => waitFor(() => env.pushes.filter((m) => m.topic === IpcPushTopic.AuthzPending).map((m) => m.payload as AuthzPendingPush).at(-1), '授权 pending')

async function send(env: Env, text: string): Promise<{ turnId: string; steer?: boolean }> {
  return (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string; steer?: boolean }
}

async function open(env: Env): Promise<SessionOpenResult> {
  return (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as SessionOpenResult
}

/** 脚本模型工厂：每回合首步指定工具调用 → 次步 stop */
function callThenStop(tool: string, args: Record<string, unknown>): (h: SessionHandle) => HostModelFn {
  return (h: SessionHandle) => {
    let lastTurn = ''
    return async () => {
      const t = h.currentTurnId()
      if (t !== lastTurn) {
        lastTurn = t
        return { stopReason: 'toolUse', toolCalls: [{ id: 'c-' + t, tool, args }] }
      }
      return emitAssistant(h, { stopReason: 'stop', text: 'done' })
    }
  }
}

const ASK = [{ question: '选哪个？', header: '方案', options: [{ label: '甲', description: '甲案' }, { label: '乙', description: '乙案' }] }]

// ──────────────── S-03：提问 / 授权 × 重载 ────────────────

test('S-03 提问×重载: open 返回同一张提问卡（waiting-question）；作答恰结算原 waiter 一次 + resolved 显式推送', async () => {
  const env = await makeEnv(callThenStop('ask_user', { questions: ASK }), { hostEpoch: 7 })
  const sent = await send(env, '请选择')
  const card = await waitForQuestion(env)
  const opened = await open(env)
  assert.ok(opened.runtime, '活句柄打开必带运行时快照')
  assert.equal(opened.runtime!.hostEpoch, 7, '快照携带宿主代次')
  assert.equal(opened.runtime!.phase, 'waiting-question')
  assert.equal(opened.runtime!.activeTurnId, sent.turnId, '在途回合不被误报空闲')
  assert.equal(typeof opened.runtime!.activeSince, 'number')
  assert.deepEqual(opened.runtime!.pendingQuestions, [card], '同一张卡（requestId 锚定）随 open 重建')
  assert.deepEqual(opened.runtime!.pendingAuthz, [])
  assert.deepEqual(opened.runtime!.queue, [])

  await env.svc.dispatch('question:respond', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, requestId: card.requestId, answers: [{ selected: ['甲'] }] })
  const resolved = questionResolvedOf(env).filter((r) => r.requestId === card.requestId)
  assert.equal(resolved.length, 1, 'resolved 显式推送恰一条')
  assert.equal(resolved[0]!.outcome, 'answered')
  const end = await waitForTurnEnd(env, sent.turnId)
  assert.equal(reasonOf(end), 'completed')
  await assert.rejects(
    () => env.svc.dispatch('question:respond', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, requestId: card.requestId, answers: [{ selected: ['乙'] }] }),
    /未在等/,
    '原 waiter 至多结算一次——二次作答 fail-visible',
  )
  // 重开 = 空闲零卡（已答卡不复活）
  const reopened = await open(env)
  assert.equal(reopened.runtime!.phase, 'idle')
  assert.deepEqual(reopened.runtime!.pendingQuestions, [])

  const snaps = runtimeOf(env)
  assert.ok(snaps.some((s) => s.phase === 'waiting-question' && s.pendingQuestions.length === 1), '挂起期快照在册')
  assert.ok(snaps.some((s) => s.phase === 'running' && s.pendingQuestions.length === 0), '作答后、收口前快照已不带卡')
  for (let i = 1; i < snaps.length; i++) assert.ok(snaps[i]!.rev > snaps[i - 1]!.rev, '修订号单调递增')
})

test('S-03 提问×停止: abort → unresolved 显式推送 + 快照清卡（不再只靠任意 turnEnd 清卡）', async () => {
  const env = await makeEnv(callThenStop('ask_user', { questions: ASK }))
  const sent = await send(env, '请选择')
  const card = await waitForQuestion(env)
  await env.svc.dispatch('turn:abort', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })
  const resolved = questionResolvedOf(env).filter((r) => r.requestId === card.requestId)
  assert.equal(resolved.length, 1)
  assert.equal(resolved[0]!.outcome, 'unanswered')
  const end = await waitForTurnEnd(env, sent.turnId)
  assert.equal(reasonOf(end), 'aborted')
  assert.deepEqual(runtimeOf(env).at(-1)?.pendingQuestions, [], '快照即时清卡')
})

test('S-03 授权×重载: open 返回同一张授权卡（waiting-authz）→ 批准执行；镜像超时后卡从快照消失', async () => {
  const env = await makeEnv(callThenStop('fs_write', { path: 'out/a.txt', content: 'x' }))
  const sent = await send(env, '写文件')
  const card = await waitForAuthz(env)
  const opened = await open(env)
  assert.equal(opened.runtime!.phase, 'waiting-authz')
  assert.deepEqual(opened.runtime!.pendingAuthz, [card], '同一张授权卡随 open 重建')
  await env.svc.dispatch('authz:respond', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, requestId: card.requestId, decision: 'once' })
  const end = await waitForTurnEnd(env, sent.turnId)
  assert.equal(reasonOf(end), 'completed')
  assert.ok(existsSync(join(env.root, 'out', 'a.txt')))
  assert.ok(runtimeOf(env).some((s) => s.phase === 'waiting-authz' && s.pendingAuthz.length === 1), '等待期快照带卡')

  // 镜像超时：注册表终结 → 快照不带卡（不再等下一次变更）
  const env2 = await makeEnv(callThenStop('fs_write', { path: 'out/b.txt', content: 'y' }), { authzTimeoutMs: 200 })
  await send(env2, '写文件')
  await waitForAuthz(env2)
  await waitForTurnEnd(env2, 'T1')
  assert.deepEqual(runtimeOf(env2).at(-1)?.pendingAuthz, [], '超时后快照不带卡')
  assert.ok(runtimeOf(env2).some((s) => s.pendingAuthz.length === 1), '等待期快照曾带卡')
})

// ──────────────── 队列快照 / 无假 idle ────────────────

test('S-03 队列快照: 引导排队逐条可见（seq/enqueuedAt）；T1 收口即接续 T2——快照序列无假 idle', async () => {
  let gate: Promise<void> = Promise.resolve()
  let release: () => void = () => {}
  const env = await makeEnv((h) => {
    let lastTurn = ''
    return async () => {
      const t = h.currentTurnId()
      if (t === lastTurn) return emitAssistant(h, { stopReason: 'stop', text: 'tail' })
      lastTurn = t
      if (t === 'T1') await gate
      return emitAssistant(h, { stopReason: 'stop', text: 'done ' + t })
    }
  })
  gate = new Promise<void>((resolve) => { release = resolve })
  const t1 = await send(env, '第一')
  const t2 = await send(env, '第二')
  assert.equal(t2.steer, true, '执行中输入 = 引导排队')
  await waitFor(() => runtimeOf(env).find((s) => s.queue.length === 1), '队列快照')
  const opened = await open(env)
  assert.equal(opened.runtime!.activeTurnId, t1.turnId)
  assert.equal(opened.runtime!.queue.length, 1)
  assert.equal(opened.runtime!.queue[0]!.turnId, t2.turnId)
  const steerEvent = eventsOf(env).find((e) => e.kind === 'user' && e.turnId === t2.turnId)!
  assert.equal(opened.runtime!.queue[0]!.seq, steerEvent.seq, 'queue.seq = 引导 user 事件 seq')
  assert.equal(opened.runtime!.queue[0]!.enqueuedAt, steerEvent.ts, 'queue.enqueuedAt = 引导 user 事件 ts')
  assert.equal(opened.recovery?.pendingAfterRecovery ?? 0, 0, '活句柄打开的恢复报告为 null（既有语义）')

  release()
  await waitForTurnEnd(env, t1.turnId)
  await waitForTurnEnd(env, t2.turnId)
  await waitFor(() => (runtimeOf(env).at(-1)?.phase === 'idle' ? true : undefined), '终态空闲快照')
  const snaps = runtimeOf(env)
  const lastT2 = snaps.map((s) => s.activeTurnId).lastIndexOf(t2.turnId)
  const firstIdle = snaps.findIndex((s) => s.phase === 'idle')
  assert.ok(lastT2 > 0, 'T2 作为活动回合出现在快照序列')
  assert.ok(firstIdle > lastT2, 'T1 收口不把运行态误报为空闲——首个 idle 快照晚于 T2 活动快照')
})

// ──────────────── 子链卡归父快照 ────────────────

test('S-03 子链卡: 子链人审卡（携父会话 id）归入父会话快照 pendingAuthz', async () => {
  const env = await makeEnv((h) => {
    let spawned = false
    return async () => {
      if (!spawned) {
        spawned = true
        return { stopReason: 'toolUse', toolCalls: [{ id: 'p-spawn', tool: 'subagent_spawn', args: { task: '子链卡快照', id: 'SA-ZB23' } }] }
      }
      await new Promise<void>((resolve) => {
        const t = setInterval(() => { if (h.abort.aborted) { clearInterval(t); resolve() } }, 10)
        setTimeout(() => { clearInterval(t); resolve() }, 60_000)
      })
      return { stopReason: 'toolUse', toolCalls: [{ id: 'yield-abort', tool: '__abort_yield__', args: {} }] }
    }
  }, {
    childModelFnOverride: (_o: ChildModelFnOpts) => {
      let i = 0
      return async () => {
        if (i++ === 0) return { stopReason: 'toolUse', toolCalls: [{ id: 'cc-1', tool: 'fs_read', args: { path: 'askme/note.txt' } }] }
        return { stopReason: 'stop', text: '子结论' }
      }
    },
  })
  await env.svc.dispatch('fileSecurity:set', {
    rules: [
      { id: 'r-zb23-ask', path: join(env.root, 'askme') + '\\', read: 'ask', write: 'ask', delete: 'ask' },
      { id: 'r-zb23-base', path: env.root + '\\', read: 'allow', write: 'ask', delete: 'ask' },
    ],
  })
  mkdirSync(join(env.root, 'askme'), { recursive: true })
  writeFileSync(join(env.root, 'askme', 'note.txt'), 'zb23', 'utf8')
  // 编排卡定向放行（子链 fs_read 卡保持挂起）
  env.svc.onPush((m) => {
    if (m.topic !== IpcPushTopic.AuthzPending) return
    const p = m.payload as { requestId: string }
    if (!p.requestId.includes(':subagent_spawn:')) return
    setTimeout(() => { void env.svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'once' }).catch(() => {}) }, 0)
  })
  await send(env, '派生子链')
  const childCard = await waitFor(() => env.pushes
    .filter((m) => m.topic === IpcPushTopic.AuthzPending)
    .map((m) => m.payload as AuthzPendingPush)
    .find((p) => p.requestId.startsWith('SA-ZB23:')), '子链人审卡')
  const opened = await open(env)
  assert.equal(opened.runtime!.sessionId, env.sess.sessionId, '快照是父会话的')
  assert.deepEqual(opened.runtime!.pendingAuthz, [childCard], '子链卡归父快照（卡片展示会话 = 父）')
  await env.svc.dispatch('turn:abort', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })
  await waitForTurnEnd(env, 'T1')
  assert.deepEqual(runtimeOf(env).at(-1)?.pendingAuthz, [], '级联取消后父快照清卡')
})

// ──────────────── S-04：宿主重启 ────────────────

test('S-04 宿主重启: 提问挂起中进程消失 → 新代次重开 = 空闲零卡 + interrupted 补记；不自动重放副作用', async () => {
  const stepModel = (counter: { calls: number }): (h: SessionHandle) => HostModelFn => (h) => {
    const steps: HostModelStep[] = [
      { stopReason: 'toolUse', toolCalls: [{ id: 'w1', tool: 'fs_write', args: { path: 'out/a.txt', content: 'once' } }] },
      { stopReason: 'toolUse', toolCalls: [{ id: 'a1', tool: 'ask_user', args: { questions: ASK } }] },
      { stopReason: 'stop', text: 'T1 收口' },
    ]
    return async () => {
      counter.calls++
      if (h.currentTurnId() !== 'T1') return emitAssistant(h, { stopReason: 'stop', text: '新回合收口' })
      const s = steps.shift()!
      return s.stopReason === 'stop' ? emitAssistant(h, s) : s
    }
  }
  const callsA = { calls: 0 }
  const A = await makeEnv(stepModel(callsA), { hostEpoch: 1 })
  // fs_write 人审卡定向放行（ask_user 为 readonly——⓪⁼ 直判不进人审门）
  A.svc.onPush((m) => {
    if (m.topic !== IpcPushTopic.AuthzPending) return
    const p = m.payload as { requestId: string }
    setTimeout(() => { void A.svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'once' }).catch(() => {}) }, 0)
  })
  await send(A, '先写后问')
  await waitForQuestion(A)
  await waitFor(() => (existsSync(join(A.root, 'out', 'a.txt')) ? true : undefined), '文件落盘')
  const file = join(A.root, 'out', 'a.txt')
  assert.equal(readFileSync(file, 'utf8'), 'once')
  const callsAtExit = callsA.calls
  // 「宿主退出」：进程内等待器随进程蒸发（dispose = 测试侧最接近的收口面——句柄与 waiter 不迁移）
  A.svc.dispose()

  const callsB = { calls: 0 }
  const B = await makeEnv(stepModel(callsB), { hostEpoch: 2, userData: A.userData, root: A.root })
  const reopened = (await B.svc.dispatch('session:open', { workspaceId: B.ws.id, sessionId: A.sess.sessionId })) as SessionOpenResult
  assert.ok(reopened.runtime, '打开即恢复的句柄同样带快照')
  assert.equal(reopened.runtime!.hostEpoch, 2, '新代次')
  assert.equal(reopened.runtime!.phase, 'idle', '新进程内无在途回合')
  assert.equal(reopened.runtime!.activeTurnId, null)
  assert.deepEqual(reopened.runtime!.pendingQuestions, [], '上一代次的提问卡不复活')
  assert.deepEqual(reopened.runtime!.pendingAuthz, [])
  assert.equal(reopened.recovery?.interruptedTurns, 1, '未闭合回合补记 interrupted（既有恢复路径——不伪造 completed）')
  // 批 D（S-08）验收：ask_user 的授权通过留痕不是结果。批准后、出结果前进程消失 → 补
  // recovered 合成结果，结算把该调用标成结果不明；旧内核把留痕当结果，故 syntheticToolResults=0、
  // hasUnknownOutcomes=false（发布内核 1.27.3 上此断言为红，dep 钉 1.27.4 后转绿）。
  assert.equal(reopened.recovery?.syntheticToolResults, 1, '批准后出结果前崩溃的 ask_user 调用补 recovered 结果')
  const recovered = reopened.events.filter((e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['recovered'] === true)
  assert.deepEqual(recovered.map((e) => (e.payload as Record<string, unknown>)['id']), ['a1'], '合成结果归属挂起的 ask_user 调用')
  const settlement = reopened.events.find((e) => e.kind === 'system' && e.turnId === 'T1' && (e.payload as Record<string, unknown> | null)?.['type'] === 'settlement')
  assert.ok(settlement, '恢复补记结算回执')
  const settlementPayload = settlement!.payload as Record<string, unknown>
  const tool = settlementPayload['tool'] as Record<string, unknown>
  assert.equal(tool['hasUnknownOutcomes'], true, '结算标结果不明（留痕不再冒充结果）')
  assert.deepEqual(tool['unknownToolUseIds'], ['a1'])
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(callsB.calls, 0, '恢复不自动重放——新代次零模型调用')
  assert.equal(readFileSync(file, 'utf8'), 'once', '副作用未重放（文件仍是退出前的内容）')
  assert.equal(callsA.calls, callsAtExit, '上一代次的挂起回合不再推进')

  // 新回合照常：模型可见上一回合的 interrupted 收口，而非续写旧回合
  const t2 = (await B.svc.dispatch('turn:send', { workspaceId: B.ws.id, sessionId: A.sess.sessionId, text: '继续' })) as { turnId: string }
  assert.notEqual(t2.turnId, 'T1')
  const end2 = await waitFor(() => eventsOf(B).find((x) => x.kind === 'turnEnd' && x.turnId === t2.turnId), '新回合收口')
  assert.equal(reasonOf(end2), 'completed')
  assert.equal(callsB.calls, 1)
  B.svc.dispose()
})

test('S-03 只读回放无运行时面: 无活句柄的会话打开不带 runtime（渲染层按空闲零卡处理）', async () => {
  const env = await makeEnv(async () => ({ stopReason: 'stop', text: 'ok' }))
  await send(env, '打个招呼')
  await waitForTurnEnd(env, 'T1')
  // 新服务实例打开同一会话 = 打开即恢复（有句柄）→ 有 runtime；删除后 = 只读回放 → 无 runtime
  const C = await makeEnv(async () => ({ stopReason: 'stop', text: 'ok' }), { userData: env.userData, root: env.root })
  await C.svc.dispatch('session:delete', { workspaceId: C.ws.id, sessionId: env.sess.sessionId })
  const opened = (await C.svc.dispatch('session:open', { workspaceId: C.ws.id, sessionId: env.sess.sessionId })) as SessionOpenResult
  assert.equal(opened.exists, true)
  assert.equal(opened.runtime, undefined, '只读回放无运行时面')
  C.svc.dispose()
})
