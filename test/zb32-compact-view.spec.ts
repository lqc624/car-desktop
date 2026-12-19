/**
 * zb32（0.26.0 批 D / P1 + P3）：历史压缩展示与预检——纯函数面。
 *  - P1：compactFactOf / compactLineText 从 payload 取计数拼分隔条文案；老链缺字段返回 null 退化旧文案；
 *  - P3：compactAvailability 与内核 planCompaction 同口径——最近 4 个回合为保护段，不可压缩给出可读原因；
 *        上次压缩边界 floor 参与下界（重复压缩 / 新增回合后恢复可压缩）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compactAvailability, compactFactOf, compactLineText } from '../src/renderer/compact-view.ts'

test('P1 compactFactOf：完整 payload 取 turns/events/upTo/summary', () => {
  const fact = compactFactOf({ summary: '[会话压缩摘要] …', compactedUpTo: 373, compactedTurns: 7, compactedEvents: 56 })
  assert.deepEqual(fact, { turns: 7, events: 56, upTo: 373, summary: '[会话压缩摘要] …' })
  assert.equal(compactLineText(fact!), '历史已压缩：折叠 7 回合 / 56 条事件')
})

test('P1 compactFactOf：老链 payload 全缺字段 → null（调用方退化旧文案）', () => {
  assert.equal(compactFactOf(null), null)
  assert.equal(compactFactOf({}), null)
  assert.equal(compactFactOf({ foo: 'bar' }), null)
})

test('P1 compactFactOf / compactLineText：部分字段缺失按有项拼接', () => {
  const onlyTurns = compactFactOf({ compactedTurns: 3, summary: 's' })
  assert.deepEqual(onlyTurns, { turns: 3, events: null, upTo: null, summary: 's' })
  assert.equal(compactLineText(onlyTurns!), '历史已压缩：折叠 3 回合')
  const onlyEvents = compactFactOf({ compactedEvents: 12, summary: 's' })
  assert.equal(compactLineText(onlyEvents!), '历史已压缩：12 条事件')
  const onlySummary = compactFactOf({ summary: 's' })
  assert.deepEqual(onlySummary, { turns: null, events: null, upTo: null, summary: 's' })
  assert.equal(compactLineText(onlySummary!), '历史已压缩')
})

const ev = (seq: number, kind: string, turnId: string, payload?: unknown) => ({ seq, kind, turnId, payload })

test('P3 compactAvailability：短会话（2 回合）不可压缩并给出原因', () => {
  const events = [ev(0, 'system', 'session', { type: 'session-start' }), ev(1, 'user', 'T1', 'a'), ev(2, 'assistant', 'T1', 'b'), ev(3, 'user', 'T2', 'c'), ev(4, 'assistant', 'T2', 'd')]
  const av = compactAvailability(events)
  assert.equal(av.compactable, false)
  assert.ok(av.reason.includes('会话太短，暂无可压缩区间'))
})

test('P3 compactAvailability：长会话（10 回合）保护最近 4 回合后可压缩', () => {
  const events = [ev(0, 'system', 'session', { type: 'session-start' })]
  let seq = 1
  for (let t = 1; t <= 10; t++) {
    events.push(ev(seq++, 'user', `T${t}`, `q${t}`))
    events.push(ev(seq++, 'assistant', `T${t}`, `a${t}`))
  }
  const av = compactAvailability(events)
  assert.equal(av.compactable, true)
  assert.equal(av.reason, '')
})

test('P3 compactAvailability：压缩边界（compactedUpTo）参与下界——刚压缩后不可再压，新增回合后可恢复', () => {
  const events = [ev(0, 'system', 'session', { type: 'session-start' })]
  let seq = 1
  const turnFirst: Record<string, number> = {}
  for (let t = 1; t <= 10; t++) {
    turnFirst[`T${t}`] = seq
    events.push(ev(seq++, 'user', `T${t}`, `q${t}`))
    events.push(ev(seq++, 'assistant', `T${t}`, `a${t}`))
  }
  // T7 为首个受保护回合（最近 4 回合 = T7..T10） → 压缩边界 = T7 首事件 seq
  const boundary = turnFirst['T7']!
  events.push(ev(seq++, 'compact', 'compaction', { compactedUpTo: boundary, compactedTurns: 6, compactedEvents: 12, summary: 'sum' }))
  assert.equal(compactAvailability(events).compactable, false)
  // 新增 4 个回合（T11..T14）后保护段前移，边界之后重新出现可压缩区间
  for (let t = 11; t <= 14; t++) {
    events.push(ev(seq++, 'user', `T${t}`, `q${t}`))
    events.push(ev(seq++, 'assistant', `T${t}`, `a${t}`))
  }
  assert.equal(compactAvailability(events).compactable, true)
})

test('P3 compactAvailability：compaction turnId 不构成回合（跳过）且首个 system 恒不进折叠区间', () => {
  // 只有 system + 4 个回合（+ compaction 事件）→ 保护段覆盖全部 → 不可压
  const events = [
    ev(0, 'system', 'session', { type: 'session-start' }),
    ev(1, 'user', 'T1', 'a'),
    ev(2, 'user', 'T2', 'b'),
    ev(3, 'user', 'T3', 'c'),
    ev(4, 'user', 'T4', 'd'),
    ev(5, 'compact', 'compaction', { compactedUpTo: 1 }),
  ]
  assert.equal(compactAvailability(events).compactable, false)
})