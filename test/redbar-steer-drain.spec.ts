/**
 * R-v03-1 回归：模型错误时引导 FIFO 消费有界（2026-10-23 v0.3 终验步⑦③红条）
 *
 * 红条形态：drainPending 启动引导 run 未置 busy 门控 → 轮询门 `!this.busy` 恒真 →
 * 25ms tick 内未收口的引导被反复重发（失败耗时 30s ≫ tick → 上千并发重复 run →
 * 审计链刷数百条 turnEnd error）。修复 = busy 门控 + 已尝试守卫。
 *
 * 本测试用 200ms 失败耗时（≫ 25ms tick——修复前必然触发重发窗口）断言：
 * 每条引导恰好一次 error 收口（turnEnd 计数 = 1），链事件总量有界。
 *
 * 0.24.0 / ZS-1 语义变更登记：内核 error 收口 = 队列暂停（旧：drain 把队列逐条烧完——同一故障多半
 * 复现，排队消息连着各失败一次）。有界性判据不动：暂停期间零 turnEnd；每次显式【继续队列】只多出
 * 被续跑那一条的恰一次收口。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-redbar-steer-${label}-`))
}

/**
 * 可控模型：首次调用 hang 300ms 后拒（保持 busy 窗口供引导排队）；
 * 后续调用 200ms 后拒（≫ 25ms 轮询 tick——修复前每个 tick 重发一次）。
 */
function gatedRejectingModel(): (h: SessionHandle) => () => Promise<{ stopReason: 'stop'; text: string; secretsRedacted: 0 }> {
  let first = true
  return (_h: SessionHandle) => async () => {
    if (first) {
      first = false
      await new Promise((r) => setTimeout(r, 300))
    } else {
      await new Promise((r) => setTimeout(r, 200))
    }
    throw new Error('CAR-E-LLM-UNREACHABLE: socket hang up')
  }
}

test('R-v03-1: steer drain under persistent model error stays bounded（0.24.0：error 收口即暂停队列，逐次显式继续——每回合仍恰一次收口）', async () => {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: gatedRejectingModel() })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  const sid = sess.sessionId
  const wid = ws.id

  /** turnEnd 计数（按 turnId）——链事件推送即落盘最新 */
  const turnEndCounts = (): Record<string, number> => {
    const byTurn: Record<string, number> = {}
    for (const m of pushes) {
      if (m.topic !== 'push:session-event') continue
      const e = (m.payload as { event: { kind: string; turnId: string } }).event
      if (e.kind === 'turnEnd') byTurn[e.turnId] = (byTurn[e.turnId] ?? 0) + 1
    }
    return byTurn
  }
  type RuntimeLite = { queue: Array<{ turnId: string }>; queuePaused?: boolean; activeTurnId: string | null }
  const lastRuntime = (): RuntimeLite | undefined =>
    pushes.filter((m) => m.topic === 'push:session-runtime').map((m) => m.payload as RuntimeLite).at(-1)
  const waitFor = async (fn: () => boolean, what: string, timeoutMs = 8000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (!fn()) {
      if (Date.now() > deadline) throw new Error(`等待超时：${what}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 500)) // ≫ 200ms 失败耗时 + 旧 25ms tick×20

  // T1 开 busy 窗口（不 await——300ms 后拒）；窗口内排队两条引导
  void svc.dispatch('turn:send', { workspaceId: wid, sessionId: sid, text: 'T1-主消息' })
  await new Promise((r) => setTimeout(r, 80))
  void svc.dispatch('turn:send', { workspaceId: wid, sessionId: sid, text: '引导A' })
  await new Promise((r) => setTimeout(r, 80))
  void svc.dispatch('turn:send', { workspaceId: wid, sessionId: sid, text: '引导B' })
  await waitFor(() => turnEndCounts()['T1'] === 1, 'T1 error 收口')
  // 0.24.0：error 收口 = 队列暂停——T2/T3 不被发起（修复前：200ms 失败窗内每 25ms 重发 → 数十条重复 turnEnd）
  await settle()
  assert.deepEqual(turnEndCounts(), { T1: 1 }, 'T1 失败后队列暂停——T2/T3 未被发起')
  assert.deepEqual(lastRuntime()!.queue.map((q) => q.turnId), ['T2', 'T3'], '排队引导留链')
  assert.equal(lastRuntime()!.queuePaused, true, '暂停显式下发')
  assert.equal(lastRuntime()!.activeTurnId, null)
  // 显式继续：只续跑队首 T2 → 同一故障复现 → 再次暂停（T3 仍未发起）
  await svc.dispatch('turn:resume', { workspaceId: wid, sessionId: sid })
  await waitFor(() => turnEndCounts()['T2'] === 1, 'T2 error 收口')
  await settle()
  assert.deepEqual(turnEndCounts(), { T1: 1, T2: 1 }, 'T2 失败后再次暂停——T3 未被发起；T1/T2 各恰一次收口')
  assert.deepEqual(lastRuntime()!.queue.map((q) => q.turnId), ['T3'])
  assert.equal(lastRuntime()!.queuePaused, true)
  await svc.dispatch('turn:resume', { workspaceId: wid, sessionId: sid })
  await waitFor(() => turnEndCounts()['T3'] === 1, 'T3 error 收口')
  await settle()
  const rep = (await svc.dispatch('audit:report', { workspaceId: wid, sessionId: sid })) as {
    events: Array<{ kind: string; turnId: string; meta?: Record<string, unknown> }>
  }
  const ends = rep.events.filter((e) => e.kind === 'turnEnd')
  const byTurn: Record<string, number> = {}
  for (const e of ends) byTurn[e.turnId] = (byTurn[e.turnId] ?? 0) + 1
  console.log('turnEnd counts by turnId:', JSON.stringify(byTurn))
  console.log('total events:', rep.events.length)
  // 有界断言：三条 turn 各恰一次收口；无重复消费
  assert.deepEqual(byTurn, { T1: 1, T2: 1, T3: 1 }, '每条 turn 恰一次收口（禁重复消费刷链）')
  assert.ok(rep.events.length <= 15, `链事件总量有界（实际 ${rep.events.length}；1.27.4/0.23.0 S-10 起每执行回合 +1 条 turn/dispatch 调度叙事——3 回合 +3）`)
  assert.equal(lastRuntime()!.queuePaused, false, '队列排空后暂停位清除')
  svc.dispose()
})
