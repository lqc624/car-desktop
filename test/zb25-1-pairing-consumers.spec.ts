/**
 * zb25-1（0.23.0 批 D / 2026-12-04 会话交互复核 S-08）：工具配对消费面——桌面侧。
 *
 * 内核 1.27.4 把投影 / 恢复 / 结算 / 压缩的配对收敛为调用代次单点规则并经 seam 出面
 * （pairToolCalls）：结果归入其之前最近的同 id 调用；授权通过留痕不是结果。桌面两处消费：
 *  - 链盘对账（host-core/reconciliation.ts）：此前自写一套「callId → 首条结果即终」——桌面所有
 *    工具过授权门（authorizeAll + confirm），fs_write 先落授权通过留痕再落执行结果，留痕被当成
 *    失败结果吃掉调用、执行结果成孤儿 → **受门控的写入全部不入账**（2026-12-06 批 D 探针
 *    `recon-granted-trace` 实锤：生产链形态无对账行，夹具形态才 match）。既有 C6 用例的夹具
 *    不带留痕，故未抓到。现改消费内核配对器。
 *  - 聊天流工具卡（renderer buildChatItems）：toolCall 建卡、toolResult 更新「最近一张同 id 卡」
 *    ——与代次规则同构，静态门锁定（禁改成全局 last-wins）。
 *
 * 依赖内核 1.27.4（pairToolCalls 出面）：发布内核 1.27.3 上对账面如实告「不可用」（doctor 红行——
 * 禁静默空账 / 禁退回旧的自写规则），相关断言为红，dep 钉新版后转绿；命名空间取用保证钉住旧内核
 * 时 host-core 模块链仍可加载（其余桌面功能不受牵连）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
// 命名空间取用：旧源码（批 D 前）上本文件仍可加载——必红证明落在逐条断言而非模块链接失败
import * as reconSrc from '../src/host-core/reconciliation.ts'
import { summarizeChainDiskRecon } from '../src/host-core/doctor.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb25-1-${label}-`))
}

const sha = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

/** 会话 JSONL 行构造（事件形态 = 内核实查镜像——对账面免验链） */
const line = (seq: number, ts: number, actor: string, kind: string, payload: Record<string, unknown>): string =>
  JSON.stringify({ seq, ts, actor, kind, turnId: 'T1', payload, prevHash: '', hash: '' })
const call = (seq: number, ts: number, id: string, tool: string, args: Record<string, unknown>, turnId = 'T1'): string =>
  JSON.stringify({ seq, ts, actor: 'model', kind: 'toolCall', turnId, payload: { id, tool, args }, prevHash: '', hash: '' })
/** 授权门留痕（内核 stop.ts 形态：error:'authorization-denied' + granted + mode） */
const trace = (seq: number, ts: number, id: string, granted: boolean, turnId = 'T1'): string =>
  JSON.stringify({ seq, ts, actor: 'runtime', kind: 'toolResult', turnId, payload: { id, error: 'authorization-denied', granted, mode: 'confirm' }, prevHash: '', hash: '' })
const execResult = (seq: number, ts: number, id: string, result: Record<string, unknown>, turnId = 'T1'): string =>
  JSON.stringify({ seq, ts, actor: 'plugin', kind: 'toolResult', turnId, payload: { id, result }, prevHash: '', hash: '' })

/** 既有导出（批 D 前后同名）；批 D 新增面（kernelPairToolCalls / RECON_NEEDS_KERNEL）经 reconSrc 取用 */
const { collectChainDiskRecon, collectChainDiskReconAcross } = reconSrc

/** 对账面须可用（钉住旧内核 = 不可用——显性化成断言消息，而非让下游的空行断言去猜） */
function reconAvailable(dir: string, root: string) {
  const r = collectChainDiskRecon(dir, root)
  assert.equal(r.unavailable, undefined, `对账面不可用：${r.unavailable}`)
  return r
}

function setup(): { root: string; sessionsDir: string } {
  const root = tmpDir('ws')
  const sessionsDir = join(root, '.car', 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  return { root, sessionsDir }
}

test('S-08 对账面：生产链形态（授权通过留痕 → 执行结果）入账——留痕不再被当成失败结果吃掉调用', () => {
  const { root, sessionsDir } = setup()
  writeFileSync(join(root, 'a.txt'), 'AAA', 'utf8')
  writeFileSync(join(root, 'b.txt'), 'BBB', 'utf8')
  writeFileSync(
    join(sessionsDir, 'S1.jsonl'),
    [
      // a.txt = 真实生产链形态（桌面 authorizeAll + confirm：fs_write 先落授权通过留痕，再落执行结果）
      call(1, 1000, 'c1', 'fs_write', { path: 'a.txt', content: 'AAA' }),
      trace(2, 1001, 'c1', true),
      execResult(3, 1002, 'c1', { ok: true, path: 'a.txt', bytes: 3, sha256: sha('AAA') }),
      // b.txt = 夹具形态（只有执行结果）——既有兼容线
      call(4, 1003, 'c2', 'fs_write', { path: 'b.txt', content: 'BBB' }),
      execResult(5, 1004, 'c2', { ok: true, path: 'b.txt', bytes: 3, sha256: sha('BBB') }),
    ].join('\n'),
    'utf8',
  )
  const r = reconAvailable(sessionsDir, root)
  const byPath = new Map(r.rows.map((row) => [row.path, row]))
  assert.equal(byPath.get('a.txt')?.state, 'match', '生产链形态入账（旧形态：留痕吃掉调用 → 无对账行）')
  assert.equal(byPath.get('a.txt')?.sha256, sha('AAA'), '指纹取自终局记录（执行结果回执）')
  assert.equal(byPath.get('a.txt')?.seq, 3, '末次操作 seq = 终局记录事件')
  assert.equal(byPath.get('b.txt')?.state, 'match', '夹具形态照常（兼容线）')
})

test('S-08 对账面：拒绝 / 仅留痕未出结果 / 执行失败不入账；同 id 跨回合重号两代各认各的', () => {
  const { root, sessionsDir } = setup()
  for (const f of ['ok1.txt', 'ok2.txt', 'denied.txt', 'crash.txt', 'failed.txt']) writeFileSync(join(root, f), 'X', 'utf8')
  writeFileSync(
    join(sessionsDir, 'S1.jsonl'),
    [
      call(1, 1000, 'same', 'fs_write', { path: 'ok1.txt', content: 'X' }, 'T1'),
      trace(2, 1001, 'same', true, 'T1'),
      execResult(3, 1002, 'same', { ok: true, path: 'ok1.txt', bytes: 1, sha256: sha('X') }, 'T1'),
      call(4, 1010, 'same', 'fs_write', { path: 'ok2.txt', content: 'X' }, 'T2'), // 同 id 新代次
      trace(5, 1011, 'same', true, 'T2'),
      execResult(6, 1012, 'same', { ok: true, path: 'ok2.txt', bytes: 1, sha256: sha('X') }, 'T2'),
      call(7, 1020, 'd1', 'fs_write', { path: 'denied.txt', content: 'X' }, 'T3'),
      trace(8, 1021, 'd1', false, 'T3'), // 拒绝即终局（失败不入账）
      call(9, 1030, 'k1', 'fs_write', { path: 'crash.txt', content: 'X' }, 'T4'),
      trace(10, 1031, 'k1', true, 'T4'), // 批准后出结果前崩溃——未配对不入账
      call(11, 1040, 'f1', 'fs_write', { path: 'failed.txt', content: 'X' }, 'T5'),
      trace(12, 1041, 'f1', true, 'T5'),
      line(13, 1042, 'plugin', 'toolResult', { id: 'f1', error: 'CAR-E-DESKTOP: fs_write 目标越界' }), // 执行失败
    ].join('\n'),
    'utf8',
  )
  const r = reconAvailable(sessionsDir, root)
  const paths = r.rows.map((row) => row.path).sort()
  assert.deepEqual(paths, ['ok1.txt', 'ok2.txt'], '仅两代成功执行入账；拒绝 / 未出结果 / 执行失败不入账')
})

test('S-08 对账面 E2E：真宿主 + 真内核链（fs_write 过授权门）→ 对账行 match（链上确有授权通过留痕）', async () => {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  let step = 0
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: (_h: SessionHandle) => async () => {
      step++
      if (step === 1) {
        return { stopReason: 'toolUse', toolCalls: [{ id: 'w1', tool: 'fs_write', args: { path: 'real.txt', content: 'REAL' } }] }
      }
      return { stopReason: 'stop', text: 'done', secretsRedacted: 0 }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const s = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: s.sessionId, text: '写文件' })
    // 人审门 / 规则面：出现的等待卡一律 once 放行，直到回合收口
    const responded = new Set<string>()
    for (let i = 0; i < 400; i++) {
      const pend = pushes
        .filter((m) => m.topic === 'push:authz-pending')
        .map((m) => String((m.payload as Record<string, unknown>)['requestId']))
        .filter((id) => !responded.has(id))
      for (const requestId of pend) {
        responded.add(requestId)
        await svc.dispatch('authz:respond', { workspaceId: ws.id, sessionId: s.sessionId, requestId, decision: 'once' })
      }
      if (eventsOf(pushes).some((e) => e.kind === 'turnEnd' && e.turnId === 'T1')) break
      await new Promise((r) => setTimeout(r, 15))
    }
    const evs = eventsOf(pushes)
    const end = evs.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')
    assert.ok(end, '回合收口')
    assert.equal((end.meta as Record<string, unknown>)['reason'], 'completed', `回合正常完成（kind 尾：${evs.slice(-6).map((e) => e.kind).join(',')}）`)
    const results = evs.filter((e) => e.kind === 'toolResult')
    assert.ok(results.some((e) => (e.payload as Record<string, unknown>)['granted'] === true), '真链上确有授权通过留痕（所有工具过授权门）')
    assert.ok(results.some((e) => (e.payload as Record<string, unknown>)['result'] !== undefined), '执行结果在链')
    // 直接对账真链 + doctor 行
    const recon = reconAvailable(join(root, '.car', 'sessions'), root)
    const row = recon.rows.find((r) => r.path === 'real.txt')
    assert.ok(row, `真链对账有 real.txt 行（实际行：${recon.rows.map((r) => r.path).join(',')}）`)
    assert.equal(row.state, 'match', '真链对账一致（旧形态：留痕吃掉调用 → 无行，doctor 对账面对受门控写入是盲的）')
    assert.equal(row.sha256, sha('REAL'))
    const d = (await svc.dispatch('doctor:run', { workspaceId: ws.id })) as { rows: Array<{ label: string; ok: boolean; detail: string }> }
    const reconRow = d.rows.find((x) => x.label === '链盘对账')
    assert.ok(reconRow)
    assert.ok(!reconRow.detail.includes('real.txt'), `一致文件不出现在对账异常明细（实际：${reconRow.detail}）`)
  } finally {
    svc.dispose()
  }
})

function eventsOf(pushes: PushMessage[]): SessionEventDTO[] {
  return pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

test('S-08 seam：pairToolCalls 出面——与内核投影同一条配对规则（代次 + 留痕不是结果）', () => {
  // 最小事件序列（免验链——配对器只读 kind / seq / payload）
  const events = [
    { seq: 0, kind: 'toolCall', payload: { id: 'x', tool: 'fs_write', args: {} } },
    { seq: 1, kind: 'toolResult', payload: { id: 'x', error: 'authorization-denied', granted: true, mode: 'confirm' } },
    { seq: 2, kind: 'toolResult', payload: { id: 'x', result: { ok: true } } },
    { seq: 3, kind: 'toolCall', payload: { id: 'x', tool: 'fs_write', args: {} } },
    { seq: 4, kind: 'toolResult', payload: { id: 'x', error: 'authorization-denied', granted: true, mode: 'confirm' } },
  ] as never
  const pair = reconSrc.kernelPairToolCalls?.()
  assert.equal(typeof pair, 'function', '内核调用代次配对器出面在位（1.27.4 seam；发布 1.27.3 上为红）')
  const p = pair!(events)
  assert.equal(p.generations.length, 2)
  assert.deepEqual(p.generations[0]!.final!.payload, { id: 'x', result: { ok: true } }, '第一代：终局 = 执行结果')
  assert.equal(p.generations[1]!.final, undefined, '第二代：仅有授权通过留痕 = 未配对')
})

test('S-08 对账面在位性：内核未出配对器 → unavailable + doctor 红行——链上明明有 fs 账面也不落成「无账面」的假绿', () => {
  const { root, sessionsDir } = setup()
  writeFileSync(join(root, 'a.txt'), 'AAA', 'utf8')
  writeFileSync(
    join(sessionsDir, 'S1.jsonl'),
    [call(1, 1000, 'c1', 'fs_write', { path: 'a.txt', content: 'AAA' }), execResult(2, 1001, 'c1', { ok: true, bytes: 3, sha256: sha('AAA') })].join('\n'),
    'utf8',
  )
  const need = reconSrc.RECON_NEEDS_KERNEL
  assert.equal(typeof need, 'string', '不可用告示常量在册（RECON_NEEDS_KERNEL）')
  for (const r of [collectChainDiskRecon(sessionsDir, root, null), collectChainDiskReconAcross([sessionsDir], root, null)]) {
    assert.equal(r.unavailable, need)
    assert.match(r.unavailable!, /1\.27\.4/)
    assert.deepEqual([r.rows.length, r.sessions, r.warnings.length], [0, 0, 0], '不产出「0 链无 fs 账面」的假绿结果')
  }
  const row = summarizeChainDiskRecon([], 0, [], need)
  assert.deepEqual([row.label, row.ok], ['链盘对账', false], 'doctor 红行如实陈述')
  assert.match(row.detail, /pairToolCalls/)
  // 对照：可用且无账面 = 既有绿行不变
  assert.equal(summarizeChainDiskRecon([], 0, []).ok, true)
})

test('S-08 静态门：对账面消费内核配对器（禁自写一套）；聊天流工具卡按代次同构更新', () => {
  const recon = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'reconciliation.ts'), 'utf8')
  assert.match(recon, /const pairing = pair\(events/, '对账面须经内核配对器配对（注入 = kernelPairToolCalls）')
  // 命名导入会让钉住旧内核（出面前的过渡态）时整条 host-core 模块链加载即断——须命名空间取用 + 缺席显性化
  assert.doesNotMatch(recon, /import \{[^}]*\bpairToolCalls\b[^}]*\} from '@lqc123qwe\/car-runtime'/, 'pairToolCalls 不得命名导入（钉住 1.27.3 时模块链加载即断）')
  assert.match(recon, /import \* as carRuntime from '@lqc123qwe\/car-runtime'/, '命名空间取用在位')
  const doctor = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'doctor.ts'), 'utf8')
  assert.match(doctor, /if \(unavailable\) return \{ label: '链盘对账', ok: false, detail: unavailable \}/, '对账不可用 = doctor 红行（禁落成「无 fs 账面」的绿行）')
  const service = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'service.ts'), 'utf8')
  assert.match(service, /summarizeChainDiskRecon\(recon\.rows, recon\.sessions, recon\.warnings, recon\.unavailable\)/, '医生面透传不可用原因')
  assert.doesNotMatch(recon, /calls\.delete\(/, '「首条结果即终」旧配对逻辑应已退役（授权通过留痕被吃掉的根因）')
  const app = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8')
  // toolCall 建卡（同 id 新调用覆盖为最近一张）+ toolResult 更新最近一张同 id 卡 = 结果归入最近代次
  assert.match(app, /cards\.set\(callId, card\)/)
  assert.match(app, /const card = cards\.get\(callId\)/)
})
