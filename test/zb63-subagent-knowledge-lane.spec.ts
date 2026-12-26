/**
 * 0.36.0 · LiveX-Wiki 随批 B · LX-5 子代理声明档（Q-LX5 用户裁决：主会话 + 子代理声明档）——zb63
 *
 * 判据：
 *  - 默认档零变化：spawn 无 type = readonly 档，子面白名单仍恰 ['fs_read']（SUBAGENT_TOOL_WHITELIST 未放宽）；
 *  - 声明档 fail-visible：type='knowledge' 但工作区 knowledgeToolEnabled=false → spawn 抛 CAR-E-SUBAGENT-WHITELIST（不静默降级）；
 *  - 显式 opt-in：type='knowledge' + 开关开 → 子面 ['fs_read','knowledge_read']，spawn 叙事 whitelist / subagentType='knowledge'，
 *    子模型真调 knowledge_read（wiki 页 + memory 条目）→ 子链 toolResult 成对落链，授权 ⓪⁼ 直判 APPROVED 落子链（零父 pending）；
 *  - 实时开关：子链运行中关开关 → 下一次 knowledge_read 被 childAuthorize 实时 DENIED（knowledge-tool:disabled，落子链）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { loadSessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import { KNOWLEDGE_READ_DISCIPLINE_NOTE } from '../src/host-core/tools.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb63-${label}-`))
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

const PAGE00_MD = '# 项目总览\n\nCAR 桌面端三层：内核编排 + 宿主装配 + 渲染层。\n'
const SRC_A = 'export const a = 1\n'

function statEntry(root: string, rel: string): { size: number; mtimeMs: number } {
  const st = statSync(join(root, rel))
  return { size: st.size, mtimeMs: st.mtimeMs }
}

function seedBaselineWiki(userData: string, wsId: string, root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), SRC_A, 'utf8')
  const dir = join(userData, 'repo-wiki', wsId)
  mkdirSync(join(dir, 'pages'), { recursive: true })
  const manifest = {
    workspaceId: wsId,
    generatedAt: 1700000000000,
    model: 'test-model',
    durationMs: 1,
    pages: [
      { id: '00', title: '项目总览', chars: PAGE00_MD.length, files: ['src/a.ts'], focus: '总览', sources: [{ id: 's1', path: 'src/a.ts', sha256: sha256(SRC_A) }] },
    ],
    baseline: { estimated: true, files: { 'src/a.ts': statEntry(root, 'src/a.ts') }, skipped: ['car.config.ts'] },
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  writeFileSync(join(dir, 'pages', '00.md'), PAGE00_MD, 'utf8')
}

const payloadOf = (e: unknown): Record<string, unknown> => {
  const p = (e as { payload?: unknown }).payload
  return p && typeof p === 'object' ? (p as Record<string, unknown>) : {}
}

function chainEvents(root: string, sid: string): Array<Record<string, unknown>> {
  const loaded = loadSessionLog(join(root, '.car', 'sessions', sid + '.jsonl'))
  assert.equal(loaded.brokenAt, null, `链 ${sid} 哈希链必须完整`)
  return loaded.log.events as unknown as Array<Record<string, unknown>>
}

function systemPayloads(events: Array<Record<string, unknown>>, type: string): Array<Record<string, unknown>> {
  return events.filter((e) => e['kind'] === 'system' && (e['payload'] as Record<string, unknown> | null)?.['type'] === type).map((e) => e['payload'] as Record<string, unknown>)
}

/** 某子链 callId 的最后一条 toolResult（成功 = result；失败 = { __error }） */
function lastToolResult(events: Array<Record<string, unknown>>, callId: string): Record<string, unknown> {
  const rows = events
    .filter((e) => e['kind'] === 'toolResult' && (((e['payload'] as Record<string, unknown> | undefined)?.['id'] ?? '') === callId))
    .map((e) => {
      const p = e['payload'] as Record<string, unknown>
      if (p['result'] && typeof p['result'] === 'object') return p['result'] as Record<string, unknown>
      return { __error: p['error'] !== undefined ? p['error'] : JSON.stringify(p) }
    })
  return rows.at(-1) ?? {}
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
}

interface ChildStep {
  tool?: string
  args?: Record<string, unknown>
  text?: string
  /** 工具调用前执行的钩子（例如实时切开关） */
  before?: () => Promise<void> | void
}

async function makeEnv(opts: {
  parentSteps: Array<{ tool?: string; args?: Record<string, unknown>; text?: string }>
  childScripts: Record<string, ChildStep[]>
  captured: { toolDefsByChild: Record<string, string[]> }
  enableKnowledge?: boolean
}): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 5000,
    modelFnOverride: (h: SessionHandle) => {
      let i = 0
      return async (): Promise<HostModelStep> => {
        const s = opts.parentSteps[i++] ?? { text: '（脚本尽）' }
        if (s.tool) return { stopReason: 'toolUse' as const, toolCalls: [{ id: 'p-' + i, tool: s.tool, args: s.args ?? {} }] }
        const text = s.text ?? ''
        if (text.length > 0) h.log.append('model', 'assistant', h.currentTurnId(), text)
        return { stopReason: 'stop' as const, text, secretsRedacted: 0 }
      }
    },
    childModelFnOverride: (o: ChildModelFnOpts) => {
      const sid = o.log.sessionId
      opts.captured.toolDefsByChild[sid] = o.toolDefs.map((t) => t.name)
      const steps = opts.childScripts[sid] ?? [{ text: '子结论：默认完成' }]
      let i = 0
      return async (): Promise<HostModelStep> => {
        const s = steps[i++] ?? { text: '子结论：完成' }
        if (s.before) await s.before()
        if (s.tool) return { stopReason: 'toolUse' as const, toolCalls: [{ id: 'ck-' + i, tool: s.tool, args: s.args ?? {} }] }
        const text = s.text ?? ''
        if (text.length > 0) o.log.append('model', 'assistant', 'T1', text)
        return { stopReason: 'stop' as const, text, secretsRedacted: 0 }
      }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => {
    pushes.push(m)
    if (m.topic === 'push:authz-pending') {
      const p = m.payload as { requestId: string }
      setTimeout(() => {
        void svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'session' }).catch(() => {})
      }, 30)
    }
  })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  seedBaselineWiki(userData, ws.id, root)
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  // 记忆夹具
  await svc.dispatch('memory:write', {
    workspaceId: ws.id,
    sessionId: sess.sessionId,
    id: 'mem-seed',
    text: '质保规则：交付前跑全量测试。',
    tags: ['质保'],
    type: 'feedback',
    description: '质保规则',
  })
  if (opts.enableKnowledge) {
    await svc.dispatch('repoWikiSettings:set', { workspaceId: ws.id, knowledgeToolEnabled: true })
  }
  return { svc, ws, sess, root, pushes }
}

async function waitTurnEnd(svc: HostService, wid: string, sid: string, timeoutMs = 15000): Promise<void> {
  const t0 = Date.now()
  for (;;) {
    const rep = (await svc.dispatch('audit:report', { workspaceId: wid, sessionId: sid })) as { events: Array<{ kind: string; turnId: string; meta?: Record<string, unknown> }> }
    if (rep.events.some((e) => e.kind === 'turnEnd' && !e.turnId.startsWith('authz:') && (e.meta as Record<string, unknown> | null)?.['reason'] === 'completed')) return
    if (Date.now() - t0 > timeoutMs) throw new Error('等待 turn 收口超时')
    await new Promise((r) => setTimeout(r, 50))
  }
}

test("ZB63-1 默认档零变化（readonly 仍恰 ['fs_read']）+ knowledge 档在开关关时 spawn fail-visible", async () => {
  const captured = { toolDefsByChild: {} as Record<string, string[]> }
  const env = await makeEnv({
    parentSteps: [
      { tool: 'subagent_spawn', args: { task: '默认只读调研', id: 'SA-RO' } },
      { tool: 'subagent_join', args: { id: 'SA-RO' } },
      { tool: 'subagent_spawn', args: { task: '知识档但开关关', id: 'SA-KL-OFF', type: 'knowledge' } },
      { text: '父收口' },
    ],
    childScripts: { 'SA-RO': [{ text: '只读子结论' }] },
    captured,
  })
  try {
    await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '派子代理' })
    await waitTurnEnd(env.svc, env.ws.id, env.sess.sessionId)
    const parent = chainEvents(env.root, env.sess.sessionId)
    const spawns = systemPayloads(parent, 'subagent/spawn')
    assert.equal(spawns.length, 1, 'knowledge 档开关关 = 零副作用拒绝（前置校验先于 spawn 声明——只留默认档声明）')
    const ro = spawns.find((s) => (s['subagentId'] ?? s['id']) === 'SA-RO')
    assert.ok(ro, '默认档 spawn 声明在链')
    assert.deepEqual(ro!['whitelist'], ['fs_read'], '默认白名单未放宽')
    assert.equal('subagentType' in ro!, false, '缺省档不落 subagentType 键（零变化）')
    assert.deepEqual(captured.toolDefsByChild['SA-RO'], ['fs_read'], '默认子面工具定义仍恰 fs_read')
    assert.equal(existsSync(join(env.root, '.car', 'sessions', 'SA-KL-OFF.jsonl')), false, 'fail-visible：未建子链')
    // spawn 失败调用成对交回模型：显式错误（CAR-E-SUBAGENT-WHITELIST）
    const failCall = parent.filter((e) => e['kind'] === 'toolResult' && String(e['turnId'] ?? '') === 'T1' && JSON.stringify(e['payload']).includes('knowledge_read'))
    assert.ok(failCall.length >= 1, '失败 toolResult 落父链')
    assert.match(JSON.stringify(failCall), /CAR-E-SUBAGENT-WHITELIST/, 'spawn 失败显式报未接线/开关未开（fail-visible）')
    assert.equal(captured.toolDefsByChild['SA-KL-OFF'], undefined, '未创建子模型面（开关关 → fail-visible，不静默降级成无知识工具子面）')
  } finally {
    env.svc.dispose()
  }
})

test("ZB63-2 声明档 knowledge：开关开 → 子面 ['fs_read','knowledge_read'] + 真调 knowledge_read（wiki/memory）+ ⓪⁼ APPROVED 落子链", async () => {
  const captured = { toolDefsByChild: {} as Record<string, string[]> }
  const env = await makeEnv({
    parentSteps: [
      { tool: 'subagent_spawn', args: { task: '知识档调研', id: 'SA-KL', type: 'knowledge' } },
      { tool: 'subagent_join', args: { id: 'SA-KL' } },
      { text: '父收口' },
    ],
    childScripts: {
      'SA-KL': [
        { tool: 'knowledge_read', args: { kind: 'wiki', id: '00' } }, // ck-1
        { tool: 'knowledge_read', args: { kind: 'memory', id: 'mem-seed' } }, // ck-2
        { text: '子结论：知识已读' },
      ],
    },
    captured,
    enableKnowledge: true,
  })
  try {
    await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '派知识档' })
    await waitTurnEnd(env.svc, env.ws.id, env.sess.sessionId)
    const parent = chainEvents(env.root, env.sess.sessionId)
    const spawns = systemPayloads(parent, 'subagent/spawn')
    assert.equal(spawns.length, 1, 'spawn 成功')
    assert.deepEqual(spawns[0]!['whitelist'], ['fs_read', 'knowledge_read'], '声明档白名单落链')
    assert.equal(spawns[0]!['subagentType'], 'knowledge', 'subagentType 落链')
    assert.deepEqual(captured.toolDefsByChild['SA-KL'], ['fs_read', 'knowledge_read'], '子面工具定义 = fs_read + knowledge_read')

    const child = chainEvents(env.root, 'SA-KL')
    const ck1 = lastToolResult(child, 'ck-1')
    assert.equal(ck1['kind'], 'wiki')
    assert.equal(ck1['id'], '00')
    assert.equal(ck1['pageSha256'], sha256(PAGE00_MD))
    assert.ok(String(ck1['text']).includes('> 知识状态：机器生成·未人工核验 ｜ 页修订:'))
    assert.ok(String(ck1['text']).includes('新鲜度：与基线一致（本页来源未见变更）'))
    assert.ok(String(ck1['text']).endsWith(KNOWLEDGE_READ_DISCIPLINE_NOTE))
    const ck2 = lastToolResult(child, 'ck-2')
    assert.equal(ck2['kind'], 'memory')
    assert.equal(ck2['id'], 'mem-seed')
    assert.equal(ck2['trust'], '用户白盒记忆')
    assert.ok(String(ck2['text']).startsWith('质保规则：交付前跑全量测试。'))
    assert.ok(String(ck2['text']).endsWith(KNOWLEDGE_READ_DISCIPLINE_NOTE))

    // 授权 ⓪⁼ 直判：子链 authz turnEnd 两条（ck-1/ck-2）APPROVED，reason 标明 knowledge_read；零 knowledge_read 人审弹窗
    const authzEnds = child.filter((e) => e['kind'] === 'turnEnd' && String(e['turnId']).startsWith('authz:SA-KL:ro-tool:knowledge_read:'))
    assert.equal(authzEnds.length, 2, '两次 knowledge_read 逐次 ⓪⁼ 直判落子链')
    for (const a of authzEnds) {
      const p = a['payload'] as Record<string, unknown>
      assert.equal(p['decision'], 'APPROVED')
      assert.equal(p['decidedBy'], 'policy')
      assert.ok(String((a['meta'] as Record<string, unknown> | null)?.['reason']).includes('knowledge_read'))
    }
    const pendingTools = env.pushes.filter((m) => m.topic === 'push:authz-pending').map((m) => (m.payload as Record<string, unknown>)['tool'])
    assert.equal(pendingTools.includes('knowledge_read'), false, 'knowledge_read 零人审弹窗（spawn 自身的人审单列）')
  } finally {
    env.svc.dispose()
  }
})

test('ZB63-3 子链实时开关：运行中关开关 → 下一次 knowledge_read 被 childAuthorize 实时 DENIED（knowledge-tool:disabled）', async () => {
  const captured = { toolDefsByChild: {} as Record<string, string[]> }
  let svcRef: HostService | null = null
  let wsId = ''
  const env = await makeEnv({
    parentSteps: [
      { tool: 'subagent_spawn', args: { task: '知识档 + 中途关开关', id: 'SA-KL', type: 'knowledge' } },
      { tool: 'subagent_join', args: { id: 'SA-KL' } },
      { text: '父收口' },
    ],
    childScripts: {
      'SA-KL': [
        { tool: 'knowledge_read', args: { kind: 'wiki', id: '00' } }, // ck-1：开关开 → 放行
        {
          before: async () => {
            await svcRef!.dispatch('repoWikiSettings:set', { workspaceId: wsId, knowledgeToolEnabled: false })
          },
          tool: 'knowledge_read',
          args: { kind: 'wiki', id: '00' }, // ck-2：开关已关 → 实时 DENIED
        },
        { text: '子结论：第二次被拒' },
      ],
    },
    captured,
    enableKnowledge: true,
  })
  try {
    svcRef = env.svc
    wsId = env.ws.id
    await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '派知识档' })
    await waitTurnEnd(env.svc, env.ws.id, env.sess.sessionId)
    const child = chainEvents(env.root, 'SA-KL')
    const ck1 = lastToolResult(child, 'ck-1')
    assert.equal(ck1['kind'], 'wiki', '关开关前 knowledge_read 放行成功')
    const ck2 = lastToolResult(child, 'ck-2')
    assert.match(JSON.stringify(ck2), /authorization-denied/, '关开关后子链实时 DENIED（fail-closed）')
    assert.equal(ck2['kind'], undefined, 'DENIED 不返回任何知识内容')
    const authzEnds = child.filter((e) => e['kind'] === 'turnEnd' && String(e['turnId']).startsWith('authz:SA-KL:ro-tool:knowledge_read:'))
    assert.equal(authzEnds.length, 2)
    const decs = authzEnds.map((a) => (a['payload'] as Record<string, unknown>)['decision'])
    assert.deepEqual(decs, ['APPROVED', 'DENIED'], '先 APPROVED 后 DENIED（实时读开关——非装配期快照）')
    const denied = authzEnds[1]!
    assert.ok(String((denied['meta'] as Record<string, unknown> | null)?.['reason']).includes('knowledge-tool:disabled'), 'DENIED reason 标明开关未开 fail-closed')
  } finally {
    env.svc.dispose()
  }
})