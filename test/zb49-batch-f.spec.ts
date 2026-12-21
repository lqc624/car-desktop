/**
 * zb49 · 批 F（0.31.0 / ZS-17）列表性能：索引侧车缓存
 *
 * 红测先行（落码前应全红——sessions.ts 尚无侧车导出）。
 * 口径：
 *  - 侧车 = <workspace>/.car/session-list-cache.json（派生缓存；损坏/残缺条目即重建，不阻塞会话面）；
 *  - 条目 {size, mtimeMs, eventCount, updatedAt, headSeq, lastKind, …}：读路径 stat（size/mtime）
 *    对拍，命中不读内容；任一漂移即重读该文件；冷启动一次性建账；
 *  - 写路径（句柄 sink：store.append 之后）按行同步维护条目——追加前盘面 size 与条目基线不符
 *    （外部写过）即作废条目，下次列表重建；禁在陈旧基线上累加；
 *  - 列表结果与逐行派生（旧算法）逐字段一致。
 */
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  SESSION_LIST_CACHE_FILE,
  defaultSessionTitle,
  listSessions,
  noteSessionAppended,
  readSessionListCache,
  resetSessionListCache,
  sessionStoragePlan,
  sessionInfo,
  sessionListCachePath,
  sessionListCacheStats,
  writeSessionIndex,
  type SessionIndexFile,
  type SessionListCacheEntry,
} from '../src/host-core/sessions.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { IpcPushTopic, type SessionEventDTO, type SessionEventPush, type SessionInfo, type WorkspaceInfo } from '../src/shared/ipc-contract.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb49-${label}-`))
}

const BASE_TS = 1_760_000_000_000
const line = (seq: number, kind: string, payload: unknown, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ seq, ts: BASE_TS + seq * 1000, kind, payload, hash: 'h' + seq, ...extra })

interface Fixture {
  root: string
  wsId: string
  plan: ReturnType<typeof sessionStoragePlan>
  file: (sid: string) => string
}

function fixture(label: string): Fixture {
  const root = tmpDir(label)
  mkdirSync(join(root, '.car', 'sessions'), { recursive: true })
  const wsId = 'ws1'
  return { root, wsId, plan: sessionStoragePlan(root, wsId, { dataRoot: null, dataRootHistory: [] }), file: (sid) => join(root, '.car', 'sessions', sid + '.jsonl') }
}

/** 旧算法参照（逐行派生——落码前 sessionInfo 的算法原文语义；侧车结果须与之逐字段一致） */
function referenceInfo(fx: Fixture, sid: string): Pick<SessionInfo, 'eventCount' | 'headSeq' | 'lastEventAt' | 'parentSessionId'> & { firstUser: boolean; autoTitle: string | null } {
  const text = readFileSync(fx.file(sid), 'utf8')
  const lines = text.split('\n').filter((l) => l.trim().length > 0)
  let headSeq: number | null = null
  let lastEventAt: number | null = null
  let parentSessionId: string | null = null
  let firstUserText: string | null = null
  for (const l of lines) {
    let ev: { seq?: unknown; ts?: unknown; kind?: string; payload?: unknown; meta?: Record<string, unknown> | null } | null = null
    try {
      ev = JSON.parse(l)
    } catch { /* 行不可解析 = 不计入派生面 */ }
    if (!ev) continue
    if (typeof ev.seq === 'number') headSeq = ev.seq
    if (typeof ev.ts === 'number') lastEventAt = ev.ts
    if (parentSessionId === null && ev.kind === 'system') {
      const first = ev.payload as Record<string, unknown> | null
      if (first?.['type'] === 'session-start' && typeof first['parentSessionId'] === 'string') parentSessionId = first['parentSessionId']
    }
    const driven = ev.meta?.['source'] === 'continuation' || ev.meta?.['source'] === 'wrapup'
    if (firstUserText === null && ev.kind === 'user' && typeof ev.payload === 'string' && !driven) firstUserText = ev.payload
  }
  const squashed = (firstUserText ?? '').replace(/\s+/g, ' ').trim()
  return { eventCount: lines.length, headSeq, lastEventAt, parentSessionId, firstUser: firstUserText !== null, autoTitle: squashed ? squashed : null }
}

function seed(fx: Fixture): void {
  writeFileSync(fx.file('A'), [line(0, 'system', { type: 'session-start', workspaceId: fx.wsId }), line(1, 'user', '帮我看一下登录页的样式问题'), line(2, 'assistant', '好的', { turnId: 'T1' }), line(3, 'toolResult', { ok: true }, { turnId: 'T1' }), line(4, 'turnEnd', { reason: 'done' }, { turnId: 'T1' })].join('\n') + '\n', 'utf8')
  writeFileSync(fx.file('B'), [line(0, 'system', { type: 'session-start', workspaceId: fx.wsId }), line(1, 'runtime', 'note')].join('\n') + '\n', 'utf8')
  writeFileSync(fx.file('C'), [line(0, 'system', { type: 'session-start', workspaceId: fx.wsId }), line(1, 'user', '   '), line(2, 'assistant', 'x')].join('\n') + '\n', 'utf8')
  const idx: SessionIndexFile = { sessions: { C: { title: '手工标题', pinned: true } } }
  writeSessionIndex(fx.root, idx)
}

// ──────────────── F1 冷启动建账 / 命中 / 漂移 ────────────────

test('zb49-1 F1 冷启动建账: 首次列表逐文件读内容建侧车（size/mtime 对拍基准 + eventCount/updatedAt/headSeq/lastKind），列表结果与逐行派生逐字段一致', () => {
  const fx = fixture('cold')
  seed(fx)
  const list = listSessions(fx.root, fx.wsId, fx.plan)
  assert.equal(list.length, 3)
  for (const sid of ['A', 'B', 'C']) {
    const row = list.find((s) => s.sessionId === sid)!
    const ref = referenceInfo(fx, sid)
    assert.equal(row.eventCount, ref.eventCount, `${sid} eventCount`)
    assert.equal(row.headSeq, ref.headSeq, `${sid} headSeq`)
    assert.equal(row.lastEventAt, ref.lastEventAt, `${sid} lastEventAt`)
    assert.equal(row.createdAt, statSync(fx.file(sid)).birthtimeMs, `${sid} createdAt`)
  }
  assert.equal(list.find((s) => s.sessionId === 'A')!.title, '帮我看一下登录页的样式问题', '自动标题 = 首条 user 消息')
  assert.equal(list.find((s) => s.sessionId === 'A')!.titleAuto, true)
  // 2026-12-21 会话命名：无 user 消息 = 默认名（创建时刻）——旧口径「未命名会话」
  assert.equal(list.find((s) => s.sessionId === 'B')!.title, defaultSessionTitle(statSync(fx.file('B')).birthtimeMs), '无 user 消息 = 默认名（创建时刻）')
  assert.match(list.find((s) => s.sessionId === 'B')!.title, /^会话 \d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(list.find((s) => s.sessionId === 'B')!.titleAuto, undefined)
  assert.equal(list.find((s) => s.sessionId === 'C')!.title, '手工标题', '索引标题优先')
  assert.equal(list.find((s) => s.sessionId === 'C')!.titleAuto, undefined, '手工标题不标 titleAuto')
  assert.equal(list.find((s) => s.sessionId === 'C')!.pinned, true)

  const cachePath = sessionListCachePath(fx.root)
  assert.equal(cachePath, join(fx.root, '.car', SESSION_LIST_CACHE_FILE))
  assert.equal(cachePath, join(fx.root, '.car', 'session-list-cache.json'), '侧车落在工作区 .car/（与索引面同目录）')
  const cache = readSessionListCache(fx.root)
  assert.equal(cache.version, 1)
  for (const sid of ['A', 'B', 'C']) {
    const e = cache.sessions[sid] as SessionListCacheEntry | undefined
    assert.ok(e, `侧车应有 ${sid} 条目`)
    const st = statSync(fx.file(sid))
    const ref = referenceInfo(fx, sid)
    assert.equal(e.size, st.size, `${sid} size`)
    assert.equal(e.mtimeMs, st.mtimeMs, `${sid} mtimeMs`)
    assert.equal(e.eventCount, ref.eventCount)
    assert.equal(e.headSeq, ref.headSeq)
    assert.equal(e.updatedAt, ref.lastEventAt)
  }
  assert.equal(cache.sessions['A']!.lastKind, 'turnEnd', 'lastKind = 链尾事件种类')
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 3, hits: 0 }, '冷启动逐文件读内容一次')
})

test('zb49-2 F1 命中不读内容: 无漂移再列表只 stat（内容读次数不增、结果不变）；size 与 mtime 均未漂移即判命中', () => {
  const fx = fixture('warm')
  seed(fx)
  // 对拍规则的可观察面需要 mtime 可复现：先把 A 的 mtime 拨到整秒（NTFS 整毫秒值可精确回拨）
  const FIXED = new Date(1_700_000_000_000)
  utimesSync(fx.file('A'), FIXED, FIXED)
  const first = listSessions(fx.root, fx.wsId, fx.plan)
  const second = listSessions(fx.root, fx.wsId, fx.plan)
  assert.deepEqual(second, first, '两次列表结果逐字段一致')
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 3, hits: 3 }, '第二次列表零内容读、三命中')

  // 同字节数内容替换 + mtime 拨回同一整秒 = size/mtime 均未漂移 → 命中（不读内容 → 仍返回旧自动标题）
  const p = fx.file('A')
  const original = readFileSync(p, 'utf8')
  const replaced = original.replace('帮我看一下登录页的样式问题', '帮我看一下注册页的样式问题')
  assert.equal(Buffer.byteLength(replaced), Buffer.byteLength(original), '替换文案须与原文同字节数')
  writeFileSync(p, replaced, 'utf8')
  utimesSync(p, FIXED, FIXED)
  const third = listSessions(fx.root, fx.wsId, fx.plan)
  assert.equal(third.find((s) => s.sessionId === 'A')!.title, '帮我看一下登录页的样式问题', 'size/mtime 未漂移 → 命中缓存')
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 3, hits: 6 })
})

test('zb49-3 F1 漂移重读: 外部追加（size 变）→ 只重读该文件并刷新条目；仅 mtime 漂移 / 仅 size 漂移 → 同样重读；重读后回到命中', () => {
  const fx = fixture('drift')
  seed(fx)
  // C 的 mtime 先拨到整秒（NTFS 整毫秒值可精确回拨——「仅 size 漂移」用例需要 mtime 原样复现）
  const FIXED = new Date(1_700_000_000_000)
  utimesSync(fx.file('C'), FIXED, FIXED)
  listSessions(fx.root, fx.wsId, fx.plan)
  // 模拟内核 CLI 等外部写者追加两行（宿主写路径钩子不经手 → 条目陈旧 → stat 对拍发现漂移）
  appendFileSync(fx.file('B'), line(2, 'user', '外部续写') + '\n' + line(3, 'assistant', 'ok') + '\n', 'utf8')
  const list = listSessions(fx.root, fx.wsId, fx.plan)
  const b = list.find((s) => s.sessionId === 'B')!
  assert.equal(b.eventCount, 4)
  assert.equal(b.headSeq, 3)
  assert.equal(b.lastEventAt, BASE_TS + 3000)
  assert.equal(b.title, '外部续写', '漂移重读后自动标题随首条 user 消息更新')
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 4, hits: 2 }, '只重读 B（A/C 命中）')
  const e = readSessionListCache(fx.root).sessions['B']!
  assert.equal(e.size, statSync(fx.file('B')).size, '条目 size 刷新为对拍后的盘面')
  assert.equal(e.mtimeMs, statSync(fx.file('B')).mtimeMs)

  // 仅 mtime 漂移（size 不变）也必须重读——对拍是 size 与 mtime 双条件
  const p = fx.file('A')
  const st = statSync(p)
  utimesSync(p, new Date(st.atimeMs - 5000), new Date(st.mtimeMs - 5000))
  const again = listSessions(fx.root, fx.wsId, fx.plan)
  assert.equal(again.find((s) => s.sessionId === 'A')!.eventCount, 5)
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 5, hits: 4 }, 'A 因 mtime 漂移重读一次；重读后条目采用新 mtime')
  assert.equal(readSessionListCache(fx.root).sessions['A']!.mtimeMs, statSync(p).mtimeMs)

  // 仅 size 漂移（mtime 原样拨回缓存值）同样必须重读——size 与 mtime 缺一不可
  const pc = fx.file('C')
  const cachedC = readSessionListCache(fx.root).sessions['C']!
  assert.equal(cachedC.mtimeMs, FIXED.getTime(), '前提：C 的缓存 mtime 是可精确回拨的整毫秒值')
  appendFileSync(pc, line(3, 'user', 'size 只变了') + '\n', 'utf8')
  utimesSync(pc, FIXED, FIXED)
  const sizeOnly = listSessions(fx.root, fx.wsId, fx.plan).find((s) => s.sessionId === 'C')!
  assert.equal(sizeOnly.eventCount, 4, 'size 变而 mtime 相同 → 重读')
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 6, hits: 6 })

  const warm = listSessions(fx.root, fx.wsId, fx.plan)
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 6, hits: 9 }, '重读后回到命中')
  assert.equal(warm.length, 3)
})

test('zb49-4 F1 写路径同步维护: 条目在 store.append 之后按行推进（eventCount/headSeq/updatedAt/lastKind/首条 user 自动标题）；撕裂尾粘行不加计数；基线不符即作废条目', () => {
  const fx = fixture('writepath')
  seed(fx)
  // D：三行完整 + 一行撕裂尾（崩溃半行——内核 loadSessionLog 显式丢弃，文件不截断）
  writeFileSync(fx.file('D'), [line(0, 'system', { type: 'session-start', workspaceId: fx.wsId }), line(1, 'user', 'd1'), line(2, 'assistant', 'd2')].join('\n') + '\n' + '{"seq":3,"ts":', 'utf8')
  // E：冷建时只有驱动器代写的 user（meta.source=continuation）→ 不算用户亲手首条消息（firstUser=false）
  writeFileSync(fx.file('E'), [line(0, 'system', { type: 'session-start', workspaceId: fx.wsId }), line(1, 'user', '驱动器代写', { meta: { source: 'continuation' } })].join('\n') + '\n', 'utf8')
  // F：首条 user 是纯空白（旧算法：计入 firstUser 但无可用标题 → 未命名 + titleAuto；后续消息不替换——侧车须同口径）
  writeFileSync(fx.file('F'), [line(0, 'system', { type: 'session-start', workspaceId: fx.wsId }), line(1, 'user', '   ')].join('\n') + '\n', 'utf8')
  listSessions(fx.root, fx.wsId, fx.plan)
  const before = sessionListCacheStats(fx.root)
  assert.equal(before.contentReads, 6)

  // B（2 行，无 user）追加一行 user：先由 store 写盘，再走钩子
  const bLine = line(2, 'user', '第二个会话的首条消息')
  appendFileSync(fx.file('B'), bLine + '\n', 'utf8')
  noteSessionAppended(fx.root, 'B', fx.file('B'), bLine, JSON.parse(bLine) as SessionEventDTO)
  let list = listSessions(fx.root, fx.wsId, fx.plan)
  const b = list.find((s) => s.sessionId === 'B')!
  assert.equal(b.eventCount, 3, '钩子推进 eventCount')
  assert.equal(b.headSeq, 2)
  assert.equal(b.lastEventAt, BASE_TS + 2000)
  assert.equal(b.lastEventAt, referenceInfo(fx, 'B').lastEventAt)
  assert.equal(b.title, '第二个会话的首条消息', '首条 user 消息经钩子写入自动标题')
  assert.equal(b.titleAuto, true)
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: before.contentReads, hits: before.hits + 6 }, '写路径维护后列表全部命中（零重读）')
  const eb = readSessionListCache(fx.root).sessions['B']!
  assert.equal(eb.size, statSync(fx.file('B')).size)
  assert.equal(eb.mtimeMs, statSync(fx.file('B')).mtimeMs)
  assert.equal(eb.lastKind, 'user')

  // E：驱动器代写的 user（meta.source=continuation）不算用户亲手首条消息——经钩子追加一条真 user 后标题取真 user
  const eLine = line(2, 'user', '真正的首条消息')
  appendFileSync(fx.file('E'), eLine + '\n', 'utf8')
  noteSessionAppended(fx.root, 'E', fx.file('E'), eLine, JSON.parse(eLine) as SessionEventDTO)
  list = listSessions(fx.root, fx.wsId, fx.plan)
  const er = list.find((s) => s.sessionId === 'E')!
  assert.equal(er.eventCount, 3)
  assert.equal(referenceInfo(fx, 'E').firstUser, true, '参照：真 user 计入 firstUser')
  assert.equal(er.title, '真正的首条消息', '首条可用文本来自用户亲手消息，驱动续轮不计')
  assert.equal(er.titleAuto, true)
  // F：纯空白首条 user 经钩子再追加真 user——旧算法口径下首条 user 即基准（空白），后续不替换
  const fLine = line(2, 'user', '后来的消息')
  appendFileSync(fx.file('F'), fLine + '\n', 'utf8')
  noteSessionAppended(fx.root, 'F', fx.file('F'), fLine, JSON.parse(fLine) as SessionEventDTO)
  list = listSessions(fx.root, fx.wsId, fx.plan)
  const fr = list.find((s) => s.sessionId === 'F')!
  assert.equal(fr.eventCount, 3)
  // 2026-12-21 会话命名：空白首条 = 无可用自动标题 → 默认名（创建时刻），不再显示「未命名会话」也不标「自动」
  assert.equal(fr.title, defaultSessionTitle(statSync(fx.file('F')).birthtimeMs), '与旧算法同口径：首条 user（空白）即基准')
  assert.match(fr.title, /^会话 \d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(fr.titleAuto, undefined, '没有可用的自动标题就不标 titleAuto')
  // C：手工标题的会话追加驱动续轮 → 标题不变、不标 titleAuto
  const cLine = line(3, 'user', '驱动器代写', { meta: { source: 'wrapup' } })
  appendFileSync(fx.file('C'), cLine + '\n', 'utf8')
  noteSessionAppended(fx.root, 'C', fx.file('C'), cLine, JSON.parse(cLine) as SessionEventDTO)
  const c = listSessions(fx.root, fx.wsId, fx.plan).find((s) => s.sessionId === 'C')!
  assert.equal(c.eventCount, 4)
  assert.equal(c.title, '手工标题')
  assert.equal(c.titleAuto, undefined)

  // 撕裂尾粘行：store 追加到无换行结尾的文件 → 与半行粘成一行 → 行数不变、seq/ts 不推进（重读口径一致）
  const dLine = line(9, 'assistant', 'glued')
  appendFileSync(fx.file('D'), dLine + '\n', 'utf8')
  noteSessionAppended(fx.root, 'D', fx.file('D'), dLine, JSON.parse(dLine) as SessionEventDTO)
  const d = listSessions(fx.root, fx.wsId, fx.plan).find((s) => s.sessionId === 'D')!
  assert.equal(d.eventCount, referenceInfo(fx, 'D').eventCount, '粘行后 eventCount 与重读一致')
  assert.equal(d.eventCount, 4)
  assert.equal(d.headSeq, referenceInfo(fx, 'D').headSeq, '粘行不可解析 → headSeq 不推进')
  assert.equal(d.headSeq, 2)
  // 粘行之后文件以 \n 结尾 → 再追加即正常 +1
  const dLine2 = line(10, 'assistant', 'after-glue')
  appendFileSync(fx.file('D'), dLine2 + '\n', 'utf8')
  noteSessionAppended(fx.root, 'D', fx.file('D'), dLine2, JSON.parse(dLine2) as SessionEventDTO)
  const d2 = listSessions(fx.root, fx.wsId, fx.plan).find((s) => s.sessionId === 'D')!
  assert.equal(d2.eventCount, referenceInfo(fx, 'D').eventCount)
  assert.equal(d2.eventCount, 5)
  assert.equal(d2.headSeq, 10)
  assert.equal(d2.lastEventAt, BASE_TS + 10_000)

  // 基线不符（条目 size ≠ 追加前盘面 size——外部写过而钩子不知道）：禁在陈旧基线上累加 → 作废条目，下次列表重读
  const readsBefore = sessionListCacheStats(fx.root).contentReads
  appendFileSync(fx.file('A'), line(50, 'assistant', 'external') + '\n', 'utf8') // 外部先写一行（不经钩子）
  const aLine = line(5, 'assistant', 'after-external')
  appendFileSync(fx.file('A'), aLine + '\n', 'utf8')
  noteSessionAppended(fx.root, 'A', fx.file('A'), aLine, JSON.parse(aLine) as SessionEventDTO)
  const a = listSessions(fx.root, fx.wsId, fx.plan).find((s) => s.sessionId === 'A')!
  assert.equal(a.eventCount, referenceInfo(fx, 'A').eventCount, '基线不符 → 重读（不采用陈旧累加）')
  assert.equal(a.eventCount, 7)
  assert.equal(a.headSeq, 5, '链尾行 seq（外部行 50 在中间，不是链尾）')
  assert.equal(sessionListCacheStats(fx.root).contentReads, readsBefore + 1, '仅 A 重读一次')
})

test('zb49-5 F1 侧车容错: 损坏/残缺侧车按空重建（列表不抛、结果正确）；无条目的会话钩子不建条目，下次列表建账；sessionInfo 同走侧车', () => {
  const fx = fixture('corrupt')
  seed(fx)
  writeFileSync(sessionListCachePath(fx.root), '{ not json', 'utf8')
  const list = listSessions(fx.root, fx.wsId, fx.plan)
  assert.equal(list.length, 3)
  assert.equal(list.find((s) => s.sessionId === 'A')!.eventCount, 5)
  const cache = readSessionListCache(fx.root)
  assert.equal(cache.version, 1, '损坏侧车重建后写回合法形态')
  assert.ok(cache.sessions['A'])

  // 条目字段残缺（旧版本 / 手改）→ 冷启动读盘即剔除，视同无条目重建
  const fx2 = fixture('partial')
  seed(fx2)
  writeFileSync(sessionListCachePath(fx2.root), JSON.stringify({ version: 1, sessions: { A: { eventCount: 99 } } }), 'utf8')
  const again = listSessions(fx2.root, fx2.wsId, fx2.plan)
  assert.equal(again.find((s) => s.sessionId === 'A')!.eventCount, 5)
  assert.equal(readSessionListCache(fx2.root).sessions['A']!.eventCount, 5)

  // 对拍值正确但字段残缺（size/mtime 对得上、eventCount 伪造、缺 tailNl/firstUser）→ 仍剔除重建，禁采信
  const fx3 = fixture('partial2')
  seed(fx3)
  const stB = statSync(fx3.file('B'))
  writeFileSync(sessionListCachePath(fx3.root), JSON.stringify({ version: 1, sessions: { B: { size: stB.size, mtimeMs: stB.mtimeMs, eventCount: 99 } } }), 'utf8')
  const partial = listSessions(fx3.root, fx3.wsId, fx3.plan).find((s) => s.sessionId === 'B')!
  assert.equal(partial.eventCount, 2, '残缺条目不采信——重读为准')
  assert.equal(sessionListCacheStats(fx3.root).contentReads, 3)

  // 新会话尚无条目：钩子不建（无从得知基线）→ 下次列表冷建
  writeFileSync(fx.file('N'), line(0, 'system', { type: 'session-start', workspaceId: fx.wsId }) + '\n', 'utf8')
  const nLine = line(1, 'user', '新会话')
  appendFileSync(fx.file('N'), nLine + '\n', 'utf8')
  noteSessionAppended(fx.root, 'N', fx.file('N'), nLine, JSON.parse(nLine) as SessionEventDTO)
  assert.equal(readSessionListCache(fx.root).sessions['N'], undefined, '无基线不建条目')
  const withN = listSessions(fx.root, fx.wsId, fx.plan).find((s) => s.sessionId === 'N')!
  assert.equal(withN.eventCount, 2)
  assert.equal(withN.title, '新会话')
  assert.equal(readSessionListCache(fx.root).sessions['N']!.eventCount, 2)

  // sessionInfo（单会话元信息）同走侧车：命中不读内容
  const reads = sessionListCacheStats(fx.root).contentReads
  const info = sessionInfo(fx.root, fx.wsId, 'A', fx.plan)
  assert.equal(info.eventCount, 5)
  assert.equal(info.title, '帮我看一下登录页的样式问题')
  assert.equal(sessionListCacheStats(fx.root).contentReads, reads, 'sessionInfo 命中侧车零重读')

  // 冷启动（进程内副本下线 → 从侧车读盘）：零内容读、全部命中
  resetSessionListCache(fx.root)
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 0, hits: 0 }, '副本下线后计数归零')
  const coldStart = listSessions(fx.root, fx.wsId, fx.plan)
  assert.equal(coldStart.length, 4)
  assert.deepEqual(sessionListCacheStats(fx.root), { contentReads: 0, hits: 4 }, '侧车在位的冷启动 = 只 stat，零内容读')
  assert.equal(coldStart.find((s) => s.sessionId === 'A')!.title, '帮我看一下登录页的样式问题')
  // 会话不存在仍 fail-visible
  assert.throws(() => sessionInfo(fx.root, fx.wsId, 'nope', fx.plan), /CAR-E-DESKTOP: 会话不存在（nope）/)
})

test('zb49-6 F1 冻结原地/删除态/剪枝: 多扫描目录同 id 主档优先且对拍主档文件；索引删除态仍跳过；文件消失的条目被剪枝', () => {
  const root = tmpDir('frozen')
  const dataRoot = tmpDir('data')
  const wsId = 'wsF'
  const legacy = join(root, '.car', 'sessions')
  mkdirSync(legacy, { recursive: true })
  // 主档（数据根）：X 新档 4 行；旧档（冻结原地）：X 旧 2 行、Y 仅旧档
  const seg = join(dataRoot, `${root.split(/[\\/]/).pop()}_${wsId}`, 'sessions')
  mkdirSync(seg, { recursive: true })
  const plan = sessionStoragePlan(root, wsId, { dataRoot, dataRootHistory: [] })
  assert.equal(plan.primary, seg)
  writeFileSync(join(seg, 'X.jsonl'), [line(0, 'system', { type: 'session-start', workspaceId: wsId }), line(1, 'user', '主档首条'), line(2, 'assistant', 'a'), line(3, 'turnEnd', {}, { turnId: 'T1' })].join('\n') + '\n', 'utf8')
  writeFileSync(join(legacy, 'X.jsonl'), [line(0, 'system', { type: 'session-start', workspaceId: wsId }), line(1, 'user', '旧档首条')].join('\n') + '\n', 'utf8')
  writeFileSync(join(legacy, 'Y.jsonl'), [line(0, 'system', { type: 'session-start', workspaceId: wsId, parentSessionId: 'X' }), line(1, 'assistant', 'y')].join('\n') + '\n', 'utf8')
  writeSessionIndex(root, { sessions: { Y: { deleted: true, deletedWithParent: 'X' } } })

  const list = listSessions(root, wsId, plan)
  assert.deepEqual(list.map((s) => s.sessionId), ['X'], '同 id 主档优先；索引删除态跳过')
  assert.equal(list[0]!.eventCount, 4, '取主档文件')
  assert.equal(list[0]!.title, '主档首条')
  const cache = readSessionListCache(root)
  assert.equal(cache.sessions['X']!.size, statSync(join(seg, 'X.jsonl')).size, '对拍基准 = 主档文件')
  assert.equal(cache.sessions['Y'], undefined, '索引删除态会话不进列表也不读内容——无条目')

  // 主档文件消失 → 退回旧档文件（对拍基准随之切换）
  rmSync(join(seg, 'X.jsonl'))
  const after = listSessions(root, wsId, plan)
  assert.equal(after.find((s) => s.sessionId === 'X')!.eventCount, 2, '主档消失 → 退回旧档文件')
  assert.equal(readSessionListCache(root).sessions['X']!.size, statSync(join(legacy, 'X.jsonl')).size)
  // 文件消失 → 条目剪枝（侧车不无限增长）：删掉在列的旧档 X 与已删态的 Y
  rmSync(join(legacy, 'X.jsonl'))
  rmSync(join(legacy, 'Y.jsonl'))
  const pruned = listSessions(root, wsId, plan)
  assert.equal(pruned.length, 0)
  assert.equal(readSessionListCache(root).sessions['X'], undefined, '文件消失的在列条目被剪枝')
  assert.equal(readSessionListCache(root).sessions['Y'], undefined, '从未建账的删除态会话无条目')
  assert.deepEqual(sessionListCacheStats(root), { contentReads: 2, hits: 0 }, '主档 X 建账一次 → 主档消失后旧档 X 重读一次 → 文件全消失后零命中')
})

// ──────────────── F1 宿主级：句柄 sink 写路径钩子装配 ────────────────

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
}

/** 零工具脚本模型：首请求即收口 */
async function makeEnv(): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: async () => ({ stopReason: 'stop', text: 'done' }) })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, pushes }
}

const eventsOf = (env: Env): SessionEventDTO[] =>
  env.pushes
    .filter((m) => m.topic === IpcPushTopic.SessionEvent && (m.payload as SessionEventPush).sessionId === env.sess.sessionId)
    .map((m) => (m.payload as SessionEventPush).event)

async function waitFor<T>(get: () => T | undefined | null, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = get()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('zb49-7 F1 宿主级写路径: 回合落链经句柄 sink 钩子同步维护侧车（落盘后可观测），列表零重读且与链等长/自动标题正确', async () => {
  const env = await makeEnv()
  try {
    // session:create 经 sessionInfo 建账（session-start 1 行）；落盘走去抖 → 等侧车文件可观测
    await waitFor(() => readSessionListCache(env.root).sessions[env.sess.sessionId], 'session:create 建账落盘')
    assert.equal(readSessionListCache(env.root).sessions[env.sess.sessionId]!.eventCount, 1)
    const readsAtCreate = sessionListCacheStats(env.root).contentReads
    assert.equal(readsAtCreate, 1, '新建时只读一次内容建账')

    const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '帮我把登录页样式修一下' })) as { turnId: string }
    await waitFor(() => eventsOf(env).find((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId), '回合收口')
    const chain = eventsOf(env)
    const head = chain[chain.length - 1]!

    // 写路径维护落盘（去抖刷新）——未经列表调用即可在侧车上观测
    const flushed = await waitFor(() => {
      const e = readSessionListCache(env.root).sessions[env.sess.sessionId]
      return e && e.headSeq === head.seq ? e : undefined
    }, '侧车条目随回合推进')
    assert.equal(flushed.eventCount, chain.length, '条目 eventCount == 链全长')
    assert.equal(flushed.updatedAt, head.ts)
    assert.equal(flushed.lastKind, 'turnEnd')
    assert.equal(flushed.size, statSync(join(env.root, '.car', 'sessions', env.sess.sessionId + '.jsonl')).size)

    const list = (await env.svc.dispatch('session:list', { workspaceId: env.ws.id })) as SessionInfo[]
    const row = list.find((s) => s.sessionId === env.sess.sessionId)!
    assert.equal(row.eventCount, chain.length, '列表 eventCount == 链全长')
    assert.equal(row.headSeq, head.seq)
    assert.equal(row.lastEventAt, head.ts)
    assert.equal(row.title, '帮我把登录页样式修一下', '自动标题来自首条 user 消息')
    assert.equal(row.titleAuto, true)
    assert.equal(sessionListCacheStats(env.root).contentReads, readsAtCreate, '回合期间的追加全部由钩子维护——列表零重读')
  } finally {
    await env.svc.dispatch('session:close', { workspaceId: env.ws.id, sessionId: env.sess.sessionId }).catch(() => undefined)
  }
})

test('zb49-8 F1 接线静态门: SessionHandleDeps.onAppended 可选钩子在 store.append 之后调用；service depsFor / 子代理 deps 装配钩子', () => {
  const read = (p: string): string => readFileSync(join(import.meta.dirname, '..', p), 'utf8')
  const handle = read('src/host-core/session-handle.ts')
  assert.match(handle, /onAppended\?: \(workspaceRoot: string, sessionId: string, file: string, line: string, event: SessionEventDTO\) => void/, 'deps 契约声明')
  const sinkIdx = handle.indexOf('this.store.append(line)')
  const hookIdx = handle.indexOf('this.deps.onAppended?.(')
  assert.ok(sinkIdx > 0 && hookIdx > sinkIdx, '钩子在 store.append 之后（此刻 stat 即盘面真相）')
  const svc = read('src/host-core/service.ts')
  assert.match(svc, /onAppended: \(workspaceRoot, sid, file, line, event\) => noteSessionAppended\(workspaceRoot, sid, file, line, event\)/, 'depsFor 装配')
  assert.match(svc, /onAppended: \(sid, file, line, event\) => noteSessionAppended\(root, sid, file, line, event\)/, '子代理 deps 装配')
  const sub = read('src/host-core/subagent.ts')
  assert.match(sub, /onAppended\?: \(sessionId: string, file: string, line: string, event: SessionEventDTO\) => void/, '子代理 deps 契约声明')
  assert.match(sub, /this\.deps\.onAppended\?\.\(subagentId, store\.path, line, event\)/, '子链 sink 在 store.append 之后调钩子')
  const sessions = read('src/host-core/sessions.ts')
  assert.match(sessions, /export function noteSessionAppended\(/, '写路径维护函数导出')
  assert.match(sessions, /export function sessionListCacheStats\(/, '诊断面导出（内容读次数 / 命中数）')
})
