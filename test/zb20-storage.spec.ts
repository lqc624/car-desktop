/**
 * v0.20.0 批三 · 会话/日志存储全局数据根（改道 + 冻结原地）
 *
 * 裁决基线（2026-11-28 AskUserQuestion 两问）：粒度 = **全局数据根**（单设置——缺省 null =
 * 各工作区就地 .car/sessions/）；存量 = **冻结原地**（改道仅对新会话生效，已有 JSONL 原地
 * 续写链不断，审计红线零触碰，零迁移）。
 *
 * 覆盖：
 *  - 组 1：sessionStorageStore 单元——工厂缺省 / get 读盘直读（双进程同构）/ 变更旧根入册 /
 *    活动根出册 / 去重保序 / cap 50 / 相对路径 fail-visible / 损坏回厂
 *  - 组 2：sessionStoragePlan 单元——缺省档形态 / 改道布局 `<根>/<目录名>_<id8>/sessions/` /
 *    fileFor·dirFor 冻结定位 / 历史多代可达 / 恢复默认序 / 同名工作区碰撞防 / 非法 id 拒
 *  - 组 3：listSessions 聚合——双目录并扫 + 主档优先去重 + deleted 过滤仍生效
 *  - 组 4：service E2E——缺省档创建落 .car/sessions/ → 改道后新会话落新档 → 旧会话 turn 续写
 *    冻结在旧档（新档零同名文件）→ 跨重启 resume（buildResumedHandle 冻结定位）→ fork 子链落
 *    primary → listSessions/metering/audit/doctor 全消费面跨档聚合不漏
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { createSessionStorageStore } from '../src/host-core/sessionStorageStore.ts'
import { listSessions, sessionStoragePlan, writeSessionIndex, type SessionStorageConfig, type SessionIndexFile } from '../src/host-core/sessions.ts'
import { collectChainDiskReconAcross } from '../src/host-core/reconciliation.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { SessionEventDTO, SessionEventPush, SessionInfo, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

// ───────────────────────── 组 1：sessionStorageStore（设置面单元） ─────────────────────────

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb20-${label}-`))
}

/** 落盘助手：父目录缺席即建（数据根目录/会话档在测试里常为首次触碰） */
function ensureWrite(p: string, content: string): void {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, content, 'utf8')
}

/** 数据根候选（temp 下绝对路径——测试数据根与工作区一样落在系统临时目录） */
function tmpRoot(label: string): string {
  return join(tmpdir(), `car-zb20-root-${label}`)
}

test('组1: store——工厂缺省 + get 读盘直读（双进程同构：外部落盘新实例立即可见）', () => {
  const ud = tmpDir('ud1')
  const store = createSessionStorageStore(ud)
  assert.equal(store.get().dataRoot, null)
  assert.deepEqual(store.get().dataRootHistory, [])
  // 模拟另一进程（main）落盘——宿主实例 get 读盘直读立即可见（无缓存陈旧面）
  createSessionStorageStore(ud).set({ dataRoot: tmpRoot('a') })
  assert.equal(store.get().dataRoot, tmpRoot('a'), 'get 读盘直读——跨进程新鲜度')
})

test('组1: store——变更旧根入册 / 活动根出册 / 去重保序 / cap 50', () => {
  const ud = tmpDir('ud2')
  const store = createSessionStorageStore(ud)
  store.set({ dataRoot: tmpRoot('h1') })
  assert.deepEqual(store.get().dataRootHistory, [])
  store.set({ dataRoot: tmpRoot('h2') })
  assert.deepEqual(store.get().dataRootHistory, [tmpRoot('h1')], '旧根 h1 入册（冻结会话仍需可达）')
  store.set({ dataRoot: null })
  assert.deepEqual(store.get().dataRootHistory, [tmpRoot('h2'), tmpRoot('h1')], 'h2→null 再入册；恢复默认历史保留')
  store.set({ dataRoot: tmpRoot('h1') })
  const s = store.get()
  assert.equal(s.dataRoot, tmpRoot('h1'))
  assert.deepEqual(s.dataRootHistory, [tmpRoot('h2')], '活动根出册（h1 回归 = 主档，历史只剩 h2）')
  // cap：连设 51 个根——历史封顶 50
  for (let i = 0; i < 51; i++) store.set({ dataRoot: tmpRoot(`cap-${i}`) })
  const capped = store.get()
  assert.equal(capped.dataRootHistory.length, 50)
  assert.equal(capped.dataRoot, tmpRoot('cap-50'))
})

test('组1: store——相对路径 fail-visible（禁静默降级 null）+ 空串归一恢复默认', () => {
  const ud = tmpDir('ud3')
  const store = createSessionStorageStore(ud)
  assert.throws(() => store.set({ dataRoot: 'relative/path' }), /绝对路径/)
  store.set({ dataRoot: '' })
  assert.equal(store.get().dataRoot, null, '空串归一为 null（恢复默认）')
})

test('组1: store——损坏 JSON 回厂写回（不 fail-open）+ sanitize 剔非法去重', () => {
  const ud = tmpDir('ud4')
  const file = join(ud, 'session-storage.json')
  writeFileSync(file, '{{{not json', 'utf8')
  const store = createSessionStorageStore(ud)
  assert.equal(store.get().dataRoot, null)
  assert.deepEqual(store.get().dataRootHistory, [])
  assert.match(readFileSync(file, 'utf8'), /"version": 1/, '回厂已写回盘面')
  // sanitize：历史中非法项剔除 + 绝对路径归一去重
  writeFileSync(file, JSON.stringify({ version: 1, updatedAt: 1, dataRoot: tmpRoot('x'), dataRootHistory: ['relative', tmpRoot('y'), tmpRoot('y')] }), 'utf8')
  const s2 = createSessionStorageStore(ud).get()
  assert.deepEqual(s2.dataRootHistory, [tmpRoot('y')], '非法项剔除 + 去重')
})

test('组1: store——盘面坏历史项经 set 不复活（roundtrip 保形）', () => {
  const ud = tmpDir('ud5')
  const store = createSessionStorageStore(ud)
  store.set({ dataRoot: tmpRoot('r1') })
  store.set({ dataRoot: tmpRoot('r2') })
  const file = join(ud, 'session-storage.json')
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as { dataRootHistory: string[] }
  parsed.dataRootHistory.push('oops')
  writeFileSync(file, JSON.stringify(parsed), 'utf8')
  store.set({ dataRoot: tmpRoot('r3') })
  assert.ok(!store.get().dataRootHistory.includes('oops'), '坏项不复活')
})

// ───────────────────────── 组 2：sessionStoragePlan（解析器单元） ─────────────────────────

const WS_ID = 'abcd1234'

test('组2: plan——缺省档 = 就地 .car/sessions（scanDirs 单元素；现状零变化）', () => {
  const root = tmpDir('ws1')
  const plan = sessionStoragePlan(root, WS_ID, { dataRoot: null, dataRootHistory: [] })
  assert.equal(plan.primary, join(root, '.car', 'sessions'))
  assert.deepEqual(plan.scanDirs, [join(root, '.car', 'sessions')])
  assert.equal(plan.fileFor('S-x1'), join(root, '.car', 'sessions', 'S-x1.jsonl'))
})

test('组2: plan——改道布局 `<根>/<目录名>_<id8>/sessions/` + 中文目录名保留', () => {
  const root = tmpDir('ws2')
  const dataRoot = tmpRoot('layout')
  const plan = sessionStoragePlan(root, WS_ID, { dataRoot, dataRootHistory: [] })
  const expect = join(dataRoot, `${basename(root)}_${WS_ID}`, 'sessions')
  assert.equal(plan.primary, expect)
  assert.deepEqual(plan.scanDirs, [expect, join(root, '.car', 'sessions')])
  const zh = mkdtempSync(join(tmpdir(), '中文工作区-'))
  // 坑登记（Node v23.5.0）：--test 子进程内 rmSync 删中文目录名 = 0xC0000005 访问冲突——
  // 中文临时目录不清理，与套件其余 mkdtemp 目录同口径留系统临时目录
  const planZh = sessionStoragePlan(zh, WS_ID, { dataRoot, dataRootHistory: [] })
  assert.ok(basename(zh).startsWith('中文工作区'), 'mkdtemp 前缀保留（basename 全段进目录名）')
  assert.ok(planZh.primary.includes(`_${WS_ID}`), 'id 后缀在位（碰撞防靠 id 后缀）')
  assert.ok(planZh.primary.includes(basename(zh)), '目录名段保留')
})

test('组2: plan——fileFor/dirFor 冻结定位（旧档文件命中旧档；新 id 命中 primary）', () => {
  const root = tmpDir('ws3')
  const legacy = join(root, '.car', 'sessions')
  ensureWrite(join(legacy, 'S-old.jsonl'), '{"kind":"system"}\n')
  const plan = sessionStoragePlan(root, WS_ID, { dataRoot: tmpRoot('freeze'), dataRootHistory: [] })
  assert.equal(plan.fileFor('S-old'), join(legacy, 'S-old.jsonl'), '冻结：已存在文件原地定位')
  assert.equal(plan.dirFor('S-old'), legacy)
  assert.equal(plan.fileFor('S-new'), join(plan.primary, 'S-new.jsonl'), '不存在 = primary 新建位')
  assert.equal(plan.dirFor('S-new'), plan.primary)
})

test('组2: plan——历史多代可达（dataRoot=B + history=[A]：A-era 文件命中；scanDirs 三档序）', () => {
  const root = tmpDir('ws4')
  const seg = `${basename(root)}_${WS_ID}`
  const aDir = join(tmpRoot('gen-a'), seg, 'sessions')
  ensureWrite(join(aDir, 'S-a-era.jsonl'), '{"kind":"system"}\n')
  const plan = sessionStoragePlan(root, WS_ID, { dataRoot: tmpRoot('gen-b'), dataRootHistory: [tmpRoot('gen-a')] })
  assert.deepEqual(plan.scanDirs, [
    join(tmpRoot('gen-b'), seg, 'sessions'),
    aDir,
    join(root, '.car', 'sessions'),
  ], 'primary → 历史根 → 缺省档，去重保序')
  assert.equal(plan.fileFor('S-a-era'), join(aDir, 'S-a-era.jsonl'), 'A-era 会话跨代可达')
})

test('组2: plan——恢复默认序（primary = legacy，历史根仍在册可达）', () => {
  const root = tmpDir('ws5')
  const seg = `${basename(root)}_${WS_ID}`
  const aDir = join(tmpRoot('reset-a'), seg, 'sessions')
  ensureWrite(join(aDir, 'S-in-a.jsonl'), '{"kind":"system"}\n')
  const cfg: SessionStorageConfig = { dataRoot: null, dataRootHistory: [tmpRoot('reset-a')] }
  const plan = sessionStoragePlan(root, WS_ID, cfg)
  assert.equal(plan.primary, join(root, '.car', 'sessions'), '恢复默认 = 新会话回就地档')
  assert.equal(plan.fileFor('S-in-a'), join(aDir, 'S-in-a.jsonl'), '冻结会话经历史根可达')
})

test('组2: plan——同名工作区碰撞防（同 basename 异 id → 异子目录）+ 非法 id fail-visible', () => {
  const root = tmpDir('ws6')
  const p1 = sessionStoragePlan(root, 'aaaa1111', { dataRoot: tmpRoot('collide'), dataRootHistory: [] })
  const p2 = sessionStoragePlan(root, 'bbbb2222', { dataRoot: tmpRoot('collide'), dataRootHistory: [] })
  assert.notEqual(p1.primary, p2.primary, 'id 后缀防同名碰撞')
  assert.throws(() => sessionStoragePlan(root, '../evil', { dataRoot: null, dataRootHistory: [] }), /非法/)
  const plan = sessionStoragePlan(root, WS_ID, { dataRoot: null, dataRootHistory: [] })
  assert.throws(() => plan.fileFor('..\\x'), /非法/)
})

// ───────────────────────── 组 3：listSessions 聚合 ─────────────────────────

test('组3: listSessions——双目录并扫 + 主档优先去重 + deleted 过滤仍生效', () => {
  const root = tmpDir('ws7')
  const legacy = join(root, '.car', 'sessions')
  ensureWrite(join(legacy, 'S-old.jsonl'), 'l1\n')
  const plan = sessionStoragePlan(root, WS_ID, { dataRoot: tmpRoot('list'), dataRootHistory: [] })
  ensureWrite(join(plan.primary, 'S-new.jsonl'), 'n1\nn2\n')
  // 同名 id 双档各一文件——主档优先（eventCount 2 = primary 胜出）
  ensureWrite(join(plan.primary, 'S-old.jsonl'), 'p1\np2\n')
  const listed = listSessions(root, WS_ID, plan)
  const byId = new Map(listed.map((s) => [s.sessionId, s]))
  assert.equal(listed.length, 2, 'S-old 去重为一条 + S-new')
  assert.equal(byId.get('S-old')!.eventCount, 2, '主档优先（primary 版本胜出）')
  assert.ok(byId.get('S-new'))
  // deleted 索引过滤仍生效（索引面仍在工作区 .car/）
  const idx: SessionIndexFile = { sessions: { 'S-new': { deleted: true } } }
  writeSessionIndex(root, idx)
  const listed2 = listSessions(root, WS_ID, plan)
  assert.ok(!listed2.some((s) => s.sessionId === 'S-new'), 'deleted 过滤照常')
})

// ───────────────────────── 组 4：service E2E（冻结语义全链） ─────────────────────────

/** 复刻 chatStep 落链行为：assistant 文本非空即 append（ask-user.spec 同款） */
function emitAssistant(h: SessionHandle, s: HostModelStep): HostModelStep {
  if (typeof s.text === 'string' && s.text.length > 0) {
    h.log.append('model', 'assistant', h.currentTurnId(), s.text)
  }
  return s
}

function stopModel(): (h: SessionHandle) => HostModelFn {
  return (h: SessionHandle) => async () => emitAssistant(h, { stopReason: 'stop', text: '答' })
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  userData: string
  root: string
  pushes: PushMessage[]
}

async function makeEnv(): Promise<Env> {
  const userData = tmpDir('ud-e2e')
  const root = tmpDir('ws-e2e')
  writeFileSync(
    join(root, 'car.config.ts'),
    "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n",
    'utf8',
  )
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: stopModel() })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  return { svc, ws, userData, root, pushes }
}

async function waitForTurnEnd(env: Env, turnId: string, timeoutMs = 5000): Promise<SessionEventDTO> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const e = env.pushes
      .filter((m) => m.topic === 'push:session-event')
      .map((m) => (m.payload as SessionEventPush).event)
      .find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (e) return e
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${turnId}）`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

/** 数据根改道（模拟 main 侧 store.set 落盘——宿主读盘直读立即可见） */
function redirectRoot(env: Env, dataRoot: string | null, history: string[] = []): void {
  writeFileSync(
    join(env.userData, 'session-storage.json'),
    JSON.stringify({ version: 1, updatedAt: Date.now(), dataRoot, dataRootHistory: history }),
    'utf8',
  )
}

test('组4 E2E: 缺省档创建 → 改道后新会话落新档 → 旧会话续写冻结在旧档（新档零同名）', async () => {
  const env = await makeEnv()
  try {
    const dataRoot = tmpRoot('e2e-1')
    // ① 缺省档：session:create 文件落 .car/sessions/
    const s1 = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
    const legacyFile = join(env.root, '.car', 'sessions', s1.sessionId + '.jsonl')
    assert.ok(existsSync(legacyFile), '缺省档 = 就地 .car/sessions/')
    // ② 改道：session-storage.json 落盘（main 侧动作模拟）→ 新会话即时落新档（读盘直读）
    redirectRoot(env, dataRoot)
    const s2 = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
    const seg = `${basename(env.root)}_${env.ws.id}`
    const primaryDir = join(dataRoot, seg, 'sessions')
    assert.ok(existsSync(join(primaryDir, s2.sessionId + '.jsonl')), '改道后新会话落 `<根>/<目录名>_<id8>/sessions/`')
    assert.ok(!existsSync(join(env.root, '.car', 'sessions', s2.sessionId + '.jsonl')), '新会话不落旧档')
    // ③ 冻结续写：旧会话 turn:send（活句柄 = 创建时冻结目录）→ 旧档增长 + 新档零同名
    const before = readFileSync(legacyFile, 'utf8').length
    const sent = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: s1.sessionId,
      text: '冻结续写探针',
    })) as { turnId: string }
    await waitForTurnEnd(env, sent.turnId)
    assert.ok(readFileSync(legacyFile, 'utf8').length > before, '旧会话续写冻结在旧档（链不断）')
    assert.ok(!existsSync(join(primaryDir, s1.sessionId + '.jsonl')), '续写不落新档（目录在会话创建时刻冻结）')
    // ④ 新会话续写落新档（对称面）
    const sent2 = (await env.svc.dispatch('turn:send', {
      workspaceId: env.ws.id,
      sessionId: s2.sessionId,
      text: '新档续写探针',
    })) as { turnId: string }
    await waitForTurnEnd(env, sent2.turnId)
    assert.ok(readFileSync(join(primaryDir, s2.sessionId + '.jsonl'), 'utf8').length > 0)
  } finally {
    env.svc.dispose()
  }
})

test('组4 E2E: 跨重启 resume（buildResumedHandle 冻结定位）+ fork 子链落 primary + audit 跨档可读', async () => {
  const env = await makeEnv()
  const dataRoot = tmpRoot('e2e-2')
  const s1 = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
  env.svc.dispose()
  // 改道落盘（main 侧）→ 新服务实例（跨重启）——句柄注册表已清，open 走 buildResumedHandle
  redirectRoot(env, dataRoot)
  const svc2 = createHostService({ userDataDir: env.userData, authzTimeoutMs: 120_000, modelFnOverride: stopModel() })
  try {
    const ws2 = (await svc2.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
    assert.equal(ws2.id, env.ws.id, '同路径注册幂等（workspaceId = 路径哈希）')
    const opened = (await svc2.dispatch('session:open', { workspaceId: ws2.id, sessionId: s1.sessionId })) as { exists: boolean; eventCount: number }
    assert.equal(opened.exists, true, '改道后旧会话跨重启 resume（fileFor 冻结定位）')
    assert.ok(opened.eventCount >= 1)
    // fork 子链 = 新会话 → 落 primary（改道档）
    const fork = (await svc2.dispatch('session:fork', { workspaceId: ws2.id, sessionId: s1.sessionId })) as { childSessionId: string }
    const seg = `${basename(env.root)}_${ws2.id}`
    assert.ok(existsSync(join(dataRoot, seg, 'sessions', fork.childSessionId + '.jsonl')), 'fork 子链落 primary')
    assert.ok(!existsSync(join(env.root, '.car', 'sessions', fork.childSessionId + '.jsonl')), 'fork 子链不落旧档')
    // 审计报告旧会话可读（plan.fileFor 冻结定位）+ 链完好
    const audit = (await svc2.dispatch('audit:report', { workspaceId: ws2.id, sessionId: s1.sessionId })) as { chain: { intact: boolean }; eventCount: number }
    assert.equal(audit.chain.intact, true, '冻结旧档链完好')
    assert.ok(audit.eventCount >= 1)
  } finally {
    svc2.dispose()
  }
})

test('组4 E2E: listSessions/metering/doctor 跨档聚合不漏 + 链盘对账跨目录合并', async () => {
  const env = await makeEnv()
  try {
    const dataRoot = tmpRoot('e2e-3')
    const s1 = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
    const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: s1.sessionId, text: '旧档轮' })) as { turnId: string }
    await waitForTurnEnd(env, sent.turnId)
    redirectRoot(env, dataRoot)
    const s2 = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
    const sent2 = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: s2.sessionId, text: '新档轮' })) as { turnId: string }
    await waitForTurnEnd(env, sent2.turnId)
    // 列表聚合：两档各一条
    const listed = (await env.svc.dispatch('session:list', { workspaceId: env.ws.id })) as SessionInfo[]
    const ids = listed.map((s) => s.sessionId)
    assert.ok(ids.includes(s1.sessionId) && ids.includes(s2.sessionId), '列表跨档聚合（冻结 + 新档）')
    // 计量聚合：两轮 turnEnd 合计（假模型无 provider 回执 usage → usageMissing 全额）
    const meter = (await env.svc.dispatch('metrics:summary', { workspaceId: env.ws.id })) as { cards: { turnsWithoutUsage: number; usageMissingTurns: number } }
    assert.equal(meter.cards.turnsWithoutUsage, 2, '计量跨档合计不漏')
    // 链盘对账跨目录合并（会话数 = 2——各归其档）
    const seg = `${basename(env.root)}_${env.ws.id}`
    const recon = collectChainDiskReconAcross(
      [join(dataRoot, seg, 'sessions'), join(env.root, '.car', 'sessions')],
      env.root,
    )
    assert.equal(recon.sessions, 2, '对账跨目录合并')
    // doctor 多档态不抛（rows 在场）
    const doctor = (await env.svc.dispatch('doctor:run', { workspaceId: env.ws.id })) as { rows: Array<{ label: string }> }
    assert.ok(doctor.rows.length > 0)
  } finally {
    env.svc.dispose()
  }
})
