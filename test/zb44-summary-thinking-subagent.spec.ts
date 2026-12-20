/**
 * zb44 · 长任务优化第三批（2026-12-20 用户令「摘要请求显式关思考、Agent 继承会话思考档」；
 * 同日用户裁决「摘要 / 旁路请求：按模型默认设置走」）
 *
 * 背景：spider-douyin 长任务实战（DeepSeek × Anthropic 兼容网关）13 次检查点摘要各花 7K~14K 输出 token——
 * 该网关在 thinking 字段缺席时默认开思考，旁路摘要请求此前恒为「不下发」。
 *  - 项一 摘要请求显式关思考 → **裁决改向：按模型默认设置走**。真网关验证（tokenhub 四模型 10 请求）：
 *    网关接受 `thinking:{type:'disabled'}`（全 200）但思考型模型照旧输出 thinking 块 → 显式关不兑现。
 *    最终形态 = 摘要 / 旁路请求**不带任何思考参数**（`thinking` 键不在、`max_tokens` 内核缺省），由模型 /
 *    网关默认决定；内核不加显式关参数（1.30.1 候选只剩 G9 参数判重）；桌面不加能力探测 / 选项
 *    （explicitReasoningOff / kernelExplicitThinkingOff 已拆）。
 *  - 项二 子 Agent 继承会话思考档：子链模型回调与主模型同读 handle.requestReasoning()（每请求实时读）；
 *    会话未选档 / 收尾轮 = null → 请求字节面不变。
 *
 * 覆盖：
 *  - zb44-1   E2E 检查点摘要请求：真实服务路径（回合内压缩 → 旁路请求 → 回环网关）——摘要请求按模型默认
 *             （无 thinking 键、无 reasoning_effort、max_tokens = 内核缺省；会话选了 high 也不带档）；
 *             同回合主链请求照常带 high 档
 *  - zb44-2   E2E 子 Agent 继承：会话 high 档 → 子 Agent 子链请求带 thinking + 随档 max_tokens
 *  - zb44-3   E2E 子 Agent 未选档：子链请求无 thinking 键、max_tokens 内核缺省（继承前的字节面）
 *  - zb44-4   createChatModelFn 请求体：null / 'off' 档 = 无 thinking 键 + 缺省 max_tokens（字节面一致）；
 *             medium / high 档照常带档
 *  - zb44-5   接线静态门：显式关思考接线已拆（service / model 无 explicitReasoningOff / 探测符号）；
 *             检查点摘要调用点不带档；带档回调只有主模型与子 Agent 子链模型两处
 * 前提纪律：全注入临时目录 + 回环 socket；E2E 经宿主公共 API 驱动；假凭据为 fixture 靶料。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { createChatModelFn, loadHostRuntime } from '../src/host-core/model.ts'
import { KERNEL_DEFAULT_MAX_TOKENS } from '../src/shared/reasoning-limits.ts'
import { CHECKPOINT_SECTIONS } from '../src/host-core/turnCheckpoint.ts'
import type { SessionEventDTO, SessionEventPush, SessionInfo, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const srcText = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

// ────────────── 回环 SSE 网关（anthropic 形态；抓请求体 = 线上形态断言数据源） ──────────────

const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
/** 一轮纯文本应答；inputTokens = 该步落链的用量 input（缺省 1000——远低于压缩线） */
const textEvents = (text: string, inputTokens = 1000): unknown[] => [
  { type: 'message_start', message: { role: 'assistant', usage: { input_tokens: inputTokens, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 12 } },
  { type: 'message_stop' },
]
const toolUseEvents = (id: string, name: string, argsJson: string, inputTokens = 1000): unknown[] => [
  { type: 'message_start', message: { role: 'assistant', usage: { input_tokens: inputTokens, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: argsJson } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
  { type: 'message_stop' },
]
/** 请求体里最后一条 user 消息的文本（content 为字符串或 text 块数组） */
const lastUserText = (body: Record<string, unknown>): string => {
  const msgs = (body['messages'] ?? []) as Array<{ role?: string; content?: unknown }>
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]!.role !== 'user') continue
    const c = msgs[i]!.content
    if (typeof c === 'string') return c
    if (Array.isArray(c)) return c.map((b) => (b && typeof b === 'object' ? String((b as { text?: unknown }).text ?? '') : '')).join('')
  }
  return ''
}
/** 固定八节的合法检查点摘要（checkpointTextOf 的放行形态——落链 source = model） */
const MODEL_SUMMARY = [
  '## 主要请求与意图', '整理发票目录', '## 关键技术概念', '（无）', '## 文件与代码', 'invoices/a.csv（1 行）',
  '## 错误与修复', '（无）', '## 待办事项', '（无）', '## 当前工作', '已读完 a.csv', '## 下一步', '继续', '## 关键背景', '（无）',
].join('\n')
/** 旁路摘要请求的线上判据：主模型请求恒带工具集，摘要请求 toolDefs 为空 → 请求体无 tools 键 */
const isSummaryRequest = (body: Record<string, unknown>): boolean => !Array.isArray(body['tools'])
const hasSpawnTool = (body: Record<string, unknown>): boolean =>
  (Array.isArray(body['tools']) ? (body['tools'] as Array<{ name?: unknown }>) : []).some((t) => t?.name === 'subagent_spawn')

interface Gateway { server: Server; url: Promise<string>; bodies: () => Array<Record<string, unknown>> }
function captureGateway(responder: (body: Record<string, unknown>, n: number) => unknown[]): Gateway {
  const bodies: Array<Record<string, unknown>> = []
  let resolveUrl!: (u: string) => void
  const url = new Promise<string>((r) => (resolveUrl = r))
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => {
      raw += c.toString('utf8')
    })
    req.on('end', () => {
      const body = JSON.parse(raw) as Record<string, unknown>
      bodies.push(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(responder(body, bodies.length).map(sse).join(''))
      res.end()
    })
  })
  server.listen(0, '127.0.0.1', () => resolveUrl(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`))
  return { server, url, bodies: () => bodies }
}
const closeGateway = (gw: Gateway): Promise<void> => new Promise<void>((r) => gw.server.close(() => r()))

/** 凭据 env 兜底（loadHostRuntime 契约：CAR_ALLOW_ENV_CREDENTIALS=1——值为假靶料非真实凭据；返回还原函数） */
function fakeCreds(label: string): () => void {
  const prev = { key: process.env.OPENAI_API_KEY, ak: process.env.ANTHROPIC_API_KEY, allow: process.env.CAR_ALLOW_ENV_CREDENTIALS }
  process.env.OPENAI_API_KEY = `sk-test-zb44-${label}` // secrets-scan:allow（测试 fixture 假靶料，非真实凭据）
  process.env.ANTHROPIC_API_KEY = `ak-test-zb44-${label}` // secrets-scan:allow（测试 fixture 假靶料，非真实凭据）
  process.env.CAR_ALLOW_ENV_CREDENTIALS = '1'
  return () => {
    process.env.OPENAI_API_KEY = prev.key
    process.env.ANTHROPIC_API_KEY = prev.ak
    process.env.CAR_ALLOW_ENV_CREDENTIALS = prev.allow
  }
}

interface HttpEnv {
  svc: HostService
  ws: WorkspaceInfo
  sid: string
  root: string
  gw: Gateway
  pushes: PushMessage[]
  restoreEnv: () => void
}
/** 带真实适配器装配的宿主（anthropic 形态、无显式 maxTokens——缺省随档可观测） */
async function setupHttp(label: string, responder: (body: Record<string, unknown>, n: number) => unknown[]): Promise<HttpEnv> {
  const gw = captureGateway(responder)
  const baseUrl = await gw.url
  const root = mkdtempSync(join(tmpdir(), `car-zb44-${label}-ws-`))
  writeFileSync(join(root, 'car.config.ts'), `export default { llm: { baseUrl: '${baseUrl}', model: 'm-zb44', adapterId: 'anthropic' } }\n`, 'utf8')
  const restoreEnv = fakeCreds(label)
  const svc = createHostService({ userDataDir: mkdtempSync(join(tmpdir(), `car-zb44-${label}-ud-`)), authzTimeoutMs: 120_000 })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as SessionInfo
  assert.equal(sess.modelError ?? null, null, '模型装配失败 = 前置失效——先修前提再断言')
  return { svc, ws, sid: sess.sessionId, root, gw, pushes, restoreEnv }
}

/** 父会话的链事件——子 Agent 子链的事件走同一推送面（子会话自己的回合号同样从 T1 起），须按 sessionId 过滤 */
const eventsOf = (env: { sid: string; pushes: PushMessage[] }): SessionEventDTO[] =>
  env.pushes
    .filter((m) => m.topic === 'push:session-event' && (m.payload as SessionEventPush).sessionId === env.sid)
    .map((m) => (m.payload as SessionEventPush).event)
const endReason = (end: SessionEventDTO): unknown => (end.meta as { reason?: unknown } | undefined)?.reason

/** 发一回合并等到收口；返回该回合的收口事件与线上请求体 */
async function sendTurn(env: HttpEnv, text: string): Promise<{ end: SessionEventDTO; bodies: Array<Record<string, unknown>> }> {
  const before = env.gw.bodies().length
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sid, text })) as { turnId: string }
  const deadline = Date.now() + 20_000
  for (;;) {
    const end = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === sent.turnId)
    if (end) return { end, bodies: env.gw.bodies().slice(before) }
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${sent.turnId}）——已见: ${eventsOf(env).map((x) => x.kind).join(',')}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}
const shutdown = (env: HttpEnv): void => {
  env.svc.closeAll?.()
  env.svc.dispose()
  env.restoreEnv()
}
const compactNotes = (env: HttpEnv): Array<Record<string, unknown>> =>
  eventsOf(env)
    .filter((x) => x.kind === 'system' && (x.payload as { type?: string } | undefined)?.type === 'context/compact')
    .map((x) => (x.payload ?? {}) as Record<string, unknown>)

// ==================== 项一：摘要 / 旁路请求按模型默认设置走 ====================

test('zb44-1 E2E 检查点摘要请求按模型默认设置走：真实服务路径——摘要请求无 thinking 键、无 reasoning_effort、max_tokens = 内核缺省（会话 high 也不带档）；同回合主链请求照常带 high 档', async () => {
  let main = 0
  const env = await setupHttp('ckpt', (body) => {
    if (isSummaryRequest(body)) return textEvents(MODEL_SUMMARY) // 旁路摘要请求
    main++
    if (main === 1) return textEvents('先看一下目录') // T0（历史回合——被折叠的那一段）
    if (main === 2) return toolUseEvents('c1', 'fs_read', JSON.stringify({ path: 'notes.txt' }), 85_000) // T1 步 1：用量过 80% 线
    return textEvents('完成') // T1 步 2（压缩落链之后）
  })
  try {
    writeFileSync(join(env.root, 'notes.txt'), 'date,amount\n2026-01-01,100\n', 'utf8')
    assert.equal(endReason((await sendTurn(env, '旧任务')).end), 'completed')
    await env.svc.dispatch('continuationSettings:set', { patch: { mode: 'off' } })
    await env.svc.dispatch('session:set-model', { workspaceId: env.ws.id, sessionId: env.sid, model: 'm-zb44', contextWindow: 100_000, reasoningEffort: 'high' })
    const { end, bodies } = await sendTurn(env, '当前任务')
    assert.equal(endReason(end), 'completed', '摘要路径不改变回合收口')
    const summaries = bodies.filter(isSummaryRequest)
    assert.equal(summaries.length, 1, '回合内压缩恰发一次旁路摘要请求')
    const s = summaries[0]!
    assert.ok(lastUserText(s).includes(CHECKPOINT_SECTIONS[0]), `确是检查点摘要请求：${lastUserText(s).slice(0, 60)}`)
    assert.equal(Object.hasOwn(s, 'tools'), false, '摘要请求不带工具')
    assert.equal(Object.hasOwn(s, 'thinking'), false, '摘要请求按模型默认走：无 thinking 键（不显式关、不带会话档）')
    assert.equal(Object.hasOwn(s, 'reasoning_effort'), false, '摘要请求无 reasoning_effort')
    assert.equal(s['max_tokens'], KERNEL_DEFAULT_MAX_TOKENS, '摘要请求 max_tokens 不随档 = 内核缺省')
    const mainBodies = bodies.filter((b) => !isSummaryRequest(b))
    assert.equal(mainBodies.length, 2, 'T1 两步（步 1 用量过线 → 步 2 之前压缩）')
    assert.deepEqual(
      mainBodies.map((b) => [b['thinking'], b['max_tokens']]),
      [[{ type: 'enabled', budget_tokens: 16384 }, 20480], [{ type: 'enabled', budget_tokens: 16384 }, 20480]],
      '主链请求照常带会话档',
    )
    assert.ok(bodies.indexOf(summaries[0]!) > bodies.indexOf(mainBodies[0]!) && bodies.indexOf(summaries[0]!) < bodies.indexOf(mainBodies[1]!), '摘要请求落在两步之间')
    const model = compactNotes(env).filter((n) => n['outcome'] === 'checkpoint' && n['source'] === 'model')
    assert.equal(model.length, 1, `模型摘要落链：${JSON.stringify(compactNotes(env))}`)
    assert.ok(JSON.stringify(mainBodies[1]).includes('## 下一步'), '模型摘要（system 消息）进入下一步请求')
  } finally {
    shutdown(env)
    await closeGateway(env.gw)
  }
})

// ==================== 项二：子 Agent 继承会话思考档 ====================

/** 宿主脚本：主模型派一个子 Agent → 汇合 → 收口；子 Agent 子链模型纯文本应答。人审自动应答 */
async function subagentEnv(label: string, reasoningEffort?: 'high'): Promise<{ env: HttpEnv; child: Array<Record<string, unknown>>; parent: Array<Record<string, unknown>>; joined: Record<string, unknown> | undefined; digest: string }> {
  let parentSteps = 0
  const env = await setupHttp(label, (body) => {
    if (!hasSpawnTool(body)) return textEvents('子结论：完成')
    parentSteps++
    if (parentSteps === 1) return toolUseEvents('sp', 'subagent_spawn', JSON.stringify({ task: '读 notes.txt 并给结论', id: 'SA-A' }))
    if (parentSteps === 2) return toolUseEvents('jn', 'subagent_join', JSON.stringify({ id: 'SA-A' }))
    return textEvents('收口')
  })
  env.svc.onPush((m) => {
    // 人审自动应答（subagent_spawn / join 在缺省策略下走人审门——k2 harness 同款）
    if (m.topic === 'push:authz-pending') {
      const p = m.payload as { requestId: string }
      setTimeout(() => {
        void env.svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'session' }).catch(() => { /* 已决 = 噪声 */ })
      }, 0)
    }
  })
  writeFileSync(join(env.root, 'notes.txt'), 'date,amount\n2026-01-01,100\n', 'utf8')
  await env.svc.dispatch('continuationSettings:set', { patch: { mode: 'off' } })
  if (reasoningEffort) {
    await env.svc.dispatch('session:set-model', { workspaceId: env.ws.id, sessionId: env.sid, model: 'm-zb44', reasoningEffort })
  }
  const { end, bodies } = await sendTurn(env, '派一个子 Agent')
  assert.equal(endReason(end), 'completed', '父回合收口')
  const events = eventsOf(env)
  const joined = events
    .filter((x) => x.kind === 'toolResult' && (x.payload as { id?: string } | undefined)?.id === 'jn')
    .map((x) => (x.payload as { result?: Record<string, unknown> }).result)
    .at(-1)
  const digest = events.map((x) => `${x.turnId}:${x.kind}${x.kind === 'system' || x.kind === 'turnEnd' ? JSON.stringify(x.payload ?? x.meta).slice(0, 80) : ''}`).join(' | ')
  assert.equal(joined?.['ok'], true, `子 Agent 汇合成功：${JSON.stringify(joined)}\n事件：${digest}`)
  assert.match(String(joined?.['summary']), /子结论/)
  return { env, child: bodies.filter((b) => !hasSpawnTool(b)), parent: bodies.filter(hasSpawnTool), joined, digest }
}

test('zb44-2 E2E 子 Agent 继承会话思考档：会话 high 档 → 子 Agent 子链请求带 thinking + 随档 max_tokens（与主模型同一取值口）', async () => {
  const { env, child, parent, digest } = await subagentEnv('sub-high', 'high')
  try {
    assert.equal(child.length, 1, '子链恰一次模型请求')
    assert.deepEqual([child[0]!['thinking'], child[0]!['max_tokens']], [{ type: 'enabled', budget_tokens: 16384 }, 20480], '子 Agent 子链请求继承 high 档')
    assert.deepEqual(
      parent.map((b) => [b['thinking'], b['max_tokens']]),
      [[{ type: 'enabled', budget_tokens: 16384 }, 20480], [{ type: 'enabled', budget_tokens: 16384 }, 20480], [{ type: 'enabled', budget_tokens: 16384 }, 20480]],
      `主模型三步照常带档\n事件：${digest}`,
    )
  } finally {
    shutdown(env)
    await closeGateway(env.gw)
  }
})

test('zb44-3 E2E 子 Agent 未选档：子链请求无 thinking 键、max_tokens = 内核缺省（继承前的字节面）', async () => {
  const { env, child, parent } = await subagentEnv('sub-plain')
  try {
    assert.equal(child.length, 1)
    assert.equal(Object.hasOwn(child[0]!, 'thinking'), false, '未选档：子链请求无 thinking 键')
    assert.equal(child[0]!['max_tokens'], KERNEL_DEFAULT_MAX_TOKENS, '未选档：子链请求 max_tokens = 内核缺省')
    assert.equal(parent.every((b) => !Object.hasOwn(b, 'thinking') && b['max_tokens'] === KERNEL_DEFAULT_MAX_TOKENS), true, '主模型同样不带档')
  } finally {
    shutdown(env)
    await closeGateway(env.gw)
  }
})

test("zb44-4 createChatModelFn 请求体：null / 'off' 档 = 模型默认（无 thinking 键、max_tokens 缺省，两者字节面一致）；medium / high 档照常带档", async () => {
  const gw = captureGateway(() => textEvents('ok'))
  const restoreEnv = fakeCreds('unit')
  try {
    const root = mkdtempSync(join(tmpdir(), 'car-zb44-unit-ws-'))
    writeFileSync(join(root, 'car.config.ts'), `export default { llm: { baseUrl: '${await gw.url}', model: 'm-zb44', adapterId: 'anthropic' } }\n`, 'utf8')
    const runtime = await loadHostRuntime(root)
    const base = { runtime, signal: { aborted: false }, currentTurnId: () => 'T1', currentModel: () => 'm-zb44', toolDefs: [] }
    await createChatModelFn({ ...base, log: new SessionLog(), currentReasoning: () => null })()
    await createChatModelFn({ ...base, log: new SessionLog(), currentReasoning: () => 'off' })()
    await createChatModelFn({ ...base, log: new SessionLog() })()
    await createChatModelFn({ ...base, log: new SessionLog(), currentReasoning: () => 'medium' })()
    await createChatModelFn({ ...base, log: new SessionLog(), currentReasoning: () => 'high' })()
    const [plain, off, absent, medium, high] = gw.bodies()
    for (const [label, b] of [['null', plain], ['off', off], ['无回调', absent]] as const) {
      assert.equal(Object.hasOwn(b!, 'thinking'), false, `${label}：无 thinking 键（模型默认）`)
      assert.equal(Object.hasOwn(b!, 'reasoning_effort'), false, `${label}：无 reasoning_effort（模型默认）`)
      assert.equal(b!['max_tokens'], KERNEL_DEFAULT_MAX_TOKENS, `${label}：max_tokens = 内核缺省`)
    }
    assert.deepEqual(Object.keys(plain!), Object.keys(off!), 'off 与 null 的请求键集一致（字节面零痕迹）')
    assert.deepEqual(Object.keys(plain!), Object.keys(absent!), '无回调与 null 的请求键集一致')
    assert.deepEqual([medium!['thinking'], medium!['max_tokens']], [{ type: 'enabled', budget_tokens: 8192 }, 12288], 'medium 档照常带档 + 随档 max_tokens')
    assert.deepEqual([high!['thinking'], high!['max_tokens']], [{ type: 'enabled', budget_tokens: 16384 }, 20480], 'high 档照常带档 + 随档 max_tokens')
  } finally {
    restoreEnv()
    await closeGateway(gw)
  }
})

test('zb44-5 接线静态门：显式关思考接线已拆（service / model 无 explicitReasoningOff 与探测符号）；检查点摘要调用点不带档；带档回调只有主模型与子 Agent 子链模型两处', () => {
  const service = srcText('../src/host-core/service.ts')
  assert.equal((service.match(/explicitReasoningOff/g) ?? []).length, 0, 'service 不再有 explicitReasoningOff（摘要按模型默认走）')
  assert.equal((service.match(/kernelExplicitThinkingOff/g) ?? []).length, 0, 'service 不再引用能力探测')
  const ckAt = service.indexOf('function checkpointRequestFor(')
  assert.ok(ckAt >= 0)
  const ckBody = service.slice(ckAt, service.indexOf('\n  }\n', ckAt) + 4)
  const ckCall = ckBody.match(/createChatModelFn\(\{[^}]*\}\)/s)?.[0] ?? ''
  assert.ok(ckCall.length > 0, '检查点摘要调用 createChatModelFn')
  assert.equal(ckCall.includes('currentReasoning'), false, '摘要调用点不传会话档位')
  assert.equal(ckCall.includes('explicitReasoningOff'), false, '摘要调用点不显式关思考')
  assert.equal(ckCall.includes('reasoning'), false, '摘要调用点不传任何 reasoning 参数（模型默认）')
  assert.match(ckBody, /toolDefs: \[\],\n\s+\/\/ 摘要 \/ 旁路请求按模型默认设置走/, '摘要调用点注释钉住裁决')
  const passes = service.match(/currentReasoning:[^\n]*/g) ?? []
  assert.deepEqual(passes, ['currentReasoning: () => handle.requestReasoning(),', 'currentReasoning: () => handle.requestReasoning(),'], '带档回调只有主模型与子 Agent 子链模型两处')
  const model = srcText('../src/host-core/model.ts')
  for (const sym of ['explicitReasoningOff', 'kernelExplicitThinkingOff', 'warmExplicitThinkingOff', 'explicitOffProbe', 'KernelReasoning', 'explicit: true']) {
    assert.equal(model.includes(sym), false, `model.ts 不再含显式关思考符号：${sym}`)
  }
  assert.match(model, /const r = opts\.currentReasoning\?\.\(\) \?\? null\n/, '会话档位每请求实时读')
  assert.match(model, /\.\.\.\(r && r !== 'off' \? \{ reasoning: \{ effort: r \} \} : \{\}\),/, 'reasoning 透传只有带档一条路（off / 缺席 = 字节面零痕迹）')
  assert.match(model, /const maxTokens = effectiveMaxTokens\(opts\.runtime\.llm, r\)\n/, 'max_tokens 走 effectiveMaxTokens（显式值透传 / 键缺席随档）')
})
