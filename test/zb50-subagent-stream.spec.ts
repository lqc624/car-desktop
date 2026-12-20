/**
 * zb50（0.32.0 子代理后台输出流 · 翻案⑧）：子代理在后台跑时的输出可见面。
 *
 * 分三层钉：
 *  1. 宿主级（内核 runTurn 真跑、父子模型回调注入假脚本）：子链落链事件以子链 sessionId 推送；父回合先收口、
 *     子链继续在后台跑到收口落父链 subagent/exit——渲染层仅凭推送即可还原「实时 → 已收口」。
 *  2. 渲染层纯函数：chain-live 归并器（种子 / 事件去重 / hash 冲突 / 增量收口 / 跟随态 / 缺口）、
 *     任务行尾部输出（计数 / 末行 / 截断 / 去重）、活跃计数补 subagent/exit。
 *  3. 接线静态门：App.tsx 的两路分发 + 缺口补拉；ChainView 零 IPC + 四态徽标 + 回到最新；service.ts 子链增量推送；样式。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelFn } from '../src/host-core/types.ts'
import { IpcPushTopic, type SessionDeltaPush, type SessionEventDTO, type SessionEventPush, type SessionRuntimeState, type WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import { applyChainDelta, applyChainEvent, chainLiveBadge, chainRunningOf, markChainAlignFailed, seedChainLive, setChainFollow, type ChainLiveState } from '../src/renderer/chain-live.ts'
import { ProjectionConflictError } from '../src/renderer/session-projection.ts'
import { subagentActiveOf, taskRowsFrom } from '../src/renderer/task-rows.ts'
import { reduceSubagentTail, SUBAGENT_TAIL_LINE_MAX, SUBAGENT_TAIL_MAX_CHARS, tailCountText, tailLineOf } from '../src/renderer/subagent-tail.ts'

// ──────────────── 事件 / 增量夹具 ────────────────

const ev = (seq: number, kind: string, turnId = 'T1', payload: unknown = null, ts = 1000 + seq): SessionEventDTO =>
  ({ seq, ts, actor: 'runtime', kind: kind as SessionEventDTO['kind'], turnId, payload, prevHash: 'p' + seq, hash: 'h' + seq }) as SessionEventDTO

const delta = (turnId: string, over: Partial<SessionDeltaPush> = {}): SessionDeltaPush =>
  ({ workspaceId: 'ws', sessionId: 'SA', turnId, ts: 1, ...over }) as SessionDeltaPush

const rt = (over: Partial<SessionRuntimeState> = {}): SessionRuntimeState =>
  ({ hostEpoch: 1, rev: 1, phase: 'idle', activeTurnId: null, activeSince: null, runSeq: 0, queue: [], queuePaused: false, pendingAuthz: [], pendingQuestions: [], currentRun: null, lastRun: null, lastFault: null, ts: 0, ...over }) as SessionRuntimeState

/** 一条正在跑的子链：session-start + user（任务）——无 turnEnd */
const runningChain = (): SessionEventDTO[] => [
  ev(0, 'system', 'session', { type: 'session-start', parentSessionId: 'P', task: '调研' }),
  ev(1, 'user', 'T1', '调研 a.txt'),
]
const settledChain = (): SessionEventDTO[] => [...runningChain(), ev(2, 'assistant', 'T1', '结论一'), ev(3, 'turnEnd', 'T1', null, 5000)]

// ──────────────── S0 活跃计数 ────────────────

test('zb50-1 S0 活跃计数: subagent/exit 也算收口——自然收口后「活跃 N」回落（与任务行同口径）', () => {
  const spawn = ev(1, 'system', 'T1', { type: 'subagent/spawn', subagentId: 'SA-1', task: 'x' })
  assert.equal(subagentActiveOf([spawn]), 1, '只有 spawn = 活跃 1')
  assert.equal(subagentActiveOf([spawn, ev(2, 'system', 'T1', { type: 'subagent/exit', subagentId: 'SA-1', outcome: 'completed' })]), 0, 'exit = 收口')
  assert.equal(subagentActiveOf([spawn, ev(2, 'system', 'T1', { type: 'subagent/exit', subagentId: 'SA-1', outcome: 'aborted', stopped: true })]), 0, 'exit aborted = 收口')
  assert.equal(subagentActiveOf([spawn, ev(2, 'system', 'T1', { type: 'subagent/join', subagentId: 'SA-1', reason: 'completed' })]), 0, 'join = 收口')
  assert.equal(subagentActiveOf([spawn, ev(2, 'system', 'T1', { type: 'subagent/kill', subagentId: 'SA-1' })]), 0, 'kill = 收口')
  assert.equal(subagentActiveOf([ev(1, 'system', 'T1', { type: 'bash/start', taskId: 'B1', command: 'x' })]), 0, 'bash 任务不计入子代理活跃')
  const spawn2 = ev(3, 'system', 'T2', { type: 'subagent/spawn', subagentId: 'SA-2', task: 'y' })
  assert.equal(subagentActiveOf([spawn, ev(2, 'system', 'T1', { type: 'subagent/exit', subagentId: 'SA-1' }), spawn2]), 1, '两个派生一个收口 = 活跃 1')
  assert.deepEqual(taskRowsFrom([spawn, ev(2, 'system', 'T1', { type: 'subagent/exit', subagentId: 'SA-1', outcome: 'completed' })]).map((r) => r.state), ['done'], '任务行同口径为 done')
})

// ──────────────── S1 归并器：种子 / 运行判定 ────────────────

test('zb50-2 S1 种子: 子链有 user 无 turnEnd = 实时跟随；turnEnd 已落 = 只读快照（收口时刻）；空链看运行时快照', () => {
  const live = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, runningChain(), chainRunningOf(runningChain(), undefined))
  assert.equal(live.mode, 'live', '运行中 = 实时跟随')
  assert.equal(live.loadedAt !== null, true)
  assert.equal(live.settledAt, null)
  assert.equal(live.gap, null)
  assert.equal(live.stream, null)

  const settledEvents = settledChain()
  const snap = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, settledEvents, chainRunningOf(settledEvents, undefined))
  assert.equal(snap.mode, 'snapshot', '已收口 = 只读快照（现状形态不变）')
  assert.equal(snap.settledAt, 5000, '收口时刻 = 子链 turnEnd 的 ts')
  assert.equal(snap.events.length, 4)

  // 链是事实本体：turnEnd 已落 → 即便快照说在跑也不算运行
  assert.equal(chainRunningOf(settledEvents, rt({ phase: 'running', activeTurnId: 'T1' })), false)
  // 链上无 user（只有 session-start）：以运行时快照为准
  const empty = [ev(0, 'system', 'session', { type: 'session-start' })]
  assert.equal(chainRunningOf(empty, rt({ phase: 'running', activeTurnId: 'T1' })), true)
  assert.equal(chainRunningOf(empty, rt({ phase: 'waiting-authz' })), true)
  assert.equal(chainRunningOf(empty, rt()), false)
  assert.equal(chainRunningOf(empty, undefined), false)
  assert.equal(chainRunningOf([], rt({ phase: 'running' })), true)
  // authz: 前缀的 turnEnd 不算收口
  assert.equal(chainRunningOf([...runningChain(), ev(2, 'turnEnd', 'authz:SA:T1:fs_read:c1', { decision: 'APPROVED' })], undefined), true)
  // 链是事实本体：即便调用方说「在跑」，种子里已有 turnEnd 也不算实时（不显示假「实时 · 跟随中」）
  assert.equal(seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, settledChain(), true).mode, 'snapshot')
})

test('zb50-3 S1 事件并入: seq 去重保序 · hash 冲突 fail-visible · assistant 清同回合缓冲 · turnEnd → 已收口', () => {
  let s = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, runningChain(), true)
  s = applyChainDelta(s, delta('T1', { textDelta: '结论' }))
  assert.equal(s.stream?.text, '结论')
  const assistant = ev(2, 'assistant', 'T1', '结论')
  s = applyChainEvent(s, assistant)
  assert.equal(s.events.length, 3)
  assert.equal(s.stream, null, 'assistant 全文到达 = 缓冲收口（屏幕无第二事实源）')
  assert.equal(s.mode, 'live', 'assistant 不等于收口')
  const again = applyChainEvent(s, assistant)
  assert.equal(again, s, '重复事件（现场推送与种子重合）= 返回原引用')
  assert.equal(again.events.length, 3)
  assert.throws(() => applyChainEvent(s, { ...assistant, hash: 'h-other' }), ProjectionConflictError, '同 seq 不同 hash = 冲突，禁静默择一')
  const end = ev(3, 'turnEnd', 'T1', null, 5000)
  const done = applyChainEvent(s, end)
  assert.equal(done.mode, 'settled')
  assert.equal(done.settledAt, 5000)
  assert.equal(done.stream, null)
  // 收口后再来的事件照并（如 join 时的 subagent/usage 落子链），模式不变
  const late = applyChainEvent(done, ev(4, 'system', 'T1', { type: 'subagent/usage' }))
  assert.equal(late.mode, 'settled')
  assert.equal(late.events.length, 5)
  // 另一个回合的 assistant 不清本回合缓冲
  const other = applyChainDelta(s, delta('T1', { textDelta: '续' }))
  const kept = applyChainEvent(other, ev(9, 'assistant', 'T2', '别的回合'))
  assert.equal(kept.stream?.text, '续', '别回合的全文到达不动本回合缓冲（按 turnId 对齐）')
})

test('zb50-4 S1 增量: 实时 / 暂停跟随都并入；已收口 / 快照 / 异常态丢弃；thinking 落链只清思考、toolCall 清整份', () => {
  const base = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, runningChain(), true)
  const paused = setChainFollow(base, false)
  assert.equal(paused.mode, 'paused')
  const p = applyChainDelta(paused, delta('T1', { textDelta: 'a', thinkingDelta: '想' }))
  assert.equal(p.stream?.text, 'a')
  assert.equal(p.stream?.thinking, '想')
  assert.equal(p.mode, 'paused', '并入不改跟随态')
  const tool = applyChainEvent(p, ev(2, 'toolCall', 'T1', { tool: 'fs_read', args: { path: 'a' } }))
  assert.equal(tool.stream, null, '调用落链 = 本响应轮整份缓冲清空')
  const t2 = applyChainDelta(tool, delta('T1', { textDelta: 'b', thinkingDelta: '再想' }))
  const think = applyChainEvent(t2, ev(3, 'thinking', 'T1', '再想'))
  assert.equal(think.stream?.text, 'b', 'thinking 落链只清思考')
  assert.equal(think.stream?.thinking, '', '思考原文由落链块接管')
  const toolName = applyChainDelta(think, delta('T1', { toolName: 'fs_read' }))
  assert.equal(toolName.stream?.toolName, 'fs_read')
  // 已收口 / 快照 / 异常：增量一律丢弃
  const settled = applyChainEvent(toolName, ev(4, 'turnEnd', 'T1', null, 9000))
  assert.equal(settled.mode, 'settled')
  assert.equal(applyChainDelta(settled, delta('T1', { textDelta: '迟到' })), settled, '收口后迟到增量丢弃')
  const snap = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, settledChain(), false)
  assert.equal(applyChainDelta(snap, delta('T1', { textDelta: 'x' })), snap)
  const broken = markChainAlignFailed(snap, 3)
  assert.equal(broken.mode, 'error')
  assert.equal(applyChainDelta(broken, delta('T1', { textDelta: 'x' })), broken)
})

test('zb50-5 S1 跟随态: 实时 ↔ 暂停只在运行态切换；收口 / 快照不受滚动影响；上翻暂停后收口 → 已收口', () => {
  const live = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, runningChain(), true)
  const paused = setChainFollow(live, false)
  assert.equal(paused.mode, 'paused')
  assert.equal(setChainFollow(paused, false), paused, '已是暂停 = 原引用')
  const back = setChainFollow(paused, true)
  assert.equal(back.mode, 'live')
  const snap = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, settledChain(), false)
  assert.equal(setChainFollow(snap, false), snap, '快照态不进暂停')
  const settledFromPaused = applyChainEvent(paused, ev(2, 'turnEnd', 'T1', null, 7000))
  assert.equal(settledFromPaused.mode, 'settled', '暂停中收口 = 已收口')
  assert.equal(setChainFollow(settledFromPaused, true).mode, 'settled', '收口后不回实时')
})

test('zb50-6 S1 缺口: 跳号即记首缺 seq（不静默拼成假完整链）；种子全量并入补洞；补拉超限 fail-visible', () => {
  let s = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, runningChain(), true)
  s = applyChainEvent(s, ev(4, 'assistant', 'T1', '跳号'))
  assert.equal(s.gap, 2, '首缺 seq = 2')
  assert.equal(s.events.length, 3, '跳号事件照并（缺口标记负责 fail-visible）')
  const filled = seedChainLive(s, { workspaceId: 'ws', childId: 'SA' }, [ev(2, 'assistant', 'T1', '补'), ev(3, 'toolCall', 'T1', {})], true)
  assert.equal(filled.gap, null, '全量种子补洞 = 缺口清')
  assert.equal(filled.events.length, 5)
  assert.equal(filled.mode, 'live', '补洞不改跟随态')
  const failed = markChainAlignFailed(filled, 3)
  assert.equal(failed.mode, 'error')
  assert.match(String(failed.error), /CAR-E-DESKTOP-CHAIN-LIVE: .*缺口补拉超限/)
  // 乱序到达（后到的小 seq）在补齐前仍记首缺；补齐即清
  let o = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, runningChain(), true)
  o = applyChainEvent(o, ev(3, 'assistant', 'T1', '先到'))
  assert.equal(o.gap, 2)
  o = applyChainEvent(o, ev(2, 'thinking', 'T1', '后到'))
  assert.equal(o.gap, null, '后到的小 seq 补齐 = 缺口清')
  o = applyChainEvent(o, ev(5, 'assistant', 'T1', '再跳'))
  assert.equal(o.gap, 4, '首缺 seq 随之推进')
  // 补拉时链上已有 turnEnd（运行中收口）= 已收口，而不是只读快照
  // 种子本身不连续（拉到的回放缺中间段）= 种子也要暴露缺口交补拉
  const partial = seedChainLive(null, { workspaceId: 'ws', childId: 'SA' }, [ev(0, 'system', 'session', { type: 'session-start' }), ev(1, 'user', 'T1', 'x'), ev(3, 'assistant', 'T1', '跳')], true)
  assert.equal(partial.gap, 2, '种子合并后仍有空洞必须暴露 gap')
  assert.equal(partial.mode, 'live')
  const settledBySeed = seedChainLive(o, { workspaceId: 'ws', childId: 'SA' }, [...runningChain(), ev(4, 'turnEnd', 'T1', null, 8000), ev(5, 'assistant', 'T1', '再跳')], false)
  assert.equal(settledBySeed.gap, null)
  assert.equal(settledBySeed.mode, 'settled')
  assert.equal(settledBySeed.settledAt, 8000)
})

test('zb50-7 S1 徽标: 读取中 / 实时 · 跟随中 / 已暂停跟随 / 已收口 · 时刻 / 只读快照 · 时刻 / 视图异常', () => {
  const base = { workspaceId: 'ws', childId: 'SA', events: [], stream: null, loadedAt: null, settledAt: null, gap: null, error: null } as ChainLiveState
  assert.equal(chainLiveBadge({ ...base, mode: 'loading' }), '读取中…')
  assert.equal(chainLiveBadge({ ...base, mode: 'live', loadedAt: 1 }), '实时 · 跟随中')
  assert.equal(chainLiveBadge({ ...base, mode: 'paused' }), '已暂停跟随')
  assert.match(chainLiveBadge({ ...base, mode: 'settled', settledAt: new Date(2026, 0, 2, 3, 4, 5).getTime() }), /^已收口 · \d{2}:\d{2}:\d{2}$/)
  assert.match(chainLiveBadge({ ...base, mode: 'snapshot', loadedAt: new Date(2026, 0, 2, 3, 4, 5).getTime() }), /^只读快照 · \d{2}:\d{2}:\d{2}$/)
  assert.equal(chainLiveBadge({ ...base, mode: 'error' }), '视图异常')
})

// ──────────────── S3 任务行尾部输出 ────────────────

test('zb50-8 S3 尾部输出: 计 assistant 消息条数 · 末条取末行 · 超 120 字截断 · seq 去重 · 非字符串不计', () => {
  let t = reduceSubagentTail(undefined, runningChain())
  assert.equal(t.count, 0)
  assert.equal(tailLineOf(t), null, '无输出 = 无尾部行')
  assert.equal(tailCountText(t), '共 0 条输出')
  t = reduceSubagentTail(t, [ev(2, 'assistant', 'T1', '第一行\n第二行\n'), ev(3, 'assistant', 'T1', '结论行')])
  assert.equal(t.count, 2)
  assert.equal(tailLineOf(t), '结论行', '末条的最后非空行')
  assert.equal(tailCountText(t), '最近 1 行 / 共 2 条输出')
  t = reduceSubagentTail(t, [ev(3, 'assistant', 'T1', '结论行')])
  assert.equal(t.count, 2, '同 seq 重放不重复计数')
  t = reduceSubagentTail(t, [ev(4, 'assistant', 'T1', ''), ev(5, 'toolCall', 'T1', { tool: 'fs_read' }), ev(6, 'assistant', 'T1', { ok: true })])
  assert.equal(t.count, 2, '空串 / 非字符串 assistant 不计；工具调用不计')
  assert.equal(tailLineOf(t), '结论行')
  const long = '长'.repeat(SUBAGENT_TAIL_LINE_MAX + 40)
  t = reduceSubagentTail(t, [ev(7, 'assistant', 'T1', long)])
  const line = tailLineOf(t)!
  assert.equal(Array.from(line).length, SUBAGENT_TAIL_LINE_MAX + 1, '超 120 字 = 截断 + 省略号')
  assert.ok(line.endsWith('…'))
  const huge = 'x'.repeat(SUBAGENT_TAIL_MAX_CHARS + 500) + '\n末行'
  t = reduceSubagentTail(t, [ev(8, 'assistant', 'T1', huge)])
  assert.equal(t.truncated, true, '尾部缓存上限 2000 字（只留末段）')
  assert.equal(t.tail.length, SUBAGENT_TAIL_MAX_CHARS)
  assert.equal(tailLineOf(t), '末行', '末行在缓存尾部——截断不影响末行')
  // 乱序：小 seq 后到不覆盖已记的更大 seq
  const s = reduceSubagentTail(t, [ev(7, 'assistant', 'T1', '旧消息')])
  assert.equal(s, t, '旧 seq 不覆盖')
})

// ──────────────── 宿主级：子链推送 + 后台续跑 ────────────────

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb50-${label}-`))
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  pushes: PushMessage[]
}

async function waitFor<T>(get: () => T | undefined | null, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = get()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('zb50-9 宿主: 子链事件以子链 id 推送；父回合先收口、子链后台续跑到 exit 落父链；渲染层仅凭推送还原实时 → 已收口', async () => {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: (h) => {
      let spawned = false
      return async () => {
        if (!spawned) {
          spawned = true
          return { stopReason: 'toolUse', toolCalls: [{ id: 'p-spawn', tool: 'subagent_spawn', args: { task: '后台调研', id: 'SA-ZB50' } }] }
        }
        return { stopReason: 'stop', text: '父回合结束，不等子代理' }
      }
    },
    childModelFnOverride: (o: ChildModelFnOpts): HostModelFn =>
      async () => {
        await new Promise((r) => setTimeout(r, 250))
        o.log.append('model', 'assistant', o.currentTurnId(), '子代理过程输出')
        await new Promise((r) => setTimeout(r, 250))
        return { stopReason: 'stop', text: '子代理结论' }
      },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  svc.onPush((m) => {
    if (m.topic !== IpcPushTopic.AuthzPending) return
    const p = m.payload as { requestId: string }
    if (!p.requestId.includes(':subagent_spawn:')) return
    setTimeout(() => { void svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'once' }).catch(() => {}) }, 0)
  })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  const sent = (await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: '派生后不等' })) as { turnId: string }
  const parentEvents = () => pushes.filter((m) => m.topic === IpcPushTopic.SessionEvent && (m.payload as SessionEventPush).sessionId === sess.sessionId).map((m) => (m.payload as SessionEventPush).event)
  const childEvents = () => pushes.filter((m) => m.topic === IpcPushTopic.SessionEvent && (m.payload as SessionEventPush).sessionId === 'SA-ZB50').map((m) => (m.payload as SessionEventPush).event)
  await waitFor(() => parentEvents().find((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId), '父回合 turnEnd')
  const parentEnd = parentEvents().find((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId)!
  const childAtParentEnd = childEvents().length
  assert.ok(childAtParentEnd > 0, '父回合收口时子链已有事件推送')
  assert.ok(!childEvents().some((e) => e.kind === 'turnEnd'), '父回合收口时子链仍在跑（无 turnEnd）')
  const exit = await waitFor(() => parentEvents().find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)?.['type'] === 'subagent/exit' && (e.payload as Record<string, unknown>)?.['subagentId'] === 'SA-ZB50'), '子代理 exit 落父链')
  assert.ok(exit.ts >= parentEnd.ts, 'exit 在父回合收口之后——后台续跑')
  const childEnd = childEvents().find((e) => e.kind === 'turnEnd')
  assert.ok(childEnd, '子链自己以 turnEnd 收口')
  assert.equal((childEnd as { meta?: { reason?: string } }).meta?.reason, 'completed')

  // 渲染层归并器只吃推送：父回合收口那一刻打开视图 = 实时；随后事件并入；turnEnd → 已收口
  let s = seedChainLive(null, { workspaceId: ws.id, childId: 'SA-ZB50' }, childEvents().slice(0, childAtParentEnd), chainRunningOf(childEvents().slice(0, childAtParentEnd), undefined))
  assert.equal(s.mode, 'live', '父回合结束后打开子链视图 = 实时跟随（后台仍在跑）')
  for (const e of childEvents().slice(childAtParentEnd)) s = applyChainEvent(s, e)
  assert.equal(s.mode, 'settled')
  assert.equal(s.events.length, childEvents().length)
  assert.equal(s.gap, null, '推送齐全无缺口')
  assert.equal(s.events.at(-1)?.kind, 'turnEnd')
  void svc
})

test('zb50-11 宿主: 子代理运行中 session:open 子链 = 只读活子链事件（不触发「打开即恢复」——否则打开实时视图会把子代理打断）', async () => {
  const userData = tmpDir('ud3')
  const root = tmpDir('ws3')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  let childFinished: string | null = null
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: () => {
      let spawned = false
      return async () => {
        if (!spawned) {
          spawned = true
          return { stopReason: 'toolUse', toolCalls: [{ id: 'p-spawn2', tool: 'subagent_spawn', args: { task: '慢子代理', id: 'SA-OPEN' } }] }
        }
        return { stopReason: 'stop', text: '父结束' }
      }
    },
    childModelFnOverride: (): HostModelFn => async () => {
      await new Promise((r) => setTimeout(r, 400))
      return { stopReason: 'stop', text: '子慢结论' }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => {
    pushes.push(m)
    if (m.topic !== IpcPushTopic.AuthzPending) return
    const p = m.payload as { requestId: string }
    if (p.requestId.includes(':subagent_spawn:')) setTimeout(() => { void svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'once' }).catch(() => {}) }, 0)
  })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: '派生慢子代理' })
  const childEvents = () => pushes.filter((m) => m.topic === IpcPushTopic.SessionEvent && (m.payload as SessionEventPush).sessionId === 'SA-OPEN').map((m) => (m.payload as SessionEventPush).event)
  await waitFor(() => childEvents().find((e) => e.kind === 'user'), '子链会话启动落 user')
  // 运行中打开子链：活子链出口——拿到种子（session-start / user），且 recovery=null
  const opened = (await svc.dispatch('session:open', { workspaceId: ws.id, sessionId: 'SA-OPEN' })) as { events: SessionEventDTO[]; recovery: unknown }
  assert.ok(opened.events.some((e) => e.kind === 'user'), '打开回包 = 活子链链上事件')
  assert.equal(opened.recovery, null, '活子链不触发打开即恢复')
  assert.ok(!opened.events.some((e) => e.kind === 'turnEnd'), '打开不打断在途回合')
  const done = await waitFor(() => childEvents().find((e) => e.kind === 'turnEnd'), '子链收口')
  childFinished = (done as { meta?: { reason?: string } }).meta?.reason ?? null
  assert.equal(childFinished, 'completed', '子链不受打开影响，自然收口 completed')
  const after = childEvents()
  assert.ok(!after.some((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)?.['type'] === 'session/recover'), '无恢复补记')
})

// ──────────────── 接线静态门 ────────────────

const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8')

test('zb50-10 接线门: App 两路分发 + 缺口补拉；ChainView 零 IPC + 四态 + 回到最新；service 子链增量推送；样式', () => {
  const app = read('../src/renderer/App.tsx')
  assert.ok(app.includes('applyChainEvent('), '子链事件并入实时视图')
  assert.ok(app.includes('applyChainDelta('), '子链增量并入实时视图')
  assert.ok(app.includes('reduceSubagentTail('), '任务行尾部输出归并')
  assert.ok(app.includes('subagentActiveOf('), '活跃计数走 task-rows 同口径')
  assert.ok(app.includes('markChainAlignFailed('), '缺口补拉超限 fail-visible')
  assert.ok(!app.includes("t === 'subagent/join' || t === 'subagent/kill')"), '活跃计数不再只认 join / kill')

  const chain = read('../src/renderer/ChainView.tsx')
  assert.ok(!chain.includes('window.car.'), 'ChainView 零 IPC（数据由 App 注入）')
  for (const s of ['data-testid="chain-live-badge"', '实时 · 跟随中', '已暂停跟随', '只读快照', 'data-testid="chain-live-latest"', 'data-testid="chain-body"', 'data-testid="chain-snapshot-at"']) {
    assert.ok(chain.includes(s), `ChainView 存在：${s}`)
  }

  const service = read('../src/host-core/service.ts')
  assert.ok(service.includes('sessionId: o.sessionId,'), '子链流式增量以子链 id 归组推送（1.19.0 面——本批消费）')
  assert.ok(service.includes('h.liveChildEvents(sessionId)'), 'session:open 先找活子链（不触发打开即恢复）')
  assert.ok(read('../src/host-core/subagent.ts').includes('liveChildEvents('), 'SubagentManager 暴露活子链只读出口')

  const css = read('../src/renderer/styles.css')
  for (const sel of ['.chain-live-stream', '.chain-latest', '.sp-tail', '.sp-tail-count']) {
    assert.ok(css.includes(sel), `样式存在：${sel}`)
  }
})
