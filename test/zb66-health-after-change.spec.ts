/**
 * 0.38.0 · 清单 C 组 · Harness² H2-4a（zb66）：变更后健康观察窗判据
 *
 * 判据：
 *  - 空态零漂移（核心）——sinceSeq 之后无事件 = healthy 且窗口计数全零；
 *  - 断链 → degrade（chain 组复用内核 verifyChain 单一权威）；
 *  - 连续 error 回合 / 拒绝累计达线 → degrade；阈值边界（恰好达线 vs 差一）可区分，无 off-by-one；
 *  - 拒绝（DENIED）与超时（EXPIRED）分别计数；
 *  - 值不打印——快照只含计数 / 布尔 / 错误类别 / 断链定位 seq，不含任何内容串；
 *  - 纯函数零模型调用（同步、无模型入参）；压缩失败 / 备份失败 / 预算触达各自计数与降级。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SessionLog } from '@lqc123qwe/car-runtime'
import { healthAfterChange, type HealthChainSource } from '../src/host-core/healthAfterChange.ts'
import type { SessionEventDTO } from '../src/shared/ipc-contract.ts'
import type { RunBudget } from '../src/host-core/continuation-run.ts'

function ev(seq: number, kind: SessionEventDTO['kind'], turnId: string, payload: unknown = {}, meta?: Record<string, unknown>): SessionEventDTO {
  return { seq, ts: seq, actor: 'runtime', kind, turnId, payload, meta: meta ?? null, prevHash: '', hash: '' } as SessionEventDTO
}
function src(events: SessionEventDTO[], brokenAt: number | null = null): HealthChainSource {
  return { events, verifyChain: () => brokenAt }
}
const turnEnd = (seq: number, turnId: string, reason: string, usage?: Record<string, unknown>) =>
  ev(seq, 'turnEnd', turnId, {}, { reason, ...(usage ? { usage } : {}) })
const authz = (seq: number, decision: string, decidedBy = 'user') =>
  ev(seq, 'turnEnd', `authz:s:${seq}`, { decision, decidedBy })
const budget = (over: Partial<RunBudget> = {}): RunBudget => ({
  maxRounds: 16, maxSteps: 512, maxWallClockMs: 1_800_000, maxRequests: 256, checkpointEverySteps: 32, ...over,
})

test('H2-4a-1 空态零漂移：sinceSeq 之后无事件 = healthy 且窗口计数全零', () => {
  const events = [ev(0, 'user', 'T1', { text: 'hi' }), turnEnd(1, 'T1', 'stop')]
  const h = healthAfterChange(src(events), 1)
  assert.equal(h.verdict, 'healthy')
  assert.deepEqual(h.chain, { intact: true, brokenAt: null })
  assert.deepEqual(h.turns, { total: 0, failed: 0 })
  assert.deepEqual(h.authz, { denied: 0, expired: 0 })
  assert.deepEqual(h.budget, { stepsOver: false, requestsOver: false })
  assert.deepEqual(h.compaction, { failures: 0 })
  assert.deepEqual(h.backup, { failures: 0 })
  // 空链同样 healthy 全零
  assert.equal(healthAfterChange(src([]), 0).verdict, 'healthy')
})

test('H2-4a-2 断链 → degrade：chain 组复用内核 verifyChain（真实 SessionLog 篡改实证）', () => {
  const log = new SessionLog('zb66-chain')
  log.append('user', 'user', 'T1', { text: '一' })
  log.append('model', 'assistant', 'T1', '答')
  log.append('runtime', 'turnEnd', 'T1', {}, { reason: 'stop' })
  assert.equal(log.verifyChain(), null, '篡改前链完整')
  // 篡改中间事件 payload → 哈希链断裂（内核 verifyChain 单一权威定位）
  log.events[1] = { ...log.events[1]!, payload: 'tampered' }
  const brokenAt = log.verifyChain()
  assert.ok(brokenAt !== null, '篡改后 verifyChain 返回断点')
  const h = healthAfterChange(log, 0)
  assert.equal(h.chain.intact, false)
  assert.equal(h.chain.brokenAt, brokenAt)
  assert.equal(h.verdict, 'degrade', '断链即 degrade（即便窗口无失败回合）')
})

test('H2-4a-3 失败回合：error / blocked / interrupted 计入；stop / max-steps 不算', () => {
  const events = [
    turnEnd(1, 'T1', 'error'), turnEnd(2, 'T2', 'blocked'), turnEnd(3, 'T3', 'interrupted'),
    turnEnd(4, 'T4', 'stop'), turnEnd(5, 'T5', 'max-steps'),
  ]
  const h = healthAfterChange(src(events), 0)
  assert.equal(h.turns.total, 5)
  assert.equal(h.turns.failed, 3)
  assert.equal(h.verdict, 'degrade', '3 个失败回合达缺省 degrade 线')
})

test('H2-4a-4 拒绝与超时分别计数：DENIED 达线 degrade；EXPIRED 达线 watch', () => {
  const denied = [1, 2, 3, 4, 5].map((s) => authz(s, 'DENIED'))
  const h = healthAfterChange(src(denied), 0)
  assert.equal(h.authz.denied, 5)
  assert.equal(h.authz.expired, 0)
  assert.equal(h.verdict, 'degrade')
  const expired = [1, 2, 3].map((s) => authz(s, 'EXPIRED', 'timeout'))
  const h2 = healthAfterChange(src(expired), 0)
  assert.equal(h2.authz.denied, 0)
  assert.equal(h2.authz.expired, 3)
  assert.equal(h2.verdict, 'watch')
})

test('H2-4a-5 阈值边界（无 off-by-one）：失败回合 2=watch / 3=degrade；拒绝 4 非 degrade / 5=degrade', () => {
  const two = [turnEnd(1, 'T1', 'error'), turnEnd(2, 'T2', 'error')]
  assert.equal(healthAfterChange(src(two), 0).verdict, 'watch')
  const three = [...two, turnEnd(3, 'T3', 'error')]
  assert.equal(healthAfterChange(src(three), 0).verdict, 'degrade')
  const fourDeny = [1, 2, 3, 4].map((s) => authz(s, 'DENIED'))
  assert.notEqual(healthAfterChange(src(fourDeny), 0).verdict, 'degrade')
  const fiveDeny = [...fourDeny, authz(5, 'DENIED')]
  assert.equal(healthAfterChange(src(fiveDeny), 0).verdict, 'degrade')
  // 显式阈值覆盖
  assert.equal(healthAfterChange(src(two), 0, { failedTurnDegrade: 2 }).verdict, 'degrade')
})

test('H2-4a-6 值不打印：快照只含计数 / 布尔 / 类别 / 断点 seq，不含内容串', () => {
  const sensitive = 'sk-' + 'SUPERSECRET-CONTENT-XYZ'
  const events = [
    ev(1, 'user', 'T1', { text: sensitive }),
    turnEnd(2, 'T1', 'error', { detail: sensitive }),
    ev(3, 'toolResult', 'T1', { error: sensitive }),
    authz(4, 'DENIED'),
  ]
  const h = healthAfterChange(src(events, 7), 0)
  const json = JSON.stringify(h)
  assert.ok(!json.includes(sensitive), '快照不得回显任何内容串')
  assert.ok(!json.includes('SUPERSECRET'))
  // 字段域固定：只有六组 + verdict，值类型仅 number / boolean / null / 枚举串
  assert.deepEqual(Object.keys(h).sort(), ['authz', 'backup', 'budget', 'chain', 'compaction', 'turns', 'verdict'])
  assert.equal(h.chain.brokenAt, 7)
})

test('H2-4a-7 纯函数零模型调用：同步返回、无模型入参、不改链', () => {
  const events = [turnEnd(1, 'T1', 'error')]
  const source = src(events)
  const before = JSON.stringify(source.events)
  const h = healthAfterChange(source, 0)
  assert.equal(JSON.stringify(source.events), before, '只读——不改链上事件')
  assert.ok(h && typeof h.verdict === 'string', '同步返回快照（无 Promise / 无模型回调）')
})

test('H2-4a-8 压缩失败 / 备份失败计数：CAR-E-COMPACT-* 与 backup 工具 error', () => {
  const events = [
    ev(1, 'system', 'session', { type: 'context/compact', error: 'CAR-E-COMPACT-BUDGET' }),
    ev(2, 'toolResult', 'T1', { error: 'backup failed: disk full' }),
  ]
  const h = healthAfterChange(src(events), 0)
  assert.equal(h.compaction.failures, 1)
  assert.equal(h.backup.failures, 1)
  assert.equal(h.verdict, 'watch')
})

test('H2-4a-9 预算触达：步数 / 请求数达上限 → watch（复用 turnStepsOf）', () => {
  const events = [turnEnd(1, 'T1', 'stop', { requests: 5 })]
  const h = healthAfterChange(src(events), 0, { budget: budget({ maxSteps: 2, maxRequests: 3 }) })
  assert.equal(h.budget.stepsOver, true)
  assert.equal(h.budget.requestsOver, true)
  assert.equal(h.verdict, 'watch')
  // 无 budget 配置 = 不判预算
  const h2 = healthAfterChange(src(events), 0)
  assert.deepEqual(h2.budget, { stepsOver: false, requestsOver: false })
})