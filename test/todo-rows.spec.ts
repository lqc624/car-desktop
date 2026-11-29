/**
 * v0.20.0 · 待办面板批（todo_write 工具面 + 链投影派生 + 双开关显示面）
 *
 * 覆盖：
 *  - 组 1：todoRowsFrom 纯函数——链即真值（最新 todo_write toolCall 全量覆写）/无调用 = null/
 *    非 todo_write 调用忽略/防御式解析（非法条目剔除、异形态不抛）
 *  - 组 2：todoWriteTool 单元——声明面（name/readonly——readonly 策略面不藏）/run 校验
 *    fail-visible（缺 todos/非数组/条数超限/空 content/超长/status 非枚举）/合法覆写回执
 *  - 组 3：E2E 生产装配（modelFnOverride 真跑内核 runTurn/AuthzService）——authorize ⓪⁼
 *    自动批准（「为什么没问人」审计留痕 APPROVED）+ 默认策略与 readonly 策略双放行 +
 *    toolResult 回执零 authorization-denied + 渲染派生联动（链上事件 → 待办面板行）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { todoRowsFrom, type TodoState } from '../src/renderer/todo-rows.ts'
import { builtinTools, todoWriteTool, TODO_ITEM_MAX_CHARS, TODO_ITEM_MAX_COUNT } from '../src/host-core/tools.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

// ───────────────────────── 组 1：todoRowsFrom（链投影纯函数） ─────────────────────────

const call = (seq: number, tool: string, args: unknown, id = 'c-' + seq) =>
  ({ kind: 'toolCall', seq, turnId: 'T1', payload: { id, tool, args } })

test('组1: todoRowsFrom——最新调用全量覆写；无调用 = null；非 todo_write 忽略', () => {
  // 无 todo_write 调用 = null（面板不呈现）
  assert.equal(todoRowsFrom([call(0, 'fs_read', { path: 'a' })]), null)
  assert.equal(todoRowsFrom([]), null)
  // 最新调用 = 当前态（全量覆写语义——前次调用不残留）
  const s1 = todoRowsFrom([
    call(1, 'todo_write', { todos: [{ content: '旧一', status: 'pending' }, { content: '旧二', status: 'pending' }] }),
    call(2, 'fs_read', { path: 'a' }, 'c-other'),
    call(3, 'todo_write', { todos: [{ content: '新一', status: 'in_progress' }] }),
  ]) as TodoState
  assert.deepEqual(s1.todos, [{ content: '新一', status: 'in_progress' }])
  assert.equal(s1.seq, 3, 'seq = 面板脚注锚点（最新落链位）')
  assert.equal(s1.callId, 'c-3')
  // 空数组 = 清空（合法覆写——空清单态）
  const s2 = todoRowsFrom([call(1, 'todo_write', { todos: [{ content: 'x', status: 'pending' }] }), call(2, 'todo_write', { todos: [] })]) as TodoState
  assert.deepEqual(s2.todos, [])
})

test('组1: todoRowsFrom——防御式解析（非法条目剔除；异形态不抛、不伪造）', () => {
  // 非法条目剔除（fail-visible：面板少一行而非假数据）
  const s = todoRowsFrom([
    call(1, 'todo_write', {
      todos: [
        { content: '合法', status: 'pending' },
        { content: '', status: 'pending' }, // 空 content 剔除
        { content: '状态非法', status: 'weird' }, // 非枚举 status 剔除
        { content: '缺状态' }, // 缺 status 剔除
        '非对象条目', // 非对象剔除
        null, // null 剔除
        { content: '合法二', status: 'done' },
      ],
    }),
  ]) as TodoState
  assert.deepEqual(s.todos, [
    { content: '合法', status: 'pending' },
    { content: '合法二', status: 'done' },
  ])
  // 异形态 toolCall（args 无 todos 数组）不抛、不产态
  assert.equal(todoRowsFrom([call(1, 'todo_write', {})]), null)
  assert.equal(todoRowsFrom([{ kind: 'toolCall', seq: 1, turnId: 'T1', payload: { tool: 'todo_write' } }]), null)
  assert.equal(todoRowsFrom([{ kind: 'toolCall', seq: 1, turnId: 'T1', payload: null }]), null)
})

// ───────────────────────── 组 2：todoWriteTool（工具面单元） ─────────────────────────

test('组2: todoWriteTool——声明面（readonly 不藏于只读面）+ builtinTools 注册位', () => {
  const t = todoWriteTool()
  assert.equal(t.name, 'todo_write')
  assert.equal(t.declaredSideEffect, 'readonly', '会话内工作记忆零用户资产触达——readonly 声明（授权门放行在 ⓪⁼ 分支）')
  assert.ok(t.description.includes('全量覆写'), '描述须自述全量覆写语义（模型正确用法靠描述引导）')
  // builtinTools 恒含（会话级工具——不依赖工作区/查看器装配位）
  assert.ok(builtinTools('/tmp/x').some((d) => d.name === 'todo_write'))
})

test('组2: todoWriteTool.run——校验 fail-visible（六类非法输入全拒）', async () => {
  const run = todoWriteTool().run
  await assert.rejects(() => run({}), /缺少 todos/)
  await assert.rejects(() => run({ todos: '不是数组' }), /缺少 todos|非数组/)
  await assert.rejects(() => run({ todos: Array.from({ length: TODO_ITEM_MAX_COUNT + 1 }, () => ({ content: 'x', status: 'pending' })) }), /条数超限/)
  await assert.rejects(() => run({ todos: [{ content: '   ', status: 'pending' }] }), /content 为空/)
  await assert.rejects(() => run({ todos: [{ content: '长'.repeat(TODO_ITEM_MAX_CHARS + 1), status: 'pending' }] }), /content 超限/)
  await assert.rejects(() => run({ todos: [{ content: 'x', status: 'running' }] }), /status 非法/)
})

test('组2: todoWriteTool.run——合法覆写回执（清单原样回显 + 计数）', async () => {
  const r = (await todoWriteTool().run({
    todos: [
      { content: '  侦察现场  ', status: 'in_progress' }, // 首尾空白 trim（链上存净形）
      { content: '修复', status: 'pending' },
      { content: '验证', status: 'done' },
    ],
  })) as { todos: Array<{ content: string; status: string }>; counts: { total: number; pending: number; inProgress: number; done: number } }
  assert.deepEqual(r.todos, [
    { content: '侦察现场', status: 'in_progress' },
    { content: '修复', status: 'pending' },
    { content: '验证', status: 'done' },
  ])
  assert.deepEqual(r.counts, { total: 3, pending: 1, inProgress: 1, done: 1 })
})

// ───────────────────────── 组 3：E2E（生产装配——turn.spec 同款挂具） ─────────────────────────

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-todo-${label}-`))
}

/** 复刻 chatStep 落链行为：assistant 文本非空即 append（工具调用事件由 runTurn 落，不在回调层） */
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
  pushes: PushMessage[]
}

async function makeEnv(script: (h: SessionHandle) => HostModelFn): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(
    join(root, 'car.config.ts'),
    "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n",
    'utf8',
  )
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: script })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, pushes }
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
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

/** 脚本模型工厂：每 turn 首步 toolUse(todo_write) → 次步 stop（assistant 落链复刻 chatStep） */
function todoThenStop(todos: unknown): (h: SessionHandle) => HostModelFn {
  return (h: SessionHandle) => {
    let lastTurn = ''
    return async () => {
      const t = h.currentTurnId()
      if (t !== lastTurn) {
        lastTurn = t
        return { stopReason: 'toolUse', toolCalls: [{ id: 'c-todo-' + t, tool: 'todo_write', args: { todos } }] }
      }
      return emitAssistant(h, { stopReason: 'stop', text: 'done' })
    }
  }
}

test('组3 E2E: 默认策略 todo_write——⓪⁼ 自动批准（零人审门）+ 链投影联动渲染派生', async () => {
  const todos = [
    { content: '侦察现场', status: 'in_progress' },
    { content: '修复缺陷', status: 'pending' },
    { content: '门禁验证', status: 'pending' },
  ]
  const env = await makeEnv(todoThenStop(todos))
  try {
    const sent = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      text: '列个待办再干',
    })) as { turnId: string }
    const end = await waitForTurnEnd(env, sent.turnId)
    assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'completed')
    const evts = eventsOf(env).filter((e) => e.turnId === sent.turnId)
    const callEv = evts.find((e) => e.kind === 'toolCall') as { payload: { tool: string; args: { todos: unknown[] } } } | undefined
    assert.ok(callEv, 'toolCall 落链')
    assert.equal(callEv!.payload.tool, 'todo_write')
    // 内核 gated-call 契约：授权决策先落日志后放行（error=authorization-denied 是留痕形态——
    // granted=true = 放行，执行回执另有 toolResult；granted=false = 人审门拒绝即真拒）
    const gateEv = evts.find(
      (e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['error'] === 'authorization-denied',
    ) as { payload: { granted: boolean } } | undefined
    assert.ok(gateEv, '授权决策留痕 toolResult 落链')
    assert.equal(gateEv!.payload.granted, true, '⓪⁼ 自动批准 granted=true（不弹人审门）')
    const resEv = evts.find((e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['result'] !== undefined) as
      | { payload: { id: string; result?: { counts: unknown } } }
      | undefined
    assert.ok(resEv, '执行回执 toolResult 落链')
    assert.ok(resEv!.payload.result, 'run 回执在结果位')
    // 授权审计留痕：「为什么没问人」可答（decideByRule APPROVED 落 authz:* 链行——reason 在 meta 位）
    const authzEv = eventsOf(env).find(
      (e) => e.kind === 'turnEnd' && e.turnId.startsWith('authz:') && String((e.payload as Record<string, unknown>)['decision'] ?? '') === 'APPROVED',
    )
    assert.ok(authzEv, '授权审计 APPROVED 行落链')
    assert.ok(String(authzEv!.turnId).includes(':ro-tool:todo_write:'), 'authorizationId 指名 todo_write')
    assert.ok(String((authzEv!.meta as Record<string, unknown>)['reason'] ?? '').includes('todo_write'), '审计 reason（meta 位）指名 todo_write')
    // 渲染派生联动：链上事件 → 待办面板行（链即真值零新事实源）
    const state = todoRowsFrom(eventsOf(env))
    assert.ok(state, '面板数据源非空')
    assert.deepEqual(state!.todos, todos, '面板清单 ≡ 模型覆写清单')
  } finally {
    env.svc.dispose?.()
  }
})

test('组3 E2E: readonly 策略 todo_write——非资产变更放行（⓪⁼ 先于 policy-ro 拒绝线）', async () => {
  const env = await makeEnv(todoThenStop([{ content: '只读会话内记录', status: 'pending' }]))
  try {
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'readonly' })
    const sent = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      text: '只读模式下记个待办',
    })) as { turnId: string }
    const end = await waitForTurnEnd(env, sent.turnId)
    assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'completed', 'turn 正常收口（未被拒绝线截断）')
    const gateEv = eventsOf(env).find(
      (e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['error'] === 'authorization-denied',
    ) as { payload: { granted: boolean } } | undefined
    assert.ok(gateEv, '授权决策留痕 toolResult 落链')
    assert.equal(gateEv!.payload.granted, true, 'readonly 策略零拒绝（工作记忆非资产变更——⓪⁼ 先于 policy-ro 拒绝线）')
    const state = todoRowsFrom(eventsOf(env))
    assert.deepEqual(state!.todos, [{ content: '只读会话内记录', status: 'pending' }])
  } finally {
    env.svc.dispose?.()
  }
})
