/**
 * zb23-3（0.23.0 批 B / 2026-12-04 会话交互复核 S-03 / S-04）：渲染层运行时投影纯函数。
 *
 *  - runtimeIsNewer：(hostEpoch, rev) 字典序新者胜——旧代次 / 旧修订丢弃
 *  - settleOpenRuntime：打开响应快照为基底，在途日志按到达序重放（RPC 响应与推送通道不保证到达序）
 *  - 事件合并（批 B 的 S-07 最小半件 mergeOpenEvents）：批 D 起本体迁入 session-projection
 *    （mergeProjected / 投影存储），合并口径的用例原样随迁——见文件末尾
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addPendingCard, cardsFromRuntime, isTurnActive, removePendingCard, runtimeIsNewer, settleOpenRuntime, type RuntimeFlightEntry } from '../src/renderer/session-runtime.ts'
import { createProjectionStore, mergeProjected } from '../src/renderer/session-projection.ts'
import type { AuthzPendingPush, QuestionPendingPush, SessionEventDTO, SessionRuntimeState } from '../src/shared/ipc-contract.ts'

let revSeq = 100
function runtime(over: Partial<SessionRuntimeState> & Pick<SessionRuntimeState, 'phase'>): SessionRuntimeState {
  revSeq++
  return {
    workspaceId: 'ws',
    sessionId: 'S',
    hostEpoch: 1,
    rev: revSeq,
    activeTurnId: null,
    activeSince: null,
    queue: [],
    pendingAuthz: [],
    pendingQuestions: [],
    ts: 1,
    ...over,
  }
}

const question = (id: string): QuestionPendingPush => ({ kind: 'pending', workspaceId: 'ws', sessionId: 'S', requestId: id, questions: [{ question: 'q', options: [{ label: 'a', description: 'a' }, { label: 'b', description: 'b' }] }], ts: 1 })
const authz = (id: string): AuthzPendingPush => ({ kind: 'pending', workspaceId: 'ws', sessionId: 'S', requestId: id, tool: 'fs_write', capability: 'fs-write', resource: 'out/a.txt', timeoutMs: 120_000, ts: 1 })
const ev = (seq: number): SessionEventDTO => ({ seq, ts: seq, actor: 'user', kind: 'user', turnId: 'T1', payload: 'm' + seq, prevHash: 'p', hash: 'h' + seq })

test('S-03 runtimeIsNewer: (hostEpoch, rev) 字典序新者胜；无已应用版本 = 任何快照都算新', () => {
  assert.equal(runtimeIsNewer(null, { hostEpoch: 1, rev: 1 }), true)
  assert.equal(runtimeIsNewer({ hostEpoch: 1, rev: 5 }, { hostEpoch: 1, rev: 6 }), true)
  assert.equal(runtimeIsNewer({ hostEpoch: 1, rev: 5 }, { hostEpoch: 1, rev: 5 }), false, '同修订不重放')
  assert.equal(runtimeIsNewer({ hostEpoch: 1, rev: 5 }, { hostEpoch: 1, rev: 4 }), false, '旧修订丢弃')
  assert.equal(runtimeIsNewer({ hostEpoch: 1, rev: 9 }, { hostEpoch: 2, rev: 1 }), true, '新代次修订号从头起仍算新')
  assert.equal(runtimeIsNewer({ hostEpoch: 2, rev: 1 }, { hostEpoch: 1, rev: 99 }), false, '旧代次高修订丢弃')
})

test('S-03 忙态: 有活动回合才忙——faulted / idle 不冒充运行中', () => {
  assert.equal(isTurnActive(runtime({ phase: 'running', activeTurnId: 'T1', activeSince: 1 })), true)
  assert.equal(isTurnActive(runtime({ phase: 'waiting-question', activeTurnId: 'T1', activeSince: 1 })), true)
  assert.equal(isTurnActive(runtime({ phase: 'faulted' })), false)
  assert.equal(isTurnActive(runtime({ phase: 'idle' })), false)
})

test('S-03 卡片增删: requestId 幂等去重；按 requestId 移除；快照整体取卡', () => {
  const q1 = question('q:1')
  const q2 = question('q:2')
  assert.deepEqual(addPendingCard([q1], q1), [q1], '重复入队幂等')
  assert.equal(addPendingCard([q1], q2).length, 2)
  assert.deepEqual(removePendingCard([q1, q2], 'q:1'), [q2])
  assert.deepEqual(removePendingCard([q2], 'q:1'), [q2], '移除不存在的卡 = 原样')
  const r = runtime({ phase: 'waiting-authz', activeTurnId: 'T1', pendingAuthz: [authz('a1')], pendingQuestions: [q1] })
  const cards = cardsFromRuntime(r)
  assert.equal(cards.pendings.length, 1)
  assert.equal(cards.askCards.length, 1)
  assert.notEqual(cards.pendings, r.pendingAuthz, '快照卡列表为副本（防外部改写快照）')
})

test('S-03 settleOpenRuntime: 无快照（只读回放）= 零卡空闲；有快照 = 整体取卡 + 忙态', () => {
  const none = settleOpenRuntime(undefined, [])
  assert.deepEqual([none.version, none.cards, none.busy], [null, { pendings: [], askCards: [] }, false])
  const r = runtime({ phase: 'waiting-question', activeTurnId: 'T1', activeSince: 7, pendingQuestions: [question('q:1')] })
  const got = settleOpenRuntime(r, [])
  assert.deepEqual(got.version, { hostEpoch: 1, rev: r.rev })
  assert.deepEqual(got.cards.askCards.map((c) => c.requestId), ['q:1'])
  assert.equal(got.busy, true)
})

test('S-03 settleOpenRuntime: 在途日志重放——快照之后的卡片增删被补上；增删幂等', () => {
  const base = runtime({ phase: 'running', activeTurnId: 'T1' })
  const later = runtime({ phase: 'waiting-question', activeTurnId: 'T1', pendingQuestions: [question('q:1')] })
  const log: RuntimeFlightEntry[] = [
    { kind: 'question-add', card: question('q:1') }, // 早于后续快照——幂等
    { kind: 'snapshot', runtime: later },             // 晚于响应快照——取代基底
    { kind: 'authz-add', card: authz('a1') },         // 快照之后的增量——补上
    { kind: 'authz-add', card: authz('a1') },         // 重复推送——幂等
  ]
  const got = settleOpenRuntime(base, log)
  assert.deepEqual(got.version, { hostEpoch: 1, rev: later.rev }, '晚到的快照为基底')
  assert.deepEqual(got.cards.askCards.map((c) => c.requestId), ['q:1'])
  assert.deepEqual(got.cards.pendings.map((c) => c.requestId), ['a1'])
  assert.equal(got.busy, true)

  // 快照带卡、在途期间已收口 → 卡不复活
  const withCard = runtime({ phase: 'waiting-question', activeTurnId: 'T1', pendingQuestions: [question('q:2')] })
  const removed = settleOpenRuntime(withCard, [{ kind: 'question-remove', requestId: 'q:2' }])
  assert.deepEqual(removed.cards.askCards, [])
  // 授权卡同理
  const withAuthz = runtime({ phase: 'waiting-authz', activeTurnId: 'T1', pendingAuthz: [authz('a9')] })
  assert.deepEqual(settleOpenRuntime(withAuthz, [{ kind: 'authz-remove', requestId: 'a9' }]).cards.pendings, [])
})

test('S-03 settleOpenRuntime: 旧快照（同代次低修订）不拉低基底；新代次快照整体接管', () => {
  const fresh = runtime({ phase: 'waiting-question', activeTurnId: 'T1', pendingQuestions: [question('q:3')] })
  const older = { ...runtime({ phase: 'running', activeTurnId: 'T1' }), rev: fresh.rev - 1 }
  const got = settleOpenRuntime(fresh, [{ kind: 'snapshot', runtime: older }])
  assert.deepEqual(got.version, { hostEpoch: 1, rev: fresh.rev }, '旧快照被忽略')
  assert.deepEqual(got.cards.askCards.map((c) => c.requestId), ['q:3'], '基底卡不被旧快照清掉')

  // 宿主重启：新代次快照（空闲零卡）整体接管旧代次基底的在途卡
  const oldEpoch = { ...runtime({ phase: 'waiting-question', activeTurnId: 'T1', pendingQuestions: [question('q:4')] }), hostEpoch: 1, rev: 99 }
  const newEpoch = { ...runtime({ phase: 'idle' }), hostEpoch: 2, rev: 1 }
  const after = settleOpenRuntime(oldEpoch, [{ kind: 'snapshot', runtime: newEpoch }])
  assert.deepEqual([after.version, after.busy, after.cards], [{ hostEpoch: 2, rev: 1 }, false, { pendings: [], askCards: [] }])
})

test('S-07 事件合并（批 B 最小半件随迁）：无缓存 = 响应为准；缓存 + 增量按 seq 去重保序；在途推送不丢不重', () => {
  assert.deepEqual(mergeProjected(undefined, [ev(1), ev(2)]).map((e) => e.seq), [1, 2])
  assert.deepEqual(mergeProjected([ev(1), ev(2), ev(3)], [ev(4), ev(5)]).map((e) => e.seq), [1, 2, 3, 4, 5])
  // 响应在途期间 seq 4 已由现场推送进缓存，响应增量又含 3..5 → 去重
  assert.deepEqual(mergeProjected([ev(1), ev(2), ev(3), ev(4)], [ev(3), ev(4), ev(5)]).map((e) => e.seq), [1, 2, 3, 4, 5])
  // 响应快照之后的现场推送（seq 6）保留——旧形态会用 await 前的旧缓存覆盖掉它
  assert.deepEqual(mergeProjected([ev(1), ev(2), ev(6)], [ev(3)]).map((e) => e.seq), [1, 2, 3, 6])
  // 服务端链短于缓存（append-only 下不应发生）= 服务端权威覆盖——批 D 起由投影存储的整链替换
  // （打开对齐据此重拉，见 zb25-2「宿主权威覆盖」）承担
  const store = createProjectionStore()
  store.merge('S', [ev(1), ev(2), ev(3)])
  assert.deepEqual(store.replace('S', [ev(1), ev(2)]).map((e) => e.seq), [1, 2])
})
