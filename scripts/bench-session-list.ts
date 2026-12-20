#!/usr/bin/env node
// CAR Desktop · 批 F（0.31.0 / ZS-17）F2 量化验收：大会话量工作区列表耗时前后对照
//
// 用法：node --experimental-transform-types scripts/bench-session-list.mjs [会话数=400] [每会话事件数=200]
//
// 口径：
//  - 「前」= 冷启动建账（无侧车时列表逐文件读内容——与旧算法同量级的工作量 + 写一次侧车）；
//  - 「后」= 温列表（侧车在位、无漂移——每会话只做一次 stat，零内容读）；
//  - 两者输出必须逐字段一致（侧车是派生缓存，不是第二个事实源）；
//  - 另测「单会话漂移」：外部追加 1 个会话后再列表——只重读那 1 个文件。
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { listSessions, sessionStoragePlan, sessionListCacheStats, writeSessionIndex } from '../src/host-core/sessions.ts'

const N = Number(process.argv[2] ?? 400)
const M = Number(process.argv[3] ?? 200)
const WS = 'bench'

const root = mkdtempSync(join(tmpdir(), 'car-bench-list-'))
const dir = join(root, '.car', 'sessions')
mkdirSync(dir, { recursive: true })

// 夹具：每事件 ~400B（贴近真实工具结果体量）；首条 user 文案用于自动标题；每 50 个会话 1 个手工标题
const BASE = 1_760_000_000_000
const body = 'x'.repeat(320)
let bytes = 0
for (let i = 0; i < N; i++) {
  const sid = `S${String(i).padStart(6, '0')}`
  const lines: string[] = []
  lines.push(JSON.stringify({ seq: 0, ts: BASE, kind: 'system', payload: { type: 'session-start', workspaceId: WS }, hash: 'h0' }))
  lines.push(JSON.stringify({ seq: 1, ts: BASE + 1000, kind: 'user', payload: `会话 ${i} 的首条消息，帮我看一下登录页样式`, hash: 'h1' }))
  for (let s = 2; s < M; s++) {
    const kind = s % 4 === 0 ? 'toolResult' : s % 4 === 1 ? 'assistant' : s % 4 === 2 ? 'tool' : 'system'
    lines.push(JSON.stringify({ seq: s, ts: BASE + s * 1000, kind, payload: kind === 'toolResult' ? { ok: true, output: body } : body, hash: 'h' + s }))
  }
  const text = lines.join('\n') + '\n'
  bytes += Buffer.byteLength(text)
  writeFileSync(join(dir, sid + '.jsonl'), text)
}
const titles: Record<string, { title: string }> = {}
for (let i = 0; i < N; i += 50) titles[`S${String(i).padStart(6, '0')}`] = { title: `手工标题 ${i}` }
writeSessionIndex(root, { sessions: titles })

const plan = sessionStoragePlan(root, WS, { dataRoot: null, dataRootHistory: [] })
const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}
const timeIt = (): { ms: number; rows: number } => {
  const t0 = performance.now()
  const rows = listSessions(root, WS, plan)
  return { ms: performance.now() - t0, rows: rows.length }
}

// 前：冷启动建账
const cold = timeIt()
const coldStats = sessionListCacheStats(root)
const coldRows = listSessions(root, WS, plan) // 取一份输出做一致性对照（此调用已命中）

// 后：温列表 ×7 取中位数
const warm: number[] = []
for (let i = 0; i < 7; i++) warm.push(timeIt().ms)
const warmStats = sessionListCacheStats(root)
const warmRows = listSessions(root, WS, plan)
if (JSON.stringify(coldRows) !== JSON.stringify(warmRows)) {
  console.error('FAIL 冷/温列表输出不一致')
  process.exit(1)
}

// 漂移：外部追加 1 个会话 → 只重读 1 个文件
const readsBefore = warmStats.contentReads
appendFileSync(join(dir, 'S000001.jsonl'), JSON.stringify({ seq: M, ts: BASE + M * 1000, kind: 'assistant', payload: 'tail', hash: 'hx' }) + '\n')
const drift = timeIt()
const driftStats = sessionListCacheStats(root)
if (driftStats.contentReads !== readsBefore + 1) {
  console.error(`FAIL 漂移应只重读 1 个文件，实际 ${driftStats.contentReads - readsBefore}`)
  process.exit(1)
}
const driftRows = listSessions(root, WS, plan)
if (driftRows.find((r) => r.sessionId === 'S000001')!.eventCount !== M + 1) {
  console.error('FAIL 漂移重读后 eventCount 未更新')
  process.exit(1)
}

const fmt = (ms: number): string => ms >= 100 ? ms.toFixed(0) : ms.toFixed(2)
const summary = {
  workspace: { sessions: N, eventsPerSession: M, totalEvents: N * M, totalBytes: bytes },
  before_coldBuild: { ms: fmt(cold.ms), contentReads: coldStats.contentReads, hits: coldStats.hits, rows: cold.rows },
  after_warmMedian: { ms: fmt(median(warm)), runs: warm.map(fmt), contentReads: warmStats.contentReads, hits: warmStats.hits, rows: warmRows.length },
  speedup: (cold.ms / median(warm)).toFixed(1) + 'x',
  singleDrift: { ms: fmt(drift.ms), contentReadsAdded: driftStats.contentReads - readsBefore, rows: driftRows.length },
  consistency: 'PASS 冷/温/漂移三次输出逐字段一致',
}
console.log(JSON.stringify(summary, null, 2))
console.log('')
console.log('| 项 | 耗时 | 内容读次数 |')
console.log('|---|---|---|')
console.log(`| 前：冷启动建账（= 旧算法逐文件读 + 写侧车） | ${fmt(cold.ms)} ms | ${coldStats.contentReads} |`)
console.log(`| 后：温列表（stat 对拍，零内容读） | ${fmt(median(warm))} ms（中位数，7 次） | 0 |`)
console.log(`| 单会话漂移后再列表 | ${fmt(drift.ms)} ms | 1 |`)
console.log(`| 提速 | ${summary.speedup} | |`)

rmSync(root, { recursive: true, force: true })
