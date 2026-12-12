/**
 * zb26（0.23.0 批 E / 2026-12-04 会话交互复核 S-10）：恢复后一键重发——「重发为新回合」。
 *
 * 旧形态（复核源码实锤）：崩溃前排队引导补记 interrupted，恢复后不自动消费——安全但不可操作：
 * 用户看不到「本次有多少条从未执行」，也没有重发入口（T22 锁定的是「0 算对」，不是可行动）。
 *
 * 新形态：
 *  - 恢复报告 +notExecutedTurns（内核 recoverInterrupted 补记前保留未闭合输入清单；turn/dispatch
 *    叙事由宿主调度侧落链——model_visible=0；旧链 dispatched='unknown' 不猜）；
 *  - 重发 = turn:send +retryOf（宿主校验来源回合在链且收口态可重发，fail-visible）→ 新 turnId
 *    + `turn/retry` 叙事（retryOfTurnId/retryOfSeq）锚定来源；原 interrupted 链不改写（append-only）；
 *    可重发收口态：interrupted（恢复报告重发面）+ 0.24.0 / ZS-3 起 error（含 max-steps）/ max-tokens
 *    （失败块【重发为新回合】——zb28 ZS-3a/3b）；completed / aborted 仍拒；
 *  - busy 时重发 = 引导排队（叙事先于排队 user 落链，FIFO 消费）；**默认不自动重跑**（渲染层静态门
 *    锁定：重发只能由按钮显式触发）。
 *
 * 依赖内核 1.27.4（recoverInterrupted 报告 notExecutedTurns）：发布内核 1.27.3 上恢复报告断言为红，
 * dep 钉新版后转绿；叙事 / 重发 / 校验为桌面侧能力，钉住态照常工作。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { NotExecutedTurn, SessionEventDTO, SessionOpenResult, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const ASK = [{ question: '选哪个？', header: '方案', options: [{ label: '甲', description: '甲案' }, { label: '乙', description: '乙案' }] }]

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb26-${label}-`))
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
}

const eventsOf = (env: Env): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as { event: SessionEventDTO }).event)

const waitForTurnEnd = async (env: Env, turnId: string): Promise<SessionEventDTO> => {
  const deadline = Date.now() + 6000
  for (;;) {
    const end = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (end) return end
    if (Date.now() > deadline) throw new Error(`等待超时：turnEnd ${turnId}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** svc1：T1 = fs_write（人审放行）→ ask_user 挂起——调用方 dispose = 崩溃现场（T1 未收口） */
async function interruptedSession(): Promise<Env> {
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  let step = 0
  const svc = createHostService({
    userDataDir: tmpDir('ud'),
    modelFnOverride: () => async () => {
      step++
      if (step === 1) return { stopReason: 'toolUse', toolCalls: [{ id: 'w1', tool: 'fs_write', args: { path: 'out/a.txt', content: 'once' } }] }
      if (step === 2) return { stopReason: 'toolUse', toolCalls: [{ id: 'a1', tool: 'ask_user', args: { questions: ASK } }] }
      return { stopReason: 'stop', text: '不该走到' }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  // 人审卡定向放行（fs_write 过门；ask_user readonly 直判不进人审门）
  svc.onPush((m) => {
    if (m.topic !== 'push:authz-pending') return
    const p = m.payload as { requestId: string }
    setTimeout(() => { void svc.dispatch('authz:respond', { workspaceId: ws.id, sessionId: sess.sessionId, requestId: p.requestId, decision: 'once' }).catch(() => {}) }, 0)
  })
  await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: '先写后问' })
  return { svc, ws, sess, root, pushes }
}

/** 重开同一工作区（新进程等价态）——svc1 须已 dispose */
async function reopen(env1: Env, model: () => Promise<{ stopReason: string; text?: string }>): Promise<{ env: Env; opened: SessionOpenResult }> {
  const svc = createHostService({ userDataDir: tmpDir('ud2'), modelFnOverride: () => model })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: env1.root })) as WorkspaceInfo
  const opened = (await svc.dispatch('session:open', { workspaceId: ws.id, sessionId: env1.sess.sessionId })) as SessionOpenResult
  return { env: { svc, ws, sess: env1.sess, root: env1.root, pushes }, opened }
}

test('S-10 E2E：恢复报告未执行清单 + 重发为新回合（turn/retry 锚点、原链不改写、调度叙事在链）', async () => {
  const env1 = await interruptedSession()
  await new Promise((r) => setTimeout(r, 50)) // 人审放行 → ask_user 挂起到位
  env1.svc.dispose() // 崩溃现场

  const { env: env2, opened } = await reopen(env1, async () => ({ stopReason: 'stop', text: '重发收口' }))
  try {
    assert.ok(opened.recovery, '打开即恢复')
    assert.equal(opened.recovery!.interruptedTurns, 1)
    assert.equal(opened.recovery!.pendingAfterRecovery, 0, 'S-10：pendingSteers 更名（恢复后仍排队数）')
    const user1 = opened.events.find((e) => e.kind === 'user' && e.turnId === 'T1')!
    assert.ok(user1)
    // 恢复报告未执行清单：T1 已被调度执行（turn/dispatch 叙事在链——宿主调度侧落链）= 已派发中断
    assert.deepEqual(opened.recovery!.notExecutedTurns, [{ turnId: 'T1', seq: user1.seq, text: '先写后问', dispatched: 'yes' }])
    assert.ok(
      opened.events.some((e) => e.kind === 'system' && e.turnId === 'T1' && (e.payload as Record<string, unknown>)['type'] === 'turn/dispatch'),
      '调度叙事在链（model_visible=0）',
    )

    // 重发为新回合：新 turnId + turn/retry 叙事锚定来源；原链不改写
    const item = opened.recovery!.notExecutedTurns![0]!
    const sent = (await env2.svc.dispatch('turn:send', {
      workspaceId: env2.ws.id,
      sessionId: env2.sess.sessionId,
      text: item.text,
      retryOf: { turnId: item.turnId, seq: item.seq },
    })) as { turnId: string }
    assert.equal(sent.turnId, 'T2', '重发 = 新回合（不续写旧中断回合）')
    const end2 = await waitForTurnEnd(env2, 'T2')
    assert.equal((end2.meta as Record<string, unknown>)['reason'], 'completed')

    const after = (await env2.svc.dispatch('session:open', { workspaceId: env2.ws.id, sessionId: env2.sess.sessionId })) as SessionOpenResult
    // turn/retry 叙事：归属新回合、锚定来源，先于新回合 user 事件
    const retryNarr = after.events.find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'turn/retry')!
    assert.ok(retryNarr, 'turn/retry 叙事落链')
    assert.equal(retryNarr.turnId, 'T2')
    assert.equal((retryNarr.payload as Record<string, unknown>)['retryOfTurnId'], 'T1')
    assert.equal((retryNarr.payload as Record<string, unknown>)['retryOfSeq'], user1.seq)
    assert.ok(retryNarr.seq < after.events.find((e) => e.kind === 'user' && e.turnId === 'T2')!.seq, '叙事先于新回合 user 落链')
    // 原链不改写：T1 的 user 事件原样（payload/seq/hash 全等）
    const user1After = after.events.find((e) => e.kind === 'user' && e.turnId === 'T1')!
    assert.deepEqual(
      { seq: user1After.seq, payload: user1After.payload, hash: user1After.hash },
      { seq: user1.seq, payload: user1.payload, hash: user1.hash },
    )
    // 调度叙事：T1（中断前已派发）与 T2（重发执行）都在链
    const dispatches = after.events.filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'turn/dispatch')
    assert.deepEqual(dispatches.map((e) => e.turnId), ['T1', 'T2'])
    // 不自动重跑：除 T1（恢复补记）与 T2（显式重发）外无其他真回合收口（authz:* 审计事件不算回合）
    assert.ok(
      !after.events.some((e) => e.kind === 'turnEnd' && /^T\d+$/.test(e.turnId) && e.turnId !== 'T1' && e.turnId !== 'T2'),
      '重发前无自动重跑回合',
    )
  } finally {
    env2.svc.dispose()
  }
})

test('S-10 校验：重发目标不在链 / 非可重发收口态 / retryOf 形态非法 = fail-visible 零落链', async () => {
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: tmpDir('ud'), modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'ok' }) })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    const env: Env = { svc, ws, sess, root, pushes }
    const t1 = (await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: '已完成的一问' })) as { turnId: string }
    await waitForTurnEnd(env, t1.turnId)
    const opened = (await svc.dispatch('session:open', { workspaceId: ws.id, sessionId: sess.sessionId })) as SessionOpenResult
    const count = opened.eventCount
    await assert.rejects(
      () => svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: 'x', retryOf: { turnId: 'T99', seq: 0 } }),
      /重发目标回合不存在/,
    )
    // 0.24.0 / ZS-3：拒绝文案随白名单扩展改写（interrupted / error / max-tokens 可重发）——completed 仍拒
    await assert.rejects(
      () => svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: 'x', retryOf: { turnId: 'T1', seq: 0 } }),
      /重发目标回合不可重发（T1 reason=completed）——仅 interrupted \/ error \/ max-tokens 收口的回合可重发/,
      'completed 回合不可重发',
    )
    await assert.rejects(
      () => svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: 'x', retryOf: { turnId: 42 } as never }),
      /retryOf 非法/,
    )
    const after = (await svc.dispatch('session:open', { workspaceId: ws.id, sessionId: sess.sessionId })) as SessionOpenResult
    assert.equal(after.eventCount, count, '校验失败零落链')
  } finally {
    svc.dispose()
  }
})

test('S-10 busy 重发 = 引导排队：turn/retry 叙事先于排队 user 落链；FIFO 消费后照常完成', async () => {
  const env1 = await interruptedSession()
  await new Promise((r) => setTimeout(r, 50))
  env1.svc.dispose()
  // 慢模型：T2 执行窗口内发起重发（busy → steer 排队）
  const { env: env2, opened } = await reopen(env1, async () => {
    await new Promise((r) => setTimeout(r, 400))
    return { stopReason: 'stop', text: '慢收口' }
  })
  try {
    const item: NotExecutedTurn = opened.recovery!.notExecutedTurns![0]!
    const t2 = (await env2.svc.dispatch('turn:send', { workspaceId: env2.ws.id, sessionId: env2.sess.sessionId, text: '执行中的慢问' })) as { turnId: string }
    // 等待 T2 真正运行中（运行时快照 activeTurnId = T2）再发重发——busy 判定确定性
    for (let i = 0; ; i++) {
      const rt = env2.pushes.find((m) => m.topic === 'push:session-runtime' && (m.payload as { activeTurnId?: string }).activeTurnId === t2.turnId)
      if (rt) break
      if (i > 300) throw new Error('等待超时：T2 运行中快照')
      await new Promise((r) => setTimeout(r, 10))
    }
    const sent = (await env2.svc.dispatch('turn:send', {
      workspaceId: env2.ws.id,
      sessionId: env2.sess.sessionId,
      text: item.text,
      retryOf: { turnId: item.turnId, seq: item.seq },
    })) as { turnId: string; steer?: boolean }
    assert.equal(sent.steer, true, 'busy 重发 = 引导排队')
    assert.notEqual(sent.turnId, t2.turnId)
    await waitForTurnEnd(env2, t2.turnId) // T2 收口 → pump 接续重发回合
    const end3 = await waitForTurnEnd(env2, sent.turnId) // 重发回合被 FIFO 消费并收口
    assert.equal((end3.meta as Record<string, unknown>)['reason'], 'completed')
    const after = (await env2.svc.dispatch('session:open', { workspaceId: env2.ws.id, sessionId: env2.sess.sessionId })) as SessionOpenResult
    const retryNarr = after.events.find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'turn/retry')!
    assert.ok(retryNarr, '排队重发的叙事在链')
    assert.equal(retryNarr.turnId, sent.turnId)
    assert.equal((retryNarr.payload as Record<string, unknown>)['retryOfTurnId'], item.turnId)
    assert.ok(retryNarr.seq < after.events.find((e) => e.kind === 'user' && e.turnId === sent.turnId)!.seq, '叙事先于排队 user')
    const dispatches = after.events.filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'turn/dispatch')
    assert.deepEqual(dispatches.map((e) => e.turnId), ['T1', t2.turnId, sent.turnId], '每个执行回合一条调度叙事')
  } finally {
    env2.svc.dispose()
  }
})

test('S-10 静态门：渲染层重发面（显式触发不自动重跑；列表随打开落地、随切换/删除清空）', () => {
  const app = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8')
  assert.match(app, /const \[retryableTurns, setRetryableTurns\] = useState<NotExecutedTurn\[\]>\(\[\]\)/, '重发列表状态在册')
  assert.match(app, /data-testid="retry-bar"/, '重发条在聊天视图')
  assert.match(app, /void retryTurn\(t\)/, '重发 = 按钮显式触发')
  assert.match(app, /setRetryableTurns\(r\.recovery\?\.notExecutedTurns \?\? \[\]\)/, '列表随打开落地')
  assert.match(app, /sendText\(item\.text, \{ turnId: item\.turnId, seq: item\.seq \}\)/, '重发经发送核心（busy 自动走 steer FIFO）')
  // 不自动重跑：retryTurn 全文恰两处（const 定义 + 按钮调用点）——无任何自动触发面
  assert.equal((app.match(/retryTurn\b/g) ?? []).length, 2, 'retryTurn 仅定义 + 按钮调用（默认不重跑红线）')
  // 收口面
  assert.match(app, /setRetryableTurns\(\[\]\) \/\/ S-10：重发列表随会话视图清空/, '切工作区清空')
  assert.match(app, /setRetryableTurns\(\[\]\) \/\/ S-10：已删会话的重发列表一并清空/, '删会话清空')
})
