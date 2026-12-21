/**
 * zb47（0.29.0 批 D / ZS-11 ~ ZS-14）：跨会话注意力与编排。
 *
 * 分三层钉：
 *  1. 宿主级（公共 API 驱动、内核 runTurn 真跑、模型回调注入假脚本）：
 *     session:list 的 headSeq / lastEventAt / 自动标题（首条 user 消息前 ~24 字，驱动器续轮不算，
 *     手动改名后不再派生）；session:set-meta 置顶 / 归档（运行中归档 fail-visible）；session:restore
 *     撤销删除（自身 + 级联子链翻回 + session/restore 叙事落链；非删除态拒绝）。
 *  2. 渲染层纯函数：徽标优先级 / 搜索 / 排序（置顶优先、创建 vs 更新）/ 归档分区 / 子链归父 / 组头聚合；
 *     阅读位持久（无记录不算未读）；系统通知裁决（失焦或非当前才发、同卡去重、限频、完成不发）。
 *  3. 接线静态门：App.tsx / main.ts / preload.ts 的订阅与调用点存在；ChainView 零 IPC；样式存在。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { autoTitleOf, defaultSessionTitle, sessionInfo, sessionStoragePlan } from '../src/host-core/sessions.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelFn } from '../src/host-core/types.ts'
import { IpcPushTopic, type AuthzPendingPush, type QuestionPendingPush, type SessionEventPush, type SessionInfo, type SessionRuntimeState, type WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import { archivedSessions, BADGE_LABEL, childChainLabel, childrenOf, sessionBadges, sortSessions, topLevelSessions, wsHeadSummary, type SessionRowLike } from '../src/renderer/session-list.ts'
import { isUnread, loadSeen, readSeen, seenKey, writeSeen, type KVEnumerable } from '../src/renderer/session-seen.ts'
import { createNotifyMemory, NOTIFY_GLOBAL_GAP_MS, NOTIFY_SAME_KIND_GAP_MS, notifyTextOf, readNotifyEnabled, shouldNotify, writeNotifyEnabled } from '../src/renderer/notifications.ts'

// ──────────────── 宿主级：列表面派生字段 / set-meta / restore ────────────────

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb47-${label}-`))
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
}

async function makeEnv(script: (h: SessionHandle) => HostModelFn, child?: (o: ChildModelFnOpts) => HostModelFn): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: script,
    ...(child ? { childModelFnOverride: child } : {}),
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes }
}

const eventsOf = (env: Env) => env.pushes.filter((m) => m.topic === IpcPushTopic.SessionEvent).map((m) => (m.payload as SessionEventPush).event)

async function waitFor<T>(get: () => T | undefined | null, label: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = get()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** 一轮即停的脚本模型：assistant 文本落链 */
const stopWith = (text: string) => (h: SessionHandle): HostModelFn => async () => {
  h.log.append('model', 'assistant', h.currentTurnId(), text)
  return { stopReason: 'stop', text }
}

async function runTurn(env: Env, text: string): Promise<void> {
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }
  await waitFor(() => eventsOf(env).find((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId), `turnEnd ${sent.turnId}`)
}

async function list(env: Env): Promise<SessionInfo[]> {
  return (await env.svc.dispatch('session:list', { workspaceId: env.ws.id })) as SessionInfo[]
}

test('zb47-1 D1 列表面派生: headSeq / lastEventAt 取链尾；自动标题 = 首条 user 消息前 24 字（titleAuto），改名后不再派生', async () => {
  const env = await makeEnv(stopWith('好的'))
  const empty = (await list(env)).find((s) => s.sessionId === env.sess.sessionId)!
  // 2026-12-21 会话命名：无消息会话的默认名 = 创建时刻「会话 MM-DD HH:mm:ss」（旧口径「未命名会话」）
  assert.equal(empty.title, defaultSessionTitle(statSync(findSessionFile(env, env.sess.sessionId)).birthtimeMs))
  assert.match(empty.title, /^会话 \d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(empty.titleAuto, undefined, '无首条消息 = 不标自动')
  assert.equal(empty.headSeq, 0, '链头 = session-start 的 seq 0（空会话无可读内容）')
  assert.equal(typeof empty.lastEventAt, 'number')

  await runTurn(env, '帮我把这个很长的需求整理成一份可以执行的待办清单并列出优先级和负责人')
  const after = (await list(env)).find((s) => s.sessionId === env.sess.sessionId)!
  const tail = eventsOf(env).at(-1)!
  assert.equal(after.headSeq, tail.seq, 'headSeq = 链尾 seq（含 system 叙事与 turnEnd）')
  assert.equal(after.lastEventAt, tail.ts, 'lastEventAt = 链尾 ts')
  assert.equal(after.title, '帮我把这个很长的需求整理成一份可以执行的待办清单…')
  assert.equal(after.titleAuto, true)
  assert.equal(Array.from(after.title).length, 25, '24 字 + 省略号')

  const renamed = (await env.svc.dispatch('session:rename', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, title: '我的名字' })) as SessionInfo
  assert.equal(renamed.title, '我的名字')
  assert.equal(renamed.titleAuto, undefined, '手动改名 = 索引有标题，自动派生不再发生')
  const again = (await list(env)).find((s) => s.sessionId === env.sess.sessionId)!
  assert.equal(again.title, '我的名字')
})

test('zb47-2 D3 set-meta: 置顶 / 归档为索引面端侧元数据（不落链）；运行中归档 fail-visible，收口后可归档', async () => {
  const env = await makeEnv(() => async () => ({ stopReason: 'toolUse', toolCalls: [{ id: 'c1', tool: 'ask_user', args: { questions: [{ question: '选？', header: '方案', options: [{ label: '甲', description: '甲' }, { label: '乙', description: '乙' }] }] } }] }))
  const pinned = (await env.svc.dispatch('session:set-meta', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, patch: { pinned: true } })) as SessionInfo
  assert.equal(pinned.pinned, true)
  assert.equal(pinned.archived, undefined)
  await assert.rejects(
    () => env.svc.dispatch('session:set-meta', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, patch: { pinned: 'yes' as unknown as boolean } }),
    /须为 boolean/,
  )

  // 运行中（提问挂起 = busy）禁归档
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '问' })) as { turnId: string }
  await waitFor(() => env.pushes.filter((m) => m.topic === IpcPushTopic.QuestionPending).map((m) => m.payload as QuestionPendingPush).at(-1), '提问挂起')
  await assert.rejects(
    () => env.svc.dispatch('session:set-meta', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, patch: { archived: true } }),
    /turn 进行中——先停止再归档会话/,
  )
  await env.svc.dispatch('turn:abort', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, turnId: sent.turnId })
  await waitFor(() => eventsOf(env).find((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId), '中止收口')

  const archived = (await env.svc.dispatch('session:set-meta', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, patch: { archived: true } })) as SessionInfo
  assert.equal(archived.archived, true)
  assert.equal(archived.pinned, true, '未传的键不改')
  const listed = (await list(env)).find((s) => s.sessionId === env.sess.sessionId)!
  assert.equal(listed.archived, true, '列表面照常返回归档会话（渲染层分区）')
  const chain = readFileSync(findSessionFile(env, env.sess.sessionId), 'utf8')
  assert.ok(!chain.includes('session/pin') && !chain.includes('session/archive'), '置顶 / 归档是端侧列表态——不落链')
})

/** 会话 JSONL 定位（dataRoot 可能改道：工作区与 userData 两处递归找 <sid>.jsonl） */
function findSessionFile(env: Env, sessionId: string): string {
  const walk = (dir: string, depth: number): string | null => {
    if (depth > 6) return null
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      const st = statSync(p)
      if (st.isDirectory()) {
        const hit = walk(p, depth + 1)
        if (hit) return hit
      } else if (name === sessionId + '.jsonl') return p
    }
    return null
  }
  return walk(env.root, 0) ?? walk(env.userData, 0) ?? (() => { throw new Error('会话文件未找到') })()
}

test('zb47-3 D3 restore: 删除 → 撤销 = 索引翻回 + session/restore 叙事落链；级联子链一并翻回；非删除态拒绝', async () => {
  const env = await makeEnv(
    (h) => {
      let spawned = false
      return async () => {
        if (!spawned) {
          spawned = true
          return { stopReason: 'toolUse', toolCalls: [{ id: 'p-spawn', tool: 'subagent_spawn', args: { task: '子链', id: 'SA-ZB47' } }] }
        }
        return { stopReason: 'stop', text: 'done' }
      }
    },
    () => async () => ({ stopReason: 'stop', text: '子结论' }),
  )
  env.svc.onPush((m) => {
    if (m.topic !== IpcPushTopic.AuthzPending) return
    const p = m.payload as AuthzPendingPush
    if (!p.requestId.includes(':subagent_spawn:')) return
    setTimeout(() => { void env.svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'once' }).catch(() => {}) }, 0)
  })
  await runTurn(env, '派生子链')
  const all = await list(env)
  const child = all.find((s) => s.parentSessionId === env.sess.sessionId)
  assert.ok(child, '子链在列表面带 parentSessionId')
  assert.ok(child.title.startsWith('子 Agent · ') && child.titleAuto === undefined, '子链标题由派生时写索引（子 Agent · 任务），不走自动标题')

  await assert.rejects(
    () => env.svc.dispatch('session:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId }),
    /未处于删除态/,
  )
  await env.svc.dispatch('session:delete', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })
  assert.equal((await list(env)).length, 0, '父删除级联子链')
  const idx = JSON.parse(readFileSync(join(env.root, '.car', 'session-index.json'), 'utf8')) as { sessions: Record<string, Record<string, unknown>> }
  assert.equal(idx.sessions[child.sessionId]!.deletedWithParent, env.sess.sessionId)

  const restored = (await env.svc.dispatch('session:restore', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as { ok: true; restored: string[] }
  assert.deepEqual(restored.restored, [env.sess.sessionId, child.sessionId], '自身在前、级联子链在后')
  const back = await list(env)
  assert.equal(back.length, 2)
  assert.equal(back.find((s) => s.sessionId === env.sess.sessionId)!.title, back.find((s) => s.sessionId === env.sess.sessionId)!.title, '标题经索引恢复')
  const tail = readFileSync(findSessionFile(env, env.sess.sessionId), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { kind: string; payload: Record<string, unknown> }).at(-1)!
  assert.equal(tail.kind, 'system')
  assert.equal(tail.payload['type'], 'session/restore', '撤销删除落链叙事（可审计「删了又恢复」）')
  assert.equal(tail.payload['cascaded'], 1, '级联子链数入叙事载荷')
  const idx2 = JSON.parse(readFileSync(join(env.root, '.car', 'session-index.json'), 'utf8')) as { sessions: Record<string, Record<string, unknown>> }
  assert.equal(idx2.sessions[child.sessionId]!.deleted, false)
  assert.equal(idx2.sessions[child.sessionId]!.deletedWithParent, undefined)
})

// ──────────────── 渲染层纯函数 ────────────────

const rt = (over: Partial<SessionRuntimeState> = {}): SessionRuntimeState => ({
  hostEpoch: 1,
  rev: 1,
  phase: 'idle',
  activeTurnId: null,
  runSeq: 0,
  queue: [],
  queuePaused: false,
  pendingAuthz: [],
  pendingQuestions: [],
  currentRun: null,
  lastRun: null,
  lastFault: null,
  ts: 0,
  ...over,
}) as SessionRuntimeState

const row = (o: Partial<SessionRowLike> & { sessionId: string }): SessionRowLike => ({ title: o.sessionId, createdAt: 1, ...o })

test('zb47-4 D1 徽标: 待批 > 待答 > 失败 > 运行中 / 暂停；未读独立追加；零状态零未读 = 空', () => {
  assert.deepEqual(sessionBadges(undefined, false), [])
  assert.deepEqual(sessionBadges(rt(), false), [])
  assert.deepEqual(sessionBadges(rt({ phase: 'running', activeTurnId: 't1' }), true), ['running', 'unread'])
  assert.deepEqual(sessionBadges(rt({ phase: 'running', activeTurnId: 't1', queuePaused: true }), false), ['paused'])
  assert.deepEqual(sessionBadges(rt({ phase: 'waiting-authz' }), false), ['authz'])
  assert.deepEqual(sessionBadges(rt({ phase: 'running', activeTurnId: 't1', pendingQuestions: [{ requestId: 'q', questions: [], ts: 0 }] as unknown as SessionRuntimeState['pendingQuestions'] }), false), ['question'], '在途提问优先于运行中')
  assert.deepEqual(sessionBadges(rt({ phase: 'faulted' }), true), ['faulted', 'unread'])
  assert.deepEqual(sessionBadges(undefined, true), ['unread'], '宿主未报（无活句柄）= 只看未读')
  assert.equal(BADGE_LABEL.authz, '待批')
  assert.equal(BADGE_LABEL.unread, '未读')
})

test('zb47-5 D3 列表: 搜索标题 / id 子串；置顶优先；创建 vs 更新排序；子链不单独成行；归档分区', () => {
  const a = row({ sessionId: 's-a', title: '修复登录', createdAt: 10, lastEventAt: 50 })
  const b = row({ sessionId: 's-b', title: '写周报', createdAt: 20, lastEventAt: 30, pinned: true })
  const c = row({ sessionId: 's-c', title: '登录复盘', createdAt: 30, lastEventAt: 20 })
  const kid = row({ sessionId: 's-kid', title: '子链', createdAt: 40, parentSessionId: 's-a' })
  const arch = row({ sessionId: 's-arch', title: '登录旧案', createdAt: 5, archived: true })
  const all = [a, b, c, kid, arch]

  assert.deepEqual(topLevelSessions(all, { query: '', sort: 'created' }).map((s) => s.sessionId), ['s-b', 's-c', 's-a'], '置顶优先，再按创建降序；子链与归档不进主列表')
  assert.deepEqual(topLevelSessions(all, { query: '', sort: 'updated' }).map((s) => s.sessionId), ['s-b', 's-a', 's-c'], '按更新：a（50）> c（20 回退创建 30）')
  assert.deepEqual(topLevelSessions(all, { query: '登录', sort: 'created' }).map((s) => s.sessionId), ['s-c', 's-a'], '标题子串')
  assert.deepEqual(topLevelSessions(all, { query: ' S-B ', sort: 'created' }).map((s) => s.sessionId), ['s-b'], 'id 子串、大小写不敏感、忽略首尾空白')
  assert.deepEqual(archivedSessions(all, { query: '', sort: 'created' }).map((s) => s.sessionId), ['s-arch'])
  assert.deepEqual(childrenOf(all, 's-a').map((s) => s.sessionId), ['s-kid'])
  assert.deepEqual(sortSessions([row({ sessionId: 'x', createdAt: 1 }), row({ sessionId: 'y', createdAt: 1 })], 'created').map((s) => s.sessionId), ['x', 'y'], '同刻按 id 稳定排序')
  assert.equal(autoTitleOf('  多  行\n文本  '), '多 行 文本')
  assert.equal(autoTitleOf('   '), null)
  assert.equal(autoTitleOf('很短'), '很短')
  assert.equal(Array.from(autoTitleOf('字'.repeat(30))!).length, 25)
})

test('zb47-6 D1/D4 组头与子链文案: N 会话 · a 运行 · b 待批 · c 待答 · d 失败 · e 未读（零项不列）；子链活跃计数', () => {
  const rows = [
    row({ sessionId: 'r1', createdAt: 1 }),
    row({ sessionId: 'r2', createdAt: 2 }),
    row({ sessionId: 'k1', createdAt: 3, parentSessionId: 'r1' }),
  ]
  const badgeOf = (s: SessionRowLike): ReturnType<typeof sessionBadges> =>
    s.sessionId === 'r1' ? ['running', 'unread'] : s.sessionId === 'r2' ? ['authz'] : ['question']
  assert.equal(wsHeadSummary(rows, badgeOf), '3 会话 · 1 运行 · 1 待批 · 1 待答 · 1 未读')
  assert.equal(wsHeadSummary([row({ sessionId: 'z', createdAt: 1 })], () => []), '1 会话')
  assert.equal(childChainLabel([row({ sessionId: 'k1', createdAt: 1 })], () => ['running']), '1 子链 · 1 活跃')
  assert.equal(childChainLabel([row({ sessionId: 'k1', createdAt: 1 })], () => ['unread']), '1 子链', '未读不算活跃')
})

test('zb47-7 D3 阅读位: 持久化写读 / 删除键 / 装载；未读 = 有记录且小于链头（无记录不算未读）', () => {
  const backing = new Map<string, string>()
  const store: KVEnumerable = {
    get length() { return backing.size },
    key: (i: number) => [...backing.keys()][i] ?? null,
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => { backing.set(k, v) },
    removeItem: (k: string) => { backing.delete(k) },
  }
  const k = seenKey('ws', 's1')
  assert.equal(readSeen(store, k), null)
  assert.equal(isUnread(readSeen(store, k), 7), false, '从未打开 = 不算未读')
  writeSeen(store, k, 5)
  assert.equal(readSeen(store, k), 5)
  assert.equal(isUnread(5, 7), true)
  assert.equal(isUnread(7, 7), false)
  assert.equal(isUnread(7, null), false)
  writeSeen(store, seenKey('ws', 's2'), 3)
  store.setItem('car-desktop.draft::ws::s3', 'x')
  assert.deepEqual([...loadSeen(store).keys()].sort(), [seenKey('ws', 's1'), seenKey('ws', 's2')].sort(), '只装载阅读位键')
  writeSeen(store, k, null)
  assert.equal(readSeen(store, k), null, 'null = 清除')
  assert.equal(readSeen(null, k), null, '存储不可用 = 降级')
})

test('zb47-8 D2 通知裁决: 失焦或非当前才发；同卡去重；同类 30s / 全局 1.5s 限频；开关缺省开', () => {
  const mem = createNotifyMemory()
  const base = { kind: 'authz' as const, sessionKey: 'ws::s1', cardKey: 'req-1', windowFocused: false, isCurrent: true }
  assert.equal(shouldNotify(mem, { ...base, now: 100_000 }), true, '失焦 = 发')
  assert.equal(shouldNotify(mem, { ...base, now: 101_000 }), false, '同卡去重')
  assert.equal(shouldNotify(mem, { ...base, cardKey: 'req-2', now: 101_000 }), false, '全局 1.5s 限频')
  assert.equal(shouldNotify(mem, { ...base, cardKey: 'req-2', now: 100_000 + NOTIFY_GLOBAL_GAP_MS }), false, '同类 30s 限频（req-1 刚发过）')
  assert.equal(shouldNotify(mem, { ...base, cardKey: 'req-3', now: 100_000 + NOTIFY_SAME_KIND_GAP_MS }), true, '30s 后同类可发')
  assert.equal(shouldNotify(mem, { ...base, kind: 'question', cardKey: 'req-9', now: 200_000, windowFocused: true, isCurrent: true }), false, '窗口聚焦 + 当前会话 = 不发')
  assert.equal(shouldNotify(mem, { ...base, kind: 'question', cardKey: 'req-9', now: 200_000, windowFocused: true, isCurrent: false }), true, '聚焦但非当前会话 = 发')
  assert.equal(shouldNotify(mem, { ...base, kind: 'fail', cardKey: 't1', now: 300_000 }, false), false, '开关关 = 不发')
  // 同卡去重独立于同类限频：另一会话同一张卡，31 秒后（同类 30s 限频已过、全局限频已过）仍因 TTL 内已发过而不发
  assert.equal(shouldNotify(mem, { ...base, sessionKey: 'ws::s2', cardKey: 'x1', now: 300_000 }), true)
  assert.equal(shouldNotify(mem, { ...base, sessionKey: 'ws::s2', cardKey: 'x1', now: 331_000 }), false, '同卡 TTL 内不重复弹（pending 重推）')
  assert.equal(mem.cards.size, 4, '只记真正发出的卡（100000 / 130000 / 200000 / 300000 四条）')

  const kv = new Map<string, string>()
  const kvStore = { getItem: (k: string) => kv.get(k) ?? null, setItem: (k: string, v: string) => { kv.set(k, v) }, removeItem: (k: string) => { kv.delete(k) } }
  assert.equal(readNotifyEnabled(kvStore), true, '缺省开')
  writeNotifyEnabled(kvStore, false)
  assert.equal(readNotifyEnabled(kvStore), false)
  writeNotifyEnabled(kvStore, true)
  assert.equal(readNotifyEnabled(kvStore), true)
  assert.equal(readNotifyEnabled(null), true, '存储不可用 = 开')

  assert.deepEqual(notifyTextOf('authz', '修复登录', { tool: 'fs_write' }), { title: '修复登录 · 等待授权', body: '工具 fs_write 请求批准——回到会话处理' })
  assert.ok(notifyTextOf('fail', 'x', { code: 'provider HTTP 500' }).body.includes('HTTP 500'))
  assert.equal(notifyTextOf('question', '', { questions: 2 }).title, '未命名会话 · 等待作答')
})

test('zb47-11 自动标题边界: 驱动器续轮 / 收尾轮不算首条消息；仅续轮的链仍「未命名」；代理对不劈开', () => {
  const root = tmpDir('auto')
  mkdirSync(join(root, '.car', 'sessions'), { recursive: true })
  const plan = sessionStoragePlan(root, 'wsx', { dataRoot: null, dataRootHistory: [] })
  const line = (seq: number, kind: string, payload: unknown, meta?: Record<string, unknown>) =>
    JSON.stringify({ seq, ts: 1000 + seq, kind, turnId: 'T' + seq, payload, ...(meta ? { meta } : {}) })
  writeFileSync(join(root, '.car', 'sessions', 'S-cont.jsonl'), [
    line(0, 'system', { type: 'session-start', workspaceId: 'wsx' }),
    line(1, 'user', '[自动续跑] 驱动器代写的续轮消息不应该成为标题', { source: 'continuation' }),
    line(2, 'user', '[收尾说明] 收尾轮同理', { source: 'wrapup' }),
    line(3, 'user', '真正首条消息'),
  ].join('\n') + '\n', 'utf8')
  const cont = sessionInfo(root, 'wsx', 'S-cont', plan)
  assert.equal(cont.title, '真正首条消息', '跳过续轮 / 收尾轮取用户亲手写的首条')
  assert.equal(cont.titleAuto, true)
  assert.equal(cont.headSeq, 3)

  writeFileSync(join(root, '.car', 'sessions', 'S-only.jsonl'), [
    line(0, 'system', { type: 'session-start', workspaceId: 'wsx' }),
    line(1, 'user', '[自动续跑] 只有续轮', { source: 'continuation' }),
  ].join('\n') + '\n', 'utf8')
  const only = sessionInfo(root, 'wsx', 'S-only', plan)
  // 2026-12-21 会话命名：无用户亲手写的消息 = 不派生自动标题，落默认名（创建时刻）——旧口径「未命名会话」
  assert.equal(only.title, defaultSessionTitle(statSync(join(root, '.car', 'sessions', 'S-only.jsonl')).birthtimeMs), '没有用户亲手写的消息 = 不派生、不标自动')
  assert.match(only.title, /^会话 \d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
  assert.equal(only.titleAuto, undefined)

  const emoji = autoTitleOf('a'.repeat(23) + '😀' + '尾部')
  assert.ok(emoji.endsWith('…') && emoji.includes('😀') && Array.from(emoji).length === 25, `代理对不劈开：${emoji}`)
})

// ──────────────── 接线静态门 ────────────────

const read = (p: string): string => readFileSync(new URL(p, import.meta.url), 'utf8')

test('zb47-9 D2 接线门: 通知三类挂钩 + 开关 + 点击直达入口在 App / preload / main', () => {
  const app = read('../src/renderer/App.tsx')
  assert.ok(app.includes("maybeNotify('authz'"), '授权挂起 → 通知裁决')
  assert.ok(app.includes("maybeNotify('question'"), '提问挂起 → 通知裁决')
  assert.ok(app.includes("maybeNotify('fail'"), '后台回合失败 → 通知裁决')
  assert.ok(app.includes('window.car.onNavigateSession('), '通知点击 → 打开会话订阅')
  assert.ok(app.includes('writeNotifyEnabled(kvStore()'), '开关落端侧偏好')
  assert.ok(!app.includes("maybeNotify('complete'") && !app.includes("maybeNotify('done'"), '回合完成不发系统通知（只打未读徽标）')

  const preload = read('../src/main/preload.ts')
  assert.ok(preload.includes('onNavigateSession: (cb) => subscribe(IpcPushTopic.NavigateSession, cb)'), 'preload 订阅白名单主题')
  assert.ok(preload.includes('ipcRenderer.invoke(IpcChannel.NotifyShow'), 'preload 通知调用点')

  const main = read('../src/main/main.ts')
  assert.ok(main.includes('ipcMain.handle(IpcChannel.NotifyShow'), 'main 侧处理器')
  assert.ok(main.includes('new Notification('), 'main 侧 Electron Notification')
  assert.ok(main.includes('broadcastToMainWindows(IpcPushTopic.NavigateSession'), '点击通知 → 广播导航主题')
  assert.ok(!/import \{[^}]*\bNotification\b[^}]*\} from 'electron'/.test(read('../src/renderer/ChainView.tsx')), '渲染层零 Electron')
})

test('zb47-10 D1/D3/D4 接线门: 全会话映射 / hostEpoch 清空 / 贴底记位 / set-meta / restore / 子链视图 / 样式', () => {
  const app = read('../src/renderer/App.tsx')
  assert.ok(app.includes('if (p.hostEpoch > hostEpochSeenRef.current) setRuntimeMap(new Map())'), '代次变更 = 全会话快照作废')
  assert.ok(app.includes('runtimeMapRef.current.get(ck)') && app.includes('next.set(ck, r)'), '快照先入映射再按当前会话过滤')
  assert.ok(app.includes('readPosRef.current.get(cacheKey) === head'), '贴底读到链头即记阅读位')
  assert.ok(app.includes('window.car.setSessionMeta(') && app.includes('window.car.restoreSession('), 'set-meta / restore 调用点')
  assert.ok(app.includes('wsHeadSummary(') && app.includes('topLevelSessions(') && app.includes('archivedSessions('), '列表派生接线')
  assert.ok(app.includes('openChainView(') && app.includes('<ChainView'), '子链只读视图入口')
  assert.ok(app.includes('data-testid="sess-confirm"') && app.includes('data-testid="sess-undo"'), '删除确认条 + 撤销条')

  const chain = read('../src/renderer/ChainView.tsx')
  assert.ok(!chain.includes('window.car.'), 'ChainView 零 IPC（数据由 App 注入）')
  assert.ok(chain.includes('data-testid="chain-status"') && chain.includes('只读快照'), '状态行 + 快照时刻明示')

  const css = read('../src/renderer/styles.css')
  for (const sel of ['.sess-badge.b-unread', '.sess-badge.b-authz', '.sess-kids', '.sess-confirm', '.sess-undo', '.chain-view', '.chain-status']) {
    assert.ok(css.includes(sel), `样式存在：${sel}`)
  }
})
