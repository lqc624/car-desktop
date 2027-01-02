/**
 * FR-1b · 能力面版本读模型与渲染层回滚入口（zb85；2027-01-02 用户令「FR-1 渲染层『回滚』按钮未做」）
 *
 * 前置：FR-1（zb79）已把「链即版本库」落到宿主——capability/write·edit·delete 携带全文快照、
 * capability:rollback 单步回退 + 补偿叙事。但渲染层没有入口：版本栈看不见、删除态条目在 capability:list
 * （读盘面）里消失 → undelete 路径从 UI 不可达。本批只补**只读投影 + 显式入口**：
 *  - 宿主：capability:history（只读，零写盘零落链零模型调用）→ capabilityHistoryOf 纯函数读模型；
 *    canRollback / blockedReason 直接取 planCapabilityRollback（单一事实源，UI 禁用态与宿主拒绝态同源）；
 *  - 渲染：详情面「版本与回滚（当前会话链）」+ 回滚按钮（二次确认 + toSeq 锚定栈顶防竞态）；
 *    列表面「本会话链上已删除的条目」+ 恢复按钮（= 回滚到删除前那一版）。
 *
 * 判据：
 *  - 注入用例（核心）：write→edit→edit 三版投影 / rollback = pop 且 topSeq 回退 / delete 态可恢复；
 *  - 空态零漂移（核心）：history 读前后链长不变、盘面文件 sha256 不变；capability:list 旧形态不变；
 *  - 边界：旧形态记录（无正文）不可回滚且原因显性化 / 盘面被外部改默认拒 / 初版不可回滚 / 跨会话不承诺 /
 *    只读回放 writable=false（历史可看、回滚不可用），打开会话即恢复可续写；
 *  - 静态门：IPC 全链（channel ↔ request map ↔ CarBridge ↔ preload ↔ main ↔ service）+ 渲染接线 + 二次确认。
 *
 * 红绿对拍：HEAD 上 capabilityHistoryOf / capability:history / 渲染入口均不存在 → 红；
 * capability:list 与 capability:rollback 既有行为为绿（守卫）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { capabilityEntrySha, capabilityHistoryOf, capabilityStatesOf } from '../src/host-core/capabilityHistory.ts'
import type { CapabilityEntry } from '../src/host-core/capabilities.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import type {
  CapabilityEntryDTO,
  CapabilityHistoryDTO,
  CapabilityRollbackResultDTO,
  SessionEventDTO,
  SessionEventPush,
  WorkspaceInfo,
} from '../src/shared/ipc-contract.ts'

const src = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const sha = (p: string): string => createHash('sha256').update(readFileSync(p)).digest('hex')

// ———————— 纯函数面：合成链 ————————

const snap = (id: string, spec: string, name = '能力 ' + id): CapabilityEntry => ({
  id, kind: 'skill', name, spec, status: 'active', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000,
})
const ev = (seq: number, type: string, payload: Record<string, unknown>): SessionEventDTO => ({
  seq, ts: 1_700_000_000_000 + seq * 1000, actor: 'runtime', kind: 'system', turnId: 'session',
  payload: { type, ...payload }, prevHash: '', hash: '',
})
const writeEv = (seq: number, e: CapabilityEntry) => ev(seq, 'capability/write', { id: e.id, kind: e.kind, name: e.name, after: e })
const editEv = (seq: number, before: CapabilityEntry, after: CapabilityEntry) =>
  ev(seq, 'capability/edit', { id: after.id, name: after.name, status: after.status, before, after })
const deleteEv = (seq: number, before: CapabilityEntry) => ev(seq, 'capability/delete', { id: before.id, before })
const rollbackEv = (seq: number, id: string, before: CapabilityEntry | null, after: CapabilityEntry | null, fromSeq: number) =>
  ev(seq, 'capability/rollback', { id, op: 'rollback', fromSeq, before, after })

const diskOf = (entries: CapabilityEntry[]): ((id: string) => CapabilityEntry | null) => (id) => entries.find((e) => e.id === id) ?? null

test('FR1b-1 版本栈投影：write→edit→edit = 三版（旧→新）；topSeq / name / chars 取栈顶快照；盘面一致 → 可回滚', () => {
  const a = snap('cap-a', 'SPEC-A')
  const b = { ...snap('cap-a', 'SPEC-B', '改名 B'), updatedAt: a.updatedAt + 1 }
  const c = { ...snap('cap-a', 'SPEC-C', '改名 C'), updatedAt: a.updatedAt + 2 }
  const events = [writeEv(1, a), editEv(2, a, b), editEv(3, b, c)]
  const rows = capabilityHistoryOf(events, diskOf([c]))
  assert.equal(rows.length, 1)
  const h = rows[0]!
  assert.equal(h.id, 'cap-a')
  assert.equal(h.depth, 3)
  assert.equal(h.topSeq, 3)
  assert.equal(h.topPresent, true)
  assert.equal(h.diskPresent, true)
  assert.equal(h.diskMatchesTop, true)
  assert.equal(h.canRollback, true)
  assert.equal(h.blockedReason, null)
  assert.equal(h.rollbacks, 0)
  assert.equal(h.name, '改名 C')
  assert.deepEqual(h.rows.map((r) => [r.seq, r.op, r.present, r.chars, r.snapshot]), [
    [1, 'write', true, 6, true],
    [2, 'edit', true, 6, true],
    [3, 'edit', true, 6, true],
  ])
  assert.deepEqual(h.rows.map((r) => r.name), ['能力 cap-a', '改名 B', '改名 C'])
  assert.equal(h.rows[0]!.ts, 1_700_000_001_000, 'ts 取来源事件时间')
})

test('FR1b-2 rollback = pop：栈深减一、topSeq 回退到更早状态、rollbacks 计数；连续回滚逐版本回走', () => {
  const a = snap('cap-a', 'SPEC-A')
  const b = { ...snap('cap-a', 'SPEC-B'), updatedAt: a.updatedAt + 1 }
  const c = { ...snap('cap-a', 'SPEC-C'), updatedAt: a.updatedAt + 2 }
  const events = [writeEv(1, a), editEv(2, a, b), editEv(3, b, c), rollbackEv(4, 'cap-a', c, b, 3)]
  const h1 = capabilityHistoryOf(events, diskOf([b]))[0]!
  assert.equal(h1.depth, 2)
  assert.equal(h1.topSeq, 2, 'pop 后栈顶 = 更早那次变更')
  assert.equal(h1.rollbacks, 1)
  assert.equal(h1.canRollback, true)
  assert.deepEqual(h1.rows.map((r) => r.seq), [1, 2], 'rollback 不产生新状态行')
  const events2 = [...events, rollbackEv(5, 'cap-a', b, a, 2)]
  const h2 = capabilityHistoryOf(events2, diskOf([a]))[0]!
  assert.equal(h2.depth, 1)
  assert.equal(h2.topSeq, 1)
  assert.equal(h2.rollbacks, 2)
  assert.equal(h2.canRollback, false, '回到初版 → 不可再回滚')
  assert.match(h2.blockedReason ?? '', /初始版本/)
})

test('FR1b-3 删除态：topPresent / diskPresent 均 false；行名与字符数取被删正文；depth ≥ 2 → 可恢复', () => {
  const a = snap('cap-b', 'SPEC-B 将被删除')
  const events = [writeEv(1, a), deleteEv(2, a)]
  const h = capabilityHistoryOf(events, diskOf([]))[0]!
  assert.equal(h.topPresent, false)
  assert.equal(h.diskPresent, false)
  assert.equal(h.depth, 2)
  assert.equal(h.canRollback, true, '删除 → 回滚 = undelete')
  assert.equal(h.name, '能力 cap-b', '删除态仍显示被删条目名')
  const last = h.rows.at(-1)!
  assert.equal(last.op, 'delete')
  assert.equal(last.present, false)
  assert.equal(last.chars, a.spec.length)
  assert.equal(last.snapshot, true, '回退到删除态不需正文 → 恒 true')
})

test('FR1b-4 旧形态记录（FR-1 之前无 after 正文）：snapshot=false、不可回滚且原因显性化（不猜内容）', () => {
  const a = snap('cap-c', 'SPEC-A')
  const b = { ...snap('cap-c', 'SPEC-B'), updatedAt: a.updatedAt + 1 }
  const events = [
    ev(1, 'capability/write', { id: 'cap-c', kind: 'skill', name: a.name }),
    ev(2, 'capability/edit', { id: 'cap-c', name: b.name, status: 'active' }),
  ]
  const h = capabilityHistoryOf(events, diskOf([b]))[0]!
  assert.deepEqual(h.rows.map((r) => r.snapshot), [false, false])
  assert.equal(h.rows[0]!.name, null)
  assert.equal(h.rows[0]!.chars, null)
  assert.equal(h.canRollback, false)
  assert.match(h.blockedReason ?? '', /旧形态记录/)
  assert.equal(h.depth, 2, '栈深仍按叙事计（只是无正文）')
})

test('FR1b-5 盘面被外部 / 手工改动：diskMatchesTop=false → 默认拒（防吞未入链改动），原因带栈顶 seq', () => {
  const a = snap('cap-d', 'SPEC-A')
  const b = { ...snap('cap-d', 'SPEC-B'), updatedAt: a.updatedAt + 1 }
  const outside = { ...b, spec: '外部手改正文' }
  const h = capabilityHistoryOf([writeEv(1, a), editEv(2, a, b)], diskOf([outside]))[0]!
  assert.equal(h.diskPresent, true)
  assert.equal(h.diskMatchesTop, false)
  assert.equal(h.canRollback, false)
  assert.match(h.blockedReason ?? '', /不一致/)
  assert.match(h.blockedReason ?? '', /seq 2/)
})

test('FR1b-6 初版（depth 1）不可回滚；无任何变更记录的 id 不出现在读模型里', () => {
  const a = snap('cap-e', 'SPEC-A')
  const rows = capabilityHistoryOf([writeEv(1, a)], diskOf([a]))
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.depth, 1)
  assert.equal(rows[0]!.canRollback, false)
  assert.match(rows[0]!.blockedReason ?? '', /初始版本/)
  assert.deepEqual(capabilityHistoryOf([], diskOf([a])), [], '空链 = 空读模型（不列盘面条目）')
})

test('FR1b-7 多条目：id 次序 = 链上首次出现序；各条目版本栈互不串味', () => {
  const a = snap('cap-x', 'X1')
  const b = snap('cap-y', 'Y1')
  const a2 = { ...snap('cap-x', 'X2'), updatedAt: a.updatedAt + 1 }
  const events = [writeEv(1, a), writeEv(2, b), editEv(3, a, a2), deleteEv(4, b)]
  const rows = capabilityHistoryOf(events, diskOf([a2]))
  assert.deepEqual(rows.map((r) => r.id), ['cap-x', 'cap-y'])
  assert.deepEqual(rows.map((r) => r.depth), [2, 2])
  assert.deepEqual(rows.map((r) => r.topPresent), [true, false])
  assert.deepEqual(rows.map((r) => r.canRollback), [true, true])
})

test('FR1b-8 坏链防御：非 system 事件 / 非能力叙事 / id 非字符串一律忽略（不抛、不投影）', () => {
  const a = snap('cap-z', 'Z1')
  const junk: SessionEventDTO[] = [
    { ...ev(1, 'capability/write', { id: 'cap-z', after: a }), kind: 'assistant' },
    ev(2, 'memory/write', { id: 'cap-z', after: a }),
    ev(3, 'capability/edit', { id: 42, after: a }),
    { ...ev(4, 'capability/write', { id: 'cap-z', after: a }), payload: null },
  ]
  assert.deepEqual(capabilityHistoryOf(junk, diskOf([a])), [])
  const mixed = [...junk, writeEv(5, a)]
  assert.deepEqual(capabilityHistoryOf(mixed, diskOf([a])).map((r) => [r.id, r.depth, r.topSeq]), [['cap-z', 1, 5]])
})

// ———————— 宿主公共 API：真链真盘 ————————

interface Env { svc: HostService; ws: WorkspaceInfo; root: string; userData: string; pushes: PushMessage[] }
const entry = (id: string, spec: string): CapabilityEntryDTO =>
  ({ id, kind: 'skill', name: '能力 ' + id, spec, status: 'active' }) as CapabilityEntryDTO

function echoModel(): (h: SessionHandle) => () => Promise<HostModelStep> {
  return (h: SessionHandle) => async () => {
    const text = `echo:${h.currentTurnId()}`
    h.log.append('model', 'assistant', h.currentTurnId(), text)
    return { stopReason: 'stop', text, secretsRedacted: 0 as const }
  }
}
async function makeEnv(): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), 'car-fr1b-ws-'))
  const userData = mkdtempSync(join(tmpdir(), 'car-fr1b-ud-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: echoModel() })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  return { svc, ws, root, userData, pushes }
}
const session = (env: Env) => env.svc.dispatch('session:create', { workspaceId: env.ws.id }) as Promise<{ sessionId: string }>
const write = (env: Env, s: string, e: CapabilityEntryDTO) => env.svc.dispatch('capability:write', { workspaceId: env.ws.id, sessionId: s, entry: e }) as Promise<CapabilityEntryDTO>
const edit = (env: Env, s: string, id: string, patch: Record<string, unknown>) => env.svc.dispatch('capability:edit', { workspaceId: env.ws.id, sessionId: s, id, patch }) as Promise<CapabilityEntryDTO>
const remove = (env: Env, s: string, id: string) => env.svc.dispatch('capability:delete', { workspaceId: env.ws.id, sessionId: s, id }) as Promise<{ ok: boolean }>
const history = (env: Env, s: string) => env.svc.dispatch('capability:history', { workspaceId: env.ws.id, sessionId: s }) as Promise<CapabilityHistoryDTO>
const rollback = (env: Env, s: string, id: string, toSeq?: number) =>
  env.svc.dispatch('capability:rollback', { workspaceId: env.ws.id, sessionId: s, id, ...(toSeq !== undefined ? { toSeq } : {}) }) as Promise<CapabilityRollbackResultDTO>
const fileOf = (env: Env, id: string) => join(env.root, '.car', 'capabilities', id + '.json')
const chainLen = (env: Env) => env.pushes.filter((m) => m.topic === 'push:session-event').length
const chainEvents = (env: Env): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
const sha256OfDisk = (env: Env, id: string): string =>
  capabilityEntrySha(JSON.parse(readFileSync(fileOf(env, id), 'utf8')) as CapabilityEntry)

test('FR1b-9 真链读模型 + 零漂移：history 只读——读前后链长不变、盘面文件 sha256 不变、无新叙事', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    await write(env, s, entry('cap-a', 'SPEC-A 原始正文'))
    await edit(env, s, 'cap-a', { spec: 'SPEC-B 改坏正文', name: '改名后' })
    const lenBefore = chainLen(env)
    const diskBefore = sha(fileOf(env, 'cap-a'))
    const h = await history(env, s)
    assert.equal(h.writable, true)
    assert.equal(h.entries.length, 1)
    const e = h.entries[0]!
    assert.equal(e.id, 'cap-a')
    assert.equal(e.depth, 2)
    assert.equal(e.canRollback, true)
    assert.equal(e.diskMatchesTop, true)
    assert.equal(e.name, '改名后')
    assert.deepEqual(e.rows.map((r) => r.op), ['write', 'edit'])
    assert.equal(e.rows[1]!.chars, 'SPEC-B 改坏正文'.length)
    assert.equal(chainLen(env), lenBefore, '读模型零落链')
    assert.equal(sha(fileOf(env, 'cap-a')), diskBefore, '读模型零写盘')
    // 与判定纯函数同源：读模型的可回滚结论 = 栈重放 + 盘面对拍
    const states = capabilityStatesOf(chainEvents(env), 'cap-a')
    assert.equal(e.topSeq, states.at(-1)!.seq)
    assert.equal(e.diskMatchesTop, capabilityEntrySha(states.at(-1)!.entry) === sha256OfDisk(env, 'cap-a'))
  } finally {
    env.svc.dispose()
  }
})

test('FR1b-10 undelete 闭环：删除态条目在读模型里可见 → 按其 topSeq 回滚 = 恢复被删正文（UI 恢复按钮的数据源与入参）', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    await write(env, s, entry('cap-b', 'SPEC-B 将被删除'))
    await remove(env, s, 'cap-b')
    assert.equal(existsSync(fileOf(env, 'cap-b')), false)
    const list = (await env.svc.dispatch('capability:list', { workspaceId: env.ws.id })) as { entries: CapabilityEntryDTO[] }
    assert.deepEqual(list.entries.map((x) => x.id), [], '盘面列表看不到已删除条目（既有口径不变）')
    const h = await history(env, s)
    const e = h.entries.find((x) => x.id === 'cap-b')!
    assert.equal(e.topPresent, false)
    assert.equal(e.diskPresent, false)
    assert.equal(e.canRollback, true)
    assert.equal(e.name, '能力 cap-b')
    const r = await rollback(env, s, 'cap-b', e.topSeq!)
    assert.equal(r.entry?.spec, 'SPEC-B 将被删除')
    assert.equal(existsSync(fileOf(env, 'cap-b')), true, '恢复落盘')
    const h2 = await history(env, s)
    const e2 = h2.entries.find((x) => x.id === 'cap-b')!
    assert.equal(e2.depth, 1)
    assert.equal(e2.topPresent, true)
    assert.equal(e2.diskPresent, true)
    assert.equal(e2.rollbacks, 1)
    assert.equal(e2.canRollback, false, '回到初版 → 按钮禁用（原因显性化）')
    assert.match(e2.blockedReason ?? '', /初始版本/)
  } finally {
    env.svc.dispose()
  }
})

test('FR1b-11 只读回放：未打开会话 writable=false（历史可看、回滚拒）；打开即恢复可续写并可回滚', async () => {
  const env = await makeEnv()
  const s = (await session(env)).sessionId
  await write(env, s, entry('cap-c', 'SPEC-A'))
  await edit(env, s, 'cap-c', { spec: 'SPEC-B' })
  const topSeq = (await history(env, s)).entries[0]!.topSeq!
  env.svc.dispose()
  const svc2 = createHostService({ userDataDir: env.userData })
  try {
    const h = (await svc2.dispatch('capability:history', { workspaceId: env.ws.id, sessionId: s })) as CapabilityHistoryDTO
    assert.equal(h.writable, false, '未打开 = 只读回放')
    assert.equal(h.entries[0]!.depth, 2, '链上版本跨重启保留')
    assert.equal(h.entries[0]!.canRollback, true, '判据只看链与盘面（可续写另由 writable 表达）')
    await assert.rejects(
      () => svc2.dispatch('capability:rollback', { workspaceId: env.ws.id, sessionId: s, id: 'cap-c', toSeq: topSeq }),
      /CAR-E-DESKTOP/,
    )
    await svc2.dispatch('session:open', { workspaceId: env.ws.id, sessionId: s })
    const h2 = (await svc2.dispatch('capability:history', { workspaceId: env.ws.id, sessionId: s })) as CapabilityHistoryDTO
    assert.equal(h2.writable, true)
    const r = (await svc2.dispatch('capability:rollback', { workspaceId: env.ws.id, sessionId: s, id: 'cap-c', toSeq: topSeq })) as CapabilityRollbackResultDTO
    assert.equal(r.entry?.spec, 'SPEC-A')
  } finally {
    svc2.dispose()
  }
})

test('FR1b-12 toSeq 锚定：读模型给的 topSeq 可回滚；陈旧 toSeq 拒（防 UI 竞态回滚错对象）', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    await write(env, s, entry('cap-d', 'V1'))
    await edit(env, s, 'cap-d', { spec: 'V2' })
    const stale = (await history(env, s)).entries[0]!.topSeq!
    await edit(env, s, 'cap-d', { spec: 'V3' })
    const fresh = (await history(env, s)).entries[0]!.topSeq!
    assert.notEqual(stale, fresh)
    await assert.rejects(() => rollback(env, s, 'cap-d', stale), /不是当前栈顶变更/)
    const r = await rollback(env, s, 'cap-d', fresh)
    assert.equal(r.entry?.spec, 'V2')
    assert.equal(r.fromSeq, fresh)
  } finally {
    env.svc.dispose()
  }
})

test('FR1b-13 跨会话不承诺：另一会话链的读模型为空（版本范围 = 当前会话链）', async () => {
  const env = await makeEnv()
  try {
    const s1 = (await session(env)).sessionId
    const s2 = (await session(env)).sessionId
    await write(env, s1, entry('cap-e', 'SPEC-E'))
    await edit(env, s1, 'cap-e', { spec: 'SPEC-E2' })
    const h2 = await history(env, s2)
    assert.deepEqual(h2.entries, [], '另一会话看不到该条目的版本栈')
    assert.equal((await history(env, s1)).entries[0]!.depth, 2)
  } finally {
    env.svc.dispose()
  }
})

// ———————— 静态门：IPC 全链 + 渲染接线 + 零漂移 ————————

test('FR1b-14 IPC 全链：channel ↔ 请求映射 ↔ CarBridge ↔ preload invoke ↔ main handle ↔ service dispatch 六处齐备', () => {
  const contract = src('src/shared/ipc-contract.ts')
  const preload = src('src/main/preload.ts')
  const main = src('src/main/main.ts')
  const service = src('src/host-core/service.ts')
  assert.match(contract, /CapabilityHistory: 'capability:history'/)
  assert.match(contract, /\[IpcChannel\.CapabilityHistory\]: \{ workspaceId: string; sessionId: string \}/)
  assert.match(contract, /capabilityHistory\(workspaceId: string, sessionId: string\): Promise<CapabilityHistoryDTO>/)
  assert.match(contract, /export interface CapabilityHistoryDTO \{/)
  assert.match(contract, /export interface CapabilityHistoryEntryDTO \{/)
  assert.match(contract, /export interface CapabilityVersionRowDTO \{/)
  assert.match(preload, /capabilityHistory: \(workspaceId, sessionId\) => ipcRenderer\.invoke\(IpcChannel\.CapabilityHistory, \{ workspaceId, sessionId \}\)/)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.CapabilityHistory, \(_event, payload: unknown\) => callHost\(IpcChannel\.CapabilityHistory, payload\)\)/)
  assert.match(service, /case IpcChannel\.CapabilityHistory: \{/)
  assert.match(service, /entries: capabilityHistoryOf\(chain\.events, \(id\) => loadCapability\(root, id\)\)/)
  // FR-1 漏登记的 rollback 请求形一并补齐（类型面 only）
  assert.match(contract, /\[IpcChannel\.CapabilityRollback\]: \{ workspaceId: string; sessionId: string; id: string; toSeq\?: number \}/)
})

test('FR1b-15 渲染接线：版本面 / 回滚按钮 / 已删除恢复区 + 二次确认 + toSeq 锚定 + 禁用原因显性化', () => {
  const view = src('src/renderer/views/CapabilityView.tsx')
  assert.match(view, /data-testid="cap-history"/)
  assert.match(view, /data-testid="cap-rollback"/)
  assert.match(view, /data-testid="cap-deleted"/)
  assert.match(view, /data-testid=\{`cap-restore-\$\{e\.id\}`\}/)
  assert.match(view, /data-testid=\{`cap-version-\$\{r\.seq\}`\}/)
  assert.match(view, /data-testid="cap-rollback-blocked"/)
  assert.match(view, /data-testid="cap-history-error"/)
  // 只读投影：数据源 = capabilityHistory（不是把链事件搬进渲染层自行重放）
  assert.match(view, /\.capabilityHistory\(selected\.id, openId\)/)
  // 回滚显式二次确认 + toSeq 锚定栈顶（防竞态）
  assert.match(view, /window\.confirm\(/)
  assert.match(view, /if \(\n      !window\.confirm\(/, '确认守卫不得被短路（false && / true || 形态）')
  assert.match(view, /window\.car\.capabilityRollback\(selected\.id, openId, id, topSeq\)/)
  assert.match(view, /if \(hist && hist\.topSeq !== null\) void doRollback\(detail\.id, hist\.topSeq/)
  assert.match(view, /if \(e\.topSeq !== null\) void doRollback\(e\.id, e\.topSeq/)
  // 禁用判据与宿主同源（writable + canRollback），原因直接显示 blockedReason
  assert.match(view, /const canRoll = !!openId && !!history && history\.writable && !!hist && hist\.canRollback && !rolling/)
  assert.match(view, /disabled=\{!canRoll\}/)
  assert.match(view, /disabled=\{!history\?\.writable \|\| !e\.canRollback \|\| rolling\}/)
  assert.match(view, /\(hist\.blockedReason \?\? '不可回滚'\)/)
  assert.match(view, /不可回滚：\{hist\.blockedReason\}/)
  // 删除态条目过滤口径：链上栈顶为删除态且盘面也不存在
  assert.match(view, /filter\(\(e\) => !e\.topPresent && !e\.diskPresent\)/)
  // 读取失败 fail-visible（不显示空栈冒充「无历史」）
  assert.match(view, /setHistError\(err instanceof Error \? err\.message : String\(err\)\)/)
  assert.match(view, /版本历史读取失败：\{histError\}/)
})

test('FR1b-16 零漂移守卫：capability:list 旧形态不变 / history 分支只读 / 既有 CRUD 入口与文案不动', () => {
  const service = src('src/host-core/service.ts')
  const view = src('src/renderer/views/CapabilityView.tsx')
  const hist = service.slice(service.indexOf('case IpcChannel.CapabilityHistory: {'), service.indexOf('case IpcChannel.CapabilityRefAdd: {'))
  assert.ok(hist.length > 0, 'history 分支定位失败——门禁失效')
  assert.doesNotMatch(hist, /appendNarrative|log\.append|writeCapability|editCapability|deleteCapability|restoreCapability/, '读模型分支不得写盘或落链')
  assert.match(hist, /chainEventsOf\(wid, requireString\(p\.sessionId, 'sessionId'\)\)/)
  // 既有 CRUD 入口与落链文案一字不动
  assert.match(view, /onClick=\{startCreate\}/)
  assert.match(view, /onClick=\{\(\) => startEdit\(detail\)\}/)
  assert.match(view, /onClick=\{\(\) => void remove\(detail\.id\)\}/)
  assert.match(view, /条目已更新（capability\/edit 落链）/)
  assert.match(view, /条目已删除（capability\/delete 落链）/)
  assert.match(view, /保存（落链）/)
  // 列表仍读盘面（不把链上删除态混进主列表）
  assert.match(view, /const filtered = \(entries \?\? \[\]\)\.filter/)
  const listCase = service.slice(service.indexOf('case IpcChannel.CapabilityList:'), service.indexOf('case IpcChannel.CapabilityWrite:'))
  assert.match(listCase, /return listCapabilities\(registry\.pathOf\(requireString\(p\.workspaceId, 'workspaceId'\)\)\)/)
})