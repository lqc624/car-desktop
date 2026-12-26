/**
 * zb51 · 会话命名（2026-12-21）
 *
 * 用户令：「新建会话执行时需要命名下会话名称，现在一堆都是显示未命名会话，都分不清是哪个」
 *
 * 口径：
 *  - 无可用标题的会话（新建未发消息 / 只有续轮 / 空白首条）= 默认名「会话 MM-DD HH:mm:ss」
 *    （创建时刻本地时间）——可区分，不再一律「未命名会话」；首条 user 消息落链后仍由自动标题
 *    （前 ~24 字）接管；titleAuto 只在派生自首条 user 消息（且无分叉后缀）时为 true；
 *  - 分叉子链 = 父会话**有效标题**（索引标题 ?? 自动标题 ?? 默认名）+ ' ⎇'——旧版拿
 *    `idx.sessions[parent]?.title ?? '未命名会话'` 把占位符持久化进子链索引（'未命名会话 ⎇…' 锁死自动标题）；
 *  - 旧版占位标题读时自愈：'未命名会话' / '未命名会话 ⎇…' 按未命名重算派生名 + 保留原 ⎇ 后缀数，
 *    只派生不写回索引（'未命名会话笔记' 这类正常手工标题不误伤）；
 *  - 单一派生点 resolveSessionTitle：列表 / session:open（活句柄 / 重启恢复 / 只读回放）/ fork / 恢复同源；
 *  - 接线：sendText 发送受理即刷会话列表（不等 turn 收口）；e2e 新建会话等待改默认名格式。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { defaultSessionTitle, listSessions, resolveSessionTitle, sessionStoragePlan, writeSessionIndex } from '../src/host-core/sessions.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelFn } from '../src/host-core/types.ts'
import { IpcPushTopic, type SessionEventPush, type SessionInfo, type WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const NAME_RE = /^会话 \d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb51-${label}-`))
}

const stopWith = (text: string) => (h: SessionHandle): HostModelFn => async () => {
  h.log.append('model', 'assistant', h.currentTurnId(), text)
  return { stopReason: 'stop', text }
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: SessionInfo
  root: string
  userData: string
  pushes: PushMessage[]
}

async function makeEnv(script: (h: SessionHandle) => HostModelFn): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: script })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as SessionInfo
  return { svc, ws, sess, root, userData, pushes }
}

const eventsOf = (env: Env) => env.pushes.filter((m) => m.topic === IpcPushTopic.SessionEvent).map((m) => (m.payload as SessionEventPush).event)
const list = async (env: Env): Promise<SessionInfo[]> => (await env.svc.dispatch('session:list', { workspaceId: env.ws.id })) as SessionInfo[]
const sessionFile = (env: Env, sid: string): string => join(env.root, '.car', 'sessions', sid + '.jsonl')

async function waitForTurnEnd(env: Env, turnId: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (eventsOf(env).some((e) => e.kind === 'turnEnd' && e.turnId === turnId)) return
    if (Date.now() > deadline) throw new Error(`等待 turnEnd 超时：${turnId}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function runTurn(env: Env, text: string): Promise<void> {
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }
  await waitForTurnEnd(env, sent.turnId)
}

test('zb51-1 新建即有名: 无消息会话按创建时刻得默认名「会话 MM-DD HH:mm:ss」——不再「未命名会话」', async () => {
  const env = await makeEnv(stopWith('好的'))
  const expectName = defaultSessionTitle(statSync(sessionFile(env, env.sess.sessionId)).birthtimeMs)
  assert.match(env.sess.title, NAME_RE, `session:create 回包即默认名：${env.sess.title}`)
  assert.equal(env.sess.title, expectName, '默认名 = 创建时刻（本地时间）')
  assert.ok(!env.sess.title.includes('未命名会话'))
  assert.equal(env.sess.titleAuto, undefined, '默认名不是自动标题——不标「自动」')
  const row = (await list(env)).find((s) => s.sessionId === env.sess.sessionId)!
  assert.equal(row.title, expectName, '列表同源同值')

  // 默认名纯函数：本地时刻格式 + 秒级可区分 + 无效时刻兜底
  const t = new Date(2026, 11, 21, 9, 5, 7).getTime()
  assert.equal(defaultSessionTitle(t), '会话 12-21 09:05:07')
  assert.notEqual(defaultSessionTitle(t), defaultSessionTitle(t + 1000), '相邻秒可区分（不再分不清是哪个）')
  assert.equal(defaultSessionTitle(0), '会话')
})

test('zb51-2 自动标题接管 + 空白首条不标自动: 首条 user 落链后标题 = 前 ~24 字且 titleAuto；默认名不标自动', async () => {
  const env = await makeEnv(stopWith('好的'))
  const text = '会话命名：首条用户消息应当立刻成为会话标题并且超出二十四个字的部分被截断显示省略号'
  await runTurn(env, text)
  const row = (await list(env)).find((s) => s.sessionId === env.sess.sessionId)!
  assert.ok(row.title.endsWith('…') && Array.from(row.title).length === 25, `24 字 + 省略号：${row.title}`)
  assert.ok(text.startsWith(row.title.slice(0, -1)), '自动标题 = 首条 user 消息前缀')
  assert.equal(row.titleAuto, true, '首条消息派生 = 标「自动」')

  // resolveSessionTitle 单点：空白首条（autoTitle=null）/ 手工标题 / 自动标题
  const t = new Date(2026, 0, 2, 3, 4, 5).getTime()
  assert.deepEqual(resolveSessionTitle({}, null, t), { title: '会话 01-02 03:04:05', titleAuto: false }, '空白首条 = 无可用自动标题 → 默认名，不标自动')
  assert.deepEqual(resolveSessionTitle(undefined, '自动标题', t), { title: '自动标题', titleAuto: true })
  assert.deepEqual(resolveSessionTitle({ title: '手工标题' }, '自动标题', t), { title: '手工标题', titleAuto: false }, '显式索引标题优先，不标自动')
})

test('zb51-3 分叉取名用父有效标题: 自动标题父 → 子「… ⎇」→ 孙「… ⎇ ⎇」；空会话分叉 → 「默认名 ⎇」；索引不落旧占位', async () => {
  const env = await makeEnv(stopWith('好的'))
  await runTurn(env, '问题一')
  const r1 = (await env.svc.dispatch('session:fork', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as { childSessionId: string }
  const child1 = (await list(env)).find((s) => s.sessionId === r1.childSessionId)!
  assert.equal(child1.title, '问题一 ⎇', '子链标题 = 父自动标题 + 谱系后缀（旧版是「未命名会话 ⎇」）')
  assert.equal(child1.titleAuto, undefined)
  const idx = JSON.parse(readFileSync(join(env.root, '.car', 'session-index.json'), 'utf8')) as { sessions: Record<string, { title?: string; forkedFrom?: string }> }
  assert.equal(idx.sessions[r1.childSessionId]!.forkedFrom, env.sess.sessionId)
  assert.ok(!JSON.stringify(idx).includes('未命名会话'), '索引不出现旧占位')

  // 链式分叉：先打开子链（活句柄）再从子链分叉 → 孙链「问题一 ⎇ ⎇」
  await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: r1.childSessionId })
  const r2 = (await env.svc.dispatch('session:fork', { workspaceId: env.ws.id, sessionId: r1.childSessionId })) as { childSessionId: string }
  const child2 = (await list(env)).find((s) => s.sessionId === r2.childSessionId)!
  assert.equal(child2.title, '问题一 ⎇ ⎇', '孙链 = 父有效标题（已含 ⎇）+ ⎇')

  // 新建空会话（无消息 = 默认名）分叉：子链 = 默认名 + ⎇
  const empty = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
  const r3 = (await env.svc.dispatch('session:fork', { workspaceId: env.ws.id, sessionId: empty.sessionId })) as { childSessionId: string }
  const child3 = (await list(env)).find((s) => s.sessionId === r3.childSessionId)!
  assert.equal(child3.title, `${empty.title} ⎇`, '空会话分叉 = 默认名 + ⎇')
  assert.match(child3.title, /^会话 \d{2}-\d{2} \d{2}:\d{2}:\d{2} ⎇$/)
})

test('zb51-4 旧占位读时自愈: 「未命名会话 ⎇ ⎇」→ 自动标题 + 原后缀；「未命名会话 ⎇」→ 默认名 + 后缀；不写回索引、不误伤正常标题', () => {
  const root = tmpDir('legacy')
  const dir = join(root, '.car', 'sessions')
  mkdirSync(dir, { recursive: true })
  const plan = sessionStoragePlan(root, 'wsx', { dataRoot: null, dataRootHistory: [] })
  const line = (seq: number, kind: string, payload: unknown, meta?: Record<string, unknown>): string =>
    JSON.stringify({ seq, ts: 1_700_000_000_000 + seq * 1000, kind, payload, ...(meta ? { meta } : {}) })
  const start = line(0, 'system', { type: 'session-start', workspaceId: 'wsx' })
  writeFileSync(join(dir, 'S-legacy.jsonl'), [start, line(1, 'user', '旧分叉的首条消息')].join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'S-legacy-empty.jsonl'), [start, line(1, 'user', '[自动续跑] 只有续轮', { source: 'continuation' })].join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'S-manual.jsonl'), [start, line(1, 'user', '手工会话的首条消息')].join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'S-lookalike.jsonl'), [start, line(1, 'user', '长得像占位但不是')].join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'S-legacy-bare.jsonl'), [start, line(1, 'user', '旧版无后缀占位')].join('\n') + '\n', 'utf8')
  writeFileSync(join(dir, 'S-legacy-junk.jsonl'), [start, line(1, 'user', '后缀夹带杂字的占位')].join('\n') + '\n', 'utf8')
  writeSessionIndex(root, {
    sessions: {
      'S-legacy': { title: '未命名会话 ⎇ ⎇', forkedFrom: 'S-parent' },
      'S-legacy-empty': { title: '未命名会话 ⎇' },
      'S-manual': { title: '我起的手工名' },
      'S-lookalike': { title: '未命名会话笔记' },
      'S-legacy-bare': { title: '未命名会话' },
      'S-legacy-junk': { title: '未命名会话 ⎇笔记' },
    },
  })
  const indexPath = join(root, '.car', 'session-index.json')
  const rawBefore = readFileSync(indexPath, 'utf8')
  const rows = listSessions(root, 'wsx', plan)
  const by = (sid: string): SessionInfo => rows.find((s) => s.sessionId === sid)!
  assert.equal(by('S-legacy').title, '旧分叉的首条消息 ⎇ ⎇', '旧分叉占位读时自愈 = 自动标题 + 原 ⎇ 后缀数')
  assert.equal(by('S-legacy').titleAuto, undefined, '带谱系后缀不标「自动」（与新版分叉口径一致）')
  assert.equal(by('S-legacy-empty').title, defaultSessionTitle(statSync(join(dir, 'S-legacy-empty.jsonl')).birthtimeMs) + ' ⎇', '无可用自动标题 → 默认名 + 原后缀')
  assert.equal(by('S-manual').title, '我起的手工名', '显式索引标题原样用')
  assert.equal(by('S-manual').titleAuto, undefined)
  assert.equal(by('S-lookalike').title, '未命名会话笔记', '长得像占位但不是占位形态——不误伤')
  assert.equal(by('S-legacy-bare').title, '旧版无后缀占位', '「未命名会话」（0 个后缀）= 旧占位 → 自动标题接管')
  assert.equal(by('S-legacy-bare').titleAuto, true, '无后缀占位自愈后按自动标题口径标「自动」')
  assert.equal(by('S-legacy-junk').title, '未命名会话 ⎇笔记', '后缀夹带杂字 = 不是占位形态——原样用')
  assert.equal(readFileSync(indexPath, 'utf8'), rawBefore, '读时自愈只派生不写回索引')
})

test('zb51-5 单一派生点: session:open（活句柄 / 重启恢复）title 与列表一致；rename 仍覆盖', async () => {
  const script = stopWith('好的')
  const env = await makeEnv(script)
  const sid = env.sess.sessionId
  const op1 = (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: sid })) as { title: string }
  assert.equal(op1.title, env.sess.title, '活句柄 open 标题 = 列表默认名（旧版透传句柄默认「未命名会话」）')

  await runTurn(env, '重启前的问题')
  const listed = (await list(env)).find((s) => s.sessionId === sid)!
  assert.equal(listed.title, '重启前的问题')
  const op2 = (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: sid })) as { title: string }
  assert.equal(op2.title, '重启前的问题', '自动标题后 open 与列表同源')

  const renamed = (await env.svc.dispatch('session:rename', { workspaceId: env.ws.id, sessionId: sid, title: '手工改名' })) as SessionInfo
  assert.equal(renamed.title, '手工改名')
  const op3 = (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: sid })) as { title: string }
  assert.equal(op3.title, '手工改名')

  // 另一条自动标题会话（重启前）
  const auto = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: auto.sessionId, text: '重启后的自动标题' })) as { turnId: string }
  await waitForTurnEnd(env, sent.turnId)

  // 重启（新宿主实例 = 无活句柄）：session:open 走「打开即恢复」buildResumedHandle 路径——title 仍 = 有效标题
  const svc2 = createHostService({ userDataDir: env.userData, authzTimeoutMs: 120_000, modelFnOverride: script })
  const ws2 = (await svc2.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
  assert.equal(ws2.id, env.ws.id)
  const opLoadedRenamed = (await svc2.dispatch('session:open', { workspaceId: ws2.id, sessionId: sid })) as { title: string }
  assert.equal(opLoadedRenamed.title, '手工改名', '恢复路径取有效标题（索引标题）')
  const opLoadedAuto = (await svc2.dispatch('session:open', { workspaceId: ws2.id, sessionId: auto.sessionId })) as { title: string }
  assert.equal(opLoadedAuto.title, '重启后的自动标题', '恢复路径取有效标题（自动标题——不再「未命名会话」）')
})

test('zb51-7 只读回放同源: 断链会话 session:open 的 title 仍取有效标题（自动标题），不落回索引占位', async () => {
  const userData = tmpDir('ud-ro')
  const root = tmpDir('ws-ro')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const pushes: PushMessage[] = []
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: stopWith('好的') })
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const s = (await svc.dispatch('session:create', { workspaceId: ws.id })) as SessionInfo
  const sent = (await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: s.sessionId, text: '断链前的问题' })) as { turnId: string }
  const deadline = Date.now() + 5000
  while (!pushes.some((m) => m.topic === IpcPushTopic.SessionEvent && (m.payload as SessionEventPush).event.kind === 'turnEnd' && (m.payload as SessionEventPush).event.turnId === sent.turnId)) {
    if (Date.now() > deadline) throw new Error('等待 turnEnd 超时')
    await new Promise((r) => setTimeout(r, 10))
  }
  svc.dispose() // 关闭首个服务（句柄收口）——断链文件坐实只读回放路径
  // 手改链上最后一条事件的 payload（哈希失配）→ 断链 → 只读回放
  const file = join(root, '.car', 'sessions', `${s.sessionId}.jsonl`)
  const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
  const last = JSON.parse(lines.at(-1)!) as { payload: unknown }
  last.payload = { tampered: true }
  lines[lines.length - 1] = JSON.stringify(last)
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')
  const svc2 = createHostService({ userDataDir: userData })
  try {
    const ro = (await svc2.dispatch('session:open', { workspaceId: ws.id, sessionId: s.sessionId })) as { title: string; runtime?: unknown }
    assert.equal(ro.runtime, undefined, '坐实只读回放路径（无运行时面）')
    assert.equal(ro.title, '断链前的问题', '只读回放 title = 有效标题（自动标题）')
  } finally {
    svc2.dispose()
  }
})

const srcText = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('zb51-6 接线门: 宿主无旧占位兜底；fork 取有效标题单点；App 发送受理即刷列表；e2e 新建会话等待改默认名格式', () => {
  const service = srcText('../src/host-core/service.ts')
  assert.ok(!service.includes("?.title ?? '未命名会话'"), '宿主不再有旧占位兜底字面量')
  assert.ok(service.includes('const parentTitle = sessionInfo('), 'fork 父标题取 sessionInfo 有效标题单点')
  assert.ok((service.match(/buildResumedHandle\(workspaceId, sessionId, .*sessionInfo\(/g) ?? []).length >= 3, '恢复 / 惰性续写 / 撤销恢复三处句柄标题均取 sessionInfo（单点）')

  const sessions = srcText('../src/host-core/sessions.ts')
  assert.ok(sessions.includes('export function defaultSessionTitle(') && sessions.includes('export function resolveSessionTitle('))
  assert.ok(!sessions.includes("meta.autoTitle ?? '未命名会话'"), 'sessionInfo 不再落回旧占位')

  const app = srcText('../src/renderer/App.tsx')
  const at = app.indexOf('const r = await window.car.sendTurn(')
  assert.ok(at > 0)
  const seg = app.slice(at, at + 700)
  assert.ok(seg.includes('.listSessions(target.wsId)') && seg.includes('setSessionsByWs'), '发送受理即刷会话列表（自动标题立刻上屏，不等 turn 收口）')

  for (const rel of ['../test/e2e/scenarios/agent-continuation.mjs', '../test/e2e/scenarios/subagent-stream.mjs']) {
    const sc = srcText(rel)
    assert.ok(!sc.includes('未命名会话'), `${rel} 不再等旧占位`)
    assert.ok(sc.includes('会话 \\\\d{2}'), `${rel} 等待默认名格式（会话 MM-DD HH:mm:ss）`)
  }
})