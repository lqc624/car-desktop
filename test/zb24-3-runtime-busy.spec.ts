/**
 * zb24-3（0.23.0 批 C / 2026-12-04 会话交互复核 S-06）：渲染层全面消费运行时快照——
 * 忙态 / 运行回合 / 计时 / 队列不再从本地布尔量与 user / turnEnd 事件推断。
 *
 * 旧形态（复核源码实锤）：
 *  - 任意非 authz 的 turnEnd 都 setBusy(false)——T1 收口后宿主立即接续 T2，但没有任何
 *    「turnStarted」推送把 UI 重新置忙 → 续跑中「正在生成但停止按钮消失」；
 *  - 「运行中回合」= busy 时 seq 最靠前的未闭合 user → 续跑中的 T2 被标成待执行；
 *  - 秒表取最后一条 user 事件的 ts → 排队消息一到就把当前回合计时换成排队消息的时间。
 *
 * 新形态：busy = sendInFlight || activeTurnId !== null（activeTurnId / activeSince / queue 直读
 * 运行时快照）；turn:send 回包自带权威快照，与推送同走新者胜。
 *
 * 纯函数面：activeTurnOf / settleOpenRuntime 返回胜出快照；App.tsx 不可在 node 下导入
 * （React 视图模块），其接线口径由静态门锁定——门在旧源码上必红。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { SessionRuntimeState } from '../src/shared/ipc-contract.ts'
import { activeTurnOf, optimisticRunningTurn, runtimeIsNewer, settleOpenRuntime } from '../src/renderer/session-runtime.ts'
import { mergeProjected } from '../src/renderer/session-projection.ts'

let rev = 0
function snapshot(partial: Partial<SessionRuntimeState> & Pick<SessionRuntimeState, 'activeTurnId'>): SessionRuntimeState {
  rev++
  return {
    workspaceId: 'ws',
    sessionId: 'S',
    hostEpoch: 1,
    rev,
    phase: partial.phase ?? (partial.activeTurnId !== null ? 'running' : 'idle'),
    activeSince: partial.activeSince !== undefined ? partial.activeSince : partial.activeTurnId !== null ? 1000 : null,
    queue: partial.queue ?? [],
    pendingAuthz: [],
    pendingQuestions: [],
    ts: 0,
    ...partial,
  }
}

test('S-06 activeTurnOf：运行回合 / 起点 / 队列直读快照——空闲、故障、快照缺席均无运行回合', () => {
  const running = snapshot({ activeTurnId: 'T2', activeSince: 2000, queue: [{ turnId: 'T3', seq: 9, enqueuedAt: 5000 }, { turnId: 'T4', seq: 12, enqueuedAt: 5100 }] })
  assert.deepEqual(activeTurnOf(running), { turnId: 'T2', since: 2000, queue: running.queue })
  // 秒表口径：起点 = 宿主登记的 activeSince（2000），不是排队消息 T3 的 enqueuedAt（5000）
  assert.equal(activeTurnOf(running).since, 2000)
  assert.deepEqual(activeTurnOf(snapshot({ activeTurnId: null, phase: 'idle' })), { turnId: null, since: null, queue: [] })
  // 故障态：无运行回合（不冒充运行中），留链队列如实直读（不因故障清空）
  const faulted = snapshot({ activeTurnId: null, phase: 'faulted', lastFault: { code: 'turn-run-failed', message: 'x' }, queue: [{ turnId: 'T2', seq: 3, enqueuedAt: 1 }] })
  assert.deepEqual(activeTurnOf(faulted), { turnId: null, since: null, queue: faulted.queue })
  assert.deepEqual(activeTurnOf(null), { turnId: null, since: null, queue: [] }, '只读回放 / 宿主重启后 = 无运行回合')
})

test('S-06 settleOpenRuntime：返回胜出的快照本体——在途日志里更新的快照取代响应快照', () => {
  const t1 = snapshot({ activeTurnId: 'T1' })
  const t2 = snapshot({ activeTurnId: 'T2', activeSince: 3000 })
  // 响应快照（T1 活动中）在途期间 T1 已收口、T2 已接续：日志里更新的快照胜出
  const settled = settleOpenRuntime(t1, [{ kind: 'snapshot', runtime: t2 }])
  assert.equal(settled.runtime, t2)
  assert.equal(settled.busy, true)
  assert.deepEqual(activeTurnOf(settled.runtime), { turnId: 'T2', since: 3000, queue: [] })
  // 响应快照更新：旧日志快照丢弃
  const newer = snapshot({ activeTurnId: null })
  const settled2 = settleOpenRuntime(newer, [{ kind: 'snapshot', runtime: t2 }])
  assert.equal(settled2.runtime, newer)
  assert.equal(settled2.busy, false)
  // 无快照（只读回放）
  const settled3 = settleOpenRuntime(undefined, [])
  assert.equal(settled3.runtime, null)
  assert.equal(settled3.busy, false)
})

test('S-06 T1→T2 换道：新快照接管、迟到旧快照丢弃（新者胜——续跑期间忙态不落空）', () => {
  const t1 = snapshot({ activeTurnId: 'T1' })
  const t2 = snapshot({ activeTurnId: 'T2' })
  assert.equal(runtimeIsNewer({ hostEpoch: 1, rev: t1.rev }, t2), true, 'T2 活动快照接管')
  assert.equal(runtimeIsNewer({ hostEpoch: 1, rev: t2.rev }, t1), false, 'T1 的迟到快照不把 UI 拉回旧回合')
  assert.equal(activeTurnOf(t2).turnId, 'T2', '运行回合随快照换道（不依赖任何 turnStarted 推送）')
  // 事件面与快照面互不推断：turnEnd 事件只进事件流
  const events = [{ seq: 1, kind: 'turnEnd', turnId: 'T1', ts: 0, payload: null, meta: {} }] as never[]
  assert.equal(mergeProjected(undefined, events).length, 1)
})

test('S-06 发送在途乐观值：最新未闭合 user = 运行中（不闪待执行）；已闭合 / 无未闭合 = undefined', () => {
  const user = (seq: number, turnId: string) => ({ seq, kind: 'user', turnId, ts: 0, payload: 'x', meta: {} }) as never
  const end = (seq: number, turnId: string) => ({ seq, kind: 'turnEnd', turnId, ts: 0, payload: null, meta: {} }) as never
  // 新消息的 user 事件先于快照到达：T2 = 最新的未闭合 → 运行中
  assert.equal(optimisticRunningTurn([user(1, 'T1'), end(2, 'T1'), user(3, 'T2')]), 'T2')
  assert.equal(optimisticRunningTurn([user(1, 'T1'), end(2, 'T1')]), undefined, '无未闭合回合')
  assert.equal(optimisticRunningTurn([]), undefined)
})

test('S-06 静态门：App.tsx 忙态唯一写权 = 运行时快照（turnEnd 不写忙态；推断函数退役）', () => {
  const app = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8')
  // ① 没有忙态 setter：busy 是派生值
  assert.doesNotMatch(app, /setBusy\(/, 'busy 不得有本地 setter（唯一写权 = 运行时快照）')
  assert.match(app, /const busy = sendInFlight \|\| activeTurnId !== null/, 'busy = 发送在途 ∪ 有活动回合')
  // ② 推断函数退役：不再由「最早的未闭合 user」推断运行回合
  assert.doesNotMatch(app, /runningTurnIdOf/, '运行回合推断函数应已退役（改读 activeTurnId）')
  assert.doesNotMatch(app, /e\.kind === 'user'\)\.at\(-1\)\?\.ts/, '秒表不得取最后一条 user 事件的时间（排队消息一到即换道）')
  assert.match(app, /const turnStartTs = active\.since/, '秒表起点 = 快照 activeSince')
  // ③ turnEnd 处理块不写运行时态（T1 的 turnEnd 只结束 T1）——块界 = 该 if 的 6 空格缩进闭合括号
  const start = app.indexOf("if (p.event.kind === 'turnEnd' && !p.event.turnId.startsWith('authz:')) {")
  assert.ok(start >= 0, 'turnEnd 处理块在册')
  const blockEnd = app.slice(start).search(/\r?\n {6}\}\r?\n/)
  assert.ok(blockEnd > 0, 'turnEnd 处理块闭合')
  const block = app.slice(start, start + blockEnd)
  assert.match(block, /setStream\(/, '块界正确（含既有的增量清理）')
  assert.doesNotMatch(block, /setRuntime\(|applyRuntime\(/, 'turnEnd 处理块不得写运行时快照')
  // ④ 消费点全部改读快照（仅发送在途窗口允许乐观值——新消息的 user 事件可先于快照到达）
  assert.match(
    app,
    /buildChatItems\(events, activeTurnId \?\? \(sendInFlight \? optimisticRunningTurn\(events\) : undefined\), showThinking, runHeads\)/,
    '待执行徽标以快照运行回合为准（发送在途才取乐观值）',
  )
  assert.equal((app.match(/abortTurn\(selected\.id, openId, activeTurnId \?\? undefined\)/g) ?? []).length, 2, '停止入口（停止按钮 + 提问卡停止）均以快照回合锚定')
  assert.match(app, /if \(r\.runtime\) applyRuntime\(r\.runtime\)/, 'turn:send 回包快照落地（与推送同走新者胜）')
  assert.match(app, /turnQueue\.length > 0 && <span className="sp-badge"/, '队列展示读快照 queue')
})

test('S-06 静态门：宿主侧——装配单点与泵（递归 drain + 轮询退役；回包携带快照）', () => {
  const handle = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'session-handle.ts'), 'utf8')
  assert.doesNotMatch(handle, /drainPending\(\)|setInterval\(/, '轮询 drain 应已退役（单异步 FIFO 泵 await 到收口）')
  // 0.24.0（ZS-1）：emitOnIdle——泵由【继续队列】/ 空闲入队自起跑时补收尾快照（executeTurn 路径传 false 防双推）
  assert.match(handle, /private async pump\(emitOnIdle = true\): Promise<void>/, 'FIFO 泵在册')
  // 0.24.0（ZS-1）：泵的接续闸门 = 暂停位，且仅此一个。内核停止旗标（abort.aborted）只属正在运行的
  // 回合——拿它当队列闸门会让「停止后、收口前点继续」悬挂在泵首行（zb28 ZS-1f 的缺陷形态）
  assert.match(handle, /if \(this\.queuePaused\) return/, '泵受暂停位门控')
  assert.doesNotMatch(handle, /while \(!this\.abort\.aborted\)/, '泵不得再受内核停止旗标门控')
  assert.match(handle, /this\.abort\.aborted = false \/\/ 被停止的回合已收口/, '轮到的排队回合从干净旗标起跑')
  // 普通回合与排队回合共用同一装配函数：sendTurn 直调一次 + 泵内经内核 prepare 钩子一次
  assert.equal((handle.match(/this\.prepareTurn\(/g) ?? []).length, 2, 'prepareTurn 恰两个调用点（普通回合 / 排队回合）')
  assert.match(handle, /runTurnAndClose\(next\.turnId, \(\) => this\.prepareTurn\(text, memoryInject\)\)/, '排队回合经内核 runTurn.prepare 钩子装配')
  // 普通回合：装配先于 user 落链与 busy=true（S6M-4 死锁形态防线不动）
  const send = handle.slice(handle.indexOf('  sendTurn('), handle.indexOf('private enqueueIntent'))
  assert.ok(send.indexOf('this.prepareTurn(text, opts.memoryInject === true)') < send.indexOf("this.log.append('user', 'user', turnId, text)"), '普通回合装配先于 user 落链')
  assert.ok(send.indexOf("this.log.append('user', 'user', turnId, text)") < send.indexOf('this.busy = true'), 'busy=true 在 user 落链之后')
  // 入队不装配：enqueueIntent 只落 user + 冻结选项
  const enqueue = handle.slice(handle.indexOf('private enqueueIntent'), handle.indexOf('private prepareTurn'))
  assert.doesNotMatch(enqueue, /prepareTurn\(/, '入队不得装配（注入行会进当前回合后续请求）')
  assert.match(enqueue, /queuedIntents\.set\(steerId, memoryInject\)/, '发送选项入队时冻结')
  const service = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'service.ts'), 'utf8')
  assert.match(service, /return \{ \.\.\.sent, runtime: runtimeSnapshotOf\(handle\) \}/, 'turn:send 回包携带权威快照')
})
