/**
 * zb21-2（F-P6 子代理收口呈现）——2026-11-30 真实使用实锤补丁批第二件
 *
 * 痛点：子代理收口事实只在子链 settlement（子链文件），父链仅有 join/kill——主 turn 死亡
 * 无 join 时任务行永挂「运行中」（三子代理秒级收口而 UI 运行中 33m16s 僵尸行）。
 *
 * 覆盖：
 *  - task-rows：subagent/exit 消费（complete→done / aborted→stopped / join 后到覆盖 / kill
 *    先落 exit 后到覆盖 / 无收口 active 不变 / 收割 stopped 形态）
 *  - SubagentManager.reapOrphans：spawn 无收口补 exit stopped（幂等）；有收口不补
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionLog } from '@lqc123qwe/car-runtime'
import { SubagentManager } from '../src/host-core/subagent.ts'
import { taskRowsFrom } from '../src/renderer/task-rows.ts'

type Evt = { kind: string; ts: number; payload: unknown }
const sys = (ts: number, payload: Record<string, unknown>): Evt => ({ kind: 'system', ts, payload })
const spawn = (ts: number, id = 'sa1'): Evt => sys(ts, { type: 'subagent/spawn', subagentId: id, task: '调研任务' })
const exit = (ts: number, outcome: string, extra: Record<string, unknown> = {}, id = 'sa1'): Evt =>
  sys(ts, { type: 'subagent/exit', subagentId: id, outcome, ...extra })
const join = (ts: number, id = 'sa1'): Evt => sys(ts, { type: 'subagent/join', subagentId: id, reason: 'complete' })
const kill = (ts: number, id = 'sa1'): Evt => sys(ts, { type: 'subagent/kill', subagentId: id, reason: 'user/model requested kill' })

const stateOf = (rows: ReturnType<typeof taskRowsFrom>, id = 'sa1'): string =>
  rows.find((r) => r.id === id)?.state ?? '(missing)'

test('zb21-2: task-rows——exit complete → done；exit aborted → stopped；收割 stopped 形态', () => {
  assert.equal(stateOf(taskRowsFrom([spawn(1000), exit(2000, 'complete')])), 'done', '自然收口 = done')
  assert.equal(stateOf(taskRowsFrom([spawn(1000), exit(2000, 'aborted')])), 'stopped', 'aborted 收口 = stopped')
  assert.equal(stateOf(taskRowsFrom([spawn(1000), exit(2000, 'aborted', { stopped: true, note: '宿主重启收割' })])), 'stopped', '收割形态 = stopped')
})

test('zb21-2: task-rows——join 后到覆盖 exit（结论态）；kill 先落 exit 后到覆盖 = stopped', () => {
  assert.equal(stateOf(taskRowsFrom([spawn(1000), exit(1500, 'complete'), join(2000)])), 'joined', 'join 后到覆盖 = joined（既有语义不动）')
  assert.equal(stateOf(taskRowsFrom([spawn(1000), kill(1500), exit(1600, 'aborted')])), 'stopped', 'kill→exit 链序 = stopped（exit 后到覆盖）')
})

test('zb21-2: task-rows——无收口 active 不变（兼容线：无 exit 事件链投影逐字节同 0.21.0）', () => {
  const rows = taskRowsFrom([spawn(1000)])
  assert.equal(stateOf(rows), 'active')
  assert.equal(rows[0]!.durationMs, null)
})

test('zb21-2: reapOrphans——spawn 无收口补 exit stopped（幂等二跑 0）；有收口不补', () => {
  const log = new SessionLog('S-zb212')
  log.append('runtime', 'system', 'session', { type: 'subagent/spawn', subagentId: 'orphan-a', task: '孤儿' })
  log.append('runtime', 'system', 'session', { type: 'subagent/spawn', subagentId: 'settled-b', task: '已汇合' })
  log.append('runtime', 'system', 'T1', { type: 'subagent/join', subagentId: 'settled-b', reason: 'complete' })
  log.append('runtime', 'system', 'session', { type: 'subagent/spawn', subagentId: 'killed-c', task: '已终止' })
  log.append('runtime', 'system', 'T1', { type: 'subagent/kill', subagentId: 'killed-c', reason: 'x' })
  log.append('runtime', 'system', 'session', { type: 'subagent/spawn', subagentId: 'exited-d', task: '已exit' })
  log.append('runtime', 'system', 'session', { type: 'subagent/exit', subagentId: 'exited-d', outcome: 'complete' })

  const m = new SubagentManager({ parentLog: log } as unknown as ConstructorParameters<typeof SubagentManager>[0])
  const n1 = m.reapOrphans()
  assert.equal(n1, 1, '仅 orphan-a 补收口（join/kill/exit 三态齐不补）')
  const e = log.events.find((x) => x.kind === 'system' && (x.payload as Record<string, unknown>)['type'] === 'subagent/exit' && (x.payload as Record<string, unknown>)['subagentId'] === 'orphan-a')
  assert.ok(e, '孤儿 exit 落链')
  assert.equal((e!.payload as Record<string, unknown>)['stopped'], true, '收割 stopped 形态')
  assert.equal(m.reapOrphans(), 0, '幂等二跑零补（exit 落链后 spawn 已收口）')

  const rows = taskRowsFrom(log.events as unknown as Evt[])
  assert.equal(stateOf(rows, 'orphan-a'), 'stopped', '收割后行态 stopped（僵尸自愈）')
  assert.equal(stateOf(rows, 'settled-b'), 'joined')
  assert.equal(stateOf(rows, 'killed-c'), 'killed')
  assert.equal(stateOf(rows, 'exited-d'), 'done')
})
