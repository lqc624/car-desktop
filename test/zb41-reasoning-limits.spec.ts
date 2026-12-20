/**
 * zb41 · 思考档位 × max_tokens——「缺省随档 + 选档护栏」（2026-12-20 用户裁决；内核零改动）
 *
 * 背景：spider-douyin 长任务实战（DeepSeek × Anthropic 兼容网关）T23 回合失败——
 * 「CAR-E-LLM-REASONING: thinking budget_tokens(16384) 必须小于 max_tokens(16000)」：内核 anthropic
 * 适配器把档位映射成 thinking.budget_tokens 并要求 budget < max_tokens；maxTokens 缺省 4096 →
 * medium/high 选了必败，且选档面无护栏（只能改 car.config llm.maxTokens）。
 *
 * 覆盖：
 *  - zb41-1 缺省随档纯函数矩阵（effectiveMaxTokens）：显式原样透传 / anthropic 缺省随档 /
 *    low·off·非 anthropic 不下发（请求字节面零变化）
 *  - zb41-2 选档护栏判据（checkReasoningLevel）：显式不大于预算才拦；边界 16384 拦 / 16385 放；
 *    三档全拦不互递归；文案指路 car.config.ts
 *  - zb41-3 响应载荷（reasoningLimitsOf）+ 渲染层判档（isReasoningLevelAllowed）+ 提示行（blockedHint）
 *  - zb41-4 契约钉：预算登记表 / max_tokens 缺省 / 护栏方向 = 发布内核 dist 原文（内核改表这里必红）
 *  - zb41-5~8 宿主 E2E（生产 createChatModelFn → chatStep → 回环 SSE 网关抓请求体）
 *  - zb41-9~10 宿主 / 渲染接线静态门
 * 前提纪律：全注入临时目录 + 回环 socket；E2E 经宿主公共 API 驱动。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionEventDTO, SessionEventPush, SessionInfo, SessionOpenResult, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import {
  ANTHROPIC_THINKING_BUDGET,
  KERNEL_DEFAULT_MAX_TOKENS,
  THINKING_BODY_HEADROOM,
  THINKING_LEVELS,
  blockedHint,
  checkReasoningLevel,
  effectiveMaxTokens,
  isReasoningLevelAllowed,
  reasoningLimitsOf,
  type ReasoningEffort,
  type ReasoningLimitsDTO,
} from '../src/shared/reasoning-limits.ts'

const srcText = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

// ==================== zb41-1 缺省随档纯函数矩阵 ====================

test('zb41-1 effectiveMaxTokens：显式原样透传；anthropic 键缺席按档随档；low/off/非 anthropic 不下发', () => {
  const anthropic = { adapterId: 'anthropic' }
  const efforts: Array<ReasoningEffort | null | undefined> = [null, undefined, 'off', 'low', 'medium', 'high']
  // 缺省随档（键缺席）：medium/high = 预算 + 正文余量；low/off/缺席 = 不下发（内核缺省 4096 已够）
  assert.deepEqual(
    efforts.map((e) => effectiveMaxTokens(anthropic, e)),
    [undefined, undefined, undefined, undefined, 8192 + THINKING_BODY_HEADROOM, 16384 + THINKING_BODY_HEADROOM],
    'anthropic 键缺席：off/缺席/low 不下发；medium 12288；high 20480',
  )
  assert.equal(THINKING_BODY_HEADROOM, 4096, '正文余量登记值')
  for (const e of efforts) {
    assert.equal(effectiveMaxTokens({ adapterId: 'anthropic', maxTokens: 16000 }, e), 16000, `显式 16000 × ${String(e)} 原样透传`)
    assert.equal(effectiveMaxTokens({ adapterId: 'anthropic', maxTokens: 1 }, e), 1, `显式不合法值同样透传（内核护栏 fail-visible，桌面不改写）× ${String(e)}`)
    // 非 anthropic / 未知适配器：不下发 = 请求字节面零变化（openai-compat 无数值约束；模型池成员级改写）
    for (const adapterId of ['openai-compat', 'model-pool', undefined, null]) {
      assert.equal(effectiveMaxTokens({ adapterId }, e), undefined, `adapter ${String(adapterId)} × ${String(e)} 不下发`)
      assert.equal(effectiveMaxTokens({ adapterId, maxTokens: 16000 }, e), 16000, `adapter ${String(adapterId)} 显式值照旧透传 × ${String(e)}`)
    }
  }
  assert.equal(ANTHROPIC_THINKING_BUDGET.high < KERNEL_DEFAULT_MAX_TOKENS, false, 'high 档预算不低于内核缺省——low 之外的档必须由桌面给缺省')
  assert.equal(ANTHROPIC_THINKING_BUDGET.low < KERNEL_DEFAULT_MAX_TOKENS, true, 'low 档预算低于内核缺省——维持不下发')
})

// ==================== zb41-2 选档护栏判据 ====================

test('zb41-2 checkReasoningLevel：仅「anthropic + 显式 maxTokens 不大于该档预算」拦；边界；全拦不互递归；文案指路', () => {
  const allOk = (src: Parameters<typeof checkReasoningLevel>[0]) => (['off', ...THINKING_LEVELS] as ReasoningEffort[]).every((e) => checkReasoningLevel(src, e).ok)
  assert.ok(allOk({ adapterId: 'anthropic' }), '键缺席：缺省随档后各档都够用——全放行')
  assert.ok(allOk({ adapterId: 'openai-compat', maxTokens: 100 }), 'openai-compat 无数值约束——全放行')
  assert.ok(allOk({ adapterId: 'model-pool', maxTokens: 100 }), '模型池不介入（成员级 maxTokens 改写是内核语义）——全放行')
  assert.ok(allOk({ maxTokens: 100 }), '适配器未知——全放行')

  // 演练现场：显式 16000 → low/medium 可用，high 拦（内核护栏 budget >= max_tokens 的同判）
  const drill = { adapterId: 'anthropic', maxTokens: 16000 }
  assert.deepEqual([checkReasoningLevel(drill, 'off').ok, checkReasoningLevel(drill, 'low').ok, checkReasoningLevel(drill, 'medium').ok], [true, true, true])
  const high = checkReasoningLevel(drill, 'high')
  assert.equal(high.ok, false)
  if (high.ok) assert.fail('high 应被拦')
  for (const needle of ['思考程度 high 不可用', 'car.config.ts 的 llm.maxTokens=16000', '思考预算 16384', 'budget_tokens < max_tokens', '调高 llm.maxTokens（> 16384）后重启应用']) {
    assert.ok(high.reason.includes(needle), `文案含「${needle}」`)
  }
  assert.ok(high.reason.endsWith('或改选 关 / low / medium'), '改选清单 = 其余可用档（关恒可用），不含被拦的 high')

  // 边界：显式 16384 = 预算（内核 >= 即拒）→ 拦；16385 → 放
  assert.equal(checkReasoningLevel({ adapterId: 'anthropic', maxTokens: 16384 }, 'high').ok, false, '预算 == max_tokens：内核拒（>=），桌面同判')
  assert.equal(checkReasoningLevel({ adapterId: 'anthropic', maxTokens: 16385 }, 'high').ok, true, '预算 + 1：放行')
  assert.equal(checkReasoningLevel({ adapterId: 'anthropic', maxTokens: 2048 }, 'low').ok, false, 'low 档预算 2048：显式 2048 同样拦')
  // 三档全拦：改选清单只剩「关」，且不互递归（文案层只回调纯谓词）
  const all = { adapterId: 'anthropic', maxTokens: 2048 }
  for (const e of THINKING_LEVELS) {
    const c = checkReasoningLevel(all, e)
    assert.equal(c.ok, false, `${e} 档全拦`)
    if (!c.ok) assert.ok(c.reason.endsWith('或改选 关'), `${e} 档改选清单只剩「关」：${c.reason}`)
  }
})

// ==================== zb41-3 响应载荷 / 渲染层判档 / 提示行 ====================

test('zb41-3 reasoningLimitsOf 载荷三态；isReasoningLevelAllowed 缺席即放行；blockedHint 有拦才出', () => {
  const derived = reasoningLimitsOf({ adapterId: 'anthropic' })
  assert.deepEqual(derived, {
    adapterId: 'anthropic',
    configuredMaxTokens: null,
    levels: [
      { effort: 'low', budgetTokens: 2048, maxTokens: 4096, ok: true },
      { effort: 'medium', budgetTokens: 8192, maxTokens: 12288, ok: true },
      { effort: 'high', budgetTokens: 16384, maxTokens: 20480, ok: true },
    ],
  }, 'anthropic 键缺席：缺省随档值（low = 内核缺省 4096）；ok 档不带 reason 键')
  const drill = reasoningLimitsOf({ adapterId: 'anthropic', maxTokens: 16000 })
  assert.equal(drill.configuredMaxTokens, 16000)
  assert.deepEqual(drill.levels.map((l) => [l.effort, l.maxTokens, l.ok]), [['low', 16000, true], ['medium', 16000, true], ['high', 16000, false]], '显式值各档原样；仅 high 拦')
  assert.equal(drill.levels[2]!.reason, checkReasoningLevel({ adapterId: 'anthropic', maxTokens: 16000 }, 'high').reason, '载荷 reason 与判据同源')
  assert.deepEqual(
    reasoningLimitsOf({ adapterId: 'openai-compat', maxTokens: 16000 }),
    { adapterId: 'openai-compat', configuredMaxTokens: 16000, levels: THINKING_LEVELS.map((effort) => ({ effort, budgetTokens: null, maxTokens: 16000, ok: true })) },
    'openai-compat：无数值预算、显式值照旧、全放行',
  )
  assert.equal(reasoningLimitsOf({}).adapterId, '', '适配器未知 = 空串')

  // 渲染层判档：limits 缺席（旧宿主/假模型桥）或 off = 恒放行；被拦档 = false；未知档位放行
  assert.equal(isReasoningLevelAllowed(null, 'high'), true)
  assert.equal(isReasoningLevelAllowed(undefined, 'high'), true)
  assert.equal(isReasoningLevelAllowed(drill, 'off'), true)
  assert.equal(isReasoningLevelAllowed(drill, 'medium'), true)
  assert.equal(isReasoningLevelAllowed(drill, 'high'), false)
  assert.equal(isReasoningLevelAllowed({ ...drill, levels: [] }, 'high'), true, '载荷无该档条目 = 放行')

  // 提示行：无载荷 / 无拦截 = null；有拦截 = 一句指路
  assert.equal(blockedHint(null), null)
  assert.equal(blockedHint(derived), null)
  const hint = blockedHint(drill)!
  for (const needle of ['思考程度 high 不可用', 'car.config.ts 调高 llm.maxTokens（> 16384）后重启应用', '或改选 关 / low / medium']) {
    assert.ok(hint.includes(needle), `提示行含「${needle}」`)
  }
  const all = blockedHint(reasoningLimitsOf({ adapterId: 'anthropic', maxTokens: 2048 }))!
  assert.ok(all.startsWith('思考程度 low / medium / high 不可用'), `全拦清单按档序：${all}`)
  assert.ok(all.includes('llm.maxTokens（> 2048）'), '全拦：取被拦档的最小预算')
  assert.ok(all.endsWith('或改选 关'), `全拦：只剩「关」：${all}`)
  const limits = derived as ReasoningLimitsDTO
  assert.equal(isReasoningLevelAllowed(limits, 'high'), true)
})

// ==================== zb41-4 契约钉：发布内核 dist 原文 ====================

test('zb41-4 契约钉：预算登记表 / max_tokens 缺省 / 护栏方向 = 发布内核 dist（runtime-core/llm.js）', () => {
  const dist = readFileSync(new URL('../node_modules/@lqc123qwe/car-runtime/dist/runtime-core/llm.js', import.meta.url), 'utf8')
  const table = /const ANTHROPIC_THINKING_BUDGET = \{\s*low: (\d+),\s*medium: (\d+),\s*high: (\d+),?\s*\};/.exec(dist)
  assert.ok(table, '内核登记表形态在位（改形态 = 契约漂移，这里必红）')
  assert.deepEqual(
    { low: Number(table![1]), medium: Number(table![2]), high: Number(table![3]) },
    { ...ANTHROPIC_THINKING_BUDGET },
    '桌面镜像 = 内核登记表（内核改表这里必红）',
  )
  const dflt = /const maxTokens = req\.maxTokens \?\? (\d+);/.exec(dist)
  assert.ok(dflt, '内核 anthropic max_tokens 缺省形态在位')
  assert.equal(Number(dflt![1]), KERNEL_DEFAULT_MAX_TOKENS, '内核缺省值镜像')
  assert.match(dist, /if \(thinkingBudget !== undefined && thinkingBudget >= maxTokens\) \{/, '护栏方向：预算 >= max_tokens 即拒——桌面「不大于预算即拦」是同判')
  assert.match(dist, /\.\.\.\(req\.maxTokens != null \? \{ max_tokens: req\.maxTokens \} : \{\}\),/, 'openai-compat：桌面不下发 = 线上无 max_tokens 键')
  for (const effort of THINKING_LEVELS) {
    // 镜像自洽：缺省随档值必须严格大于预算（否则桌面缺省自己撞内核护栏）
    assert.ok((ANTHROPIC_THINKING_BUDGET[effort] < KERNEL_DEFAULT_MAX_TOKENS ? KERNEL_DEFAULT_MAX_TOKENS : effectiveMaxTokens({ adapterId: 'anthropic' }, effort)!) > ANTHROPIC_THINKING_BUDGET[effort], `${effort} 档缺省随档值 > 预算`)
  }
})

// ==================== zb41-5~8 宿主 E2E ====================

const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
const ANTHROPIC_SSE = [
  sse({ type: 'message_start', message: { role: 'assistant' } }),
  sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
  sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } }),
  sse({ type: 'content_block_stop', index: 0 }),
  sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
  sse({ type: 'message_stop' }),
].join('')
const OPENAI_SSE = [sse({ choices: [{ delta: { content: '好' } }] }), sse({ choices: [{ delta: {}, finish_reason: 'stop' }] }), 'data: [DONE]\n\n'].join('')

/** 回环 SSE 网关：抓 POST 请求体（线上形态断言数据源） */
function captureGateway(form: 'anthropic' | 'openai'): { server: Server; url: Promise<string>; bodies: () => Array<Record<string, unknown>> } {
  const bodies: Array<Record<string, unknown>> = []
  let resolveUrl!: (u: string) => void
  const url = new Promise<string>((r) => (resolveUrl = r))
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => {
      raw += c.toString('utf8')
    })
    req.on('end', () => {
      bodies.push(JSON.parse(raw) as Record<string, unknown>)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(form === 'anthropic' ? ANTHROPIC_SSE : OPENAI_SSE)
      res.end()
    })
  })
  server.listen(0, '127.0.0.1', () => resolveUrl(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`))
  return { server, url, bodies: () => bodies }
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sid: string
  root: string
  gw: ReturnType<typeof captureGateway>
  pushes: PushMessage[]
  close: () => Promise<void>
}

async function setupEnv(label: string, form: 'anthropic' | 'openai', llmExtra = ''): Promise<Env> {
  const gw = captureGateway(form)
  const baseUrl = await gw.url
  const userData = mkdtempSync(join(tmpdir(), `car-zb41-${label}-ud-`))
  const root = mkdtempSync(join(tmpdir(), `car-zb41-${label}-ws-`))
  const llm = form === 'anthropic' ? `{ baseUrl: '${baseUrl}', model: 'm-rl', adapterId: 'anthropic'${llmExtra} }` : `{ baseUrl: '${baseUrl}', model: 'm-rl'${llmExtra} }`
  writeFileSync(join(root, 'car.config.ts'), `export default { llm: ${llm} }\n`, 'utf8')
  // 凭据 env 兜底（值为假靶料非真实凭据）
  const prev = { key: process.env.OPENAI_API_KEY, ak: process.env.ANTHROPIC_API_KEY, allow: process.env.CAR_ALLOW_ENV_CREDENTIALS }
  process.env.OPENAI_API_KEY = 'sk-test-zb41-reasoning-limits' // secrets-scan:allow（测试 fixture 假靶料，非真实凭据）
  process.env.ANTHROPIC_API_KEY = 'ak-test-zb41-reasoning-limits' // secrets-scan:allow（测试 fixture 假靶料，非真实凭据）
  process.env.CAR_ALLOW_ENV_CREDENTIALS = '1'
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000 })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as SessionInfo
  assert.equal(sess.modelError ?? null, null, '模型装配失败 = 前置失效——先修前提再断言')
  return {
    svc, ws, sid: sess.sessionId, root, gw, pushes,
    close: async () => {
      process.env.OPENAI_API_KEY = prev.key
      process.env.ANTHROPIC_API_KEY = prev.ak
      process.env.CAR_ALLOW_ENV_CREDENTIALS = prev.allow
      await new Promise<void>((r) => gw.server.close(() => r()))
    },
  }
}

const eventsOf = (env: { pushes: PushMessage[] }): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)

const setModel = (env: Pick<Env, 'svc' | 'ws' | 'sid'>, reasoningEffort: ReasoningEffort) =>
  env.svc.dispatch('session:set-model', { workspaceId: env.ws.id, sessionId: env.sid, model: 'm-rl', reasoningEffort })

/** 发一回合并返回收口事件 + 该回合的线上请求体（纯文本应答 = 单请求） */
async function sendTurn(env: Env): Promise<{ end: SessionEventDTO; body: Record<string, unknown> }> {
  const before = env.gw.bodies().length
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sid, text: '想一下' })) as { turnId: string }
  const deadline = Date.now() + 10_000
  for (;;) {
    const end = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === sent.turnId)
    if (end) {
      const bodies = env.gw.bodies().slice(before)
      assert.equal(bodies.length, 1, '纯文本应答回合 = 单请求')
      return { end, body: bodies[0]! }
    }
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${sent.turnId}）——已见: ${eventsOf(env).map((x) => x.kind).join(',')}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

const endReason = (end: SessionEventDTO): unknown => (end.meta as { reason?: unknown } | undefined)?.reason

test('zb41-5 E2E anthropic 键缺席：缺省随档到线（high 20480 / medium 12288 / low 内核缺省 4096 / off 无 thinking）且回合收口正常', async () => {
  const env = await setupEnv('derived', 'anthropic')
  try {
    // 演练失败形态的回归基线：此前 high 档 = 每请求 CAR-E-LLM-REASONING（max_tokens 缺省 4096 ≤ 预算 16384）
    await setModel(env, 'high')
    const high = await sendTurn(env)
    assert.equal(high.body['max_tokens'], 20480, 'high 档缺省随档 = 预算 16384 + 正文余量 4096')
    assert.deepEqual(high.body['thinking'], { type: 'enabled', budget_tokens: 16384 })
    assert.notEqual(endReason(high.end), 'error', `high 档回合不再撞内核护栏：${JSON.stringify(high.end.meta)}`)

    await setModel(env, 'medium')
    const medium = await sendTurn(env)
    assert.equal(medium.body['max_tokens'], 12288, 'medium 档 = 8192 + 4096')
    assert.deepEqual(medium.body['thinking'], { type: 'enabled', budget_tokens: 8192 })

    await setModel(env, 'low')
    const low = await sendTurn(env)
    assert.equal(low.body['max_tokens'], KERNEL_DEFAULT_MAX_TOKENS, 'low 档桌面不下发——线上仍是内核缺省（字节面零变化）')
    assert.deepEqual(low.body['thinking'], { type: 'enabled', budget_tokens: 2048 })

    await setModel(env, 'off')
    const off = await sendTurn(env)
    assert.equal(Object.hasOwn(off.body, 'thinking'), false, 'off = 无 thinking 键')
    assert.equal(off.body['max_tokens'], KERNEL_DEFAULT_MAX_TOKENS, 'off 档无 reasoning → 桌面不下发，内核缺省照旧')
    assert.notEqual(endReason(off.end), 'error')
  } finally {
    await env.close()
  }
})

test('zb41-6 E2E anthropic 显式 16000：显式值原样到线；high 选档被拒且不落链不改态；边界 16384 拒 / 16385 放', async () => {
  const env = await setupEnv('explicit', 'anthropic', ', maxTokens: 16000')
  try {
    const created = (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sid })) as SessionOpenResult
    assert.deepEqual(created.reasoningLimits?.configuredMaxTokens, 16000)
    assert.deepEqual(created.reasoningLimits?.levels.map((l) => l.ok), [true, true, false], '载荷：low/medium 可用、high 拦')

    await setModel(env, 'low')
    const low = await sendTurn(env)
    assert.equal(low.body['max_tokens'], 16000, '显式值原样到线（桌面不改写用户给的数）')
    assert.deepEqual(low.body['thinking'], { type: 'enabled', budget_tokens: 2048 })

    // 选档护栏：落链前拒绝——文案指路 car.config.ts
    await assert.rejects(
      () => setModel(env, 'high'),
      (err: Error) => /^CAR-E-DESKTOP: 思考程度 high 不可用：[\s\S]*llm\.maxTokens=16000[\s\S]*16384[\s\S]*car\.config\.ts[\s\S]*重启应用/.test(err.message),
      '拒绝文案 = CAR-E-DESKTOP + 判据原文',
    )
    const modelSets = (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sid })) as SessionOpenResult
    const reEvents = modelSets.events.filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'model/set' && (e.payload as Record<string, unknown>)['reasoning'] === 'high')
    assert.equal(reEvents.length, 0, '被拒的 high 不落链（无 reasoning:high 的 model/set）')
    const after = await sendTurn(env)
    assert.deepEqual(after.body['thinking'], { type: 'enabled', budget_tokens: 2048 }, '被拒后会话思考档位不变（仍 low）——模型/窗口字段同样未被半改')
    assert.equal(after.body['max_tokens'], 16000)
    assert.notEqual(endReason(after.end), 'error')

    // 边界（内核 >= 即拒的同判）
    const eq = await setupEnv('eq', 'anthropic', ', maxTokens: 16384')
    try {
      await assert.rejects(() => setModel(eq, 'high'), /CAR-E-DESKTOP: 思考程度 high 不可用/, '显式 16384 = 预算 → 拦')
    } finally {
      await eq.close()
    }
    const gt = await setupEnv('gt', 'anthropic', ', maxTokens: 16385')
    try {
      await setModel(gt, 'high')
      assert.equal(endReason((await sendTurn(gt)).end) !== 'error', true, '显式 16385 → 放行且回合正常')
    } finally {
      await gt.close()
    }
  } finally {
    await env.close()
  }
})

test('zb41-7 E2E openai-compat：不介入——high 档线上无 max_tokens 键、reasoning_effort 照旧；显式值照旧透传', async () => {
  const env = await setupEnv('openai', 'openai')
  try {
    assert.equal(env.pushes.length >= 0, true)
    const created = (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sid })) as SessionOpenResult
    assert.deepEqual(created.reasoningLimits?.levels.map((l) => [l.budgetTokens, l.maxTokens, l.ok]), [[null, null, true], [null, null, true], [null, null, true]], 'openai-compat：无数值预算、全放行')
    await setModel(env, 'high')
    const high = await sendTurn(env)
    assert.equal(Object.hasOwn(high.body, 'max_tokens'), false, 'openai-compat 键缺席 = 线上无 max_tokens（字节面零变化）')
    assert.equal(high.body['reasoning_effort'], 'high')
    assert.notEqual(endReason(high.end), 'error')
  } finally {
    await env.close()
  }
  const explicit = await setupEnv('openai-x', 'openai', ', maxTokens: 16000')
  try {
    await setModel(explicit, 'high')
    const high = await sendTurn(explicit)
    assert.equal(high.body['max_tokens'], 16000, 'openai-compat 显式值照旧透传（无护栏介入）')
    assert.notEqual(endReason(high.end), 'error')
  } finally {
    await explicit.close()
  }
})

test('zb41-8 E2E 载荷随三路响应到位（create / alive open / 打开即恢复）；假模型桥缺席且不受护栏', async () => {
  const env = await setupEnv('replies', 'anthropic', ', maxTokens: 16000')
  try {
    const created = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as SessionInfo
    assert.equal(created.reasoningLimits?.levels.find((l) => l.effort === 'high')?.ok, false, 'session:create 响应携带')
    const alive = (await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: created.sessionId })) as SessionOpenResult
    assert.deepEqual(alive.reasoningLimits, created.reasoningLimits, 'alive 句柄 open 响应 = create 同源载荷')
    assert.equal(alive.recovery, null)
    // 「新进程」：新 service 实例 + 同一工作区根 → 打开即恢复句柄（生产装配路径）
    const svc2 = createHostService({ userDataDir: mkdtempSync(join(tmpdir(), 'car-zb41-ud2-')), authzTimeoutMs: 120_000 })
    const ws2 = (await svc2.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
    const resumed = (await svc2.dispatch('session:open', { workspaceId: ws2.id, sessionId: created.sessionId })) as SessionOpenResult
    assert.ok(resumed.recovery, '走的是打开即恢复路径（recovery 报告在场）')
    assert.deepEqual(resumed.reasoningLimits, created.reasoningLimits, '打开即恢复句柄同样携带——护栏不因重启失效')
    await assert.rejects(() => svc2.dispatch('session:set-model', { workspaceId: ws2.id, sessionId: created.sessionId, model: 'm-rl', reasoningEffort: 'high' }), /CAR-E-DESKTOP: 思考程度 high 不可用/, '恢复句柄的守卫同样生效')
  } finally {
    await env.close()
  }
  // 假模型桥（modelFnOverride）：无装配面——响应缺席、选档不受护栏
  const userData = mkdtempSync(join(tmpdir(), 'car-zb41-override-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb41-override-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', adapterId: 'anthropic', maxTokens: 100 } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'ok' }) })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const info = (await svc.dispatch('session:create', { workspaceId: ws.id })) as SessionInfo
  assert.equal(Object.hasOwn(info, 'reasoningLimits'), false, '假模型桥：响应不带 reasoningLimits 键')
  await svc.dispatch('session:set-model', { workspaceId: ws.id, sessionId: info.sessionId, model: 'test-model', reasoningEffort: 'high' })
})

// ==================== zb41-9~10 接线静态门 ====================

test('zb41-9 宿主接线静态门：model 回调走 effectiveMaxTokens；护栏入随装配定格；set-model 守卫先于改态；三路响应带载荷', () => {
  const model = srcText('../src/host-core/model.ts')
  assert.match(model, /const maxTokens = effectiveMaxTokens\(opts\.runtime\.llm, r\)\n/, '请求级 maxTokens = 缺省随档 / 显式透传（每次请求实时读档位）')
  assert.match(model, /\.\.\.\(maxTokens !== undefined \? \{ maxTokens \} : \{\}\),/, '不下发 = 键缺席')
  assert.doesNotMatch(model, /\{ maxTokens: opts\.runtime\.llm\.maxTokens \}/, '旧的「只在显式时下发」直通形态已移除')

  const handle = srcText('../src/host-core/session-handle.ts')
  assert.match(handle, /reasoningSource: ReasoningLimitsSource \| null = null/, '护栏输入挂在句柄（null = 假模型桥/无模型装配）')
  const service = srcText('../src/host-core/service.ts')
  assert.match(service, /handle\.reasoningSource = \{ adapterId: runtime\.llm\.adapterId, maxTokens: runtime\.llm\.maxTokens \}\n\s*handle\.attachModelFn\(/, '护栏输入随生产装配定格（显式值原样入参）')
  const setModelCase = service.slice(service.indexOf('case IpcChannel.SessionSetModel:'))
  const guardAt = setModelCase.indexOf('const check = checkReasoningLevel(handle.reasoningSource ?? {}, re)')
  const mutateAt = setModelCase.indexOf('handle.sessionModel = model')
  assert.ok(guardAt > 0 && guardAt < mutateAt, 'set-model 守卫先于任何改态')
  assert.match(setModelCase, /if \(!check\.ok\) throw new Error\(`CAR-E-DESKTOP: \$\{check\.reason\}`\)/, '拒绝 = 抛错（不落 model/set）')
  assert.match(service, /function reasoningLimitsOfHandle\(handle: SessionHandle\): \{ reasoningLimits\?: ReasoningLimitsDTO \} \{\n\s*return handle\.reasoningSource \? \{ reasoningLimits: reasoningLimitsOf\(handle\.reasoningSource\) \} : \{\}/, '载荷只在有装配面时出')
  assert.equal((service.match(/\.\.\.reasoningLimitsOfHandle\((?:handle|alive)\)/g) ?? []).length, 3, 'create / alive open / 打开即恢复 open 三路响应都带')
  const contract = srcText('../src/shared/ipc-contract.ts')
  assert.match(contract, /export interface SessionInfo \{[\s\S]*?reasoningLimits\?: ReasoningLimitsDTO\n\}/, 'SessionInfo 加法键')
  assert.match(contract, /export interface SessionOpenResult \{[\s\S]*?reasoningLimits\?: ReasoningLimitsDTO\n/, 'SessionOpenResult 加法键')
})

test('zb41-10 渲染接线静态门：载荷随打开落地；被拦档 disabled + tooltip；switchReasoning 兜底；随带路径只带可选档', () => {
  const app = srcText('../src/renderer/App.tsx')
  assert.match(app, /import \{ blockedHint, isReasoningLevelAllowed, type ReasoningLimitsDTO \} from '\.\.\/shared\/reasoning-limits'/, '渲染层消费共享纯模块（判据单一源）')
  assert.match(app, /setReasoningLimits\(r\.reasoningLimits \?\? null\)\n/, '载荷随打开响应落地（缺席 = 全放行）')
  assert.match(app, /const \[reasoningLimits, setReasoningLimits\] = useState<ReasoningLimitsDTO \| null>\(null\)/, '换会话复位面在位')
  assert.match(app, /disabled=\{level \? !level\.ok : false\}/, '被拦档按钮 disabled')
  assert.match(app, /title=\{level \? \(level\.ok \? `budget_tokens \$\{level\.budgetTokens\} · max_tokens \$\{level\.maxTokens \?\? '不下发'\}` : level\.reason\) : undefined\}/, 'tooltip：可用档报数值、被拦档给原因')
  assert.match(app, /\{blockedHint\(reasoningLimits\) && <div className="mm-default">\{blockedHint\(reasoningLimits\)\}<\/div>\}/, '提示行只在有拦截时出')
  assert.match(app, /\{reasoningLimits\?\.adapterId === 'anthropic' && \(\n\s*<div className="mm-default">\n\s*\{reasoningLimits\.configuredMaxTokens !== null\n/, '说明行仅 anthropic 出；显式值与缺省随档两种文案分支')
  const sw = app.slice(app.indexOf('const switchReasoning = async'))
  assert.match(sw.slice(0, sw.indexOf('try {')), /if \(!isReasoningLevelAllowed\(reasoningLimits, e\)\) \{\n\s*setError\(/, 'switchReasoning 先判后发')
  assert.match(app, /const carry = isReasoningLevelAllowed\(info\.reasoningLimits, sessionReasoning\) \? sessionReasoning \?\? undefined : undefined/, '新建会话：按 create 响应判（state 此刻仍是上一会话的）')
  assert.match(app, /isReasoningLevelAllowed\(reasoningLimits, sessionReasoning\) \? sessionReasoning \?\? undefined : undefined\n/, 'reasoningCarry = 只带可选档')
  const setModelCalls = app.split('\n').filter((l) => l.includes('window.car.setSessionModel('))
  assert.equal(setModelCalls.length, 4, 'setSessionModel 调用点：新建默认模型 / 换模型 / 选档 / 换窗口')
  assert.equal(setModelCalls.filter((l) => l.includes('sessionReasoning ?? undefined')).length, 0, '随带路径不再直带当前档（被拦档不随带）')
  assert.equal(setModelCalls.filter((l) => l.includes('reasoningCarry()')).length, 2, '换模型 / 换窗口走 reasoningCarry')
  assert.equal(setModelCalls.filter((l) => l.includes(', e)')).length, 1, '选档直带所选档（宿主守卫是权威）')
  assert.equal(setModelCalls.filter((l) => l.includes('carry)')).length, 1, '新建默认模型走 create 响应判档')
})
