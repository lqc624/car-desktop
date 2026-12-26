/**
 * 0.36.0 · LiveX-Wiki 随批 B · LX-5：knowledge_read 模型按需只读工具 + 独立开关 knowledgeToolEnabled（zb62）
 *
 * 判据（提案 LX-5 + 通用纪律）：
 *  - 工具契约：name=knowledge_read / declaredSideEffect=readonly / 参数面恰 kind+id（无 path/dir/workspaceId）；多余参数忽略；
 *  - kind 非 wiki|memory → 工具错误；id 缺省 = 紧凑目录（wiki 含 trustTier/stalePageCount）；目录超 6000 字符 → 显式 listTruncated/totalAvailable；
 *  - id 命中 wiki：LX-4 同一状态头 + 正文截断 ≤12,000（标 truncated）+ 尾注消费终止纪律行 + redact 脱敏；
 *  - id 命中 memory：正文 + 尾注纪律行 + trust='用户白盒记忆'；未命中 = 显式工具错误 + ≤5 个确定性候选 id；未命中 wiki = 显式工具错误；
 *  - settings 六触点：get 回带新键 / set 部分更新（不碰未传键）/ 非法 patch 拒 / preload 透传新键（gates 另测）；
 *  - 服务面：开关关 = knowledge_read 不进工具面（零变化）；开 = 挂上且工具调用全链真跑（目录 / 页读 / 记忆 / 未命中）；
 *    关 = 已开会话立即摘除；授权门 ⓪⁼：APPROVED 落链零 pending；开关关时即使工具定义在面 → 实时 DENIED fail-closed；
 *    readonly 策略会话天然放行（⓪⁼ 位于 readonly 拒绝之前）+ syncKnowledgeTool 在 readonly 策略下保持声明面。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import {
  knowledgeReadTool,
  KNOWLEDGE_LIST_MAX_CHARS,
  KNOWLEDGE_READ_DISCIPLINE_NOTE,
  memoryEntryDescription,
  memoryIdCandidates,
  type KnowledgeReadProvider,
} from '../src/host-core/tools.ts'
import type { WorkspaceInfo, SessionEventDTO, SessionEventPush } from '../src/shared/ipc-contract.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb62-${label}-`))
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

const FAKE_KEY = 'sk-abcdefghijklmnopqrstuvwxyz0123456789' // secrets-scan:allow dummy fixture for redaction assertion (not a credential)

const PAGE00_MD = '# 项目总览\n\nCAR 桌面端三层：内核编排 + 宿主装配 + 渲染层。\n'
const PAGE01_MD = '# 架构说明\n\n宿主装配层 = service.ts（会话/工具/安全面组装）。'

// ── 纯函数面：工具契约 ──

interface FakeMem {
  id: string
  text: string
  type?: string
  description?: string
  tags?: string[]
  keywords?: string[]
  updatedAt: number
}

function fakeProvider(opts: { pages?: Array<{ id: string; title: string; md: string; focus?: string }>; mems?: FakeMem[] } = {}) {
  const pages = opts.pages ?? [
    { id: '00', title: '项目总览', md: PAGE00_MD, focus: '总览' },
    { id: '01', title: '架构说明', md: PAGE01_MD },
  ]
  const mems = opts.mems ?? []
  const calls: string[] = []
  const provider: KnowledgeReadProvider = {
    async listWiki() {
      calls.push('listWiki')
      return pages.map((p) => ({
        id: p.id,
        title: p.title,
        ...(p.focus ? { focus: p.focus } : {}),
        chars: p.md.length,
        trustTier: p.id === '01' ? ('human-reviewed' as const) : ('unverified' as const),
        stalePageCount: p.id === '00' ? 0 : null,
      }))
    },
    async readWiki(id) {
      calls.push('readWiki:' + id)
      const p = pages.find((x) => x.id === id)
      if (!p) return null
      return {
        id: p.id,
        title: p.title,
        md: p.md,
        pageSha256: sha256(p.md),
        trust: { pageId: p.id, pageRev: 'abcd1234', baselineLabel: '9f31c2ab', stalePageCount: 1, repoHeadMoved: false },
      }
    },
    async listMemory() {
      calls.push('listMemory')
      return mems.map((m) => ({
        id: m.id,
        ...(m.type ? { type: m.type } : {}),
        description: memoryEntryDescription(m),
        tags: m.tags ?? [],
        keywords: m.keywords ?? [],
      }))
    },
    async readMemory(id) {
      calls.push('readMemory:' + id)
      const m = mems.find((x) => x.id === id)
      if (!m) return null
      return {
        id: m.id,
        text: m.text,
        ...(m.type ? { type: m.type } : {}),
        ...(m.description !== undefined ? { description: m.description } : {}),
        tags: m.tags ?? [],
        keywords: m.keywords ?? [],
        updatedAt: m.updatedAt,
      }
    },
  }
  return { provider, calls }
}

test('ZB62-1 工具契约：name/declaredSideEffect/参数面恰 kind+id；kind 非法工具错误；多余参数一律忽略', async () => {
  const { provider, calls } = fakeProvider()
  const tool = knowledgeReadTool(provider)
  assert.equal(tool.name, 'knowledge_read')
  assert.equal(tool.declaredSideEffect, 'readonly')
  const params = tool.parameters as { properties: Record<string, unknown>; required: string[] }
  assert.deepEqual(Object.keys(params.properties), ['kind', 'id'], '参数面恰 kind + id（无 path/dir/workspaceId）')
  assert.deepEqual(params.required, ['kind'])
  assert.ok(tool.description.includes(KNOWLEDGE_READ_DISCIPLINE_NOTE), 'description 含消费终止纪律句')
  const kindEnum = (params.properties['kind'] as { enum: string[] }).enum
  assert.deepEqual(kindEnum, ['wiki', 'memory'])
  // kind 非法 → 工具错误
  await assert.rejects(() => tool.run({ kind: 'fs' }) as Promise<unknown>, /kind 非法/)
  await assert.rejects(() => tool.run({} as Record<string, unknown>) as Promise<unknown>, /kind 非法/)
  // 多余参数（path / dir / workspaceId）一律忽略——provider 只收到 kind+id
  const r = (await tool.run({ kind: 'wiki', id: '01', path: '/etc/passwd', dir: '..', workspaceId: 'other-ws' })) as Record<string, unknown>
  assert.equal(r['kind'], 'wiki')
  assert.equal(r['id'], '01')
  assert.deepEqual(calls, ['readWiki:01'], 'provider 只收到 readWiki:01——多余 args 不产生任何面')
})

test('ZB62-2 目录面：wiki 目录带 trustTier/stalePageCount；memory 目录带 description/tags/keywords；超 6000 字符显式 listTruncated', async () => {
  const { provider } = fakeProvider({
    mems: [
      { id: 'mem-a', text: '第一条\n第二行', type: 'feedback', description: '钩子句 A', tags: ['质保'], keywords: ['qa'], updatedAt: 2 },
      { id: 'mem-b', text: '超长首行'.repeat(30), updatedAt: 1 }, // description 缺席 → 正文首行截断 ≤80
    ],
  })
  const tool = knowledgeReadTool(provider)
  const w = (await tool.run({ kind: 'wiki' })) as { kind: string; count: number; pages: Array<Record<string, unknown>> }
  assert.equal(w.kind, 'wiki')
  assert.equal(w.count, 2)
  assert.deepEqual(w.pages[0], { id: '00', title: '项目总览', focus: '总览', chars: PAGE00_MD.length, trustTier: 'unverified', stalePageCount: 0 })
  assert.equal(w.pages[1]!['trustTier'], 'human-reviewed')
  assert.equal(w.pages[1]!['stalePageCount'], null)
  const m = (await tool.run({ kind: 'memory' })) as { kind: string; count: number; entries: Array<Record<string, unknown>> }
  assert.equal(m.kind, 'memory')
  assert.equal(m.count, 2)
  assert.deepEqual(m.entries[0], { id: 'mem-a', type: 'feedback', description: '钩子句 A', tags: ['质保'], keywords: ['qa'] })
  assert.equal(m.entries[1]!['description'], ('超长首行'.repeat(30)).slice(0, 80), 'description 缺席 → 正文首行截断 ≤80')
  assert.equal('type' in m.entries[1]!, false, '无 type 不写键')

  // 目录过大：120 页 → 显式 listTruncated / totalAvailable / hint（禁静默截断）
  const many = Array.from({ length: 120 }, (_, i) => ({ id: String(i).padStart(3, '0'), title: `页面标题-${i}-` + '长'.repeat(40), md: 'x' }))
  const big = knowledgeReadTool(fakeProvider({ pages: many }).provider)
  const bl = (await big.run({ kind: 'wiki' })) as { kind: string; count: number; pages: unknown[]; listTruncated?: boolean; totalAvailable?: number; hint?: string }
  assert.equal(bl.kind, 'wiki')
  assert.equal(bl.count, 120, 'count = 总数')
  assert.equal(bl.listTruncated, true)
  assert.equal(bl.totalAvailable, 120)
  assert.ok(bl.pages.length < 120 && bl.pages.length > 0, '前缀截断保留部分清单')
  assert.ok(String(bl.hint).includes('id'), 'hint 指明用更具体方向或直接给 id')
  assert.ok(JSON.stringify(bl).length <= KNOWLEDGE_LIST_MAX_CHARS, `序列化 ≤ ${KNOWLEDGE_LIST_MAX_CHARS}`)
})

test('ZB62-3 wiki id 命中：同一状态头 + 正文截断 ≤12,000 标 truncated + 尾注纪律行 + redact 脱敏；未命中显式错误', async () => {
  const bigMd = '# 大页\n\n' + 'z'.repeat(12500)
  const secretMd = `# 密钥页\n\n配置：${FAKE_KEY}\n`
  const { provider } = fakeProvider({
    pages: [
      { id: '01', title: '架构说明', md: PAGE01_MD, focus: '架构' },
      { id: '02', title: '大页', md: bigMd },
      { id: '03', title: '密钥页', md: secretMd },
    ],
  })
  const tool = knowledgeReadTool(provider)
  // 普通命中
  const r = (await tool.run({ kind: 'wiki', id: '01' })) as Record<string, unknown>
  assert.equal(r['kind'], 'wiki')
  assert.equal(r['id'], '01')
  assert.equal(r['pageSha256'], sha256(PAGE01_MD))
  assert.equal(r['trustTier'], 'unverified')
  assert.equal(r['truncated'], undefined, '未超上限不带 truncated')
  const text = String(r['text'])
  assert.ok(text.startsWith('> 知识状态：机器生成·未人工核验 ｜ 页修订:abcd1234 ｜ 基线:9f31c2ab\n> 新鲜度：滞后（本页 1 个来源文件已变更，未经重新核验）\n> 使用纪律：'), '正文前 = LX-4 同一状态头')
  assert.ok(text.includes(PAGE01_MD.trim()), '正文在位')
  assert.ok(text.endsWith(KNOWLEDGE_READ_DISCIPLINE_NOTE), 'id 命中返回文本尾固定附纪律行')
  // 大页截断
  const big = (await tool.run({ kind: 'wiki', id: '02' })) as Record<string, unknown>
  assert.equal(big['truncated'], true)
  assert.ok(String(big['text']).includes('\n\n……〔截断〕\n\n' + KNOWLEDGE_READ_DISCIPLINE_NOTE), '截断标记后仍附纪律行')
  assert.ok(String(big['text']).length < 13200, '正文截断 ≤12,000（头与尾注不参与截断）')
  // 脱敏
  const sec = (await tool.run({ kind: 'wiki', id: '03' })) as Record<string, unknown>
  assert.ok(!String(sec['text']).includes(FAKE_KEY), '正文已过 redact——密钥不原样透出')
  assert.ok(Number(sec['redactedCount']) >= 1, 'redactedCount 如实带出')
  // 未命中 → 显式工具错误
  await assert.rejects(() => tool.run({ kind: 'wiki', id: '99' }) as Promise<unknown>, /未命中.*99/)
})

test('ZB62-4 memory id 命中/未命中：正文 + 尾注 + trust；未命中附 ≤5 个确定性候选 id（id 子串或 tag/keyword 互含）', async () => {
  const mems: FakeMem[] = [
    { id: 'mem-qa-1', text: '质保规则：交付前跑全量测试。', type: 'feedback', description: '质保', tags: ['质保'], keywords: ['qa', '回归'], updatedAt: 5 },
    { id: 'mem-qa-2', text: '第二/三条……', tags: ['质保'], updatedAt: 4 },
    { id: 'mem-qa-3', text: '三', updatedAt: 3 },
    { id: 'mem-qa-4', text: '四', updatedAt: 2 },
    { id: 'mem-qa-5', text: '五', updatedAt: 1 },
    { id: 'mem-qa-6', text: '六', updatedAt: 0 },
    { id: 'mem-deploy', text: '部署记录', tags: ['部署'], keywords: ['release'], updatedAt: 6 },
  ]
  const tool = knowledgeReadTool(fakeProvider({ mems }).provider)
  const hit = (await tool.run({ kind: 'memory', id: 'mem-qa-1' })) as Record<string, unknown>
  assert.equal(hit['kind'], 'memory')
  assert.equal(hit['id'], 'mem-qa-1')
  assert.equal(hit['trust'], '用户白盒记忆')
  assert.equal(hit['type'], 'feedback')
  assert.deepEqual(hit['tags'], ['质保'])
  assert.deepEqual(hit['keywords'], ['qa', '回归'])
  assert.equal(hit['updatedAt'], 5)
  assert.ok(String(hit['text']).startsWith('质保规则：交付前跑全量测试。'), '正文在位')
  assert.ok(String(hit['text']).endsWith(KNOWLEDGE_READ_DISCIPLINE_NOTE), '尾注纪律行')
  // 未命中：id 子串命中 → 候选取前 5（mem-qa-1..5，不含第 6 个）
  await assert.rejects(
    () => tool.run({ kind: 'memory', id: 'qa' }) as Promise<unknown>,
    (e: Error) => {
      assert.match(e.message, /未命中/)
      assert.match(e.message, /相近候选 id：mem-qa-1、mem-qa-2、mem-qa-3、mem-qa-4、mem-qa-5$/, '确定性候选恰 5 个（顺序 = 列表序）')
      return true
    },
  )
  // 未命中：tag/keyword 命中（query 'release' → mem-deploy）
  await assert.rejects(
    () => tool.run({ kind: 'memory', id: 'release-plan' }) as Promise<unknown>,
    (e: Error) => {
      assert.match(e.message, /相近候选 id：mem-deploy/)
      return true
    },
  )
  // 完全无关 → 无候选
  await assert.rejects(
    () => tool.run({ kind: 'memory', id: 'zzz-nothing' }) as Promise<unknown>,
    (e: Error) => {
      assert.match(e.message, /未命中/)
      assert.ok(!e.message.includes('相近候选'), '无匹配不编造候选')
      return true
    },
  )
  // 纯函数：候选上限 5 + 顺序
  const cat = mems.map((m) => ({ id: m.id, ...(m.type ? { type: m.type } : {}), description: memoryEntryDescription(m), tags: m.tags ?? [], keywords: m.keywords ?? [] }))
  assert.deepEqual(memoryIdCandidates(cat, 'mem-qa'), ['mem-qa-1', 'mem-qa-2', 'mem-qa-3', 'mem-qa-4', 'mem-qa-5'])
  assert.deepEqual(memoryIdCandidates(cat, 'mem'), ['mem-qa-1', 'mem-qa-2', 'mem-qa-3', 'mem-qa-4', 'mem-qa-5'], '上限 5')
  assert.deepEqual(memoryIdCandidates(cat, ''), [])
  // memory 正文同样过 redact
  const sec = (await tool.run({ kind: 'memory', id: 'secret-note' }).catch(() => null)) as unknown
  assert.equal(sec, null)
  const tool2 = knowledgeReadTool(fakeProvider({ mems: [{ id: 'm-sec', text: `token: ${FAKE_KEY}`, updatedAt: 1 }] }).provider)
  const r2 = (await tool2.run({ kind: 'memory', id: 'm-sec' })) as Record<string, unknown>
  assert.ok(!String(r2['text']).includes(FAKE_KEY), 'memory 正文已脱敏')
  assert.ok(Number(r2['redactedCount']) >= 1)
})

// ── 服务面 E2E ──

const SRC_A = 'export const a = 1\n'
const SRC_B = 'export const b = 2\n'

function statEntry(root: string, rel: string): { size: number; mtimeMs: number } {
  const st = statSync(join(root, rel))
  return { size: st.size, mtimeMs: st.mtimeMs }
}

function seedBaselineWiki(userData: string, wsId: string, root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), SRC_A, 'utf8')
  writeFileSync(join(root, 'src', 'b.ts'), SRC_B, 'utf8')
  const dir = join(userData, 'repo-wiki', wsId)
  mkdirSync(join(dir, 'pages'), { recursive: true })
  const manifest = {
    workspaceId: wsId,
    generatedAt: 1700000000000,
    model: 'test-model',
    durationMs: 1,
    pages: [
      { id: '00', title: '项目总览', chars: PAGE00_MD.length, files: ['src/a.ts'], focus: '总览', sources: [{ id: 's1', path: 'src/a.ts', sha256: sha256(SRC_A) }] },
      { id: '01', title: '架构说明', chars: PAGE01_MD.length, files: ['src/b.ts'], focus: '架构', sources: [{ id: 's1', path: 'src/b.ts', sha256: sha256(SRC_B) }] },
    ],
    baseline: { estimated: true, files: { 'src/a.ts': statEntry(root, 'src/a.ts'), 'src/b.ts': statEntry(root, 'src/b.ts') }, skipped: ['car.config.ts'] },
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  writeFileSync(join(dir, 'pages', '00.md'), PAGE00_MD, 'utf8')
  writeFileSync(join(dir, 'pages', '01.md'), PAGE01_MD, 'utf8')
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
  faces: Array<{ turnId: string; names: string[] }>
}

async function makeEnv(steps: Array<{ tool?: string; id?: string; args?: Record<string, unknown>; text?: string }>): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const faces: Env['faces'] = []
  let wi: WorkspaceInfo | null = null
  const svc = createHostService({
    userDataDir: userData,
    modelFnOverride: (h: SessionHandle) => {
      let i = 0
      return async (): Promise<HostModelStep> => {
        faces.push({ turnId: h.currentTurnId(), names: h.tools.map((t) => t.name) })
        const s = steps[i++] ?? { text: '（脚本尽）' }
        if (s.tool) {
          return { stopReason: 'toolUse' as const, toolCalls: [{ id: s.id ?? 'call-' + i, tool: s.tool, args: s.args ?? {} }] }
        }
        const text = s.text ?? ''
        if (text.length > 0) h.log.append('model', 'assistant', h.currentTurnId(), text)
        return { stopReason: 'stop' as const, text, secretsRedacted: 0 }
      }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  wi = ws
  void wi
  seedBaselineWiki(userData, ws.id, root)
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes, faces }
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

const payloadOf = (e: { payload: unknown }): Record<string, unknown> => (e.payload && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : {})

/** 某次调用 id 的最后一条 toolResult：成功 = result 对象；失败 = { __error: ... } */
function resultOf(env: Env, callId: string): Record<string, unknown> {
  const all = eventsOf(env)
    .filter((e) => e.kind === 'toolResult' && payloadOf(e)['id'] === callId)
    .map((e) => {
      const p = payloadOf(e)
      if (p['result'] && typeof p['result'] === 'object') return p['result'] as Record<string, unknown>
      return { __error: p['error'] !== undefined ? p['error'] : JSON.stringify(p) }
    })
  return all.at(-1) ?? {}
}

async function sendTurn(env: Env, text: string): Promise<string> {
  return ((await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }).turnId
}

async function waitTurnEnd(env: Env, turnId: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (eventsOf(env).some((x) => x.kind === 'turnEnd' && x.turnId === turnId)) return
    if (Date.now() > deadline) throw new Error(`等待超时：turnEnd(${turnId})`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

test('ZB62-5 服务面：开关关 = 不在工具面；开 = 挂上并全链真跑（目录/页读/记忆/未命中）；关 = 立即摘除；patch 部分更新', async () => {
  const env = await makeEnv([
    { text: '关态收口' },
    { tool: 'knowledge_read', id: 'k1', args: { kind: 'wiki' } },
    { tool: 'knowledge_read', id: 'k2', args: { kind: 'wiki', id: '00' } },
    { tool: 'knowledge_read', id: 'k3', args: { kind: 'memory' } },
    { tool: 'knowledge_read', id: 'k4', args: { kind: 'memory', id: 'mem-seed' } },
    { tool: 'knowledge_read', id: 'k5', args: { kind: 'wiki', id: '99' } },
    { tool: 'knowledge_read', id: 'k6', args: { kind: 'bogus' } },
    { text: '开态收口' },
    { text: '关态2收口' },
  ])
  try {
    // 预置白盒记忆
    const mem = (await env.svc.dispatch('memory:write', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      id: 'mem-seed',
      text: '质保规则：交付前跑全量测试。\n第二行内容。',
      tags: ['质保'],
      type: 'feedback',
      description: '质保规则（钩子句）',
      keywords: ['qa', '回归'],
    })) as { id: string }
    assert.equal(mem.id, 'mem-seed')

    // 缺省：设置 get 带新键 false
    const st0 = (await env.svc.dispatch('repoWikiSettings:get', { workspaceId: env.ws.id })) as Record<string, unknown>
    assert.equal(st0['knowledgeToolEnabled'], false, 'repoWikiSettings:get 回带新键（缺省 false）')
    assert.equal(st0['backflowEnabled'], false)
    assert.equal(st0['workspaceId'], env.ws.id)

    // 非法 patch：两键皆非 boolean → 校验错
    await assert.rejects(() => env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id }), /缺少可更新开关/)
    await assert.rejects(() => env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, knowledgeToolEnabled: 'yes' }), /缺少可更新开关/)

    // 关态 turn：工具面不含 knowledge_read
    const t1 = await sendTurn(env, '关态')
    await waitTurnEnd(env, t1)
    const f1 = env.faces.find((f) => f.turnId === t1)!
    assert.equal(f1.names.includes('knowledge_read'), false, '开关关 = knowledge_read 不进工具面（零变化）')

    // 开启（partial patch：未传 backflowEnabled → 保留 false）
    const st1 = (await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, knowledgeToolEnabled: true })) as Record<string, unknown>
    assert.equal(st1['knowledgeToolEnabled'], true)
    assert.equal(st1['backflowEnabled'], false, '未传键保留 current（部分更新）')
    assert.equal(st1['workspaceId'], env.ws.id)

    // 开态 turn：真跑 6 次调用 + 收口
    const t2 = await sendTurn(env, '开态')
    await waitTurnEnd(env, t2)
    assert.equal(env.faces.find((f) => f.turnId === t2)!.names.includes('knowledge_read'), true, '开关开 = 已开会话立即挂上 knowledge_read')

    // k1 wiki 目录
    const k1 = resultOf(env, 'k1')
    assert.equal(k1['kind'], 'wiki')
    assert.equal(k1['count'], 2)
    const pages = k1['pages'] as Array<Record<string, unknown>>
    assert.deepEqual(pages[0], { id: '00', title: '项目总览', focus: '总览', chars: PAGE00_MD.length, trustTier: 'unverified', stalePageCount: 0 })
    // k2 wiki 页读：状态头 + pageSha256
    const k2 = resultOf(env, 'k2')
    assert.equal(k2['kind'], 'wiki')
    assert.equal(k2['id'], '00')
    assert.equal(k2['trustTier'], 'unverified')
    assert.equal(k2['pageSha256'], sha256(PAGE00_MD), 'pageSha256 = 与 repoWikiGet.sha256 同算')
    const k2text = String(k2['text'])
    assert.ok(k2text.startsWith(`> 知识状态：机器生成·未人工核验 ｜ 页修订:${sha256(PAGE00_MD).slice(0, 8)} ｜ 基线:非git基线\n> 新鲜度：与基线一致（本页来源未见变更）\n> 使用纪律：`))
    assert.ok(k2text.includes('CAR 桌面端三层'))
    assert.ok(k2text.endsWith(KNOWLEDGE_READ_DISCIPLINE_NOTE))
    // k3 memory 目录
    const k3 = resultOf(env, 'k3')
    assert.equal(k3['kind'], 'memory')
    assert.equal(k3['count'], 1)
    assert.deepEqual(k3['entries'], [{ id: 'mem-seed', type: 'feedback', description: '质保规则（钩子句）', tags: ['质保'], keywords: ['qa', '回归'] }])
    // k4 memory 正文
    const k4 = resultOf(env, 'k4')
    assert.equal(k4['kind'], 'memory')
    assert.equal(k4['id'], 'mem-seed')
    assert.equal(k4['trust'], '用户白盒记忆')
    assert.ok(String(k4['text']).startsWith('质保规则：交付前跑全量测试。'))
    assert.ok(String(k4['text']).endsWith(KNOWLEDGE_READ_DISCIPLINE_NOTE))
    assert.equal(typeof k4['updatedAt'], 'number')
    // k5 wiki 未命中 / k6 kind 非法：显式错误（成对交回模型）
    assert.match(JSON.stringify(resultOf(env, 'k5')), /未命中|不存在/)
    assert.match(JSON.stringify(resultOf(env, 'k6')), /kind 非法/)

    // 授权审计：knowledge_read ⓪⁼ 直判 APPROVED 落链、零人审弹窗
    const roRows = eventsOf(env).filter((e) => e.turnId.includes('ro-tool:knowledge_read'))
    assert.equal(roRows.length, 6, '6 次调用逐次 ⓪⁼ 直判落链')
    for (const r of roRows) {
      const p = payloadOf(r)
      assert.equal(p['decision'], 'APPROVED')
      assert.equal(p['decidedBy'], 'policy')
      assert.ok(String((r.meta as Record<string, unknown>)['reason']).includes('knowledge_read'), 'reason 带规则标识')
    }
    assert.equal(env.pushes.filter((m) => m.topic === 'push:authz-pending').length, 0, 'knowledge_read 零人审弹窗')
    // 工具结果文本过 redact 后不泄漏（此处无密文——断 redactedCount 缺省不带键口径）
    assert.equal('redactedCount' in k2, false)

    // 关闭（partial patch）：立即摘除
    const st2 = (await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, knowledgeToolEnabled: false })) as Record<string, unknown>
    assert.equal(st2['knowledgeToolEnabled'], false)
    assert.equal(st2['backflowEnabled'], false)
    const t3 = await sendTurn(env, '关态2')
    await waitTurnEnd(env, t3)
    assert.equal(env.faces.find((f) => f.turnId === t3)!.names.includes('knowledge_read'), false, '关闭 = 立即从工具面摘除')
  } finally {
    env.svc.dispose()
  }
})

test('ZB62-6 授权门 ⓪⁼ 实时开关（fail-closed）：工具定义在面但开关关 → DENIED（knowledge-tool:disabled）+ 审计落链；readonly 策略会话天然放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb62-h-'))
  let enabled = false
  const steps: Array<{ tool?: string; id?: string; args?: Record<string, unknown> } | { text: string }> = [
    { tool: 'knowledge_read', id: 'd1', args: { kind: 'wiki' } },
    { text: '轮一收口' },
    { tool: 'knowledge_read', id: 'd2', args: { kind: 'wiki', id: '00' } },
    { text: '轮二收口' },
    { tool: 'knowledge_read', id: 'd3', args: { kind: 'wiki', id: '01' } },
    { text: '轮三收口' },
  ]
  const { provider } = fakeProvider()
  const deps: SessionHandleDeps = {
    workspaceId: 'ws',
    authzTimeoutMs: 50,
    sessionsDir: dir,
    emitEvent: () => {},
    emitAuthzPending: () => { throw new Error('knowledge_read 不该弹人审 pending') },
    emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }),
    contextWindow: 100_000,
    knowledgeToolEnabled: () => enabled,
  }
  const h = SessionHandle.createFresh({ sessionId: 'S-zb62-6', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  let i = 0
  h.attachModelFn(async (): Promise<HostModelStep> => {
    const s = steps[i++] ?? { text: '收口' }
    if ('tool' in s) return { stopReason: 'toolUse' as const, toolCalls: [{ id: s.id!, tool: s.tool!, args: s.args ?? {} }] }
    return { stopReason: 'stop' as const, text: s.text, secretsRedacted: 0 }
  })
  const run = async (text: string): Promise<void> => {
    h.sendTurn(text)
    for (let k = 0; k < 300 && h.busy; k++) await new Promise((r) => setTimeout(r, 10))
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(h.busy, false, '回合收口')
  }
  const toolResults = (id: string) => h.log.events.filter((e) => e.kind === 'toolResult' && payloadOf(e)['id'] === id)
  const authzRows = (id: string) => h.log.events.filter((e) => String(e.turnId).includes(`ro-tool:knowledge_read:${id}`))

  // 场景 A：工具定义硬挂在面（syncKnowledgeTool），但开关关 → 授权门实时 DENIED fail-closed
  h.syncKnowledgeTool(knowledgeReadTool(provider))
  assert.ok(h.tools.some((t) => t.name === 'knowledge_read'), '工具定义在面')
  await run('轮一：开关关')
  const d1 = toolResults('d1')
  assert.equal(d1.length, 1, 'd1 toolResult 落链')
  assert.match(JSON.stringify(d1[0]), /authorization-denied|knowledge-tool:disabled/, '拒绝结果成对交回模型')
  const a1 = authzRows('d1')
  assert.equal(a1.length, 1, 'DENIED 决策落链（审计可查）')
  assert.equal(payloadOf(a1[0]!)['decision'], 'DENIED')
  assert.ok(String((a1[0]!.meta as Record<string, unknown>)['reason']).includes('knowledge-tool:disabled'), 'reason 标明开关未开 fail-closed')

  // 场景 B：实时开关打开（不改工具面）→ 同定义放行（证明授权门是实时读、不是装配期快照）
  enabled = true
  await run('轮二：开关开')
  const d2 = toolResults('d2')
  assert.ok(d2.length >= 1)
  const r2 = (payloadOf(d2.at(-1)!)['result'] ?? {}) as Record<string, unknown>
  assert.equal(r2['kind'], 'wiki', 'd2 成功返回 wiki 页（末条 toolResult = 真结果——授权中间记录在前）')
  const a2 = authzRows('d2')
  assert.equal(a2.length, 1)
  assert.equal(payloadOf(a2[0]!)['decision'], 'APPROVED')
  assert.ok(String((a2[0]!.meta as Record<string, unknown>)['reason']).includes('knowledge_read'))

  // 场景 C：切 readonly 策略 → syncKnowledgeTool 仍保留 readonly 声明面（knowledge_read 是 readonly）→ ⓪⁼ 位于策略拒绝之前天然放行
  h.setPolicy('readonly')
  h.syncKnowledgeTool(knowledgeReadTool(provider))
  assert.ok(h.tools.some((t) => t.name === 'knowledge_read'), 'readonly 策略下知识工具仍在声明面（readonly 声明）')
  await run('轮三：readonly 策略')
  const d3 = toolResults('d3')
  assert.ok(d3.length >= 1)
  const r3 = (payloadOf(d3.at(-1)!)['result'] ?? {}) as Record<string, unknown>
  assert.equal(r3['kind'], 'wiki', 'readonly 会话 ⓪⁼ 放行 knowledge_read')
  assert.equal(authzRows('d3')[0] && payloadOf(authzRows('d3')[0]!)['decision'], 'APPROVED')

  // 摘除：syncKnowledgeTool(null) → 不在工具面
  h.syncKnowledgeTool(null)
  assert.equal(h.tools.some((t) => t.name === 'knowledge_read'), false, '摘除后不在工具面')
})