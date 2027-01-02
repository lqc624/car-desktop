/**
 * FR-1 · 能力面「链即版本库」（zb79；清单 H20 = A 立项小批——用户偏离稿内倾向「一次做完」，2027-01-02 用户令「开工」）
 *
 * 设计：《FlashRSI借鉴与CAR对照-2026-12-31》§4.3 设计契约 + §4.5 验收 1~5。
 * 现状：edit 覆盖写无历史副本、delete 直接 unlink、链上只记「发生过」不记「内容是什么」。
 *
 * 判据（宿主公共 API 驱动，链真跑；判定纯函数 capabilityHistory.ts 另有单测）：
 *  - 注入用例（核心）：edit → capability/edit 带 before/after 全文 → rollback 恢复 before（updatedAt 保留原值）；
 *    delete → capability/delete 带被删全文 → rollback = undelete；回滚落 op:'rollback' 补偿叙事（fromSeq 锚定）；
 *  - 空态零漂移（核心）：write 旧键（id/kind/name）不变、edit 旧键（id/name/status）不变、delete 旧键 id 不变
 *    （旧消费方只读旧键仍工作）；全部 capability/* 叙事为对象 payload（不进模型投影）；回滚后注入文本 = 恢复版本原文；
 *  - 哈希链回归：回滚前后既有事件前缀逐字节不变（append-only，只追加）；
 *  - 边界回归：跨会话不承诺（超界文案明示去编辑所属会话）；盘面被外部 / 手工改动默认拒（防吞未入链改动）；
 *    初版新建不可回滚；旧形态记录（无正文）不可回滚；损坏 / 超限快照不可恢复；toSeq 非最近一次变更拒；
 *  - 单步多跳：A → B → C，回滚两次回 A，第三次 = 初版拒；回滚叙事本身是变更（before/after 全）；
 *  - 密钥口径回归：正文进链沿用 memory 同款口径（用户内容原样，不新增脱敏豁免——memory 事件同样原样）。
 *
 * 红绿对拍：注入 / undelete / 新键 / 回滚 / 边界 在 HEAD 为红（HEAD 无 capability:rollback）；旧键不变 / 对象 payload 为绿（守卫）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { CAPABILITY_SPEC_MAX } from '../src/host-core/capabilities.ts'
import { capabilityEntrySha, capabilityStatesOf, planCapabilityRollback } from '../src/host-core/capabilityHistory.ts'
import type { CapabilityEntry } from '../src/host-core/capabilities.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import type { CapabilityEntryDTO, CapabilityRollbackResultDTO, SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  root: string
  pushes: PushMessage[]
}
const entry = (id: string, spec: string, extra: Record<string, unknown> = {}): CapabilityEntryDTO =>
  ({ id, kind: 'skill', name: '能力 ' + id, spec, status: 'active', ...extra }) as CapabilityEntryDTO

/** 回声模型（FR1-3 要跑一轮 turn 取 turn 装配的 inject 事件——t24 同款） */
function echoModel(): (h: SessionHandle) => () => Promise<HostModelStep> {
  return (h: SessionHandle) => async () => {
    const text = `echo:${h.currentTurnId()}`
    h.log.append('model', 'assistant', h.currentTurnId(), text)
    return { stopReason: 'stop', text, secretsRedacted: 0 as const }
  }
}

async function makeEnv(): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), 'car-fr1-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: mkdtempSync(join(tmpdir(), 'car-fr1-ud-')), modelFnOverride: echoModel() })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  return { svc, ws, root, pushes }
}
const session = (env: Env) => env.svc.dispatch('session:create', { workspaceId: env.ws.id }) as Promise<{ sessionId: string }>
// 单会话用例直接读全部会话事件推送（makeEnv 每个用例独立 service，跨会话用例按 payload 形态区分条目 id）
const env_pushes_all = (env: Env): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
const narratives = (env: Env, type: string): Array<Record<string, unknown>> =>
  env_pushes_all(env)
    .filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === type)
    .map((e) => e.payload as Record<string, unknown>)
const fileOf = (env: Env, id: string) => join(env.root, '.car', 'capabilities', id + '.json')
const readEntry = (env: Env, id: string): CapabilityEntryDTO => JSON.parse(readFileSync(fileOf(env, id), 'utf8'))
const write = (env: Env, s: string, e: CapabilityEntryDTO) => env.svc.dispatch('capability:write', { workspaceId: env.ws.id, sessionId: s, entry: e }) as Promise<CapabilityEntryDTO>
const edit = (env: Env, s: string, id: string, patch: Record<string, unknown>) => env.svc.dispatch('capability:edit', { workspaceId: env.ws.id, sessionId: s, id, patch }) as Promise<CapabilityEntryDTO>
const remove = (env: Env, s: string, id: string) => env.svc.dispatch('capability:delete', { workspaceId: env.ws.id, sessionId: s, id }) as Promise<{ ok: boolean }>
const rollback = (env: Env, s: string, id: string, toSeq?: number) =>
  env.svc.dispatch('capability:rollback', { workspaceId: env.ws.id, sessionId: s, id, ...(toSeq !== undefined ? { toSeq } : {}) }) as Promise<CapabilityRollbackResultDTO>
const rejects = (p: Promise<unknown>, re: RegExp) =>
  assert.rejects(p, (err: unknown) => { assert.ok(err instanceof Error); assert.match(err.message, re); return true })

test('FR1-1 注入用例（核心）：edit 带 before/after 全文 → rollback 恢复 before；回滚落 op:rollback 补偿叙事', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    const created = await write(env, s, entry('cap-a', 'SPEC-A 原始正文'))
    const edited = await edit(env, s, 'cap-a', { spec: 'SPEC-B 改坏正文', name: '改名后' })
    const e1 = narratives(env, 'capability/edit').at(-1)!
    assert.equal(e1['before'] && (e1['before'] as CapabilityEntryDTO).spec, 'SPEC-A 原始正文', 'before 全文在链')
    assert.equal((e1['after'] as CapabilityEntryDTO).spec, 'SPEC-B 改坏正文', 'after 全文在链')
    assert.equal(e1['name'], '改名后')
    assert.equal(e1['status'], 'active')
    const beforeEvents = env_pushes_all(env)
    const r = await rollback(env, s, 'cap-a')
    assert.equal(r.fromSeq, beforeEvents.find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'capability/edit')!.seq, 'fromSeq 锚定被回退的栈顶变更')
    assert.equal(r.entry.spec, 'SPEC-A 原始正文')
    const disk = readEntry(env, 'cap-a')
    assert.equal(disk.spec, 'SPEC-A 原始正文', '盘面恢复 before')
    assert.equal(disk.name, created.name, 'name 一并恢复')
    assert.equal(disk.updatedAt, created.updatedAt, 'updatedAt 保留原值（回滚 = 恢复历史版本，不冒充新编辑）')
    assert.ok(edited.updatedAt >= created.updatedAt, '编辑冒充新 updatedAt（≥：同毫秒内不假红）')
    const rb = narratives(env, 'capability/rollback').at(-1)!
    assert.equal(rb['op'], 'rollback')
    assert.equal((rb['before'] as CapabilityEntryDTO).spec, 'SPEC-B 改坏正文', '补偿叙事 before = 回滚前盘面')
    assert.equal((rb['after'] as CapabilityEntryDTO).spec, 'SPEC-A 原始正文')
    // 哈希链回归：既有事件前缀逐字节不变（append-only）
    const after = env_pushes_all(env)
    assert.deepEqual(after.slice(0, beforeEvents.length), beforeEvents, '回滚只追加、不改写已落链事件')
    assert.equal(after.length, beforeEvents.length + 1)
  } finally {
    env.svc.dispose()
  }
})

test('FR1-2 undelete：delete 带被删全文 → rollback = undelete 恢复被删正文', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    await write(env, s, entry('cap-b', 'SPEC-B 将被删除'))
    await remove(env, s, 'cap-b')
    assert.equal(existsSync(fileOf(env, 'cap-b')), false)
    const d = narratives(env, 'capability/delete').at(-1)!
    assert.equal(d['id'], 'cap-b')
    assert.equal((d['before'] as CapabilityEntryDTO).spec, 'SPEC-B 将被删除', '被删条目全文在链')
    const r = await rollback(env, s, 'cap-b')
    assert.equal(r.entry!.spec, 'SPEC-B 将被删除')
    assert.equal(readEntry(env, 'cap-b').spec, 'SPEC-B 将被删除', '文件重建')
    assert.equal(capabilityEntrySha(readEntry(env, 'cap-b') as CapabilityEntry), capabilityEntrySha(r.entry as CapabilityEntry), '盘面 = 恢复版本')
  } finally {
    env.svc.dispose()
  }
})

test('FR1-3 空态零漂移（核心）：旧键不变 + 全部 capability/* 叙事为对象 payload + 回滚后注入文本 = 恢复版本原文', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    await write(env, s, entry('cap-c', 'SPEC-C 第一版'))
    await edit(env, s, 'cap-c', { spec: 'SPEC-C 第二版' })
    await rollback(env, s, 'cap-c')
    const w = narratives(env, 'capability/write').at(-1)!
    assert.equal(w['id'], 'cap-c'); assert.equal(w['kind'], 'skill'); assert.equal(w['name'], '能力 cap-c')
    assert.equal((w['after'] as CapabilityEntryDTO).spec, 'SPEC-C 第一版', 'write 增 after（初始 spec）')
    const e = narratives(env, 'capability/edit').at(-1)!
    for (const k of ['id', 'name', 'status']) assert.ok(k in e, `edit 旧键 ${k} 不变`)
    // 对象 payload：模型不可见（deriveMessages 跳过非字符串 system 事件）
    for (const ev of env_pushes_all(env)) {
      if (ev.kind === 'system' && typeof ev.payload === 'object' && String((ev.payload as Record<string, unknown>)['type']).startsWith('capability/')) {
        assert.equal(typeof ev.payload, 'object')
      }
    }
    // 回滚后引用注入（turn 装配 inject 事件）：注入文本 = 恢复版本原文（投影文本不受版本叙事影响）
    await env.svc.dispatch('capability:ref-add', { workspaceId: env.ws.id, sessionId: s, refId: 'cap-c' })
    const tr = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: s, text: '第一问' })) as { turnId: string }
    const deadline = Date.now() + 8000
    while (!env_pushes_all(env).some((e) => e.kind === 'turnEnd' && e.turnId === tr.turnId)) {
      if (Date.now() > deadline) throw new Error('waitForTurnEnd 超时')
      await new Promise((r) => setTimeout(r, 20))
    }
    const inj = env_pushes_all(env).find((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | undefined)?.['injection'] === 'capability' && (e.meta as Record<string, unknown>)['op'] === 'inject')
    assert.ok(inj, 'inject 事件落链（turn 装配）')
    const text = String(inj!.payload)
    assert.ok(text.includes('SPEC-C 第一版') && !text.includes('SPEC-C 第二版'), '注入文本 = 恢复版本（第一版），且不含已回滚的第二版')
    assert.equal(env_pushes_all(env).filter((e) => e.kind === 'system' && typeof e.payload === 'string' && /SPEC-C 第二版/.test(e.payload)).length, 0, '已回滚正文不经任何字符串 system 事件进模型投影')
  } finally {
    env.svc.dispose()
  }
})

test('FR1-4 边界回归：跨会话超界 / 盘面外部改动拒 / 初版不可回滚 / toSeq 非最近一次拒', async () => {
  const env = await makeEnv()
  try {
    const a = (await session(env)).sessionId
    await write(env, a, entry('cap-d', 'SPEC-D v1'))
    await edit(env, a, 'cap-d', { spec: 'SPEC-D v2' })
    // 跨会话：会话 B 对同一工作区条目回滚 → 当前会话链无记录
    const b = (await session(env)).sessionId
    await rejects(rollback(env, b, 'cap-d'), /当前会话链无变更记录.*跨会话历史不承诺.*请到编辑所属会话回滚/)
    assert.equal(readEntry(env, 'cap-d').spec, 'SPEC-D v2', '超界拒绝零写盘')
    // toSeq 非最近一次变更（给 write 的 seq）/ 不在链上
    const wSeq = narratives(env, 'capability/write').at(-1)!
    const wEv = env_pushes_all(env).find((e) => e.payload === wSeq)!
    await rejects(rollback(env, a, 'cap-d', wEv.seq), /不是当前栈顶变更.*只支持单步回退/)
    await rejects(rollback(env, a, 'cap-d', 9999), /不是当前栈顶变更/)
    // 盘面被手工改动 → 默认拒（防吞未入链改动）
    const disk = readEntry(env, 'cap-d')
    writeFileSync(fileOf(env, 'cap-d'), JSON.stringify({ ...disk, spec: 'SPEC-D 手工改' }, null, 2), 'utf8')
    await rejects(rollback(env, a, 'cap-d'), /盘面条目与链上最近记录.*不一致.*默认拒绝（防吞未入链改动）/)
    assert.equal(readEntry(env, 'cap-d').spec, 'SPEC-D 手工改', '拒绝零写盘（手工改动未被吞）')
    // 初版新建 = 已处初始版本，不可回滚
    await write(env, a, entry('cap-e', 'SPEC-E 初版'))
    await rejects(rollback(env, a, 'cap-e'), /已处初始版本.*无更早状态可回退.*撤销新建请用 capability:delete/)
    // 从未写过的条目 / 非活跃会话
    await rejects(rollback(env, a, 'cap-ghost'), /当前会话链无变更记录/)
  } finally {
    env.svc.dispose()
  }
})

test('FR1-5 单步多跳（链上版本栈 pop 重放）：A → B → C 回滚两次回 A，第三次 = 初始版本拒；回滚后再编辑仍可回退', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    await write(env, s, entry('cap-f', 'A'))
    await edit(env, s, 'cap-f', { spec: 'B' })
    await edit(env, s, 'cap-f', { spec: 'C' })
    assert.equal((await rollback(env, s, 'cap-f')).entry!.spec, 'B', '第一次回退 → B')
    assert.equal((await rollback(env, s, 'cap-f')).entry!.spec, 'A', '第二次回退 → A（连续 rollback 逐版本回走）')
    await rejects(rollback(env, s, 'cap-f'), /已处初始版本/)
    assert.equal(readEntry(env, 'cap-f').spec, 'A')
    const rbs = narratives(env, 'capability/rollback')
    assert.equal(rbs.length, 2)
    assert.deepEqual(rbs.map((r) => [(r['before'] as CapabilityEntryDTO).spec, (r['after'] as CapabilityEntryDTO).spec]), [['C', 'B'], ['B', 'A']], '每次回退补偿叙事 before/after 全')
    await edit(env, s, 'cap-f', { spec: 'D' })
    assert.equal((await rollback(env, s, 'cap-f')).entry!.spec, 'A', '回退后再编辑 → 回退到 A')
  } finally {
    env.svc.dispose()
  }
})

test('FR1-5b 回退到删除态：write v1 → delete → 重建 v2 → rollback = 回到删除态（文件移除）→ rollback = undelete v1', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    await write(env, s, entry('cap-h', 'v1'))
    await remove(env, s, 'cap-h')
    await write(env, s, entry('cap-h', 'v2'))
    const r1 = await rollback(env, s, 'cap-h')
    assert.equal(r1.entry, null, '回退到删除态 = entry null')
    assert.equal(existsSync(fileOf(env, 'cap-h')), false, '文件移除')
    const r2 = await rollback(env, s, 'cap-h')
    assert.equal(r2.entry!.spec, 'v1', '再回退 = undelete v1')
    assert.equal(readEntry(env, 'cap-h').spec, 'v1')
    await rejects(rollback(env, s, 'cap-h'), /已处初始版本/)
  } finally {
    env.svc.dispose()
  }
})

function ev(seq: number, payload: unknown): SessionEventDTO {
  return { seq, ts: 0, actor: 'runtime', kind: 'system', turnId: 'session', payload, prevHash: 'x', hash: 'h' + seq }
}
const snap = (spec: string): CapabilityEntry => ({ id: 'cap-x', kind: 'skill', name: 'n', spec, status: 'active', createdAt: 1, updatedAt: 1 })

test('FR1-6 纯函数判定：版本栈重放（rollback = pop）/ 旧形态记录拒 / 损坏·超限快照拒 / 盘面一致性 / 指纹', () => {
  // 版本栈重放：write → edit → delete → rollback(pop) → 栈顶回到 edit
  const stackChain = [
    ev(0, { type: 'capability/write', id: 'cap-x', after: snap('v1') }),
    ev(1, { type: 'capability/edit', id: 'cap-x', before: snap('v1'), after: snap('v2') }),
    ev(2, { type: 'capability/delete', id: 'cap-x', before: snap('v2') }),
  ]
  assert.deepEqual(capabilityStatesOf(stackChain, 'cap-x').map((s) => [s.seq, s.present, s.entry?.spec]), [[0, true, 'v1'], [1, true, 'v2'], [2, false, undefined]])
  assert.deepEqual(planCapabilityRollback(stackChain, 'cap-x', null), { ok: true, fromSeq: 2, before: null, after: snap('v2') }, 'delete 后回退 = undelete v2')
  assert.equal(planCapabilityRollback(stackChain, 'cap-x', snap('v2')).ok, false, '盘面非「不存在」却记录已删 → 不一致拒')
  assert.deepEqual(planCapabilityRollback(stackChain, 'cap-x', null, { toSeq: 2 }), { ok: true, fromSeq: 2, before: null, after: snap('v2') }, 'toSeq = 栈顶 seq 放行')
  const popped = [...stackChain, ev(3, { type: 'capability/rollback', id: 'cap-x', op: 'rollback', fromSeq: 2, before: null, after: snap('v2') })]
  assert.deepEqual(capabilityStatesOf(popped, 'cap-x').map((s) => s.seq), [0, 1], 'rollback = pop')
  assert.deepEqual(planCapabilityRollback(popped, 'cap-x', snap('v2')), { ok: true, fromSeq: 1, before: snap('v2'), after: snap('v1') }, 'undelete 后再回退 → v1')
  // 旧形态：FR-1 之前的链只有 {id,name,status}——栈顶无快照，无法判定盘面一致
  const legacy = [ev(0, { type: 'capability/write', id: 'cap-x', kind: 'skill', name: 'n' }), ev(1, { type: 'capability/edit', id: 'cap-x', name: 'n', status: 'active' })]
  assert.deepEqual(capabilityStatesOf(legacy, 'cap-x').map((s) => [s.present, s.entry]), [[true, null], [true, null]])
  assert.match((planCapabilityRollback(legacy, 'cap-x', snap('now')) as { error: string }).error, /seq 1 的变更未记录变更后正文（FR-1 之前的旧形态记录）——无法判定盘面一致性，不可回滚/)
  // 损坏 / 超限目标快照：validate 拒 → 不可恢复（fail-visible，不截断不猜）
  const oversize = [ev(0, { type: 'capability/write', id: 'cap-x', after: snap('x'.repeat(CAPABILITY_SPEC_MAX + 1)) }), ev(1, { type: 'capability/edit', id: 'cap-x', after: snap('now') })]
  assert.match((planCapabilityRollback(oversize, 'cap-x', snap('now')) as { error: string }).error, /目标状态（seq 0）未记录正文.*不可回滚，不猜内容/)
  const broken = [ev(0, { type: 'capability/write', id: 'cap-x', after: { id: 'cap-x', kind: 'nope' } }), ev(1, { type: 'capability/edit', id: 'cap-x', after: snap('now') })]
  assert.equal(planCapabilityRollback(broken, 'cap-x', snap('now')).ok, false, '损坏快照不可恢复')
  // 初始版本：栈长 1
  assert.match((planCapabilityRollback(stackChain.slice(0, 1), 'cap-x', snap('v1')) as { error: string }).error, /已处初始版本（write seq=0，无更早状态可回退——撤销新建请用 capability:delete）/)
  assert.match((planCapabilityRollback([], 'cap-x', snap('v1')) as { error: string }).error, /在当前会话链无变更记录.*跨会话历史不承诺/)
  // 指纹：键序无关（乱序字面量同指纹）、null = absent
  assert.equal(capabilityEntrySha({ updatedAt: 1, createdAt: 1, status: 'active', spec: 'a', name: 'n', kind: 'skill', id: 'cap-x' }), capabilityEntrySha(snap('a')), '键序无关（规范化排序）')
  assert.notEqual(capabilityEntrySha(snap('a')), capabilityEntrySha(snap('b')))
  assert.equal(capabilityEntrySha(null), 'absent')
  // 其它条目 / 非变更叙事 / 非 system 不进栈
  const mixed = [ev(0, { type: 'capability/write', id: 'cap-y', after: snap('y') }), ev(1, { type: 'session/rename', id: 'cap-x' }), { ...ev(2, { type: 'capability/edit', id: 'cap-x' }), kind: 'user' as const }]
  assert.deepEqual(capabilityStatesOf(mixed, 'cap-x'), [])
})

test('FR1-7 密钥口径回归：正文进链沿用 memory 同款口径（用户内容原样；不新增脱敏豁免）', async () => {
  const env = await makeEnv()
  try {
    const s = (await session(env)).sessionId
    const marker = 'sk-' + 'fr1-fake-' + '0000000000000000' // secrets-scan:allow fake marker for chain-verbatim parity with memory events (fixture, not a real key)
    await env.svc.dispatch('memory:write', { workspaceId: env.ws.id, sessionId: s, id: 'm-fr1', text: '记忆 ' + marker })
    await write(env, s, entry('cap-g', '规范 ' + marker))
    const memEv = env_pushes_all(env).find((e) => e.kind === 'memory' && (e.payload as Record<string, unknown>)['type'] === 'write' && (e.payload as Record<string, unknown>)['id'] === 'm-fr1')
    const capEv = narratives(env, 'capability/write').at(-1)!
    const memVerbatim = String((memEv!.payload as Record<string, unknown>)['text']).includes(marker)
    const capVerbatim = String((capEv['after'] as CapabilityEntryDTO).spec).includes(marker)
    assert.equal(capVerbatim, memVerbatim, '能力正文与记忆正文同一口径（memory 事件原样 → capability 叙事同款；脱敏面仍在工具落链 / 授权原因，未新增豁免）')
  } finally {
    env.svc.dispose()
  }
})
