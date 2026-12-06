/**
 * zb23-2（0.23.0 批 B / 2026-12-04 会话交互复核 S-04）：宿主进程监督器——main 侧宿主生命周期的纯逻辑。
 *
 * 此前形态：宿主 exit 只拒绝在途 RPC，渲染层毫不知情。本测以假进程注入 fork，锁定：
 *  - 代次 hostEpoch 每次拉起 +1；starting → ready → exited 三态广播（exited 带退出码）
 *  - 退出时在途 RPC 全部 fail-visible 拒绝（禁悬挂），inFlight 归零
 *  - 旧代次隔离：被替代实例的迟到 message / exit 一律不影响当前宿主、不达渲染层
 *  - 推送主题白名单（非契约主题丢弃；批 B 三新主题在册）
 *  - 慢通道超时 + 响应即清计时器口径不变；ensure 复用在跑实例
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHostSupervisor, type HostProcessLike, type HostSupervisor } from '../src/main/host-supervisor.ts'
import { IpcPushTopic, type HostStatusPush, type IpcPushTopicName } from '../src/shared/ipc-contract.ts'

class FakeHost implements HostProcessLike {
  readonly forkedEpoch: number
  readonly posted: unknown[] = []
  private readonly handlers = new Map<string, (arg: unknown) => void>()
  constructor(epoch: number) {
    this.forkedEpoch = epoch
  }
  on(event: 'message' | 'exit', cb: (arg: unknown) => void): unknown {
    this.handlers.set(event, cb)
    return this
  }
  postMessage(msg: unknown): void {
    this.posted.push(msg)
  }
  emit(event: 'message' | 'exit', arg: unknown): void {
    this.handlers.get(event)?.(arg)
  }
}

interface Harness {
  sup: HostSupervisor
  forks: FakeHost[]
  statuses: HostStatusPush[]
  pushes: Array<{ topic: IpcPushTopicName; payload: unknown }>
}

function harness(timeoutMs = 1000): Harness {
  const forks: FakeHost[] = []
  const statuses: HostStatusPush[] = []
  const pushes: Array<{ topic: IpcPushTopicName; payload: unknown }> = []
  let tick = 0
  const sup = createHostSupervisor({
    fork: (epoch) => {
      const p = new FakeHost(epoch)
      forks.push(p)
      return p
    },
    onPush: (topic, payload) => pushes.push({ topic, payload }),
    onStatus: (p) => statuses.push(p),
    timeoutMsFor: () => timeoutMs,
    now: () => 1000 + tick++,
  })
  return { sup, forks, statuses, pushes }
}

test('S-04 三态广播: 拉起 = starting（代次 1）→ 宿主首条消息 = ready；RPC 往返 + 错误响应拒绝', async () => {
  const h = harness()
  assert.deepEqual(h.sup.status(), { hostEpoch: 0, state: 'idle', inFlight: 0 }, '未拉起 = idle')
  assert.equal(h.sup.ensure(), 1)
  assert.equal(h.sup.ensure(), 1, 'ensure 复用在跑实例（不重复 fork）')
  assert.equal(h.forks.length, 1)
  assert.equal(h.forks[0]!.forkedEpoch, 1, 'fork 收到本次代次')
  assert.deepEqual(h.statuses.map((s) => [s.hostEpoch, s.status]), [[1, 'starting']])

  const p = h.sup.call<{ ok: true }>('session:open', { x: 1 })
  assert.deepEqual(h.forks[0]!.posted, [{ reqId: 1, channel: 'session:open', payload: { x: 1 } }])
  h.forks[0]!.emit('message', { reqId: 1, result: { ok: true } })
  assert.deepEqual(await p, { ok: true })
  assert.deepEqual(h.statuses.map((s) => [s.hostEpoch, s.status]), [[1, 'starting'], [1, 'ready']], '首条消息 = ready')
  assert.equal(h.sup.status().state, 'ready')

  const bad = h.sup.call('session:open')
  h.forks[0]!.emit('message', { reqId: 2, error: 'CAR-E-DESKTOP: boom' })
  await assert.rejects(bad, /boom/)
  assert.equal(h.sup.status().inFlight, 0, '响应即清在途')
})

test('S-04 退出: 在途 RPC 全部 fail-visible 拒绝 + exited 广播带退出码；inFlight 归零', async () => {
  const h = harness()
  const a = h.sup.call('a')
  const b = h.sup.call('b')
  assert.equal(h.sup.status().inFlight, 2)
  h.forks[0]!.emit('exit', 3)
  await assert.rejects(a, /宿主进程退出（在途请求中止）/)
  await assert.rejects(b, /宿主进程退出（在途请求中止）/)
  assert.equal(h.sup.status().inFlight, 0)
  assert.equal(h.sup.status().state, 'exited')
  const last = h.statuses.at(-1)!
  assert.deepEqual([last.hostEpoch, last.status, last.exitCode], [1, 'exited', 3])

  // 退出码不可得（非数字）= null
  const h2 = harness()
  h2.sup.ensure()
  h2.forks[0]!.emit('exit', undefined)
  assert.equal(h2.statuses.at(-1)!.exitCode, null)
})

test('S-04 代次与旧代次隔离: 重启 = 代次 2 + 新 starting；被替代实例的迟到消息与 exit 一律不生效', async () => {
  const h = harness()
  const a = h.sup.call('a')
  h.forks[0]!.emit('exit', 1)
  await assert.rejects(a, /宿主进程退出/)

  const b = h.sup.call('b')
  assert.equal(h.forks.length, 2, '惰性重启')
  assert.equal(h.forks[1]!.forkedEpoch, 2, '新代次')
  // 实例 1 未收到任何消息即退出——无 ready，直接 exited
  assert.deepEqual(h.statuses.map((s) => [s.hostEpoch, s.status]), [[1, 'starting'], [1, 'exited'], [2, 'starting']])
  assert.equal(h.sup.status().state, 'starting')

  // 旧实例的迟到推送 / 迟到 exit：不到达渲染层、不改变当前宿主态
  const pushesBefore = h.pushes.length
  const statusesBefore = h.statuses.length
  h.forks[0]!.emit('message', { push: true, topic: IpcPushTopic.SessionEvent, payload: { stale: true } })
  h.forks[0]!.emit('message', { reqId: 1, result: 'stale' })
  h.forks[0]!.emit('exit', 9)
  assert.equal(h.pushes.length, pushesBefore, '旧代次推送被丢弃')
  assert.equal(h.statuses.length, statusesBefore, '旧实例 exit 不触发第二次 exited 广播')
  assert.equal(h.sup.status().state, 'starting', '当前宿主不受旧实例影响')

  h.forks[1]!.emit('message', { reqId: 2, result: 'fresh' })
  assert.equal(await b, 'fresh')
  assert.deepEqual(h.statuses.at(-1)!.status, 'ready', '新代次 ready（首条消息）')
  assert.equal(h.sup.status().hostEpoch, 2)
})

test('S-04 推送白名单: 非契约主题丢弃；契约主题（含批 B 三新主题）到达 onPush', () => {
  const h = harness()
  h.sup.ensure()
  h.forks[0]!.emit('message', { push: true, topic: 'push:not-a-contract-topic', payload: { evil: 1 } })
  h.forks[0]!.emit('message', { push: true, topic: 42, payload: { evil: 2 } })
  h.forks[0]!.emit('message', { push: true, payload: { noTopic: 1 } })
  assert.equal(h.pushes.length, 0, '非契约主题 / 非法形态全丢')
  for (const topic of [IpcPushTopic.SessionRuntime, IpcPushTopic.QuestionResolved, IpcPushTopic.HostStatus, IpcPushTopic.AuthzPending]) {
    h.forks[0]!.emit('message', { push: true, topic, payload: { t: topic } })
  }
  assert.deepEqual(h.pushes.map((x) => x.topic), [IpcPushTopic.SessionRuntime, IpcPushTopic.QuestionResolved, IpcPushTopic.HostStatus, IpcPushTopic.AuthzPending])
})

test('S-04 超时口径不变: 慢通道超时拒绝 + 事后响应忽略 + 在途归零', async () => {
  const h = harness(15)
  const p = h.sup.call('slow')
  await assert.rejects(p, /宿主响应超时（slow，>15ms）/)
  assert.equal(h.sup.status().inFlight, 0)
  h.forks[0]!.emit('message', { reqId: 1, result: 'late' }) // 已超时收口——忽略，且首条消息仍算 ready
  assert.equal(h.sup.status().state, 'ready')
  assert.equal(h.sup.status().inFlight, 0)
})
