/**
 * 0.38.0 · 清单 C 组 · Harness² H2-1（zb68）：经验条目执行证据准入（桌面候选校验）
 *
 * 判据：
 *  - 注入用例（核心）——候选声明 evidence.seqs=[999999]（链上不存在）→ 剔除、dropped 递增、其余候选不受影响；
 *  - evidence 链上可解析（seqs / shotIds）→ 候选保留并带 evidence；
 *  - 空态零漂移（核心）——未声明 evidence 的候选行为逐字节不变（无 evidence 键）；
 *  - 无链而声明 evidence → 不可解析 → 剔除（fail-visible）；非法 kind / 空回指 → 剔除。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseEvolveResponse, evidenceResolves } from '../src/host-core/memoryEvolve.ts'
import type { SessionEventDTO } from '../src/shared/ipc-contract.ts'

function ev(seq: number, payload: unknown = {}): SessionEventDTO {
  return { seq, ts: seq, actor: 'runtime', kind: 'toolResult', turnId: 'T1', payload, meta: null, prevHash: '', hash: '' } as SessionEventDTO
}
const chain = [ev(1), ev(2), ev(3, { shotId: 'shot-a' }), ev(4)]
const add = (extra: Record<string, unknown> = {}) => JSON.stringify([{ op: 'add', text: '新经验', reason: '理由', ...extra }])

test('H2-1d-1 注入用例：evidence.seqs 链上不存在 → 剔除 + dropped 递增，其余候选不受影响', () => {
  const text = JSON.stringify([
    { op: 'add', text: '坏候选', reason: 'r', evidence: { seqs: [999999], kind: 'tool-result' } },
    { op: 'add', text: '好候选', reason: 'r' },
  ])
  const r = parseEvolveResponse(text, new Set(), chain)
  assert.equal(r.dropped, 1)
  assert.equal(r.candidates.length, 1)
  assert.equal(r.candidates[0]!.text, '好候选')
})

test('H2-1d-2 evidence 链上可解析 → 候选保留并带 evidence', () => {
  const r = parseEvolveResponse(add({ evidence: { seqs: [1, 2], kind: 'tool-result' } }), new Set(), chain)
  assert.equal(r.dropped, 0)
  assert.equal(r.candidates.length, 1)
  assert.deepEqual(r.candidates[0]!.evidence, { seqs: [1, 2], kind: 'tool-result' })
})

test('H2-1d-3 空态零漂移：未声明 evidence 的候选无 evidence 键、行为不变', () => {
  const r = parseEvolveResponse(add(), new Set(), chain)
  assert.equal(r.candidates.length, 1)
  assert.equal('evidence' in r.candidates[0]!, false)
  // 不传 events 且无 evidence → 照常（空态）
  const r2 = parseEvolveResponse(add(), new Set())
  assert.equal(r2.candidates.length, 1)
  assert.equal('evidence' in r2.candidates[0]!, false)
})

test('H2-1d-4 无链而声明 evidence → 不可解析 → 剔除（fail-visible）', () => {
  const r = parseEvolveResponse(add({ evidence: { seqs: [1], kind: 'tool-result' } }), new Set())
  assert.equal(r.dropped, 1)
  assert.equal(r.candidates.length, 0)
})

test('H2-1d-5 shotIds 链上可解析 / 不可解析', () => {
  const ok = parseEvolveResponse(add({ evidence: { shotIds: ['shot-a'], kind: 'screenshot' } }), new Set(), chain)
  assert.equal(ok.candidates.length, 1)
  const bad = parseEvolveResponse(add({ evidence: { shotIds: ['shot-zzz'], kind: 'screenshot' } }), new Set(), chain)
  assert.equal(bad.dropped, 1)
  assert.equal(bad.candidates.length, 0)
})

test('H2-1d-6 非法 kind / 空回指 → 剔除', () => {
  const badKind = parseEvolveResponse(add({ evidence: { seqs: [1], kind: 'bogus' } }), new Set(), chain)
  assert.equal(badKind.dropped, 1)
  const empty = parseEvolveResponse(add({ evidence: { kind: 'tool-result' } }), new Set(), chain)
  assert.equal(empty.dropped, 1, '无 seqs/shotIds 回指 = 无证据 = 剔除')
})

test('H2-1d-7 evidenceResolves 纯函数：只读链上事实判定', () => {
  assert.equal(evidenceResolves({ seqs: [1, 2], kind: 'tool-result' }, chain), true)
  assert.equal(evidenceResolves({ seqs: [1, 999], kind: 'tool-result' }, chain), false)
  assert.equal(evidenceResolves({ shotIds: ['shot-a'], kind: 'screenshot' }, chain), true)
  assert.equal(evidenceResolves({ seqs: [1], kind: 'turn-end' }, undefined), false)
  assert.equal(evidenceResolves(null, chain), false)
  assert.equal(evidenceResolves({ kind: 'tool-result' }, chain), false)
})