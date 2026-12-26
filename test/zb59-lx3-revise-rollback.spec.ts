/**
 * zb59 · LX-3（随批 A · Q-LX3「仅当前会话链」）页原子修订 + 链上版本栈 + 回滚
 *
 * 判据（提案 LX-3 验收 1~4）：
 *  - 先上链留底、再原子替换：每写一页追加对象叙事 repo-wiki/revise（初版 initial / 覆盖 regenerate——before 取
 *    盘上原文含用户手工改过的稿）+ 覆盖前 manifest 页条目快照（标题 / 字数 / 血缘）；
 *  - 回滚 = 追加 op:'rollback' 补偿叙事（append-only——旧事件哈希逐一不变）+ 原子写回 + manifest 页条目
 *    （标题 / 字数 / files / focus / sources）同版本还原；可连续回滚与撤销回滚；
 *  - 安全判据：盘页在记录后被外部改过 → 拒绝覆盖（零写盘零落链）；初版不可回滚；已是目标版本 = 明示无需回滚；
 *    生成进行中 / 会话不可续写 / 页不在册 / 非法 id / 非法 seq 一律 fail-visible；
 *  - 版本作用域 = 当前会话链：同工作区另一会话看不到也不可回滚；只读回放（未打开）可查历史不可回滚，
 *    打开即恢复（T-22：链完整 → 可续写句柄）后可回滚——重启不丢版本；
 *  - 零上下文：修订叙事一律对象 payload——模型可见消息（deriveMessages）不含任何版本全文；
 *  - 故障注入（renameSync EPERM）：多页替换「全部暂存 → 再逐页 rename」——失败时在册页逐字节不变、无残留 tmp、
 *    progress=error + repo-wiki/failed 叙事、链上 before 留底可用；回滚落盘失败后盘面仍属留底态，可再次回滚。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { mock, test } from 'node:test'
import {
  buildReviseEvent,
  diskIsRecorded,
  historyRowsOf,
  pageEntryAfterRollback,
  pageTitleOf,
  planRollback,
  reviseHistoryOf,
  sha256Text,
  snapshotOfPage,
  type RollbackPlan,
} from '../src/host-core/repoWikiRevise.ts'
import { createHostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import { IpcChannel } from '../src/shared/ipc-contract.ts'
import type {
  RepoWikiHistoryDTO,
  RepoWikiManifestDTO,
  RepoWikiPush,
  RepoWikiRevisionDTO,
  RepoWikiRollbackResultDTO,
  SessionEventDTO,
  SessionOpenResult,
  WorkspaceInfo,
} from '../src/shared/ipc-contract.ts'

/** node:fs 的 CommonJS 导出对象——mock.method 改写后经 syncBuiltinESMExports 同步到宿主模块的命名绑定 */
const fsCjs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs')

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb59-${label}-`))
}

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
/** 页正文夹具 = 落盘形态（生成面经 stripFences 去首尾空白——无结尾换行） */
const md = (tag: string): string => `# 页面 ${tag}\n\n正文（${tag}）。\n\n- 要点甲 ${tag}\n- 要点乙`

const OUTLINE = JSON.stringify([
  { id: '00', title: '总览', files: ['README.md'], focus: '' },
  { id: '01', title: '实现', files: ['src/app.ts'], focus: '' },
])
const GENERATION = [OUTLINE, md('A0'), md('A1')]
const CONFIG = (port: number): string =>
  `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' }, modelPool: { endpoints: [{ id: 'live-ep', baseUrl: 'http://127.0.0.1:${port}', model: 'm-live', keyEnv: 'CAR_ZB59_KEY' }], probe: { enabled: false } } }\n`

interface Sse {
  server: Server
  port: number
  requests: () => number
  /** 放行被扣住的请求（第 holdAfter 个起的请求在 release 前不回应——构造「生成进行中」） */
  release: () => void
}

/** 顺序脚本 SSE（脚本尽 = 重复末项）；第 holdAfter 个起的请求扣住直到 release() */
async function startScriptedSse(scripts: string[], holdAfter = Number.POSITIVE_INFINITY): Promise<Sse> {
  let count = 0
  let gate: Promise<void> = Promise.resolve()
  let releaseGate = (): void => undefined
  if (Number.isFinite(holdAfter)) {
    gate = new Promise<void>((r) => {
      releaseGate = r
    })
  }
  const server: Server = createServer((req, res) => {
    req.on('data', () => undefined)
    req.on('end', () => {
      const idx = Math.min(count, scripts.length - 1)
      const held = count >= holdAfter
      count++
      void (async () => {
        if (held) await gate
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: scripts[idx] } }] })}\n\n` +
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
            `data: [DONE]\n\n`,
        )
      })()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: (server.address() as { port: number }).port, requests: () => count, release: () => releaseGate() }
}

async function waitForTerminal(pushes: PushMessage[], runId: string): Promise<RepoWikiPush> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const p = pushes
      .filter((m) => m.topic === 'push:repo-wiki')
      .map((m) => m.payload as RepoWikiPush)
      .filter((x) => x.runId === runId && (x.step === 'done' || x.step === 'error' || x.step === 'aborted'))
      .at(-1)
    if (p) return p
    if (Date.now() > deadline) throw new Error('等待 RepoWiki 终态超时')
    await new Promise((r) => setTimeout(r, 25))
  }
}

async function waitForDone(pushes: PushMessage[], runId: string): Promise<RepoWikiPush> {
  const p = await waitForTerminal(pushes, runId)
  if (p.step !== 'done') throw new Error(`RepoWiki 生成未完成：${p.step} ${p.error ?? p.message}`)
  return p
}

function withKey<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.CAR_ZB59_KEY
  process.env.CAR_ZB59_KEY = 'sk-zb59-loopback-test' // secrets-scan:allow dummy loopback endpoint credential (fixture, not a real key)
  return fn().finally(() => {
    if (prev === undefined) delete process.env.CAR_ZB59_KEY
    else process.env.CAR_ZB59_KEY = prev
  })
}

const closeServer = (server: Server): Promise<void> => new Promise<void>((r) => server.close(() => r()))

function eventsOf(pushes: PushMessage[]): SessionEventDTO[] {
  return pushes
    .filter((m) => m.topic === 'push:session-event')
    .map((m) => (m.payload as { event: SessionEventDTO }).event)
}

interface RevisePayload {
  type: 'repo-wiki/revise'
  runId: string
  pageId: string
  op: 'initial' | 'regenerate' | 'rollback'
  before?: string
  after: string
  beforeSha256?: string
  afterSha256: string
  beforePage?: Record<string, unknown>
}

function isRevise(p: unknown, pageId: string): p is RevisePayload {
  if (p == null || typeof p !== 'object') return false
  const o = p as Record<string, unknown>
  return o['type'] === 'repo-wiki/revise' && o['pageId'] === pageId
}

function reviseEvents(pushes: PushMessage[], pageId: string): Array<{ seq: number; ts: number; p: RevisePayload }> {
  return eventsOf(pushes)
    .filter((e) => e.kind === 'system' && isRevise(e.payload, pageId))
    .map((e) => ({ seq: e.seq, ts: e.ts, p: e.payload as RevisePayload }))
}

/** 假模型：调用时抓取模型可见消息快照，然后以一段非空文本收口（复刻 chatStep 的落链行为） */
function capturingModel(captured: { messages?: unknown[] }): (h: SessionHandle) => () => Promise<{ stopReason: 'stop'; text: string }> {
  return (h) =>
    async () => {
      captured.messages = h.log.deriveMessages()
      const text = '（假模型收口）'
      h.log.append('model', 'assistant', h.currentTurnId(), text)
      return { stopReason: 'stop' as const, text }
    }
}

/** 注入 renameSync 故障：目标路径以 targetSuffix 结尾即抛 EPERM（其余照常原样执行）；返回解除函数 */
function failRenameTo(targetSuffix: string): () => void {
  const orig = fsCjs.renameSync.bind(fsCjs)
  mock.method(fsCjs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith(targetSuffix)) {
      throw Object.assign(new Error("EPERM: operation not permitted, rename 'page.md.tmp' -> 'page.md'"), { code: 'EPERM' })
    }
    return orig(from, to)
  })
  syncBuiltinESMExports()
  return () => {
    mock.restoreAll()
    syncBuiltinESMExports()
  }
}

/** 注入瞬时 renameSync 故障：目标路径以 targetSuffix 结尾的前 failures 次调用抛 EPERM，其后恢复（杀软 / 编辑器短暂占用） */
function flakyRenameTo(targetSuffix: string, failures: number): void {
  const orig = fsCjs.renameSync.bind(fsCjs)
  let left = failures
  mock.method(fsCjs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith(targetSuffix) && left > 0) {
      left--
      throw Object.assign(new Error("EPERM: operation not permitted, rename 'page.md.tmp' -> 'page.md'"), { code: 'EPERM' })
    }
    return orig(from, to)
  })
  syncBuiltinESMExports()
}

interface WikiEnv {
  svc: ReturnType<typeof createHostService>
  userData: string
  pushes: PushMessage[]
  ws: WorkspaceInfo
  sessionId: string
  dir: string
  readPage: (id: string) => string
  manifestFile: string
  manifest: () => RepoWikiManifestDTO
  generate: () => Promise<string>
  history: (pageId: string, sessionId?: string) => Promise<RepoWikiHistoryDTO>
  revision: (pageId: string, seq: number) => Promise<RepoWikiRevisionDTO>
  rollback: (pageId: string, fromSeq: number, sessionId?: string) => Promise<RepoWikiRollbackResultDTO>
}

async function makeWikiEnv(sse: Sse, userData = tmpDir('ud'), modelFnOverride?: (h: SessionHandle) => () => Promise<{ stopReason: 'stop'; text: string }>): Promise<WikiEnv> {
  const root = tmpDir('ws')
  write(root, 'car.config.ts', CONFIG(sse.port))
  write(root, 'README.md', '# demo\n')
  write(root, 'src/app.ts', 'export const app = 1\n')
  const svc = createHostService({ userDataDir: userData, ...(modelFnOverride ? { modelFnOverride } : {}) })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sessionId = ((await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }).sessionId
  const dir = join(userData, 'repo-wiki', ws.id)
  const manifestFile = join(dir, 'manifest.json')
  return {
    svc,
    userData,
    pushes,
    ws,
    sessionId,
    dir,
    readPage: (id) => readFileSync(join(dir, 'pages', `${id}.md`), 'utf8'),
    manifestFile,
    manifest: () => JSON.parse(readFileSync(manifestFile, 'utf8')) as RepoWikiManifestDTO,
    generate: async () => {
      const g = (await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId })) as { runId: string }
      await waitForDone(pushes, g.runId)
      return g.runId
    },
    history: (pageId, sid = sessionId) =>
      svc.dispatch('repoWiki:history', { workspaceId: ws.id, sessionId: sid, pageId }) as Promise<RepoWikiHistoryDTO>,
    revision: (pageId, seq) => svc.dispatch('repoWiki:revision', { workspaceId: ws.id, sessionId, pageId, seq }) as Promise<RepoWikiRevisionDTO>,
    rollback: (pageId, fromSeq, sid = sessionId) =>
      svc.dispatch('repoWiki:rollback', { workspaceId: ws.id, sessionId: sid, pageId, fromSeq }) as Promise<RepoWikiRollbackResultDTO>,
  }
}

// ==================== E2E 主线 ====================

test('zb59-1 E2E 主线：留底 / 手工稿 / 回滚与再回滚 / 血缘同版本 / 外部改动拒覆盖 / 零上下文 / 回放可查·打开可回滚', () =>
  withKey(async () => {
    const sse = await startScriptedSse([...GENERATION, OUTLINE, md('B0'), md('B1'), OUTLINE, md('C0'), md('C1')])
    const captured: { messages?: unknown[] } = {}
    const env = await makeWikiEnv(sse, tmpDir('ud'), capturingModel(captured))
    const { svc, pushes, ws, sessionId, readPage, manifest } = env
    const { history, revision, rollback } = env
    try {
      // ① 初次生成 = initial（无 before 键）；对象 payload；runId 对齐本次生成
      const runA = await env.generate()
      assert.equal(readPage('00'), md('A0'))
      let ev = reviseEvents(pushes, '00')
      assert.equal(ev.length, 1)
      assert.equal(ev[0]!.p.op, 'initial')
      assert.equal('before' in ev[0]!.p, false, 'initial 不带 before 键（未触碰 = 缺席）')
      assert.equal(ev[0]!.p.runId, runA)
      assert.equal(typeof eventsOf(pushes).find((e) => isRevise(e.payload, '00'))!.payload, 'object', '对象 payload = 模型不可见')
      const seqA0 = ev[0]!.seq
      assert.deepEqual(await history('00'), {
        pageId: '00',
        currentSha256: sha256(md('A0')),
        pristine: true,
        writable: true,
        rows: [{ seq: seqA0, ts: ev[0]!.ts, op: 'initial', runId: runA, afterChars: md('A0').length, afterSha256: sha256(md('A0')) }],
      })
      assert.deepEqual(await revision('00', seqA0), {
        pageId: '00',
        seq: seqA0,
        op: 'initial',
        before: null,
        after: md('A0'),
        beforeSha256: null,
        afterSha256: sha256(md('A0')),
      })
      const manifestA = manifest()

      // ② 重生成 = regenerate：覆盖前正文 + 覆盖前页条目快照（标题 / 字数 / 血缘）
      await env.generate()
      assert.equal(readPage('00'), md('B0'))
      ev = reviseEvents(pushes, '00')
      assert.equal(ev.length, 2)
      assert.equal(ev[1]!.p.op, 'regenerate')
      assert.deepEqual([ev[1]!.p.before, ev[1]!.p.beforeSha256, ev[1]!.p.after], [md('A0'), sha256(md('A0')), md('B0')])
      assert.deepEqual(ev[1]!.p.beforePage, { title: '总览', chars: md('A0').length, files: ['README.md'], focus: '', sources: manifestA.pages[0]!.sources })
      const seqB0 = ev[1]!.seq
      const h1 = await history('00')
      assert.equal(h1.pristine, true)
      assert.deepEqual(
        h1.rows.map((r) => [r.op, r.beforeChars, r.afterChars]),
        [
          ['initial', undefined, md('A0').length],
          ['regenerate', md('A0').length, md('B0').length],
        ],
      )
      assert.equal('beforeChars' in h1.rows[0]!, false, '初版行不带 beforeChars 键')
      assert.deepEqual(await revision('00', seqB0), {
        pageId: '00',
        seq: seqB0,
        op: 'regenerate',
        before: md('A0'),
        after: md('B0'),
        beforeSha256: sha256(md('A0')),
        afterSha256: sha256(md('B0')),
      })

      // ③ 手工改稿 → 盘面不再有留底 → 回滚拒绝（零写盘零落链）；重生成把手工稿留底
      const MANUAL = '# 总览（手工修订稿）\n\n人工整理的要点。\n'
      writeFileSync(join(env.dir, 'pages', '00.md'), MANUAL, 'utf8')
      const hExt = await history('00')
      assert.equal(hExt.pristine, false)
      assert.equal(hExt.currentSha256, sha256(MANUAL))
      const n0 = eventsOf(pushes).length
      await assert.rejects(() => rollback('00', seqB0), /外部修改/)
      assert.equal(readPage('00'), MANUAL, '拒绝时盘页不动')
      assert.equal(eventsOf(pushes).length, n0, '拒绝 = 零落链')
      const manifestB = manifest()
      const runC = await env.generate()
      ev = reviseEvents(pushes, '00')
      assert.equal(ev.length, 3)
      assert.equal(ev[2]!.p.op, 'regenerate')
      assert.equal(ev[2]!.p.before, MANUAL, '覆盖前的手工稿留底')
      assert.equal(ev[2]!.p.runId, runC)
      assert.deepEqual(ev[2]!.p.beforePage, { title: '总览', chars: md('B0').length, files: ['README.md'], focus: '', sources: manifestB.pages[0]!.sources })
      const seqC0 = ev[2]!.seq
      const manifestC = manifest()
      assert.equal((await history('00')).pristine, true)

      // ④ 回滚到 C 修订之前（= 手工稿）：追加 rollback 叙事（旧事件哈希不变）+ 页条目血缘同版本还原
      const hashesBefore = eventsOf(pushes).map((e) => e.hash)
      const rb1 = await rollback('00', seqC0)
      const evRb = reviseEvents(pushes, '00')[3]!
      assert.deepEqual(rb1, { ok: true, pageId: '00', fromSeq: seqC0, seq: evRb.seq, chars: MANUAL.length, title: '总览' })
      assert.equal(readPage('00'), MANUAL)
      assert.deepEqual(
        [evRb.p.op, evRb.p.before, evRb.p.after, evRb.p.beforeSha256, evRb.p.afterSha256],
        ['rollback', md('C0'), MANUAL, sha256(md('C0')), sha256(MANUAL)],
      )
      assert.deepEqual(
        evRb.p.beforePage,
        { title: '总览', chars: md('C0').length, files: ['README.md'], focus: '', sources: manifestC.pages[0]!.sources },
        '回滚前页条目快照（撤销回滚时还原）',
      )
      assert.deepEqual(manifest().pages[0], { ...manifestB.pages[0], chars: MANUAL.length }, '标题 / 字数 / files / focus / sources 同版本还原')
      assert.deepEqual(manifest().pages[1], manifestC.pages[1], '其他页条目不动')
      const eventsAfter = eventsOf(pushes)
      assert.deepEqual(eventsAfter.slice(0, hashesBefore.length).map((e) => e.hash), hashesBefore, 'append-only：已落链事件逐一不变')
      assert.equal((await history('00')).pristine, true)

      // ⑤ 连续回滚：到 A（B 修订前）→ 撤销该次回滚（回到手工稿）→ 撤销首次回滚（回到 C）
      await rollback('00', seqB0)
      assert.equal(readPage('00'), md('A0'))
      const evRbA = reviseEvents(pushes, '00').at(-1)!
      assert.deepEqual([evRbA.p.op, evRbA.p.before, evRbA.p.after], ['rollback', MANUAL, md('A0')])
      await rollback('00', evRbA.seq)
      assert.equal(readPage('00'), MANUAL)
      await rollback('00', evRb.seq)
      assert.equal(readPage('00'), md('C0'))

      // ⑥ 已是目标版本 = 明示无需回滚；⑦ 初版不可回滚
      await assert.rejects(() => rollback('00', evRb.seq), /无需回滚/)
      await assert.rejects(() => rollback('00', seqA0), /初版/)

      // ⑧ 记录后被外部改过 → 拒绝；盘面回到留底态后 pristine 恢复
      const EXTERNAL = '# 外部编辑器改过\n'
      writeFileSync(join(env.dir, 'pages', '00.md'), EXTERNAL, 'utf8')
      const n1 = eventsOf(pushes).length
      await assert.rejects(() => rollback('00', seqC0), /外部修改/)
      assert.equal(readPage('00'), EXTERNAL)
      assert.equal(eventsOf(pushes).length, n1, '拒绝 = 零落链')
      assert.equal((await history('00')).pristine, false)
      writeFileSync(join(env.dir, 'pages', '00.md'), md('C0'), 'utf8')
      assert.equal((await history('00')).pristine, true)

      // ⑨ 零上下文：模型可见消息不含任何版本全文与修订叙事
      await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId, text: '总结一下' })
      for (const deadline = Date.now() + 8000; !eventsOf(pushes).some((e) => e.kind === 'turnEnd'); ) {
        if (Date.now() > deadline) throw new Error('等待 turnEnd 超时')
        await new Promise((r) => setTimeout(r, 25))
      }
      const visible = JSON.stringify(captured.messages)
      for (const text of [md('A0'), md('B0'), md('C0'), md('A1'), MANUAL, 'repo-wiki/revise']) {
        assert.equal(visible.includes(text), false, `版本全文不得进入模型上下文：${text.slice(0, 16)}`)
      }
      assert.equal(visible.includes('总结一下'), true, '对照：用户消息确实进入模型可见面')

      // ⑩ 错误面（fail-visible）
      await assert.rejects(() => svc.dispatch('repoWiki:history', { workspaceId: ws.id, sessionId, pageId: '../x' }), /页面 id 非法/)
      await assert.rejects(() => svc.dispatch('repoWiki:revision', { workspaceId: ws.id, sessionId, pageId: '../x', seq: 1 }), /页面 id 非法/)
      await assert.rejects(() => svc.dispatch('repoWiki:rollback', { workspaceId: ws.id, sessionId, pageId: '../x', fromSeq: 1 }), /页面 id 非法/)
      await assert.rejects(() => rollback('00', 1.5), /非负整数/)
      await assert.rejects(() => rollback('00', -1), /非负整数/)
      await assert.rejects(() => svc.dispatch('repoWiki:rollback', { workspaceId: ws.id, sessionId, pageId: '00', fromSeq: '1' }), /非负整数/)
      await assert.rejects(() => svc.dispatch('repoWiki:revision', { workspaceId: ws.id, sessionId, pageId: '00', seq: 1.5 }), /非负整数/)
      await assert.rejects(() => svc.dispatch('repoWiki:revision', { workspaceId: ws.id, sessionId, pageId: '00', seq: '1' }), /非负整数/)
      await assert.rejects(() => revision('00', 999_999), /修订记录不存在/)
      await assert.rejects(() => rollback('00', 999_999), /目标修订不存在/)
      await assert.rejects(() => rollback('99', 1), /未生成或页面不在册/)
      await assert.rejects(() => rollback('00', seqC0, 'ghost-session'), /不在可续写状态/)
      const sess2 = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
      assert.deepEqual(await history('00', sess2.sessionId), { pageId: '00', currentSha256: sha256(md('C0')), pristine: false, writable: true, rows: [] }, '同工作区另一会话链：无该页修订记录')
      await assert.rejects(() => rollback('00', seqC0, sess2.sessionId), /没有该页的修订记录/)
      const root2 = tmpDir('ws2')
      write(root2, 'car.config.ts', "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n")
      const ws2 = (await svc.dispatch('workspace:register', { path: root2 })) as WorkspaceInfo
      const sess3 = (await svc.dispatch('session:create', { workspaceId: ws2.id })) as { sessionId: string }
      await assert.rejects(
        () => svc.dispatch('repoWiki:rollback', { workspaceId: ws2.id, sessionId: sess3.sessionId, pageId: '00', fromSeq: 1 }),
        /未生成或页面不在册/,
      )

      // ⑪ 重启后：未打开 = 只读回放（历史可查、回滚不可用）；打开即恢复（链完整）→ 可回滚
      const rowsAlive = (await history('00')).rows
      svc.dispose()
      const svc2 = createHostService({ userDataDir: env.userData })
      try {
        const hReplay = (await svc2.dispatch('repoWiki:history', { workspaceId: ws.id, sessionId, pageId: '00' })) as RepoWikiHistoryDTO
        assert.equal(hReplay.writable, false, '未打开 = 只读回放')
        assert.deepEqual(hReplay.rows, rowsAlive, '链上修订记录跨重启保留')
        const revReplay = (await svc2.dispatch('repoWiki:revision', { workspaceId: ws.id, sessionId, pageId: '00', seq: seqB0 })) as RepoWikiRevisionDTO
        assert.deepEqual([revReplay.before, revReplay.after], [md('A0'), md('B0')], '只读回放可查修订正文')
        await assert.rejects(
          () => svc2.dispatch('repoWiki:rollback', { workspaceId: ws.id, sessionId, pageId: '00', fromSeq: seqC0 }),
          /不在可续写状态/,
        )
        assert.equal(readPage('00'), md('C0'), '只读回放拒绝回滚：盘页不动')
        const open = (await svc2.dispatch('session:open', { workspaceId: ws.id, sessionId })) as SessionOpenResult
        assert.equal('runtime' in open, true, '链完整 → 打开即建可续写句柄（T-22）')
        const hAlive = (await svc2.dispatch('repoWiki:history', { workspaceId: ws.id, sessionId, pageId: '00' })) as RepoWikiHistoryDTO
        assert.equal(hAlive.writable, true)
        assert.equal(hAlive.pristine, true)
        await svc2.dispatch('repoWiki:rollback', { workspaceId: ws.id, sessionId, pageId: '00', fromSeq: seqC0 })
        assert.equal(readPage('00'), MANUAL, '重启 + 打开会话后可回滚（版本不随进程丢失）')
      } finally {
        svc2.dispose()
      }
    } finally {
      svc.dispose()
      await closeServer(sse.server)
    }
  }))

// ==================== 故障注入 ====================

test('zb59-2 故障注入：页替换 rename 失败 → 在册页逐字节不变、无残留 tmp、error + failed 叙事、链上 before 留底；解除后重生成成功', () =>
  withKey(async () => {
    const sse = await startScriptedSse([...GENERATION, OUTLINE, md('B0'), md('B1'), OUTLINE, md('C0'), md('C1')])
    const env = await makeWikiEnv(sse)
    const { svc, pushes, ws, sessionId, readPage, manifest, manifestFile } = env
    try {
      await env.generate()
      const manifestA = readFileSync(manifestFile)
      const restore = failRenameTo(join('pages', '00.md'))
      let gB = ''
      try {
        gB = ((await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId })) as { runId: string }).runId
        const p = await waitForTerminal(pushes, gB)
        assert.equal(p.step, 'error')
        assert.match(String(p.error), /EPERM/)
        assert.match(String(p.message), /生成失败/)
      } finally {
        restore()
      }
      assert.equal(readPage('00'), md('A0'), '目标页保持原文（不留半截写）')
      assert.equal(readPage('01'), md('A1'), '两阶段替换：首页替换失败时后续页未被触碰')
      assert.deepEqual(readdirSync(join(env.dir, 'pages')).sort(), ['00.md', '01.md'], '无残留 tmp')
      assert.deepEqual(readFileSync(manifestFile), manifestA, 'manifest 不变')
      const failed = eventsOf(pushes).find((e) => {
        const p = e.payload as Record<string, unknown> | null
        return e.kind === 'system' && p != null && typeof p === 'object' && p['type'] === 'repo-wiki/failed'
      })
      assert.equal((failed!.payload as { runId: string }).runId, gB, 'repo-wiki/failed 叙事对齐本次 runId')
      assert.deepEqual(
        reviseEvents(pushes, '00').map((x) => [x.p.op, x.p.before, x.p.after]),
        [
          ['initial', undefined, md('A0')],
          ['regenerate', md('A0'), md('B0')],
        ],
        '先上链留底：失败那次修订的 before 仍在链上',
      )
      assert.equal(reviseEvents(pushes, '01').length, 2)
      const h = await env.history('00')
      assert.equal(h.pristine, true, '盘页 = 最近修订的 before（已留底未落盘）→ 仍属留底态')
      await assert.rejects(() => env.rollback('00', reviseEvents(pushes, '00')[1]!.seq), /无需回滚/, '盘面已是该修订前版本')

      // 解除故障后重生成成功
      await env.generate()
      assert.equal(readPage('00'), md('C0'))
      assert.equal(reviseEvents(pushes, '00').length, 3)
      assert.equal(manifest().pages[0]!.chars, md('C0').length)
    } finally {
      svc.dispose()
      await closeServer(sse.server)
    }
  }))

test('zb59-3 故障注入：回滚落盘失败 → 链上 rollback 叙事已在、盘页不动、无残留 tmp、manifest 不变；解除后可再次回滚', () =>
  withKey(async () => {
    const sse = await startScriptedSse([...GENERATION, OUTLINE, md('B0'), md('B1')])
    const env = await makeWikiEnv(sse)
    const { svc, pushes, readPage, manifestFile } = env
    try {
      await env.generate()
      await env.generate()
      const seqB0 = reviseEvents(pushes, '00')[1]!.seq
      const manifestB = readFileSync(manifestFile)
      const restore = failRenameTo(join('pages', '00.md'))
      try {
        await assert.rejects(() => env.rollback('00', seqB0), /EPERM/)
      } finally {
        restore()
      }
      assert.equal(readPage('00'), md('B0'), '回滚落盘失败：盘页保持原文')
      assert.deepEqual(readdirSync(join(env.dir, 'pages')).sort(), ['00.md', '01.md'], '无残留 tmp')
      assert.deepEqual(readFileSync(manifestFile), manifestB, 'manifest 不变')
      const ev = reviseEvents(pushes, '00')
      assert.equal(ev.length, 3)
      assert.deepEqual([ev[2]!.p.op, ev[2]!.p.before, ev[2]!.p.after], ['rollback', md('B0'), md('A0')], '补偿叙事已上链（先上链后落盘）')
      const h = await env.history('00')
      assert.equal(h.pristine, true, '盘页 = 最近修订的 before → 仍属留底态，不被写失败锁死')
      const rb = await env.rollback('00', seqB0)
      assert.equal(readPage('00'), md('A0'))
      assert.equal(rb.chars, md('A0').length)
      assert.equal(reviseEvents(pushes, '00').length, 4, '两次尝试各留一条 rollback 叙事（append-only，不改写）')
      assert.equal(env.manifest().pages[0]!.chars, md('A0').length, 'manifest 字数同步')
    } finally {
      svc.dispose()
      await closeServer(sse.server)
    }
  }))

test('zb59-4 生成进行中：回滚一律拒绝（等生成收口）', () =>
  withKey(async () => {
    const sse = await startScriptedSse([...GENERATION, ...GENERATION], GENERATION.length)
    const env = await makeWikiEnv(sse)
    const { svc, pushes, ws, sessionId, readPage } = env
    try {
      await env.generate()
      const g2 = (await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId })) as { runId: string }
      for (const deadline = Date.now() + 5000; sse.requests() <= GENERATION.length; ) {
        if (Date.now() > deadline) throw new Error('第二次生成的首个 LLM 请求未发出')
        await new Promise((r) => setTimeout(r, 10))
      }
      await assert.rejects(() => env.rollback('00', 1), /生成进行中/)
      assert.equal(readPage('00'), md('A0'))
      sse.release()
      await waitForDone(pushes, g2.runId)
    } finally {
      sse.release()
      svc.dispose()
      await closeServer(sse.server)
    }
  }))

test('zb59-7 rename 有界重试与 manifest 原子替换：瞬时 EPERM 重试后成功；manifest 替换持续失败 → 报错、在册 manifest 不变、无残留 tmp', () =>
  withKey(async () => {
    const sse = await startScriptedSse([...GENERATION, OUTLINE, md('B0'), md('B1'), OUTLINE, md('C0'), md('C1'), OUTLINE, md('D0'), md('D1')])
    const env = await makeWikiEnv(sse)
    const { svc, pushes, ws, sessionId, readPage, manifestFile, manifest } = env
    try {
      await env.generate()
      // ① 瞬时占用：首次 rename 抛 EPERM、重试即成——生成照常收口
      flakyRenameTo(join('pages', '00.md'), 1)
      try {
        await env.generate()
      } finally {
        mock.restoreAll()
        syncBuiltinESMExports()
      }
      assert.equal(readPage('00'), md('B0'), '瞬时 EPERM 经有界重试后替换成功')
      assert.deepEqual(readdirSync(join(env.dir, 'pages')).sort(), ['00.md', '01.md'], '无残留 tmp')
      assert.equal(reviseEvents(pushes, '00').length, 2)

      // ② manifest 替换持续失败：生成报错；在册 manifest 保持上一版完整原文；无残留 tmp；
      //    页替换先于 manifest（多页非事务）——已替换页各自有链上留底，不丢版本
      const manifestBefore = readFileSync(manifestFile)
      const restore = failRenameTo('manifest.json')
      try {
        const gC = ((await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId })) as { runId: string }).runId
        const p = await waitForTerminal(pushes, gC)
        assert.equal(p.step, 'error')
        assert.match(String(p.error), /EPERM/)
      } finally {
        restore()
      }
      assert.deepEqual(readFileSync(manifestFile), manifestBefore, 'manifest.json 保持上一版（原子替换失败不留半截写）')
      assert.equal(existsSync(join(env.dir, 'manifest.json.tmp')), false, '无残留 manifest tmp')
      assert.equal(readPage('00'), md('C0'), '页已替换（先于 manifest）')
      assert.equal(reviseEvents(pushes, '00').length, 3, '已替换页的留底在链上')
      assert.equal((await env.history('00')).pristine, true)
      // 解除后重生成即恢复同步
      await env.generate()
      assert.equal(readPage('00'), md('D0'))
      assert.equal(manifest().pages[0]!.chars, md('D0').length, 'manifest 与盘页恢复同步')
    } finally {
      svc.dispose()
      await closeServer(sse.server)
    }
  }))

test('zb59-8 已删除会话：版本历史按空链处理（JSONL 保留但不供版本历史）——历史不可见、不可回滚、盘页不动', () =>
  withKey(async () => {
    const sse = await startScriptedSse([...GENERATION, OUTLINE, md('B0'), md('B1')])
    const env = await makeWikiEnv(sse)
    const { svc, ws, sessionId, readPage } = env
    try {
      await env.generate()
      await env.generate()
      const rowsAlive = (await env.history('00')).rows
      assert.equal(rowsAlive.length, 2, '前提：删除前版本历史 2 条')
      await svc.dispatch('session:delete', { workspaceId: ws.id, sessionId })
      const h = await env.history('00')
      assert.deepEqual([h.writable, h.rows], [false, []], '已删除会话 = 空链')
      await assert.rejects(() => env.revision('00', rowsAlive[1]!.seq), /修订记录不存在/)
      await assert.rejects(() => env.rollback('00', rowsAlive[1]!.seq), /不在可续写状态/)
      assert.equal(readPage('00'), md('B0'), '盘页不动')
    } finally {
      svc.dispose()
      await closeServer(sse.server)
    }
  }))

// ==================== 纯函数面 ====================

test('zb59-5 纯函数：修订事件构造（initial 无 before 键）/ 链筛选与排序 / 回滚判定全分支 / 快照不带 undefined 键 / 条目还原', () => {
  const A = '# A\n正文A'
  const B = '# B\n正文B'
  const C = '# C\n正文C'
  assert.deepEqual(buildReviseEvent({ runId: 'r1', pageId: '00', before: null, after: A }), {
    type: 'repo-wiki/revise',
    runId: 'r1',
    pageId: '00',
    op: 'initial',
    after: A,
    afterSha256: sha256Text(A),
  })
  const snapOld = snapshotOfPage({ id: '00', title: '总览', chars: A.length })
  assert.deepEqual(snapOld, { title: '总览', chars: A.length }, '存量页条目：files / focus / sources 键缺席（不带 undefined 键）')
  assert.deepEqual(snapshotOfPage({ id: '00', title: '总览', chars: A.length, files: [], focus: '', sources: [] }), {
    title: '总览',
    chars: A.length,
    files: [],
    focus: '',
    sources: [],
  })
  assert.equal(snapshotOfPage(undefined), undefined)
  const regen = buildReviseEvent({ runId: 'r2', pageId: '00', before: A, after: B, beforePage: snapOld })
  assert.deepEqual(regen, {
    type: 'repo-wiki/revise',
    runId: 'r2',
    pageId: '00',
    op: 'regenerate',
    before: A,
    after: B,
    beforeSha256: sha256Text(A),
    afterSha256: sha256Text(B),
    beforePage: snapOld,
  })
  assert.equal('beforePage' in buildReviseEvent({ runId: 'r2', pageId: '00', before: A, after: B }), false, '无快照 = 键缺席')

  // 链筛选：乱序 seq / 他页 / 字符串 payload / 畸形记录（未知 op / after 非串 / 缺 runId / 非 system）
  const raw: Array<{ seq: number; kind: string; payload: unknown }> = [
    { seq: 5, kind: 'system', payload: { ...regen, beforePage: { title: 'T', chars: 3 } } },
    { seq: 9, kind: 'system', payload: { type: 'repo-wiki/revise', runId: 'r3', pageId: '00', op: 'rollback', before: C, after: A, afterSha256: sha256Text(A) } },
    { seq: 2, kind: 'system', payload: buildReviseEvent({ runId: 'r1', pageId: '00', before: null, after: A }) },
    { seq: 3, kind: 'system', payload: { type: 'repo-wiki/revise', runId: 'r9', pageId: '01', op: 'initial', after: 'X', afterSha256: 'x' } },
    { seq: 4, kind: 'system', payload: 'repo-wiki/revise' },
    { seq: 6, kind: 'system', payload: { type: 'repo-wiki/revise', runId: 'r4', pageId: '00', op: 'mystery', after: 'Y', afterSha256: 'y' } },
    { seq: 7, kind: 'system', payload: { type: 'repo-wiki/revise', runId: 'r5', pageId: '00', op: 'initial', after: 42, afterSha256: 'y' } },
    { seq: 8, kind: 'system', payload: { type: 'repo-wiki/revise', pageId: '00', op: 'initial', after: 'Y', afterSha256: 'y' } },
    { seq: 10, kind: 'assistant', payload: { type: 'repo-wiki/revise', runId: 'r6', pageId: '00', op: 'initial', after: 'Y', afterSha256: 'y' } },
  ]
  const chain = raw.map((e, i) => ({ ...e, ts: 1000 + i }))
  const revs = reviseHistoryOf(chain, '00')
  assert.deepEqual(revs.map((r) => r.seq), [2, 5, 9], 'seq 升序；畸形与他页记录跳过')
  assert.deepEqual(revs.map((r) => r.op), ['initial', 'regenerate', 'rollback'])
  assert.equal('before' in revs[0]!, false)
  assert.equal(revs[2]!.beforeSha256, sha256Text(C), 'beforeSha256 由 before 原文重算（不信任链上散列字段）')
  const tampered = reviseHistoryOf(
    [
      {
        seq: 1,
        ts: 1,
        kind: 'system',
        payload: { type: 'repo-wiki/revise', runId: 'r', pageId: '00', op: 'regenerate', before: C, after: A, beforeSha256: 'feedface', afterSha256: sha256Text(A) },
      },
    ],
    '00',
  )
  assert.equal(tampered[0]!.beforeSha256, sha256Text(C), '链上 beforeSha256 写错也不采信——按 before 原文重算')
  assert.deepEqual(revs[1]!.beforePage, { title: 'T', chars: 3 })
  assert.deepEqual(reviseHistoryOf(chain, '01').map((r) => r.seq), [3])
  // 链上 afterSha256 如实保留（不重算不改写）；散列与正文不符 → 不算留底态（回滚自然被拒——安全侧）
  const bogus = reviseHistoryOf(
    [{ seq: 1, ts: 1, kind: 'system', payload: { type: 'repo-wiki/revise', runId: 'r', pageId: '00', op: 'initial', after: A, afterSha256: 'deadbeef' } }],
    '00',
  )
  assert.equal(bogus[0]!.afterSha256, 'deadbeef')
  assert.equal(diskIsRecorded(bogus, sha256Text(A)), false, '散列不符的记录不构成留底')
  assert.deepEqual(historyRowsOf(revs).map((r) => Object.keys(r)), [
    ['seq', 'ts', 'op', 'runId', 'afterChars', 'afterSha256'],
    ['seq', 'ts', 'op', 'runId', 'beforeChars', 'beforeSha256', 'afterChars', 'afterSha256'],
    ['seq', 'ts', 'op', 'runId', 'beforeChars', 'beforeSha256', 'afterChars', 'afterSha256'],
  ])

  // 回滚判定全分支
  const errorOf = (r: RollbackPlan): string => {
    assert.ok(!r.ok)
    return r.error
  }
  assert.match(errorOf(planRollback([], 1, A)), /没有该页的修订记录/)
  assert.match(errorOf(planRollback(revs, 7, A)), /目标修订不存在/)
  assert.match(errorOf(planRollback(revs, 2, A)), /初版/)
  assert.match(errorOf(planRollback(revs, 5, null)), /页文件缺失/)
  assert.match(errorOf(planRollback(revs, 5, B)), /外部修改/, '盘页既不等于最近修订的 after（A）也不等于其 before（C）')
  assert.deepEqual(planRollback(revs, 5, C), { ok: true, target: revs[1], targetMd: A, noop: false }, '当前 = 最近修订的 before（已留底未落盘 / 被原样还原）→ 允许回滚')
  assert.deepEqual(planRollback(revs, 5, A), { ok: true, target: revs[1], targetMd: A, noop: true })
  assert.deepEqual(planRollback(revs, 9, A), { ok: true, target: revs[2], targetMd: C, noop: false }, '撤销回滚：目标 = 那次回滚补偿叙事的 before')
  const two = revs.slice(0, 2)
  assert.deepEqual(planRollback(two, 5, A), { ok: true, target: revs[1], targetMd: A, noop: true }, '已是目标版本 = noop')
  assert.deepEqual(planRollback(two, 5, B), { ok: true, target: revs[1], targetMd: A, noop: false })

  // 留底判定
  assert.equal(diskIsRecorded([], sha256Text(A)), false)
  assert.equal(diskIsRecorded(revs, null), false)
  assert.equal(diskIsRecorded(two, sha256Text(B)), true, '= 最近修订的 after')
  assert.equal(diskIsRecorded(two, sha256Text(A)), true, '= 最近修订的 before')
  assert.equal(diskIsRecorded(two, sha256Text(C)), false)
  assert.equal(diskIsRecorded(revs.slice(0, 1), sha256Text(A)), true)
  assert.equal(diskIsRecorded(revs.slice(0, 1), sha256Text(B)), false)

  // 条目还原
  const src = { id: 's1', path: 'README.md', sha256: 'h1' }
  assert.deepEqual(
    pageEntryAfterRollback({ id: '00', title: '现标题', chars: 99 }, A, { title: '总览', chars: 9, files: ['README.md'], focus: '', sources: [src] }),
    { id: '00', title: '总览', chars: A.length, files: ['README.md'], focus: '', sources: [src] },
  )
  assert.deepEqual(pageEntryAfterRollback({ id: '00', title: '现标题', chars: 99 }, C, undefined), { id: '00', title: 'C', chars: C.length }, '无快照：标题取正文首行，血缘键缺席（不编造）')
  assert.deepEqual(pageEntryAfterRollback({ id: '00', title: '现标题', chars: 99 }, '无标题正文', undefined), { id: '00', title: '现标题', chars: '无标题正文'.length })

  assert.equal(pageTitleOf('# 标题 \n正文'), '标题')
  assert.equal(pageTitleOf('正文\n# 后标题\n'), '后标题')
  assert.equal(pageTitleOf('# ' + 'x'.repeat(80)), 'x'.repeat(60), '标题 ≤60 字符')
  assert.equal(pageTitleOf('# \n正文'), null)
  assert.equal(pageTitleOf('## 二级\n正文'), null, '只认一级标题')
  assert.equal(pageTitleOf('无标题正文'), null)
})

// ==================== IPC 契约 ====================

test('zb59-6 IPC 契约：history / revision / rollback 三通道在册（preload ↔ main 配对由 zb19-gates 门禁覆盖）', () => {
  assert.equal(IpcChannel.RepoWikiHistory, 'repoWiki:history')
  assert.equal(IpcChannel.RepoWikiRevision, 'repoWiki:revision')
  assert.equal(IpcChannel.RepoWikiRollback, 'repoWiki:rollback')
})
