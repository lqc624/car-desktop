/**
 * zb22（0.23.0 批 A / 2026-12-04 交互复核 S-01 + S-02）：停止 × 授权全矩阵 + 超时 × 迟到响应
 * + turn:abort 期望回合锚定（宿主公共 API 驱动；内核 runTurn/AuthzService 真跑，仅模型回调
 * 注入假脚本——「桥 E2E 为行为证明」纪律同 turn.spec）。
 *
 * 必须断言矩阵（复核方案 §5）：
 *  - 停止 × 授权（once/session/超时不答）：不执行工具；aborted 收口；结果成对；grant 不变
 *  - 超时 × 迟到响应（once/session）：alreadySettled；下一回合重新人审，不继承 grant（S-02 反转）
 *  - 期望回合锚定：匹配 → aborted；换道 → activeChanged 不误停；空闲 → alreadySettled 不置旗标
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { type SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { AuthzPendingPush, AuthzResolvedPush, SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb22-${label}-`))
}

/** 复刻 chatStep 落链行为：assistant 文本非空即 append */
function emitAssistant(h: SessionHandle, s: HostModelStep): HostModelStep {
  if (typeof s.text === 'string' && s.text.length > 0) {
    h.log.append('model', 'assistant', h.currentTurnId(), s.text)
  }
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

async function makeEnv(
  script: (h: SessionHandle) => HostModelFn,
  opts: { authzTimeoutMs?: number; childModelFnOverride?: (o: ChildModelFnOpts) => HostModelFn; browser?: boolean } = {},
): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(
    join(root, 'car.config.ts'),
    "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n",
    'utf8',
  )
  // 浏览器启用态（s-b2 同款）：settings 预写启用 + dead-target——工具面注册、无需真浏览器
  if (opts.browser) {
    writeFileSync(join(userData, 'browser-settings.json'), JSON.stringify({ version: 1, updatedAt: 0, browserEnabled: true }), 'utf8')
    writeFileSync(join(userData, 'browser-target.json'), JSON.stringify({ targetId: 'DEAD', cdpPort: 9999 }), 'utf8')
  }
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: opts.authzTimeoutMs ?? 120_000,
    modelFnOverride: script,
    ...(opts.childModelFnOverride ? { childModelFnOverride: opts.childModelFnOverride } : {}),
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes }
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

/** 按会话取事件（子链断言面——父/子 T1 同名，须按 sessionId 分辨） */
function eventsOfSession(env: Env, sessionId: string): SessionEventDTO[] {
  return env.pushes
    .filter((m) => m.topic === 'push:session-event' && (m.payload as SessionEventPush).sessionId === sessionId)
    .map((m) => (m.payload as SessionEventPush).event)
}

function pendingsOf(env: Env): AuthzPendingPush[] {
  return env.pushes.filter((m) => m.topic === 'push:authz-pending').map((m) => m.payload as AuthzPendingPush)
}

function resolvedOf(env: Env): AuthzResolvedPush[] {
  return env.pushes.filter((m) => m.topic === 'push:authz-resolved').map((m) => m.payload as AuthzResolvedPush)
}

async function waitForTurnEnd(env: Env, turnId: string, timeoutMs = 5000): Promise<SessionEventDTO> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const e = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (e) return e
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${turnId}）——已见 kind 序列: ${eventsOf(env).map((x) => x.kind).join(',')}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function waitForPending(env: Env, timeoutMs = 3000): Promise<AuthzPendingPush> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const p = pendingsOf(env).at(-1)
    if (p) return p
    if (Date.now() > deadline) throw new Error('waitForPending 超时——授权 pending 未推送')
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function waitForPendingPred(env: Env, pred: (p: AuthzPendingPush) => boolean, timeoutMs = 5000): Promise<AuthzPendingPush> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const p = pendingsOf(env).find(pred)
    if (p) return p
    if (Date.now() > deadline) throw new Error('waitForPendingPred 超时——匹配的授权 pending 未推送')
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** 脚本模型工厂：每个 turn 首步 toolUse(fs_write) → 次步 stop('done') */
function toolThenStop(path = 'out/a.txt', content = 'hello'): (h: SessionHandle) => HostModelFn {
  return (h: SessionHandle) => {
    let lastTurn = ''
    return async () => {
      const t = h.currentTurnId()
      if (t !== lastTurn) {
        lastTurn = t
        return { stopReason: 'toolUse', toolCalls: [{ id: 'c-' + t, tool: 'fs_write', args: { path, content } }] }
      }
      return emitAssistant(h, { stopReason: 'stop', text: 'done' })
    }
  }
}

async function send(env: Env, text: string): Promise<{ turnId: string }> {
  return (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }
}

async function respond(env: Env, requestId: string, decision: 'once' | 'session' | 'deny'): Promise<{ outcome: string }> {
  return (await env.svc.dispatch('authz:respond', {
    workspaceId: env.ws.id, sessionId: env.sess.sessionId, requestId, decision,
  })) as { outcome: string }
}

async function abort(env: Env, expectedTurnId?: string): Promise<{ ok: boolean; settled: string }> {
  return (await env.svc.dispatch('turn:abort', {
    workspaceId: env.ws.id, sessionId: env.sess.sessionId,
    ...(expectedTurnId !== undefined ? { expectedTurnId } : {}),
  })) as { ok: boolean; settled: string }
}

/** 链上 aborted-before-dispatch 成对断言（内核二次取消检查面——经桌面落链透传） */
function assertAbortedBeforeDispatchPair(env: Env, turnId: string): void {
  const evts = eventsOf(env).filter((e) => e.turnId === turnId)
  assert.ok(evts.some((e) => e.kind === 'toolCall'), 'toolCall 在链')
  const tr = evts.filter((e) => e.kind === 'toolResult')
  assert.ok(
    tr.some((e) => (e.payload as Record<string, unknown>)['error'] === 'aborted-before-dispatch'),
    '成对 aborted-before-dispatch 结果在链（日志无缺口）',
  )
  assert.ok(
    !tr.some((e) => (e.payload as Record<string, unknown>)['error'] === 'authorization-denied'),
    '取消 ≠ 拒绝：无 authorization-denied（denies 不计）',
  )
}

// ──────────────── 停止 × 授权（S-01 矩阵） ────────────────

for (const decision of ['once', 'session'] as const) {
  test(`S-01 矩阵: pending 期间停止 + 迟到 ${decision} → 已终结（alreadySettled）、零副作用、aborted 收口`, async () => {
    const env = await makeEnv(toolThenStop())
    const sent = await send(env, '写文件')
    const pending = await waitForPending(env)
    const ab = await abort(env, sent.turnId)
    assert.equal(ab.settled, 'aborted')
    const late = await respond(env, pending.requestId, decision)
    assert.equal(late.outcome, 'alreadySettled', `停止后迟到 ${decision} 不得再被接受（等待卡已原子终结）`)
    const end = await waitForTurnEnd(env, sent.turnId)
    assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'aborted')
    assert.ok(!existsSync(join(env.root, 'out', 'a.txt')), '停止后批准不派发（abort-then-approve 复现反转：零副作用）')
    assertAbortedBeforeDispatchPair(env, sent.turnId)
    assert.equal(resolvedOf(env).at(-1)?.outcome, 'cancelled', '等待卡 resolved=cancelled 推送（卡即时清理）')
    if (decision === 'session') {
      // grant 不变：同工具第二回合必须重新人审
      const before = pendingsOf(env).length
      const t2 = await send(env, '再写')
      const p2 = await waitForPending(env)
      assert.ok(pendingsOf(env).length > before, '迟到 session 未留会话级 grant——第二回合重新人审')
      await respond(env, p2.requestId, 'once')
      await waitForTurnEnd(env, t2.turnId)
    }
  })
}

test('S-01 矩阵: pending 期间停止（不响应）→ cancelled 即时收口 aborted（不等超时）+ EXPIRED 落链', async () => {
  const env = await makeEnv(toolThenStop(), { authzTimeoutMs: 60_000 })
  const sent = await send(env, '写文件')
  await waitForPending(env)
  const t0 = Date.now()
  const ab = await abort(env, sent.turnId)
  assert.equal(ab.settled, 'aborted')
  const end = await waitForTurnEnd(env, sent.turnId)
  assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'aborted')
  assert.ok(Date.now() - t0 < 10_000, '停止终结等待卡即时收口（不悬挂至超时点）')
  assert.ok(!existsSync(join(env.root, 'out', 'a.txt')), '零副作用')
  assertAbortedBeforeDispatchPair(env, sent.turnId)
  assert.equal(resolvedOf(env).at(-1)?.outcome, 'cancelled')
  const expired = eventsOf(env).find(
    (e) => e.turnId.startsWith('authz:') && (e.payload as Record<string, unknown>)['decision'] === 'EXPIRED',
  )
  assert.ok(expired, '取消归 false → 决策 EXPIRED 落链（既有 cancelled 语义）')
})

// ──────────────── 超时 × 迟到响应（S-02 反转） ────────────────

test('S-02 反转: 超时后迟到 once → alreadySettled；下一回合重新人审（不继承 grant）', async () => {
  const env = await makeEnv(toolThenStop(), { authzTimeoutMs: 200 })
  const t1 = await send(env, '写文件')
  await waitForPending(env)
  const end1 = await waitForTurnEnd(env, t1.turnId)
  assert.equal((end1.meta as Record<string, unknown> | null)?.['reason'], 'completed')
  assert.equal(resolvedOf(env).at(-1)?.outcome, 'timeout')
  assert.ok(!existsSync(join(env.root, 'out', 'a.txt')), 'timeout-default-deny 零副作用')
  const late = await respond(env, (await waitForPending(env)).requestId, 'once')
  assert.equal(late.outcome, 'alreadySettled', '迟到 once 不复活已终结等待卡')
  const before = pendingsOf(env).length
  const t2 = await send(env, '再写')
  const p2 = await waitForPending(env)
  assert.ok(pendingsOf(env).length > before, '下一回合重新人审')
  await respond(env, p2.requestId, 'once')
  await waitForTurnEnd(env, t2.turnId)
  assert.ok(existsSync(join(env.root, 'out', 'a.txt')), '重新批准后正常执行')
})

test('S-02 反转: 超时后迟到 session → alreadySettled 零 grant（复核复现 late-session-approval-after-timeout 反转）', async () => {
  const env = await makeEnv(toolThenStop('out/s2.txt'), { authzTimeoutMs: 200 })
  const t1 = await send(env, '写文件')
  const p1 = await waitForPending(env)
  await waitForTurnEnd(env, t1.turnId)
  const late = await respond(env, p1.requestId, 'session')
  assert.equal(late.outcome, 'alreadySettled')
  // S-02 复现形态反转：迟到 session 不得写会话级 grant——同工具第二回合必须重新弹卡
  const before = pendingsOf(env).length
  const t2 = await send(env, '再写')
  const p2 = await waitForPending(env)
  assert.ok(pendingsOf(env).length > before, '零 grant 继承——重新人审（复现形态中第二回合免审执行）')
  assert.notEqual(p2.requestId, p1.requestId)
  await respond(env, p2.requestId, 'once')
  await waitForTurnEnd(env, t2.turnId)
})

// ──────────────── turn:abort 期望回合锚定（S-01/#3） ────────────────

test('S-01 锚定: 期望回合已换道 → activeChanged，新回合不被误停（卡仍活、批准后正常完成）', async () => {
  const env = await makeEnv(toolThenStop('out/turn2.txt'))
  const t1 = await send(env, 'T1')
  const p1 = await waitForPending(env)
  await respond(env, p1.requestId, 'once')
  await waitForTurnEnd(env, t1.turnId)
  // T2 开跑（once 不写 grant——同工具再发仍人审）
  const t2 = await send(env, 'T2')
  const p2 = await waitForPending(env)
  const ab = await abort(env, t1.turnId) // 停止意图指向已收口的 T1
  assert.equal(ab.settled, 'activeChanged', '期望回合已换道——不误停新回合')
  await respond(env, p2.requestId, 'once')
  const end2 = await waitForTurnEnd(env, t2.turnId)
  assert.equal((end2.meta as Record<string, unknown> | null)?.['reason'], 'completed', 'T2 未被打断')
  assert.ok(existsSync(join(env.root, 'out', 'turn2.txt')), 'T2 工具正常执行')
})

test('S-01 锚定: 空闲时带期望停止 → alreadySettled 且不置旗标（下一回合正常跑，不 aborted）', async () => {
  const env = await makeEnv(toolThenStop())
  const t1 = await send(env, 'T1')
  const p1 = await waitForPending(env)
  await respond(env, p1.requestId, 'once')
  await waitForTurnEnd(env, t1.turnId)
  const ab = await abort(env, t1.turnId)
  assert.equal(ab.settled, 'alreadySettled', '无活动回合——不置 aborted 旗标')
  const t2 = await send(env, 'T2')
  const p2 = await waitForPending(env)
  await respond(env, p2.requestId, 'once')
  const end2 = await waitForTurnEnd(env, t2.turnId)
  assert.equal((end2.meta as Record<string, unknown> | null)?.['reason'], 'completed', '后续回合不受 idle 误停污染（旧形态置旗标会 aborted）')
})

test('S-01 锚定: 期望回合匹配 → aborted（锚定正路径）', async () => {
  const env = await makeEnv(toolThenStop())
  const sent = await send(env, '写文件')
  await waitForPending(env)
  const ab = await abort(env, sent.turnId)
  assert.equal(ab.settled, 'aborted')
  const end = await waitForTurnEnd(env, sent.turnId)
  assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'aborted')
})

// ──────────────── 子链取消（S-01 × T-K2-4 级联交点） ────────────────

/** 子链取消夹具：父 spawn 后挂起（感知中止 yield），子链 fs_read 落 ask 人审门挂起；
 *  编排卡（subagent_spawn 过 authorizeAll 授权门）定向放行，子链卡保持挂起（k2 autoAuthz 延迟回包纪律）。 */
async function makeSubchainEnv(): Promise<Env> {
  const env = await makeEnv((h) => {
    let called = false
    return async () => {
      if (!called) {
        called = true
        return { stopReason: 'toolUse' as const, toolCalls: [{ id: 'p-spawn', tool: 'subagent_spawn', args: { task: '子链取消验证', id: 'SA-ZB22' } }] }
      }
      // 挂起感知中止（k2 子脚本同款 yield 形态——abort 后内核循环顶 aborted 收口）
      await new Promise<void>((resolve) => {
        const t = setInterval(() => { if (h.abort.aborted) { clearInterval(t); resolve() } }, 10)
        setTimeout(() => { clearInterval(t); resolve() }, 60_000)
      })
      return { stopReason: 'toolUse' as const, toolCalls: [{ id: 'yield-abort', tool: '__abort_yield__', args: {} }] }
    }
  }, {
    // 子链模型脚本：首步 fs_read 落人审门（挂起等待），其余 stop（k2 scriptedChildModel 同款锚点）
    childModelFnOverride: (_o: ChildModelFnOpts) => {
      let i = 0
      return async () => {
        if (i++ === 0) return { stopReason: 'toolUse' as const, toolCalls: [{ id: 'cc-1', tool: 'fs_read', args: { path: 'askme/note.txt' } }] }
        return { stopReason: 'stop' as const, text: '子结论' }
      }
    },
  })
  // 子链 fs_read 落人审门（k2 同款工作区规则装配——出厂预设读取=allow 须显式 ask 目录）
  await env.svc.dispatch('fileSecurity:set', {
    rules: [
      { id: 'r-zb22-ask', path: join(env.root, 'askme') + '\\', read: 'ask', write: 'ask', delete: 'ask' },
      { id: 'r-zb22-base', path: env.root + '\\', read: 'allow', write: 'ask', delete: 'ask' },
    ],
  })
  mkdirSync(join(env.root, 'askme'), { recursive: true })
  writeFileSync(join(env.root, 'askme', 'note.txt'), 'zb22 子链取消验证', 'utf8')
  // 编排卡定向放行（只放 spawn——子链 fs_read 卡保持挂起等停止终结）
  env.svc.onPush((m) => {
    if (m.topic !== 'push:authz-pending') return
    const p = m.payload as { requestId: string }
    if (!p.requestId.includes(':subagent_spawn:')) return
    setTimeout(() => {
      void env.svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'once' }).catch(() => { /* 已决 = 噪声 */ })
    }, 0)
  })
  return env
}

async function waitForChildTurnEnd(env: Env, sessionId: string, timeoutMs = 10_000): Promise<SessionEventDTO> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const e = eventsOfSession(env, sessionId).find((x) => x.kind === 'turnEnd' && x.turnId === 'T1')
    if (e) return e
    if (Date.now() > deadline) throw new Error(`子链收口超时（${sessionId}）`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('S-01 子链·桌面面: 杀父级联取消在途子链人审 → 等待卡终结（迟到响应 alreadySettled）+ cancelled resolved 单推送', async () => {
  const env = await makeSubchainEnv()
  const sent = await send(env, '派生子链')
  const childPending = await waitForPendingPred(env, (p) => p.requestId.startsWith('SA-ZB22:'))
  const ab = await abort(env, sent.turnId)
  assert.equal(ab.settled, 'aborted')
  await waitForChildTurnEnd(env, 'SA-ZB22')
  const late = await respond(env, childPending.requestId, 'once')
  assert.equal(late.outcome, 'alreadySettled', '子链等待卡已终结——迟到响应 alreadySettled（注册表零残留）')
  const resolvedForChild = resolvedOf(env).filter((r) => r.requestId === childPending.requestId)
  assert.equal(resolvedForChild.length, 1, 'cancelled resolved 恰一条（humanGate 属主单推送——cancelTurn 通道不再补发）')
  assert.equal(resolvedForChild[0]!.outcome, 'cancelled')
  const parentEnd = await waitForTurnEnd(env, sent.turnId)
  assert.equal((parentEnd.meta as Record<string, unknown> | null)?.['reason'], 'aborted', '父链 aborted 收口')
})

test('S-01 子链·内核面: 子链 aborted 收口 + 成对 aborted-before-dispatch（发布内核 1.27.3 上 red——dep 钉 1.27.4 后转绿）', async () => {
  const env = await makeSubchainEnv()
  const sent = await send(env, '派生子链')
  await waitForPendingPred(env, (p) => p.requestId.startsWith('SA-ZB22:'))
  await abort(env, sent.turnId)
  const childEnd = await waitForChildTurnEnd(env, 'SA-ZB22')
  assert.equal((childEnd.meta as Record<string, unknown> | null)?.['reason'], 'aborted', '子链 aborted 收口（旧内核取消记 denies → blocked）')
  const childEvts = eventsOfSession(env, 'SA-ZB22')
  assert.ok(
    childEvts.some((e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown>)['error'] === 'aborted-before-dispatch'),
    '子链成对 aborted-before-dispatch（内核二次取消检查透传）',
  )
  assert.ok(
    !childEvts.some((e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown>)['error'] === 'authorization-denied'),
    '子链无 authorization-denied（取消 ≠ 拒绝）',
  )
  assert.ok(
    childEvts.some((e) => e.turnId.startsWith('authz:SA-ZB22') && (e.payload as Record<string, unknown>)['decision'] === 'EXPIRED'),
    '子链 EXPIRED 决策落链（cancelled 归 false 既有语义）',
  )
})

// ──────────────── 进程面 / 网络面（复核 §2 S-01 验收：文件、进程、网络副作用三类均零） ────────────────
// 以下五测均为内核版本无关断言（零派发 + 零放行面写出）——发布内核 1.27.3 上同样成立。

/** 每回合首步指定工具调用 → 次步 stop（三面共用脚本工厂） */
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

function sysCount(env: Env, type: string): number {
  return eventsOf(env).filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === type).length
}

/** 零派发断言：toolCall 在链、无执行结果 toolResult、全链零 `${eventPrefix}*` 落链事件（工具面叙事以 session 为 turnId，故扫全链） */
function assertNoDispatch(env: Env, turnId: string, eventPrefix: string): void {
  const evts = eventsOf(env).filter((e) => e.turnId === turnId)
  assert.ok(evts.some((e) => e.kind === 'toolCall'), 'toolCall 在链')
  assert.ok(
    !evts.some((e) => e.kind === 'toolResult' && e.payload !== null && 'result' in (e.payload as Record<string, unknown>)),
    '无执行结果 toolResult（零派发）',
  )
  assert.ok(
    !eventsOf(env).some((e) => e.kind === 'system' && String((e.payload as Record<string, unknown> | null)?.['type'] ?? '').startsWith(eventPrefix)),
    `全链零 ${eventPrefix}* 事件`,
  )
}

function reasonOf(e: SessionEventDTO): unknown {
  return (e.meta as Record<string, unknown> | null)?.['reason']
}

test('S-01 进程面: 高危命令 ask 卡 pending 时停止 + 迟到 session → 零 bash/start、aborted 收口、规则豁免不写', async () => {
  const env = await makeEnv(callThenStop('bash_run', { command: 'rm -rf .car/tmp/a' }))
  const t1 = await send(env, '清临时目录')
  const p1 = await waitForPendingPred(env, (p) => p.requestId.includes(':command-rule:'))
  const ab = await abort(env, t1.turnId)
  assert.equal(ab.settled, 'aborted')
  const late = await respond(env, p1.requestId, 'session')
  assert.equal(late.outcome, 'alreadySettled', '停止后迟到 session 不被接受')
  const end1 = await waitForTurnEnd(env, t1.turnId)
  assert.equal(reasonOf(end1), 'aborted')
  assert.equal(sysCount(env, 'bash/start'), 0, '零进程副作用')
  // 豁免未写：同规则第二回合必须重新弹卡（若迟到 session 写了 commandGrants → 免审直放 bash/start）
  const t2 = await send(env, '再清')
  const p2 = await waitForPendingPred(env, (p) => p.requestId.includes(':command-rule:') && p.requestId !== p1.requestId)
  assert.notEqual(p2.requestId, p1.requestId, '新卡而非旧卡复用')
  await respond(env, p2.requestId, 'deny')
  const end2 = await waitForTurnEnd(env, t2.turnId)
  assert.equal(reasonOf(end2), 'completed')
  assert.equal(sysCount(env, 'bash/start'), 0, '两回合全程零 bash/start')
})

test('S-02 进程面: 高危命令 ask 卡超时 + 迟到 session → alreadySettled、规则豁免不写（下一回合同规则重新弹卡）', async () => {
  const env = await makeEnv(callThenStop('bash_run', { command: 'rm -rf .car/tmp/a' }), { authzTimeoutMs: 200 })
  const t1 = await send(env, '清临时目录')
  const p1 = await waitForPendingPred(env, (p) => p.requestId.includes(':command-rule:'))
  const end1 = await waitForTurnEnd(env, t1.turnId)
  assert.equal(reasonOf(end1), 'completed', 'timeout-default-deny 后模型继续收口')
  const late = await respond(env, p1.requestId, 'session')
  assert.equal(late.outcome, 'alreadySettled', '超时后迟到 session 不复活等待卡')
  const t2 = await send(env, '再清')
  await waitForPendingPred(env, (p) => p.requestId.includes(':command-rule:') && p.requestId !== p1.requestId)
  await waitForTurnEnd(env, t2.turnId)
  assert.equal(sysCount(env, 'bash/start'), 0, '两回合全程零 bash/start')
})

test('S-01 网络面: browser_open 域名卡 pending 时停止 + 迟到 session → 零 browser/* 事件、aborted 收口、域名 grant 不落盘', async () => {
  const env = await makeEnv(callThenStop('browser_open', { url: 'https://zb22-domain.example/a' }), { browser: true })
  const t1 = await send(env, '打开站点')
  const p1 = await waitForPendingPred(env, (p) => p.requestId.includes(':browser_open:'))
  const ab = await abort(env, t1.turnId)
  assert.equal(ab.settled, 'aborted')
  const late = await respond(env, p1.requestId, 'session')
  assert.equal(late.outcome, 'alreadySettled', '停止后迟到 session 不被接受')
  const end1 = await waitForTurnEnd(env, t1.turnId)
  assert.equal(reasonOf(end1), 'aborted')
  assertNoDispatch(env, t1.turnId, 'browser/')
  // 域名 grant 未写：同域第二回合必须重新人审（否则免审直派——§4.7 派发前现读盘）
  const t2 = await send(env, '再开一页')
  const p2 = await waitForPendingPred(env, (p) => p.requestId.includes(':browser_open:') && p.requestId !== p1.requestId)
  await respond(env, p2.requestId, 'deny')
  await waitForTurnEnd(env, t2.turnId)
  const grantsFile = join(env.userData, 'browser-grants.json')
  assert.ok(!existsSync(grantsFile) || !readFileSync(grantsFile, 'utf8').includes('zb22-domain.example'), '域名 grant 未落盘')
})

test('S-02 网络面: browser_open 域名卡超时 + 迟到 session → alreadySettled、域名 grant 不落盘', async () => {
  const env = await makeEnv(callThenStop('browser_open', { url: 'https://zb22-domain.example/a' }), { browser: true, authzTimeoutMs: 200 })
  const t1 = await send(env, '打开站点')
  const p1 = await waitForPendingPred(env, (p) => p.requestId.includes(':browser_open:'))
  const end1 = await waitForTurnEnd(env, t1.turnId)
  assert.equal(reasonOf(end1), 'completed')
  assertNoDispatch(env, t1.turnId, 'browser/')
  const late = await respond(env, p1.requestId, 'session')
  assert.equal(late.outcome, 'alreadySettled', '超时后迟到 session 不复活等待卡')
  const t2 = await send(env, '再开一页')
  await waitForPendingPred(env, (p) => p.requestId.includes(':browser_open:') && p.requestId !== p1.requestId)
  const grantsFile = join(env.userData, 'browser-grants.json')
  assert.ok(!existsSync(grantsFile) || !readFileSync(grantsFile, 'utf8').includes('zb22-domain.example'), '域名 grant 未落盘')
})

test('S-01 网络面: browser_act 高危卡 pending 时停止 → 等待卡终结（迟到 once = alreadySettled）、零 browser/* 事件', async () => {
  const env = await makeEnv(callThenStop('browser_act', { action: 'click', text: '提交订单' }), { browser: true })
  const t1 = await send(env, '下单')
  const p1 = await waitForPendingPred(env, (p) => p.requestId.includes(':browser-act-risk:'))
  const ab = await abort(env, t1.turnId)
  assert.equal(ab.settled, 'aborted')
  const end1 = await waitForTurnEnd(env, t1.turnId)
  assert.equal(reasonOf(end1), 'aborted')
  assertNoDispatch(env, t1.turnId, 'browser/')
  const late = await respond(env, p1.requestId, 'once')
  assert.equal(late.outcome, 'alreadySettled', '高危卡被停止终结——迟到 once 不被接受')
  assert.ok(resolvedOf(env).some((r) => r.requestId === p1.requestId && r.outcome === 'cancelled'), 'cancelled resolved 推送')
})
