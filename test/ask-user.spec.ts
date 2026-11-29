/**
 * v0.20.0 · 提问窗口批（ask_user 工具面 + 无限等待 + 内联卡交互闭环）
 *
 * 裁决基线（2026-11-28 AskUserQuestion 三问）：超时语义 = **无限等待**（停止回合 = 兜底
 * 逃生）；窗口形态 = 聊天流内联卡（授权卡同族）；规模 = ZCode 全量形（1~4 问 × 2~4 选项 +
 * multiSelect + preview 预览对比 + 自由输入恒开）。
 *
 * 覆盖：
 *  - 组 1：askUserTool 单元——声明面（readonly——授权 ⓪⁼ 结构性排除人审门）/校验 fail-visible
 *    （缺 questions/越界/空 question/header 超限/选项数越界/label·description 空/preview 超限/
 *    multiSelect×preview 互斥）/合法提问透传 bridge
 *  - 组 2 E2E：生产装配真跑内核 runTurn/AuthzService——ask_user 挂起（pending 推送）→
 *    question:respond 作答 → toolResult answered（selected 净化：未命中 label 剔除；other/note
 *    trim 落回执）→ turnEnd completed；authorize ⓪⁼ APPROVED 留痕（零人审门）
 *  - 组 3 E2E：无限等待的收口面——turn:abort → waiter 全量收口 unanswered → toolResult
 *    {answered:false} → turnEnd aborted（禁静默代答，禁悬挂烧等待器）
 *  - 组 4 E2E：readonly 策略放行（⓪⁼ 先于 policy-ro 拒绝线——交互面非资产变更）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { askUserTool, ASK_QUESTION_MAX_COUNT } from '../src/host-core/tools.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { QuestionPendingPush, SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

// ───────────────────────── 组 1：askUserTool（工具面单元） ─────────────────────────

test('组1: askUserTool——声明面（readonly）+ bridge 未装配 fail-visible', async () => {
  const t = askUserTool(async () => ({ answered: false, aborted: true }))
  assert.equal(t.name, 'ask_user')
  assert.equal(t.declaredSideEffect, 'readonly', '提问工具进人审门 = 循环自锁——readonly 声明（放行在 ⓪⁼ 分支）')
  assert.ok(t.description.includes('无超时'), '描述须自述无限等待语义（模型正确预期靠描述引导）')
})

test('组1: askUserTool.run——校验 fail-visible（九类非法输入全拒）', async () => {
  const run = askUserTool(async () => ({ answered: true, answers: [] })).run
  const q = (over: Record<string, unknown>): Record<string, unknown> => ({ question: '选哪个？', options: [{ label: '甲', description: '甲案' }, { label: '乙', description: '乙案' }], ...over })
  await assert.rejects(() => run({}), /缺少 questions/)
  await assert.rejects(() => run({ questions: '不是数组' }), /缺少 questions/)
  await assert.rejects(() => run({ questions: [] }), /问题数越界/)
  await assert.rejects(() => run({ questions: Array.from({ length: ASK_QUESTION_MAX_COUNT + 1 }, () => q({})) }), /问题数越界/)
  await assert.rejects(() => run({ questions: [q({ question: '   ' })] }), /question 为空/)
  await assert.rejects(() => run({ questions: [q({ question: '长'.repeat(501) })] }), /question 超限/)
  await assert.rejects(() => run({ questions: [q({ header: '超'.repeat(13) })] }), /header 超限/)
  await assert.rejects(() => run({ questions: [q({ options: [{ label: '独苗', description: '单选项' }] })] }), /选项数越界/)
  await assert.rejects(() => run({ questions: [q({ options: '不是数组' })] }), /options 非数组/)
  await assert.rejects(() => run({ questions: [q({ options: [{ label: '', description: 'x' }, { label: '乙', description: 'y' }] })] }), /label 为空/)
  await assert.rejects(() => run({ questions: [q({ options: [{ label: '甲', description: '' }, { label: '乙', description: 'y' }] })] }), /description 为空/)
  await assert.rejects(() => run({ questions: [q({ options: [{ label: '甲', description: 'x', preview: '预'.repeat(2001) }, { label: '乙', description: 'y' }] })] }), /preview 超限/)
  await assert.rejects(() => run({ questions: [q({ multiSelect: true, options: [{ label: '甲', description: 'x', preview: 'p' }, { label: '乙', description: 'y' }] })] }), /互斥/)
})

test('组1: askUserTool.run——合法提问透传 bridge（answered 形态 + unanswered 形态）', async () => {
  let seen: unknown = null
  const ok = askUserTool(async (questions) => {
    seen = questions
    return {
      answered: true,
      answers: [{ question: '选哪个？', selected: ['甲'], other: '补充一句', note: '附注' }],
    }
  })
  const r = (await ok.run({ questions: [{ question: '选哪个？', header: '方案', options: [{ label: '甲', description: '甲案' }, { label: '乙', description: '乙案' }] }] })) as {
    answered: boolean
    answers: Array<{ question: string; header?: string; selected: string[]; other?: string; note?: string }>
  }
  assert.deepEqual(seen, [{ question: '选哪个？', header: '方案', options: [{ label: '甲', description: '甲案' }, { label: '乙', description: '乙案' }] }], '校验后的净形透传 bridge')
  assert.equal(r.answered, true)
  // header 回显在 handle 层答复对齐（组 2 E2E 覆盖）——工具 run 原样透传 bridge answers
  assert.deepEqual(r.answers, [{ question: '选哪个？', selected: ['甲'], other: '补充一句', note: '附注' }])
  const no = askUserTool(async () => ({ answered: false, aborted: true }))
  const r2 = (await no.run({ questions: [{ question: '还在吗？' }] })) as { answered: boolean; reason?: string }
  assert.equal(r2.answered, false, 'unanswered = 工具结果非错误（turn 不中断）')
  assert.match(r2.reason ?? '', /aborted|中断/)
})

// ───────────────────────── 组 2~4：E2E（turn.spec 同款挂具） ─────────────────────────

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-ask-${label}-`))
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

/** 等待提问 pending 推送（ask_user 挂起即推——无限等待形态下这是唯一交互入口） */
async function waitForAskPending(env: Env, timeoutMs = 5000): Promise<QuestionPendingPush> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const p = env.pushes.filter((m) => m.topic === 'push:question-pending').at(-1)
    if (p) return p.payload as QuestionPendingPush
    if (Date.now() > deadline) throw new Error('waitForAskPending 超时——提问 pending 未推送')
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** 脚本模型工厂：每 turn 首步 toolUse(ask_user) → 次步 stop（assistant 落链复刻 chatStep） */
function askThenStop(questions: unknown): (h: SessionHandle) => HostModelFn {
  return (h: SessionHandle) => {
    let lastTurn = ''
    return async () => {
      const t = h.currentTurnId()
      if (t !== lastTurn) {
        lastTurn = t
        return { stopReason: 'toolUse', toolCalls: [{ id: 'c-ask-' + t, tool: 'ask_user', args: { questions } }] }
      }
      return emitAssistant(h, { stopReason: 'stop', text: 'done' })
    }
  }
}

test('组2 E2E: 默认策略 ask_user——挂起推送 → 作答 → 回执净化落链（零人审门）', async () => {
  const questions = [
    {
      question: '超时语义选哪档？',
      header: '超时',
      options: [
        { label: '无限等待', description: '挂起至作答' },
        { label: '120s 超时', description: '默认拒绝' },
        { label: '可配置', description: '设置面开关' },
      ],
    },
    { question: '还有什么要补充的？（自由输入问）' },
  ]
  const env = await makeEnv(askThenStop(questions))
  try {
    const sent = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      text: '问我一下',
    })) as { turnId: string }
    const pending = await waitForAskPending(env)
    assert.equal(pending.sessionId, env.sess.sessionId)
    assert.match(pending.requestId, /^q:/, 'requestId = 宿主铸造 q: 锚点（waiter 配对——非 toolCall id）')
    assert.equal(pending.questions.length, 2)
    assert.equal(pending.questions[0]!.options.length, 3)
    // 作答：问 1 有效命中「无限等待」+ 未命中 label（须被净化剔除）；问 2 纯自由输入
    await env.svc.dispatch('question:respond', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      requestId: pending.requestId,
      answers: [
        { selected: ['无限等待', '不存在的选项'], note: '按推荐案' },
        { other: '  没有了  ' },
      ],
    })
    const end = await waitForTurnEnd(env, sent.turnId)
    assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'completed')
    const evts = eventsOf(env).filter((e) => e.turnId === sent.turnId)
    // 授权审计留痕：⓪⁼ APPROVED（零人审门——提问工具循环自锁结构性排除）
    const authzEv = eventsOf(env).find(
      (e) => e.kind === 'turnEnd' && e.turnId.startsWith('authz:') && String((e.payload as Record<string, unknown>)['decision'] ?? '') === 'APPROVED',
    )
    assert.ok(authzEv, '授权审计 APPROVED 行落链')
    assert.ok(String(authzEv!.turnId).includes(':ro-tool:ask_user:'), 'authorizationId 指名 ask_user')
    // gate 留痕 toolResult（granted=true = 放行形态）+ 执行回执 toolResult
    const gateEv = evts.find(
      (e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['error'] === 'authorization-denied',
    ) as { payload: { granted: boolean } } | undefined
    assert.ok(gateEv, '授权决策留痕 toolResult 落链')
    assert.equal(gateEv!.payload.granted, true, '⓪⁼ 自动批准 granted=true')
    const resEv = evts.find(
      (e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['result'] !== undefined,
    ) as { payload: { result: { answered: boolean; answers: Array<Record<string, unknown>> } } } | undefined
    assert.ok(resEv, '执行回执 toolResult 落链')
    assert.equal(resEv!.payload.result.answered, true)
    const a1 = resEv!.payload.result.answers[0]!
    assert.deepEqual(a1['selected'], ['无限等待'], '未命中 label 已净化剔除（链上不进未知标签）')
    assert.equal(a1['note'], '按推荐案')
    assert.equal(a1['header'], '超时')
    const a2 = resEv!.payload.result.answers[1]!
    assert.equal(a2['other'], '没有了', '自由输入 trim 落回执')
    assert.deepEqual(a2['selected'], [], '纯自由问 selected 空数组（禁 undefined 噪声）')
  } finally {
    env.svc.dispose?.()
  }
})

test('组3 E2E: turn:abort——在途提问全量收口 unanswered（禁静默代答）', async () => {
  const env = await makeEnv(askThenStop([{ question: '慢慢地问？', options: [{ label: '甲', description: '甲' }, { label: '乙', description: '乙' }] }]))
  try {
    const sent = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      text: '挂着别动',
    })) as { turnId: string }
    await waitForAskPending(env)
    await env.svc.dispatch('turn:abort', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })
    const end = await waitForTurnEnd(env, sent.turnId)
    assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'aborted', 'turn 以 aborted 收口（无限等待的逃生路径真值）')
    const resEv = eventsOf(env).find(
      (e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['result'] !== undefined,
    ) as { payload: { result: { answered: boolean; reason?: string } } } | undefined
    assert.ok(resEv, 'unanswered 回执 toolResult 落链')
    assert.equal(resEv!.payload.result.answered, false, '禁静默代答——未答如实交回模型')
    assert.match(resEv!.payload.result.reason ?? '', /aborted|中断/)
  } finally {
    env.svc.dispose?.()
  }
})

test('组3b E2E: 异 requestId 作答 fail-visible（未在等 = 显式报错）', async () => {
  const env = await makeEnv(askThenStop([{ question: '配对守卫？', options: [{ label: '甲', description: '甲' }, { label: '乙', description: '乙' }] }]))
  try {
    const sent = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      text: '问吧',
    })) as { turnId: string }
    await waitForAskPending(env)
    await assert.rejects(
      () =>
        env.svc.dispatch('question:respond', {
          workspaceId: env.ws.id,
          sessionId: env.sess.sessionId,
          requestId: 'q:nowhere:99',
          answers: [{ selected: ['甲'] }],
        }),
      /未在等/,
      '未配对 requestId = fail-visible（禁静默吞答）',
    )
    // 正确 requestId 作答后 turn 正常收口
    const pending = env.pushes.filter((m) => m.topic === 'push:question-pending').at(-1)!.payload as QuestionPendingPush
    await env.svc.dispatch('question:respond', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      requestId: pending.requestId,
      answers: [{ selected: ['甲'] }],
    })
    await waitForTurnEnd(env, sent.turnId)
  } finally {
    env.svc.dispose?.()
  }
})

test('组4 E2E: readonly 策略 ask_user——⓪⁼ 先于 policy-ro 拒绝线（交互面非资产变更）', async () => {
  const env = await makeEnv(askThenStop([{ question: '只读模式下也能问？', options: [{ label: '能', description: 'a' }, { label: '不能', description: 'b' }] }]))
  try {
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'readonly' })
    const sent = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      text: '只读问一句',
    })) as { turnId: string }
    const pending = await waitForAskPending(env)
    await env.svc.dispatch('question:respond', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      requestId: pending.requestId,
      answers: [{ selected: ['能'] }],
    })
    const end = await waitForTurnEnd(env, sent.turnId)
    assert.equal((end.meta as Record<string, unknown> | null)?.['reason'], 'completed', 'readonly 策略零拒绝（提问面非资产变更）')
    const resEv = eventsOf(env).find(
      (e) => e.kind === 'toolResult' && (e.payload as Record<string, unknown> | null)?.['result'] !== undefined,
    ) as { payload: { result: { answered: boolean } } } | undefined
    assert.ok(resEv?.payload.result.answered, '作答回执在位')
  } finally {
    env.svc.dispose?.()
  }
})
