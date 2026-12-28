/**
 * 0.38.0 · 清单 C 组 · Harness² H2-5（zb67）：条目级「收益-代价-时效」判据
 *
 * 判据：
 *  - R-H2-4 前置（最小 spec）：召回零命中 → count 0 / hits 空（store 层）；链层「零命中零落链」由 Z5-1 实证；
 *  - prune-candidate 只能由「recallRounds ≥ N 且 hitCount === 0」触发；文案必含「在有召回记录的 N 轮中未命中」；
 *  - 反向用例：全程零命中（无任何 memory-recall 事件，recallRounds=0）→ 不给 prune-candidate（不可证），只 review/keep；
 *  - 阈值边界（N-1 = review / N = prune-candidate，无 off-by-one）；
 *  - 空态零漂移：不改 entries / events、不新增链上事件；代价复用 memoryPressureOf；时效按 turn 计数非墙钟。
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionLog, MemoryStore, recallMemories } from '@lqc123qwe/car-runtime'
import { usageOf, PRUNE_MIN_ROUNDS } from '../src/shared/memoryUsage.ts'
import { memoryPressureOf, MEMORY_PRESSURE_CAP_CHARS } from '../src/shared/memory-evolution.ts'
import type { SessionEventDTO } from '../src/shared/ipc-contract.ts'

function ev(seq: number, kind: SessionEventDTO['kind'], turnId: string, payload: unknown = {}, meta?: Record<string, unknown>): SessionEventDTO {
  return { seq, ts: seq, actor: 'runtime', kind, turnId, payload, meta: meta ?? null, prevHash: '', hash: '' } as SessionEventDTO
}
const recall = (seq: number, ids: string[]) =>
  ev(seq, 'system', 'system', 'rendered', { injection: 'memory-recall', hits: ids.map((id) => ({ id, matchedKeys: ['k'] })), count: ids.length, chars: 10 })
const turnEnd = (seq: number, turnId: string) => ev(seq, 'turnEnd', turnId, {}, { reason: 'stop' })

test('H2-5-0 R-H2-4 前置：召回零命中 → count 0 / hits 空（store 层最小证明；链层零落链见 Z5-1）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zb67-mem-'))
  const store = new MemoryStore(dir)
  const log = new SessionLog('zb67-store')
  store.write(log, { text: '部署视图 v0.10 已发版', tags: ['部署'], type: 'project', keywords: ['发版'] })
  const hit = recallMemories(store, '看看部署安排', { budgetChars: 8000 })
  assert.ok(hit.count > 0, '命中查询有召回')
  const miss = recallMemories(store, '完全无关的话题闲聊', { budgetChars: 8000 })
  assert.equal(miss.count, 0, '零命中查询 count=0')
  assert.deepEqual(miss.hits, [], '零命中 hits 空')
  // 链层「零命中 = 零召回零落链」由 Z5-1（z5-memory-recall.spec.ts:119）真实回合实证——此处不重复驱动回合。
})

test('H2-5-1 prune-candidate：N 轮召回均不含某 id → advice=prune-candidate / missRounds=N / 文案含限定语', () => {
  const events = [recall(1, ['other']), recall(3, ['other']), recall(5, ['other']), turnEnd(2, 'T1'), turnEnd(4, 'T2'), turnEnd(6, 'T3')]
  const [u] = usageOf([{ id: 'm1', text: '一条旧经验' }], events)
  assert.equal(u!.advice, 'prune-candidate')
  assert.equal(u!.hitCount, 0)
  assert.equal(u!.recallRounds, 3)
  assert.equal(u!.missRounds, 3)
  assert.ok(u!.note.includes('在有召回记录的 3 轮中未命中'), `文案含限定语：${u!.note}`)
  assert.ok(!u!.note.includes('从未被召回'), '不得表述为「从未被召回」')
})

test('H2-5-2 反向用例：全程零命中（无 memory-recall 事件）→ 不给 prune-candidate（recallRounds=0 不可证）', () => {
  const events = [turnEnd(1, 'T1'), turnEnd(2, 'T2'), turnEnd(3, 'T3'), turnEnd(4, 'T4')]
  const [u] = usageOf([{ id: 'm1', text: '经验' }], events)
  assert.equal(u!.recallRounds, 0)
  assert.notEqual(u!.advice, 'prune-candidate', '零召回记录不可证 → 不得 prune-candidate')
  assert.ok(u!.advice === 'review' || u!.advice === 'keep')
})

test('H2-5-3 keep：id 在部分轮命中 → keep；hitCount / lastHitSeq 准确', () => {
  const events = [recall(1, ['m1']), recall(3, ['other']), recall(5, ['m1']), turnEnd(2, 'T1')]
  const [u] = usageOf([{ id: 'm1', text: '经验' }], events)
  assert.equal(u!.advice, 'keep')
  assert.equal(u!.hitCount, 2)
  assert.equal(u!.lastHitSeq, 5)
  assert.equal(u!.recallRounds, 3)
  assert.equal(u!.missRounds, 1)
})

test('H2-5-4 阈值边界：recallRounds = N-1 → review；= N → prune-candidate（无 off-by-one）', () => {
  const below = [recall(1, ['x']), recall(2, ['x'])] // 2 轮 < 缺省 3
  const [ub] = usageOf([{ id: 'm1', text: 't' }], below)
  assert.equal(ub!.advice, 'review')
  const at = [recall(1, ['x']), recall(2, ['x']), recall(3, ['x'])] // 3 轮 = 缺省
  const [ua] = usageOf([{ id: 'm1', text: 't' }], at)
  assert.equal(ua!.advice, 'prune-candidate')
  // 显式阈值
  const [uc] = usageOf([{ id: 'm1', text: 't' }], below, { pruneMinRounds: 2 })
  assert.equal(uc!.advice, 'prune-candidate')
  assert.equal(PRUNE_MIN_ROUNDS, 3)
})

test('H2-5-5 空态零漂移：不改 entries / events、不新增链上事件；空 entries → 空列表', () => {
  const entries = [{ id: 'm1', text: '经验正文' }]
  const events = [recall(1, ['m1']), turnEnd(2, 'T1')]
  const entriesBefore = JSON.stringify(entries)
  const eventsBefore = JSON.stringify(events)
  const out = usageOf(entries, events)
  assert.equal(JSON.stringify(entries), entriesBefore, 'entries 逐字节不变')
  assert.equal(JSON.stringify(events), eventsBefore, 'events 逐字节不变（不新增链上事件）')
  assert.equal(out.length, 1)
  assert.deepEqual(usageOf([], events), [])
})

test('H2-5-6 代价复用 memoryPressureOf；时效按 turn 计数（非墙钟）', () => {
  const text = 'x'.repeat(16_000) // 半 CAP
  const events = [recall(1, ['m1']), turnEnd(2, 'T1'), turnEnd(3, 'T2'), ev(4, 'usage', 'T2', {})]
  const [u] = usageOf([{ id: 'm1', text }], events)
  const p = memoryPressureOf([{ text }])
  assert.equal(u!.chars, p.chars)
  assert.equal(u!.pressurePct, p.pct)
  assert.equal(u!.pressurePct, Math.min(100, Math.ceil((16_000 / MEMORY_PRESSURE_CAP_CHARS) * 100)))
  assert.equal(u!.ageTurns, 2, '只数真实回合 turnEnd（usage 事件不算）')
})

test('H2-5-7 文案硬验收：prune-candidate 必含限定语、禁「从未被召回」（防弱化）', () => {
  const events = [recall(1, ['x']), recall(2, ['x']), recall(3, ['x']), recall(4, ['x'])]
  const [u] = usageOf([{ id: 'm1', text: 't' }], events)
  assert.equal(u!.advice, 'prune-candidate')
  assert.match(u!.note, /在有召回记录的 \d+ 轮中未命中/)
  assert.ok(!/从未被召回|从未召回|没有被召回过/.test(u!.note))
})