/**
 * 0.30.0 批 E（ZS-16）pre-change 红测：文件变更审查——变更摘要派生（E1）/ 行级 diff 纯函数（E2）/
 * `file:diff` + `file:restore`（E3：当前 hash == 链上 after 才安全；不一致默认拒 + 逐项强制；先保后变；
 * file/restore 叙事落链；边界 fail-visible）/ 接线静态门。
 *
 * 宿主级纪律同 backup-policy：全注入临时目录；内核真跑 + 脚本模型（逐回合一次工具调用，授权门逐次应答）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readFileSync as readSource } from 'node:fs'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { applyRestore, type ChainFileChange, type RestoreDeps } from '../src/host-core/fileRestore.ts'
import type { HostModelStep, SessionHandle } from '../src/host-core/session-handle.ts'
import {
  IpcPushTopic,
  type FileDiffResultDTO,
  type FileRestoreResultDTO,
  type SessionEventDTO,
  type SessionEventPush,
  type WorkspaceInfo,
} from '../src/shared/ipc-contract.ts'
import { changeStatsOf, changeStatsText, fileChangesOf } from '../src/renderer/file-changes.ts'
import { DIFF_MAX_BYTES, DIFF_MAX_LINES, lineDiff } from '../src/renderer/line-diff.ts'
import { groupToolRuns } from '../src/renderer/chat-flow.ts'

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex')

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb48-${label}-`))
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
}

/** 逐回合一次工具调用的脚本模型（calls[i] = 第 i 回合的工具调用；之后即停） */
async function makeEnv(calls: Array<{ tool: string; args: Record<string, unknown> }>): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  let lastTurn = ''
  let turnIndex = 0
  const script = (h: SessionHandle) => async (): Promise<HostModelStep> => {
    const t = h.currentTurnId()
    if (t !== lastTurn) {
      lastTurn = t
      const call = calls[turnIndex++]
      if (call) return { stopReason: 'toolUse', toolCalls: [{ id: 'c-' + t, tool: call.tool, args: call.args }] }
    }
    h.log.append('model', 'assistant', h.currentTurnId(), 'done')
    return { stopReason: 'stop', text: 'done' }
  }
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: script })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes }
}

const eventsOf = (env: Env): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === IpcPushTopic.SessionEvent).map((m) => (m.payload as SessionEventPush).event)
const pendingsOf = (env: Env): Array<Record<string, unknown>> =>
  env.pushes.filter((m) => m.topic === IpcPushTopic.AuthzPending).map((m) => m.payload as Record<string, unknown>)

async function waitFor<T>(get: () => T | undefined | null, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = get()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

const lastAuthzEventCount = (env: Env): number => eventsOf(env).filter((e) => e.kind === 'turnEnd' && e.turnId.startsWith('authz:')).length

/** 发一回合：授权门逐次应答（可能不止一次），直到回合收口；返回 turnId */
async function runTurn(env: Env, text: string): Promise<string> {
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }
  const seen = new Set<string>()
  for (;;) {
    const ended = eventsOf(env).find((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId)
    if (ended) return sent.turnId
    const pending = pendingsOf(env).find((p) => !seen.has(String(p['requestId'])))
    if (pending) {
      seen.add(String(pending['requestId']))
      await env.svc.dispatch('authz:respond', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, requestId: pending['requestId'], decision: 'once' })
      continue
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** 该回合 fs_* 的**成功结果**事件 seq（授权门事件 toolResult{error:'authorization-denied', granted} 不是变更锚） */
const toolResultSeq = (env: Env, turnId: string): number => {
  const e = eventsOf(env).find((x) => x.kind === 'toolResult' && x.turnId === turnId && (x.payload as { error?: unknown }).error == null)
  assert.ok(e, `回合 ${turnId} 应有成功 toolResult`)
  return e.seq
}
const narratives = (env: Env, type: string): Array<Record<string, unknown>> =>
  eventsOf(env)
    .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.['type'] === type)
    .map((e) => {
      const { type: _t, ...rest } = e.payload as Record<string, unknown>
      return rest
    })

async function dispatchErr(env: Env, channel: string, payload: unknown): Promise<string> {
  try {
    await env.svc.dispatch(channel, payload)
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
  return ''
}

// ──────────────── E3 宿主级：file:diff / file:restore ────────────────

test('zb48-1 E3 安全还原: diff（before=写前备份 · after=链上 content）→ 当前 hash == after 即 safe → 还原 + 先保后变 + file/diff · file/restore 叙事；新建无原件不可还原', async () => {
  const env = await makeEnv([
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v0' } },
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v1 line\nsecond\n' } },
  ])
  const t0 = await runTurn(env, '新建')
  const t1 = await runTurn(env, '覆盖')
  const seq0 = toolResultSeq(env, t0)
  const seq1 = toolResultSeq(env, t1)
  const diff = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq1 })) as FileDiffResultDTO
  assert.equal(diff.kind, 'modify')
  assert.equal(diff.path, 'doc.txt')
  assert.equal(diff.turnId, t1)
  assert.equal(diff.seq, seq1)
  assert.equal(diff.before, 'v0', 'before = 写前备份件内容')
  assert.equal(diff.after, 'v1 line\nsecond\n', 'after = 链上 args.content')
  assert.equal(diff.beforeState, 'available')
  assert.equal(diff.beforeBytes, 2)
  assert.equal(diff.afterBytes, Buffer.byteLength('v1 line\nsecond\n', 'utf8'))
  assert.equal(diff.afterSha256, sha256('v1 line\nsecond\n'))
  assert.equal(diff.restore.state, 'safe', '当前文件 == 链上 after → 安全')
  assert.equal(diff.restore.currentExists, true)
  assert.equal(diff.restore.currentSha256, sha256('v1 line\nsecond\n'))
  assert.equal(diff.logged, true, 'alive 会话：file/diff 叙事落链')
  const diffNarr = narratives(env, 'file/diff')
  assert.equal(diffNarr.length, 1)
  assert.equal(diffNarr[0]!['path'], 'doc.txt')
  assert.equal(diffNarr[0]!['seq'], seq1)
  assert.equal('content' in diffNarr[0]!, false, '叙事不携带内容本体')
  assert.equal('before' in diffNarr[0]!, false, '叙事不携带写前原件')

  const restored = (await env.svc.dispatch('file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq1 })) as FileRestoreResultDTO
  assert.equal(restored.ok, true)
  assert.equal(restored.path, 'doc.txt')
  assert.equal(restored.fromSeq, seq1)
  assert.equal(restored.forced, false)
  assert.equal(restored.restoredSha256, sha256('v0'))
  assert.equal(restored.logged, true)
  assert.ok(restored.backup, '还原前对当前内容先保后变（备份记录随回包）')
  assert.ok(restored.backup!.path.startsWith(join(env.userData, 'backups')), '当前内容的备份落在 userData/backups')
  assert.equal(readFileSync(restored.backup!.path, 'utf8'), 'v1 line\nsecond\n', '备份件 = 还原前的当前内容')
  assert.equal(restored.backup!.bytes, Buffer.byteLength('v1 line\nsecond\n', 'utf8'))
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'v0', '文件回到该次写入之前的内容')
  const restoreNarr = narratives(env, 'file/restore')
  assert.equal(restoreNarr.length, 1)
  assert.deepEqual(restoreNarr[0], { path: 'doc.txt', fromSeq: seq1, bytes: 2 }, 'file/restore {path, fromSeq, bytes}（非强制不带 forced 键）')

  // 还原后再看同一次变更：当前 == before ≠ after → 不安全（再次还原须强制）
  const diff2 = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq1 })) as FileDiffResultDTO
  assert.equal(diff2.restore.state, 'unsafe')
  assert.ok(typeof diff2.restore.reason === 'string' && diff2.restore.reason.includes('不一致'), '不安全原因明示（当前 ≠ 链上 after）')
  assert.match(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq1 }), /文件已被外部\/后续修改——默认不覆盖/)
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'v0', '默认拒 = 文件不动')

  // 新建写：无写前备份 → 不可还原
  const diff0 = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq0 })) as FileDiffResultDTO
  assert.equal(diff0.kind, 'create')
  assert.equal(diff0.before, null)
  assert.equal(diff0.beforeState, 'none')
  assert.equal(diff0.restore.state, 'unavailable')
  assert.match(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq0 }), /原件不可得，不可还原（该写入为新建，无写前备份）/)
  assert.equal(narratives(env, 'file/restore').length, 1, '被拒的还原不落 file/restore 叙事')
})

test('zb48-2 E3 外部修改: 默认拒（文件不动）→ forced 逐项强制还原 → 先保后变备份当前内容 → 叙事带 forced', async () => {
  const env = await makeEnv([
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v0' } },
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v1' } },
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v2' } },
  ])
  await runTurn(env, '新建')
  const t1 = await runTurn(env, '覆盖 v1')
  const t2 = await runTurn(env, '覆盖 v2')
  const seq1 = toolResultSeq(env, t1)
  const seq2 = toolResultSeq(env, t2)
  // 外部进程改了文件（bash / 编辑器——链上无对应写入）
  writeFileSync(join(env.root, 'doc.txt'), 'external edit', 'utf8')
  const diff = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq2 })) as FileDiffResultDTO
  assert.equal(diff.restore.state, 'unsafe')
  assert.equal(diff.restore.currentSha256, sha256('external edit'))
  assert.equal(diff.restore.reason, '文件在此变更之后被修改过（当前 sha256 与链上 after 不一致）——默认不覆盖，须逐项强制确认')
  assert.equal(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq2 }), 'CAR-E-DESKTOP: 文件已被外部/后续修改——默认不覆盖（当前 sha256 与链上 after 不一致；须逐项强制确认后可还原）')
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'external edit', '默认拒 = 文件不动')
  assert.equal(narratives(env, 'file/restore').length, 0)
  // 强制串非 true（如 'yes' / 1）= 仍按非强制处理（fail-visible）
  assert.equal(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq2, forced: 'yes' as unknown as boolean }), 'CAR-E-DESKTOP: file:restore forced 须为 boolean')
  const forced = (await env.svc.dispatch('file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq2, forced: true })) as FileRestoreResultDTO
  assert.equal(forced.forced, true)
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'v1', '强制还原 = 回到 seq2 写入之前（v1）')
  assert.equal(readFileSync(forced.backup!.path, 'utf8'), 'external edit', '先保后变：被覆盖的当前内容先备份')
  const restoreNarr = narratives(env, 'file/restore')
  assert.equal(restoreNarr.length, 1)
  assert.equal(restoreNarr[0]!['forced'], true)
  assert.equal(restoreNarr[0]!['fromSeq'], seq2)
  // 早一次的写入（seq1）：当前 v1 == after(v1) → 仍可安全还原到 v0
  const diff1 = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq1 })) as FileDiffResultDTO
  assert.equal(diff1.restore.state, 'safe')
})

test('zb48-3 E3 边界: 删除还原（文件重建 · 无当前内容不备份）· 备份被淘汰 → 原件不可得 · 自动备份关闭 → 还原须先保后变 · 只读回放拒 · turn 进行中拒 · 链上无此变更', async () => {
  const env = await makeEnv([
    { tool: 'fs_write', args: { path: 'gone.txt', content: 'precious' } },
    { tool: 'fs_delete', args: { path: 'gone.txt' } },
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v0' } },
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v1' } },
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v2' } },
    { tool: 'fs_write', args: { path: 'doc.txt', content: 'v3（等待授权）' } },
  ])
  const t0 = await runTurn(env, '新建 gone')
  const t1 = await runTurn(env, '删除 gone')
  const t2 = await runTurn(env, '新建 doc')
  const t3 = await runTurn(env, '覆盖 doc v1')
  const t4 = await runTurn(env, '覆盖 doc v2')
  assert.equal(existsSync(join(env.root, 'gone.txt')), false)

  // 删除还原：before = 删除前备份件，after = null；文件当前不存在 → safe；还原 = 重建（无当前内容 → 不备份）
  const seqDel = toolResultSeq(env, t1)
  const diffDel = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seqDel })) as FileDiffResultDTO
  assert.equal(diffDel.kind, 'delete')
  assert.equal(diffDel.before, 'precious')
  assert.equal(diffDel.after, null)
  assert.equal(diffDel.afterBytes, null)
  assert.equal(diffDel.restore.state, 'safe', JSON.stringify(diffDel))
  assert.equal(diffDel.restore.currentExists, false)
  assert.equal(diffDel.restore.currentSha256, null)
  const restored = (await env.svc.dispatch('file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seqDel })) as FileRestoreResultDTO
  assert.equal(restored.backup, null, '目标不存在 = 无当前内容可备份')
  assert.equal(readFileSync(join(env.root, 'gone.txt'), 'utf8'), 'precious', '删除的文件重建')
  // 删除后文件已被重建（外部）→ 不安全
  const diffDel2 = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seqDel })) as FileDiffResultDTO
  assert.equal(diffDel2.restore.state, 'unsafe', '删除后文件又存在 = 不安全')
  assert.equal(diffDel2.restore.currentSha256, sha256('precious'))
  void t0

  // 备份被淘汰（LRU 整目录删除）：before 不可得 → 不可还原
  const seq3 = toolResultSeq(env, t3)
  const beforeDiff = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq3 })) as FileDiffResultDTO
  assert.equal(beforeDiff.before, 'v0')
  // 只淘汰 seq3 那次写入的写前备份件（链上记录的位置）——seq4 的备份件保留
  const t3Result = eventsOf(env).find((x) => x.kind === 'toolResult' && x.seq === seq3)!.payload as { result: { backup: { path: string } } }
  const evictedPath = t3Result.result.backup.path
  assert.ok(evictedPath.startsWith(join(env.userData, 'backups')), '写前备份件在备份区')
  rmSync(evictedPath, { force: true })
  const evicted = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq3 })) as FileDiffResultDTO
  assert.equal(evicted.beforeState, 'missing')
  assert.equal(evicted.before, null)
  assert.equal(evicted.restore.state, 'unavailable')
  assert.match(String(evicted.restore.reason), /备份已被淘汰或移除/)
  assert.equal(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq3 }), 'CAR-E-DESKTOP: 原件不可得，不可还原（备份已被淘汰或移除）')
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'v2', '不可还原 = 文件不动')

  // 自动备份关闭：当前内容无处先保后变 → 拒（文件不动）
  const seq4 = toolResultSeq(env, t4)
  const okDiff = (await env.svc.dispatch('file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq4 })) as FileDiffResultDTO
  assert.equal(okDiff.restore.state, 'safe')
  await env.svc.dispatch('securitySettings:set', { patch: { autoBackup: { enabled: false, maxTotalBytes: 2000 * 1024 * 1024 } } })
  assert.equal(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq4 }), 'CAR-E-DESKTOP: 自动备份已关闭——还原须先保后变（请在安全中心开启自动备份后再试）')
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'v2')
  await env.svc.dispatch('securitySettings:set', { patch: { autoBackup: { enabled: true, maxTotalBytes: 2000 * 1024 * 1024 } } })
  const afterEnable = (await env.svc.dispatch('file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq4 })) as FileRestoreResultDTO
  assert.equal(afterEnable.ok, true)
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'v1')

  // turn 进行中：拒（等新回合的授权门挂起——句柄 busy）
  const pendBefore = pendingsOf(env).length
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '再写一次（等待授权）' })) as { turnId: string }
  await waitFor(() => (pendingsOf(env).length > pendBefore ? true : null), '新回合的授权门')
  assert.equal(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: seq4 }), 'CAR-E-DESKTOP: turn 进行中——先停止再还原文件')
  assert.equal(readFileSync(join(env.root, 'doc.txt'), 'utf8'), 'v1', 'turn 进行中的还原被拒 = 文件不动')
  await env.svc.dispatch('turn:abort', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, turnId: sent.turnId })
  await waitFor(() => eventsOf(env).find((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId), `turnEnd ${sent.turnId}`)

  // 链上无此变更：非 fs_* 结果 / 不存在的 seq
  const userSeq = eventsOf(env).find((e) => e.kind === 'user')!.seq
  assert.equal(await dispatchErr(env, 'file:diff', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: userSeq }), 'CAR-E-DESKTOP: 链上无此文件变更（seq ' + userSeq + ' 不是 fs_write / fs_delete 的成功结果）')
  assert.match(await dispatchErr(env, 'file:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, seq: 999999 }), /链上无此文件变更/)

  // 只读回放（新宿主实例：无活句柄）——diff 可看（logged:false），还原拒
  const svc2 = createHostService({ userDataDir: env.userData, authzTimeoutMs: 120_000, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'x' }) })
  const ws2 = (await svc2.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
  assert.equal(ws2.id, env.ws.id)
  const roDiff = (await svc2.dispatch('file:diff', { workspaceId: ws2.id, sessionId: env.sess.sessionId, seq: seq3 })) as FileDiffResultDTO
  assert.equal(roDiff.logged, false)
  assert.equal(roDiff.restore.state, 'readonly', '无活句柄 = 只读回放：还原须在可续写会话进行')
  assert.equal(await dispatchErr({ ...env, svc: svc2, ws: ws2 }, 'file:restore', { workspaceId: ws2.id, sessionId: env.sess.sessionId, seq: seq3 }), 'CAR-E-DESKTOP: 会话为只读回放——还原须在可续写会话中进行（file/restore 叙事须落链）')
  void t2
})

// ──────────────── E2 行级 diff 纯函数 ────────────────

test('zb48-4 E2 lineDiff: 插入 / 删除 / 替换 / 相同；行号；CRLF 与尾换行归一；空 before = 全新增；统计文案', () => {
  const same = lineDiff('a\nb\nc', 'a\nb\nc')
  assert.equal(same.ok, true)
  if (!same.ok) return
  assert.deepEqual(same.rows.map((r) => [r.type, r.text]), [['same', 'a'], ['same', 'b'], ['same', 'c']])
  assert.equal(same.added, 0)
  assert.equal(same.removed, 0)

  const ins = lineDiff('a\nc', 'a\nb\nc')
  assert.equal(ins.ok, true)
  if (!ins.ok) return
  assert.deepEqual(ins.rows.map((r) => r.type), ['same', 'add', 'same'])
  const addRow = ins.rows[1]!
  assert.equal(addRow.a, null, '新增行无 before 行号')
  assert.equal(addRow.b, 2)
  assert.equal(addRow.text, 'b')
  assert.equal(ins.added, 1)
  assert.equal(ins.removed, 0)
  assert.equal(ins.same, 2)

  const del = lineDiff('a\nb\nc', 'a\nc')
  assert.equal(del.ok, true)
  if (!del.ok) return
  assert.deepEqual(del.rows.map((r) => r.type), ['same', 'del', 'same'])
  assert.equal(del.rows[1]!.a, 2)
  assert.equal(del.rows[1]!.b, null)
  assert.equal(del.removed, 1)

  const rep = lineDiff('one\ntwo\nthree', 'one\nTWO\nthree')
  assert.equal(rep.ok, true)
  if (!rep.ok) return
  assert.deepEqual(rep.rows.map((r) => r.type), ['same', 'del', 'add', 'same'], '替换 = 先删后加')
  assert.equal(rep.added, 1)
  assert.equal(rep.removed, 1)

  // 尾换行与 CRLF：行内容不带换行符；尾空行不算一行
  const crlf = lineDiff('a\r\nb\r\n', 'a\nb\n')
  assert.equal(crlf.ok, true)
  if (!crlf.ok) return
  assert.deepEqual(crlf.rows.map((r) => r.type), ['same', 'same'], 'CRLF / LF / 尾换行差异不构成行差异')
  assert.equal(crlf.aLines, 2)
  assert.equal(crlf.bLines, 2)

  const create = lineDiff('', 'x\ny')
  assert.equal(create.ok, true)
  if (!create.ok) return
  assert.deepEqual(create.rows.map((r) => r.type), ['add', 'add'], '新建（空 before）= 全新增')
  assert.equal(create.aLines, 0)

  const eq = lineDiff('a\nb', 'a\nb\nx')
  assert.equal(eq.ok, true)
  if (!eq.ok) return
  assert.deepEqual(eq.rows.map((r) => r.type), ['same', 'same', 'add'])

  const stats = lineDiff('1\n2\n3\n4', '0\n2\n3\n4\n5')
  assert.equal(stats.ok, true)
  if (!stats.ok) return
  assert.equal(stats.added, 2)
  assert.equal(stats.removed, 1)
  assert.equal(stats.aLines, 4)
  assert.equal(stats.bLines, 5)
  assert.equal(stats.diffStatsText, '+2 −1')
})

test('zb48-5 E2 lineDiff 上限 fail-visible: >2000 行 / >200KB 只给统计（ok:false · reason=limit），不给逐行结果', () => {
  const lines = (n: number, prefix = 'l'): string => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join('\n')
  const many = lineDiff(lines(DIFF_MAX_LINES + 1), lines(DIFF_MAX_LINES + 1, 'm'))
  assert.equal(many.ok, false)
  if (many.ok) return
  assert.equal(many.reason, 'limit')
  assert.equal(many.aLines, DIFF_MAX_LINES + 1)
  assert.equal(many.bLines, DIFF_MAX_LINES + 1)
  assert.equal('rows' in many, false, '超限不产出逐行结果')

  const bigLine = 'x'.repeat(DIFF_MAX_BYTES + 1)
  const big = lineDiff(bigLine, bigLine + 'y')
  assert.equal(big.ok, false)
  if (big.ok) return
  assert.equal(big.reason, 'limit')
  assert.equal(big.aBytes, DIFF_MAX_BYTES + 1)
  assert.equal(big.bBytes, DIFF_MAX_BYTES + 2)

  // 边界内：恰 2000 行 / 恰 200KB 仍计算
  assert.equal(lineDiff(lines(DIFF_MAX_LINES), lines(DIFF_MAX_LINES, 'm')).ok, true)
  const exact = 'x'.repeat(DIFF_MAX_BYTES)
  assert.equal(lineDiff(exact, exact).ok, true)
  // 超限但两侧相同：仍给 limit（不猜测——逐行比较本身超预算），但 aBytes == bBytes 可辨
  const sameBig = lineDiff(bigLine, bigLine)
  assert.equal(sameBig.ok, false)
  if (sameBig.ok) return
  assert.equal(sameBig.aBytes, sameBig.bBytes)
})

// ──────────────── E1 变更摘要派生 ────────────────

function ev(seq: number, kind: 'toolCall' | 'toolResult', turnId: string, payload: Record<string, unknown>): SessionEventDTO {
  return { seq, ts: seq, actor: 'model', kind, turnId, payload, prevHash: 'p', hash: 'h' }
}

test('zb48-6 E1 fileChangesOf: 新建 / 覆盖 / 删除分列；失败结果不算；路径归一；stats 按去重文件数；文案', () => {
  const events: SessionEventDTO[] = [
    ev(1, 'toolCall', 'T1', { id: 'a', tool: 'fs_write', args: { path: 'new.txt', content: 'n' } }),
    ev(2, 'toolResult', 'T1', { id: 'a', result: { ok: true, path: 'new.txt', bytes: 1, sha256: 'h1' } }),
    ev(3, 'toolCall', 'T1', { id: 'b', tool: 'fs_write', args: { path: 'old.txt', content: 'v2' } }),
    ev(4, 'toolResult', 'T1', { id: 'b', result: { ok: true, path: 'old.txt', bytes: 2, sha256: 'h2', backup: { path: '/ud/backups/ws/S/op-1/old.txt', bytes: 1 } } }),
    ev(5, 'toolCall', 'T1', { id: 'c', tool: 'fs_write', args: { path: 'bad.txt', content: 'x' } }),
    ev(6, 'toolResult', 'T1', { id: 'c', error: 'ENOSPC' }),
    ev(7, 'toolCall', 'T2', { id: 'd', tool: 'fs_delete', args: { path: 'new.txt' } }),
    ev(8, 'toolResult', 'T2', { id: 'd', result: { ok: true, path: 'new.txt', deletedSha256: 'h1', deletedBytes: 1, backup: { path: '/ud/backups/ws/S/op-2/new.txt', bytes: 1 } } }),
    ev(9, 'toolCall', 'T2', { id: 'e', tool: 'fs_read', args: { path: 'old.txt' } }),
    ev(10, 'toolResult', 'T2', { id: 'e', result: { path: 'old.txt', content: 'v2' } }),
    ev(11, 'toolCall', 'T2', { id: 'f', tool: 'fs_write', args: { path: './new.txt', content: 'again' } }),
    ev(12, 'toolResult', 'T2', { id: 'f', result: { ok: false, error: 'EACCES' } }),
  ]
  const changes = fileChangesOf(events)
  assert.equal(changes.length, 3, '三条成功变更（失败 ×2、fs_read 不算）')
  assert.deepEqual(changes.map((c) => [c.kind, c.path, c.turnId, c.seq, c.callSeq]), [
    ['create', 'new.txt', 'T1', 2, 1],
    ['modify', 'old.txt', 'T1', 4, 3],
    ['delete', 'new.txt', 'T2', 8, 7],
  ])
  assert.equal(changes[0]!.backupPath, null)
  assert.equal(changes[0]!.sha256, 'h1')
  assert.equal(changes[1]!.backupPath, '/ud/backups/ws/S/op-1/old.txt')
  assert.equal(changes[1]!.backupBytes, 1)
  assert.equal(changes[2]!.sha256, 'h1', '删除的 after 锚 = deletedSha256')
  assert.equal(changes[2]!.tool, 'fs_delete')
  assert.equal(changes[2]!.bytes, 1)
  assert.equal(changes[0]!.key, changes[2]!.key, '同一路径归一键相同')

  // stats：按去重文件数；新建 / 覆盖 / 删除按变更次数分列
  const stats = changeStatsOf(changes)
  assert.deepEqual(stats, { files: 2, created: 1, modified: 1, deleted: 1 })
  assert.equal(changeStatsText(stats), '变更 2 个文件 · 新建 1 · 覆盖 1 · 删除 1')
  assert.equal(changeStatsText(changeStatsOf([])), '无文件变更')
  assert.equal(changeStatsText({ files: 3, created: 3, modified: 0, deleted: 0 }), '变更 3 个文件 · 新建 3')
  assert.equal(changeStatsText({ files: 1, created: 0, modified: 0, deleted: 1 }), '变更 1 个文件 · 删除 1')
  // 同文件多次覆盖：files=1，modified=3
  const again = fileChangesOf([
    ev(1, 'toolCall', 'T1', { id: 'a', tool: 'fs_write', args: { path: 'a.txt', content: '1' } }),
    ev(2, 'toolResult', 'T1', { id: 'a', result: { ok: true, path: 'a.txt', sha256: 'x' } }),
    ev(3, 'toolCall', 'T1', { id: 'b', tool: 'fs_write', args: { path: 'a.txt', content: '2' } }),
    ev(4, 'toolResult', 'T1', { id: 'b', result: { ok: true, path: 'a.txt', sha256: 'y', backup: { path: '/u/b/a.txt', bytes: 1 } } }),
    ev(5, 'toolCall', 'T2', { id: 'c', tool: 'fs_write', args: { path: 'a.txt', content: '3' } }),
    ev(6, 'toolResult', 'T2', { id: 'c', result: { ok: true, path: 'a.txt', sha256: 'z', backup: { path: '/u/b2/a.txt', bytes: 1 } } }),
  ])
  assert.deepEqual(changeStatsOf(again), { files: 1, created: 1, modified: 2, deleted: 0 })
  // 路径分隔符归一：.\dir\a.txt 与 dir/a.txt 同键
  const keys = fileChangesOf([
    ev(1, 'toolCall', 'T1', { id: 'a', tool: 'fs_write', args: { path: '.\\dir\\a.txt', content: '1' } }),
    ev(2, 'toolResult', 'T1', { id: 'a', result: { ok: true, path: '.\\dir\\a.txt', sha256: 'x' } }),
    ev(3, 'toolCall', 'T1', { id: 'b', tool: 'fs_write', args: { path: 'dir/a.txt', content: '2' } }),
    ev(4, 'toolResult', 'T1', { id: 'b', result: { ok: true, path: 'dir/a.txt', sha256: 'y', backup: { path: '/u/b/a.txt', bytes: 1 } } }),
  ])
  assert.equal(changeStatsOf(keys).files, 1)
  // result.ok 非 true（如 ok:false / 缺 ok）不算成功
  assert.equal(fileChangesOf([ev(1, 'toolCall', 'T1', { id: 'a', tool: 'fs_write', args: { path: 'a', content: '1' } }), ev(2, 'toolResult', 'T1', { id: 'a', result: { path: 'a' } })]).length, 0)
})

test('zb48-7 E1/B3 共用派生: 工具组「修改 N 个文件」按去重成功变更文件数计；无成功变更时退回卡数（失败仍可见）', () => {
  const card = (callId: string, tool: string, seq: number, result: string | null, error: string | null = null) => ({
    kind: 'tool' as const,
    seq,
    card: { callId, tool, args: { path: 'a.txt' }, argsPreview: '', argsPath: 'a.txt', authz: null, result, error, seq, turnId: 'T1', callTs: 0, running: false },
  })
  const ok = JSON.stringify({ ok: true, path: 'a.txt', bytes: 1, sha256: 'h' })
  const twoWritesSameFile = groupToolRuns([card('c1', 'fs_write', 1, ok), card('c2', 'fs_write', 2, ok)])
  assert.equal(twoWritesSameFile.length, 1)
  assert.equal(twoWritesSameFile[0]!.kind, 'group')
  if (twoWritesSameFile[0]!.kind !== 'group') return
  assert.equal(twoWritesSameFile[0]!.counts['write'], 1, '同文件写两次 = 修改 1 个文件')
  assert.equal(twoWritesSameFile[0]!.cardCount, 2, '卡数照旧 2 张')
  const failed = groupToolRuns([card('c1', 'fs_write', 1, null, 'ENOSPC'), card('c2', 'fs_write', 2, null, 'ENOSPC')])
  assert.equal(failed[0]!.kind === 'group' ? failed[0]!.counts['write'] : -1, 2, '无成功变更 = 退回卡数（失败不被折叠吞掉）')
  const mixed = groupToolRuns([card('c1', 'fs_write', 1, ok), card('c2', 'fs_write', 2, null, 'ENOSPC')])
  assert.equal(mixed[0]!.kind === 'group' ? mixed[0]!.counts['write'] : -1, 1, '一成一败 = 按成功变更的文件数')
})

// ──────────────── 接线静态门 ────────────────

const src = (rel: string): string => readSource(join(import.meta.dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n')

test('zb48-8 E2/E3 接线门: 契约通道 + preload 桥 + main 转发 + 宿主分支 + 变更摘要行 / 工具卡入口 / 查看器「变更」页签 / 还原确认', () => {
  const contract = src('src/shared/ipc-contract.ts')
  assert.match(contract, /FileDiff: 'file:diff'/)
  assert.match(contract, /FileRestore: 'file:restore'/)
  assert.match(contract, /\[IpcChannel\.FileDiff\]:/)
  assert.match(contract, /\[IpcChannel\.FileRestore\]:/)
  assert.match(contract, /fileDiff\(workspaceId: string, sessionId: string, seq: number\): Promise<FileDiffResultDTO>/)
  assert.match(contract, /fileRestore\(workspaceId: string, sessionId: string, seq: number, forced\?: boolean\): Promise<FileRestoreResultDTO>/)

  const preload = src('src/main/preload.ts')
  assert.match(preload, /fileDiff: \(workspaceId, sessionId, seq\) => ipcRenderer\.invoke\(IpcChannel\.FileDiff, \{ workspaceId, sessionId, seq \}\)/)
  assert.match(preload, /fileRestore: \(workspaceId, sessionId, seq, forced\) => ipcRenderer\.invoke\(IpcChannel\.FileRestore, \{ workspaceId, sessionId, seq, forced \}\)/)

  const main = src('src/main/main.ts')
  assert.match(main, /ipcMain\.handle\(IpcChannel\.FileDiff, /)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.FileRestore, /)

  const service = src('src/host-core/service.ts')
  assert.match(service, /case IpcChannel\.FileDiff:/)
  assert.match(service, /case IpcChannel\.FileRestore:/)
  assert.match(service, /appendNarrative\('file\/restore', /)
  assert.match(service, /fileNarrative\(workspaceId, sessionId, 'file\/diff', /, '查看变更落 file/diff 叙事（alive 才落）')
  assert.match(service, /securitySettings\.get\(\)\.autoBackup\.enabled/, '还原前先保后变：备份开关关闭即拒')

  const app = src('src/renderer/App.tsx')
  assert.match(app, /fileChangesOf\(events\)/, 'App 派生本会话变更清单')
  assert.match(app, /data-testid="changes-toggle"/, '会话头「全部变更」入口')
  assert.match(app, /openDiff/, 'App 提供 openDiff 动作')

  const stream = src('src/renderer/ChatStream.tsx')
  assert.match(stream, /<TurnChangesRow /, '消息流每回合块后渲染回合级变更摘要行')
  assert.match(stream, /data-testid="tool-diff-open"/, '工具卡「查看变更」入口')

  const list = src('src/renderer/ChangesList.tsx')
  assert.match(list, /data-testid="turn-changes"/, '回合级变更摘要行')
  assert.match(list, /data-testid="changes-modal"/, '会话级全部变更清单')

  const viewer = src('src/renderer/FileViewer.tsx')
  assert.match(viewer, /data-testid="fv-tab-diff"/, '查看器「变更」页签')
  assert.match(viewer, /<DiffPane /, '变更页签挂 DiffPane')

  const pane = src('src/renderer/DiffPane.tsx')
  assert.match(pane, /data-testid="diff-restore"/, '还原按钮')
  assert.match(pane, /data-testid="diff-restore-forced"/, '强制还原按钮')
  assert.match(pane, /data-testid="diff-restore-confirm"/, '还原二次确认')
  assert.match(pane, /data-testid=\{`diff-row-\$\{it\.type\}`\}/, 'diff 行 testid 按类型 diff-row-add / diff-row-del / diff-row-same')

  const css = src('src/renderer/styles.css')
  for (const cls of ['.turn-changes', '.fv-tabs', '.diff-view', '.diff-row', '.diff-restore-bar']) assert.ok(css.includes(cls), `样式 ${cls}`)
})

test('zb48-9 E3 变异靶区存在: 先保后变顺序 / hash 校验 / forced 严格 true / 叙事载荷', () => {
  const service = src('src/host-core/service.ts')
  // 先保后变：backupBefore 调用先于 writeFileSync（还原路径内）
  const restoreCase = service.slice(service.indexOf('case IpcChannel.FileRestore:'))
  const restoreBody = restoreCase.slice(0, restoreCase.indexOf('\n      case ') > 0 ? restoreCase.indexOf('\n      case ') : undefined)
  assert.ok(restoreBody.length > 0)
  const restoreFn = service.slice(service.indexOf('function fileRestore('))
  assert.ok(restoreFn.indexOf('backup.backupBefore(') < restoreFn.indexOf('writeFileSync('), '先保后变：备份在前、写盘在后')
  assert.match(restoreFn, /fileRestore\(requireString\(p\.workspaceId, 'workspaceId'\), requireString\(p\.sessionId, 'sessionId'\), seq, p\.forced\)/, 'forced 原样传宿主执行面（严格 true 由执行面裁决）')
  // 执行面（纯函数核）：备份调用先于写盘；forced 严格 true 才放行不安全还原；当前 hash 与链上 after 比对
  const core = src('src/host-core/fileRestore.ts')
  const coreFn = core.slice(core.indexOf('export function applyRestore('))
  assert.ok(coreFn.indexOf('deps.backupBefore(') < coreFn.indexOf('deps.write('), '执行面先保后变顺序')
  assert.match(coreFn, /forced !== true/, 'forced 严格 true 才放行不安全还原')
  assert.match(coreFn, /sha256Of\(deps\.readBytes\(target\)\) !== ch\.afterSha256/, '当前盘面 sha256 与链上 after 比对')
  assert.match(coreFn, /deps\.exists\(target\)/, '当前盘面存在性判定')
  assert.match(coreFn, /resolveInsideWorkspace\(ch\.path, deps\.workspaceRoot\)/, '目标须为工作区内路径')
})

// ──────────────── E3 执行面纯函数核（注入 IO）：顺序 / 越界 / 校验 ────────────────

test('zb48-10 E3 applyRestore 纯核: 先保后变顺序 · 落盘后校验 · 备份区越界不读 · 工作区外拒 · 目录删除拒 · 备份关闭拒 · 备份缺席拒', () => {
  const ws = mkdtempSync(join(tmpdir(), 'car-zb48-ws-'))
  const bk = mkdtempSync(join(tmpdir(), 'car-zb48-bk-'))
  const outside = mkdtempSync(join(tmpdir(), 'car-zb48-out-'))
  const target = join(ws, 'a.txt')
  const backupPath = join(bk, 'ws', 'S', 'op-1', 'a.txt')
  mkdirSync(dirname(backupPath), { recursive: true })
  writeFileSync(backupPath, 'before', 'utf8')
  writeFileSync(target, 'after', 'utf8')
  const ch: ChainFileChange = { seq: 9, turnId: 'T1', tool: 'fs_write', path: 'a.txt', content: 'after', recursive: false, backupPath, backupBytes: 6, afterSha256: sha256('after'), kind: 'modify' }
  const calls: string[] = []
  const deps = (): RestoreDeps => ({
    workspaceRoot: ws,
    backupRoot: bk,
    backupEnabled: () => true,
    backupBefore: (t) => {
      calls.push('backup:' + t)
      writeFileSync(join(bk, 'cur'), readFileSync(t))
      return { path: join(bk, 'cur'), bytes: readFileSync(t).length }
    },
    exists: (p) => {
      calls.push('exists:' + p)
      return existsSync(p)
    },
    readBytes: (p) => {
      calls.push('read:' + p)
      return readFileSync(p)
    },
    write: (t, bytes) => {
      calls.push('write:' + t)
      writeFileSync(t, bytes)
    },
  })
  calls.length = 0
  const ok = applyRestore(ch, undefined, deps())
  assert.equal(readFileSync(target, 'utf8'), 'before')
  assert.equal(ok.forced, false)
  assert.deepEqual(calls.filter((c) => /^(backup|write):/.test(c)).map((c) => c.split(':')[0]), ['backup', 'write'], '先保后变：backupBefore 先于 write')
  assert.equal(readFileSync(ok.backup!.path, 'utf8'), 'after', '备份件 = 还原前的当前内容')
  assert.equal(ok.restoredBytes, 6)
  // 还原后：当前 ≠ after → 未强制拒；forced:true 放行（当前内容再备份一次）
  assert.throws(() => applyRestore(ch, undefined, deps()), /文件已被外部\/后续修改——默认不覆盖/)
  const forced = applyRestore(ch, true, deps())
  assert.equal(forced.forced, true)
  assert.equal(readFileSync(target, 'utf8'), 'before')
  // forced 非 true（1 / 'yes'）一律按非强制
  writeFileSync(target, 'other', 'utf8')
  assert.throws(() => applyRestore(ch, 1 as unknown as boolean, deps()), /文件已被外部\/后续修改/)
  // 落盘后校验：写盘被破坏 → 抛错（不静默成功）
  const broken = deps()
  broken.write = (t) => writeFileSync(t, 'corrupted', 'utf8')
  writeFileSync(target, 'after', 'utf8')
  assert.throws(() => applyRestore(ch, undefined, broken), /还原后校验失败/)
  // 备份区越界：链上备份路径不在备份根内 → 不读，按不可得处理
  const outsideBackup = join(outside, 'a.txt')
  writeFileSync(outsideBackup, 'before', 'utf8')
  const evilDeps = deps()
  evilDeps.exists = () => true
  evilDeps.readBytes = () => {
    throw new Error('不应读取越界备份')
  }
  assert.throws(() => applyRestore({ ...ch, backupPath: outsideBackup }, undefined, evilDeps), /原件不可得，不可还原（备份已被淘汰或移除）/)
  // 工作区外目标 → 拒
  assert.throws(() => applyRestore({ ...ch, path: join(outside, 'x.txt') }, true, deps()), /还原目标越界/)
  // 目录整树删除 → 拒
  assert.throws(() => applyRestore({ ...ch, tool: 'fs_delete', recursive: true, kind: 'delete' }, true, deps()), /目录删除不在还原范围/)
  // 新建无原件 → 拒
  assert.throws(() => applyRestore({ ...ch, kind: 'create', backupPath: null }, true, deps()), /原件不可得，不可还原（该写入为新建，无写前备份）/)
  // 自动备份关闭且当前内容存在 → 拒（还原须先保后变）
  const off = deps()
  off.backupEnabled = () => false
  writeFileSync(target, 'after', 'utf8')
  assert.throws(() => applyRestore(ch, undefined, off), /自动备份已关闭——还原须先保后变/)
  assert.equal(readFileSync(target, 'utf8'), 'after', '拒 = 文件不动')
  // 备份件已被淘汰 → 拒
  rmSync(backupPath, { force: true })
  assert.throws(() => applyRestore(ch, undefined, deps()), /原件不可得，不可还原（备份已被淘汰或移除）/)
})
