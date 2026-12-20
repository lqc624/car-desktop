/**
 * zb43 · 长任务实战优化第二批：缺口四 ~ 七（2026-12-20 用户令「4~7」）
 *
 * 背景：spider-douyin 长任务实战（DeepSeek × Anthropic 兼容网关，0.27.0 / 内核 1.30.0）暴露的六项缺口，
 * 第一批（交付物催办 / 子 Agent 汇合 / bash 输出回读 = zb42）之后剩下的四项：
 *  - 缺口七 重启后档位不回填：恢复句柄恒为「窗口未声明 / 思考档未选」——界面（读链）显示的档位重启后
 *    不随请求下发，直到再选一次模型。
 *  - 缺口六 旁路请求关思考：收尾轮（只交代不续跑）带着会话档位；摘要 / 进化 / wiki 的旁路请求本就不带。
 *  - 缺口四 无进展判据：演练两跑的待办完成数分别 6 轮 / 8 轮没动，每轮新建临时脚本再跑一遍、换个写法
 *    再查一遍——旧判据（stall）全程为 0，最后撞轮次预算才停。
 *  - 缺口五 重复失败熔断：内核 G9 预检只认工具名——子 Agent 同路径连败 2 次后改对路径的重试被拦
 *    （子链 monitorA：回合 blocked，整段调研报废）。修复在内核（预检须同工具**且同参数**）。
 *
 * 覆盖：
 *  - zb43-1   缺口七 E2E：重启前后请求体的 thinking / max_tokens 一致；窗口声明随 open 响应回填；
 *             选模型不带档位 = 档位不变；不带窗口 = 未声明；无 model/set 的会话重启后不凭空带档
 *  - zb43-2   缺口七 句柄级：restoreModelParams 的携带语义（窗口取最近一次；档位取最近一次带 reasoning 键的）
 *  - zb43-3   缺口六 句柄级：请求级思考档——任务轮 / 续轮带档、收尾轮不带、档位本身不被改写
 *  - zb43-4   缺口六 E2E：收尾轮请求体无 thinking、max_tokens 回内核缺省
 *  - zb43-5   缺口六 接线静态门：主模型面读 handle.requestReasoning()；三处旁路请求不传 currentReasoning
 *  - zb43-6   缺口四 草稿路径词法表（保守：不按目录名判、不认 draft / 草稿字样）
 *  - zb43-7   缺口四 草稿类调用不计探索证据（stall 重新会涨）；正式文件名照算；写入计数不受影响
 *  - zb43-8   缺口四 演练 Run 2 形态：待办卡住 + 每轮新临时脚本 + 新命令 → stall 恒 0、stale 递增 →
 *             第 4 个无推进检查点止损；提醒在止损前两个检查点起出现
 *  - zb43-9   缺口四 三类推进证据清零 stale；失败的汇合不算；无待办的 Run 不受影响；阈值随设置缩放
 *  - zb43-10  缺口四 提示词第六参（0 = 与五参形态逐字节一致）与两个登记值
 *  - zb43-11  缺口五 能力探测 + 子 Agent 改对路径的重试 E2E（钉住内核未含修复时按能力跳过——
 *             内核发版并升依赖后自动启用）
 * 前提纪律：全注入临时目录 + 回环 socket；E2E 经宿主公共 API 驱动；假凭据为 fixture 靶料。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runTurn, SessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import * as run from '../src/host-core/continuation-run.ts'
import { closeFactOf } from '../src/host-core/continuation.ts'
import { KERNEL_DEFAULT_MAX_TOKENS } from '../src/shared/reasoning-limits.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { SessionEventDTO, SessionEventPush, SessionInfo, SessionOpenResult, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const srcText = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const NUDGE = '只做探索不算进展，再不推进连续执行会自动停止；本轮先完成当前待办项（用 todo_write 标记完成）或写出交付物。'

// ────────────── 回环 SSE 网关（anthropic 形态；抓请求体 = 线上形态断言数据源） ──────────────

const sse = (obj: unknown): string => `data: ${JSON.stringify(obj)}\n\n`
const textEvents = (text: string): unknown[] => [
  { type: 'message_start', message: { role: 'assistant' } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
  { type: 'message_stop' },
]
const toolUseEvents = (id: string, name: string, argsJson: string): unknown[] => [
  { type: 'message_start', message: { role: 'assistant' } },
  { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: argsJson } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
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
async function setupHttp(label: string, responder: (body: Record<string, unknown>, n: number) => unknown[]): Promise<HttpEnv & { reopen: () => Promise<HttpEnv> }> {
  const gw = captureGateway(responder)
  const baseUrl = await gw.url
  const userData = mkdtempSync(join(tmpdir(), `car-zb43-${label}-ud-`))
  const root = mkdtempSync(join(tmpdir(), `car-zb43-${label}-ws-`))
  writeFileSync(join(root, 'car.config.ts'), `export default { llm: { baseUrl: '${baseUrl}', model: 'm-zb43', adapterId: 'anthropic' } }\n`, 'utf8')
  // 凭据 env 兜底（值为假靶料非真实凭据）
  const prev = { key: process.env.OPENAI_API_KEY, ak: process.env.ANTHROPIC_API_KEY, allow: process.env.CAR_ALLOW_ENV_CREDENTIALS }
  process.env.OPENAI_API_KEY = 'sk-test-zb43-longtask-batch2' // secrets-scan:allow（测试 fixture 假靶料，非真实凭据）
  process.env.ANTHROPIC_API_KEY = 'ak-test-zb43-longtask-batch2' // secrets-scan:allow（测试 fixture 假靶料，非真实凭据）
  process.env.CAR_ALLOW_ENV_CREDENTIALS = '1'
  const restoreEnv = (): void => {
    process.env.OPENAI_API_KEY = prev.key
    process.env.ANTHROPIC_API_KEY = prev.ak
    process.env.CAR_ALLOW_ENV_CREDENTIALS = prev.allow
  }
  const boot = async (): Promise<HttpEnv> => {
    const svc = createHostService({ userDataDir: mkdtempSync(join(tmpdir(), `car-zb43-${label}-ud-`)), authzTimeoutMs: 120_000 })
    const pushes: PushMessage[] = []
    svc.onPush((m) => pushes.push(m))
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    return { svc, ws, sid: '', root, gw, pushes, restoreEnv }
  }
  const first = await boot()
  const sess = (await first.svc.dispatch('session:create', { workspaceId: first.ws.id })) as SessionInfo
  assert.equal(sess.modelError ?? null, null, '模型装配失败 = 前置失效——先修前提再断言')
  first.sid = sess.sessionId
  /** 「新进程」：新 service（新 userData）+ 同一工作区根——打开即恢复句柄 */
  const reopen = async (): Promise<HttpEnv & { reopen: () => Promise<HttpEnv> }> => {
    const next = await boot()
    next.sid = sess.sessionId
    return Object.assign(next, { reopen })
  }
  return Object.assign(first, { reopen })
}

const eventsOf = (env: { pushes: PushMessage[] }): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)

/** 发一回合并等到收口；返回该回合的线上请求体（纯文本应答 = 单请求） */
async function sendTurn(env: HttpEnv, text: string): Promise<{ end: SessionEventDTO; bodies: Array<Record<string, unknown>> }> {
  const before = env.gw.bodies().length
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sid, text })) as { turnId: string }
  const deadline = Date.now() + 10_000
  for (;;) {
    const end = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === sent.turnId)
    if (end) return { end, bodies: env.gw.bodies().slice(before) }
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${sent.turnId}）`)
    await new Promise((r) => setTimeout(r, 20))
  }
}
const shutdown = (svc: HostService): void => {
  svc.closeAll?.()
  svc.dispose()
}

// ==================== 缺口七：重启后档位回填 ====================

test('zb43-1 E2E 重启后档位回填：恢复句柄的请求带链上最近一次思考档与缺省随档的 max_tokens；窗口声明随 open 响应回填', async () => {
  const env = await setupHttp('resume', () => textEvents('好'))
  const services: HostService[] = [env.svc]
  const reopen = async (e: { reopen: () => Promise<HttpEnv> }): Promise<HttpEnv> => {
    const next = await e.reopen()
    services.push(next.svc)
    return next
  }
  try {
    const plain = await sendTurn(env, 'hi')
    assert.equal(Object.hasOwn(plain.bodies[0]!, 'thinking'), false, '未选档：无 thinking 键（基线）')
    const setModel = (e: HttpEnv, patch: Record<string, unknown>) =>
      e.svc.dispatch('session:set-model', { workspaceId: e.ws.id, sessionId: e.sid, model: 'm-zb43', ...patch })
    // 无 model/set 的会话重启：不凭空带档
    let reopened = await reopen(env)
    const none = await sendTurn(reopened, 'hi again')
    assert.equal(Object.hasOwn(none.bodies[0]!, 'thinking'), false, '链上没有 model/set → 重启后仍不带档')

    await setModel(reopened, { reasoningEffort: 'high', contextWindow: 256_000 })
    const before = await sendTurn(reopened, '想一下')
    assert.deepEqual([before.bodies[0]!['thinking'], before.bodies[0]!['max_tokens']], [{ type: 'enabled', budget_tokens: 16384 }, 20480], '重启前：high + 缺省随档')

    // 「新进程」：新 service（新 userData）+ 同一工作区根 → 打开即恢复句柄
    const next = await reopen(reopened)
    const opened = (await next.svc.dispatch('session:open', { workspaceId: next.ws.id, sessionId: next.sid })) as SessionOpenResult
    assert.equal(opened.contextWindow, 256_000, '会话窗口声明随链读回（此前恒回退端点缺省——压缩触发线跟着丢）')
    const after = await sendTurn(next, 'hi again')
    assert.deepEqual([after.bodies[0]!['thinking'], after.bodies[0]!['max_tokens']], [{ type: 'enabled', budget_tokens: 16384 }, 20480], '重启后首个请求的档位与重启前一致')

    // 选模型不带档位 = 档位不变（写入口语义）；最近一次带 reasoning 键的 model/set 生效
    await setModel(next, {})
    const third = await reopen(next)
    const kept = await sendTurn(third, 'hi again')
    assert.deepEqual(kept.bodies[0]!['thinking'], { type: 'enabled', budget_tokens: 16384 }, '不带档位的选模型不清档；重启后读回的仍是 high')
    // 最近一次 model/set 不带窗口键 = 未声明
    const reopened3 = await reopen(third)
    const opened3 = (await reopened3.svc.dispatch('session:open', { workspaceId: reopened3.ws.id, sessionId: reopened3.sid })) as SessionOpenResult
    assert.equal(opened3.contextWindow, null, '最近一次 model/set 无 contextWindow 键 = 未声明（与写入口整体覆盖同语义）')

    // 改选 low 后重启：读回 low
    await setModel(reopened3, { reasoningEffort: 'low' })
    const fourth = await reopened3.reopen()
    const low = await sendTurn(fourth, 'hi again')
    assert.deepEqual([low.bodies[0]!['thinking'], low.bodies[0]!['max_tokens']], [{ type: 'enabled', budget_tokens: 2048 }, KERNEL_DEFAULT_MAX_TOKENS], 'low 档读回：预算 2048，max_tokens 不随档（内核缺省）')
  } finally {
    for (const s of services) shutdown(s)
    env.restoreEnv()
    await new Promise<void>((r) => env.gw.server.close(() => r()))
  }
})

test('zb43-2 档位读回的携带语义：窗口取最近一次 model/set（无键 = 未声明）；档位取最近一次带 reasoning 键的；非法值忽略', () => {
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: mkdtempSync(join(tmpdir(), 'car-zb43-resume-')),
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: 4096,
  }
  const resumeWith = (sets: Array<Record<string, unknown>>): SessionHandle => {
    const log = new SessionLog('S-restore')
    for (const p of sets) log.append('runtime', 'system', 'session', { type: 'model/set', ...p })
    return SessionHandle.resume({ sessionId: 'S-restore', workspaceId: 'ws', workspaceRoot: process.cwd(), configModel: 'cfg', modelError: null, deps }, log)
  }
  const state = (h: SessionHandle) => [h.sessionReasoning, h.sessionWindow, h.sessionModel]
  let n = 0
  for (const [sets, want, why] of [
    [[], [null, null, 'cfg'], '链上无 model/set：窗口未声明 / 未选档；模型名维持 car.config 缺省（既有行为，不在本缺口内改动）'],
    [[{ model: 'm', reasoning: 'high', contextWindow: 200_000 }], ['high', 200_000, 'cfg'], '窗口与档位各取一次'],
    [[{ model: 'm', reasoning: 'high', contextWindow: 200_000 }, { model: 'm' }], ['high', null, 'cfg'], '之后选模型不带档位 = 档位不变；不带窗口 = 未声明'],
    [[{ model: 'm', reasoning: 'low' }, { model: 'm', reasoning: 'off' }], ['off', null, 'cfg'], 'off 也是落链的档位值'],
    [[{ model: 'm', reasoning: 'low' }, { model: 'm', reasoning: 'weird' }], ['low', null, 'cfg'], '非法档位值不认'],
    [[{ model: 'm', reasoning: 'medium', contextWindow: 0 }], ['medium', null, 'cfg'], '非正窗口 = 未声明'],
    [[{ model: 'm', reasoning: 'low' }, { type: 'session/rename', reasoning: 'high' }], ['low', null, 'cfg'], '只认 model/set 叙事'],
  ] as Array<[Array<Record<string, unknown>>, unknown[], string]>) {
    const h = resumeWith(sets)
    try {
      assert.deepEqual(state(h), want, `#${++n} ${why}`)
    } finally {
      h.close()
    }
  }
})

// ==================== 缺口六：旁路回合关思考 ====================

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(fn: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 6000
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(10)
  }
}
interface HandleEnv { h: SessionHandle; seen: Array<[string, unknown]> }
function makeHandleEnv(settings: run.ContinuationSettings, wrapupText: string): HandleEnv {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb43-wrap-'))
  const env = { seen: [] } as HandleEnv
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: null,
    continuationSettings: () => settings,
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-wrap', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  const steps = new Map<string, number>()
  const fn: HostModelFn = async () => {
    const t = env.h.currentTurnId()
    // 每次模型请求记下「此刻会下发的思考档」——生产 createChatModelFn 读的正是这个面
    env.seen.push([t, env.h.requestReasoning()])
    const lastUser = [...env.h.log.events].reverse().find((x) => x.kind === 'user')
    const source = lastUser?.meta?.['source']
    if (source === 'wrapup' || (source === undefined && t !== 'T1')) {
      // 收尾轮 / 其后用户新发的回合：纯文本收口
      env.h.log.append('model', 'assistant', t, wrapupText)
      return { stopReason: 'stop', text: wrapupText, secretsRedacted: 0 }
    }
    // 任务轮（T1）与续轮（T2，source = continuation）：每步一次 todo_write——真走满内核步数上限
    const n = steps.get(t) ?? 0
    steps.set(t, n + 1)
    return { stopReason: 'toolUse', toolCalls: [{ id: `c-${t}-${n}`, tool: 'todo_write', args: { todos: [{ content: '实际执行', status: 'in_progress' }, { content: '终验', status: 'pending' }] } }] }
  }
  env.h.attachModelFn(fn)
  return env
}

test('zb43-3 请求级思考档（句柄级）：任务轮 / 续轮带会话档位，收尾轮不带；档位本身不被改写', async () => {
  const settings = run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), budget: { ...run.factoryContinuationSettings().budget, maxRounds: 2, checkpointEverySteps: 2 } })
  const env = makeHandleEnv(settings, '收尾说明：完成一部分。')
  try {
    env.h.setReasoning('high')
    env.h.sendTurn('任务')
    await waitUntil(() => !env.h.busy && env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === 'T3'), '收尾轮收口')
    await sleep(40)
    const turns = [...new Set(env.seen.map(([t]) => t))]
    assert.deepEqual(turns, ['T1', 'T2', 'T3'], '两轮任务 + 一轮收尾，其后不再续')
    const sources = env.h.log.events.filter((e) => e.kind === 'user').map((e) => e.meta?.['source'] ?? 'user')
    assert.deepEqual(sources, ['user', 'continuation', 'wrapup'], 'T3 确是收尾轮')
    assert.deepEqual(env.seen.filter(([t]) => t !== 'T3').map(([, r]) => r), ['high', 'high', 'high', 'high'], '任务轮与续轮的每个请求都带档')
    assert.deepEqual(env.seen.filter(([t]) => t === 'T3').map(([, r]) => r), [null], '收尾轮的请求不带档（与「关」同一字节面）')
    assert.equal(env.h.sessionReasoning, 'high', '会话档位本身不被改写')
    // 收尾之后用户新发一轮：档位照常下发
    env.h.sendTurn('继续')
    await waitUntil(() => !env.h.busy && env.h.log.events.some((e) => e.kind === 'turnEnd' && e.turnId === 'T4'), '用户回合收口')
    assert.equal(env.seen.filter(([t]) => t === 'T4').at(-1)![1], 'high', '收尾轮之后的用户回合带档')
    assert.equal(env.h.requestReasoning(), 'high', '空闲时 = 会话档位')
  } finally {
    env.h.close()
  }
})

test('zb43-4 E2E 收尾轮关思考：任务轮请求带 thinking + 随档 max_tokens，收尾轮请求体无 thinking、max_tokens 回内核缺省', async () => {
  const todos = JSON.stringify({ todos: [{ content: '实际执行', status: 'in_progress' }, { content: '终验', status: 'pending' }] })
  const env = await setupHttp('wrapup', (body, n) => (lastUserText(body).startsWith('[收尾说明]') ? textEvents('收尾说明：完成一部分，其余未完成。') : toolUseEvents(`call-${n}`, 'todo_write', todos)))
  try {
    await env.svc.dispatch('session:set-model', { workspaceId: env.ws.id, sessionId: env.sid, model: 'm-zb43', reasoningEffort: 'high' })
    await env.svc.dispatch('continuationSettings:set', { patch: { budget: { maxRounds: 1, checkpointEverySteps: 2 } } })
    const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sid, text: '任务' })) as { turnId: string }
    void sent
    const deadline = Date.now() + 10_000
    for (;;) {
      const stopped = eventsOf(env).some((x) => x.kind === 'system' && (x.payload as { type?: string; outcome?: string })?.type === 'turn/continuation' && (x.payload as { outcome?: string })?.outcome === 'stopped')
      if (stopped) break
      if (Date.now() > deadline) throw new Error('等待止损叙事超时')
      await new Promise((r) => setTimeout(r, 20))
    }
    await sleep(50)
    const bodies = env.gw.bodies()
    assert.equal(bodies.length, 3, '任务轮 2 步（checkpointEverySteps=2）+ 收尾轮 1 请求')
    assert.deepEqual(bodies.slice(0, 2).map((b) => [b['thinking'], b['max_tokens']]), [[{ type: 'enabled', budget_tokens: 16384 }, 20480], [{ type: 'enabled', budget_tokens: 16384 }, 20480]], '任务轮：high 档到线')
    assert.ok(lastUserText(bodies[2]!).startsWith('[收尾说明]'), '第 3 个请求确是收尾轮')
    assert.equal(Object.hasOwn(bodies[2]!, 'thinking'), false, '收尾轮：无 thinking 键')
    assert.equal(bodies[2]!['max_tokens'], KERNEL_DEFAULT_MAX_TOKENS, '收尾轮：max_tokens 不随档——内核缺省')
    const conts = eventsOf(env).filter((x) => x.kind === 'system' && (x.payload as { type?: string })?.type === 'turn/continuation').map((x) => (x.payload as { outcome?: string; code?: string }).outcome + ':' + String((x.payload as { code?: string }).code))
    assert.deepEqual(conts, ['wrapup:budget-rounds', 'stopped:budget-rounds'], '链形态不变：收尾叙事 → 收口后 stopped')
  } finally {
    shutdown(env.svc)
    env.restoreEnv()
    await new Promise<void>((r) => env.gw.server.close(() => r()))
  }
})

test('zb43-5 接线静态门：主模型面与子 Agent 子链模型读 handle.requestReasoning()；evolve / wiki 两处 createChatModelFn 调用点不传 currentReasoning；收尾轮判据 = autoContinuations 的收尾裁决', () => {
  const service = srcText('../src/host-core/service.ts')
  const passes = service.match(/currentReasoning:[^\n]*/g) ?? []
  // 语义变更登记（2026-12-20 用户令「Agent 继承会话思考档」）：子 Agent 子链模型与主模型同读请求级思考档
  //（此前不继承 = 既有形态）；evolve / wiki 是旁路一次性请求，不带档
  assert.deepEqual(passes, ['currentReasoning: () => handle.requestReasoning(),', 'currentReasoning: () => handle.requestReasoning(),'], 'createChatModelFn 的 currentReasoning 只出现在主模型面与子 Agent 子链模型，且都读请求级思考档')
  // 调用点登记：主模型 + 检查点摘要 + evolve + wiki + 子 Agent 子链模型。检查点摘要按模型默认设置走（不带档、不显式关思考，见 zb44）
  assert.equal((service.match(/createChatModelFn\(\{/g) ?? []).length, 5, 'createChatModelFn 调用点数（新增调用点须在此登记它带不带档）')
  const handle = srcText('../src/host-core/session-handle.ts')
  assert.match(handle, /requestReasoning\(\): 'off' \| 'low' \| 'medium' \| 'high' \| null \{\n    return this\.autoContinuations\.get\(this\.currentTurnId\(\)\)\?\.stop \? null : this\.sessionReasoning\n  \}/, '请求级思考档：当前回合是收尾轮 → null，否则会话档位')
  assert.match(handle, /restoreModelParams\(h, log\.events\)\n/, '恢复句柄读回链上会话级参数（缺口七）')
  assert.equal((handle.match(/restoreModelParams\(h, log\.events\)/g) ?? []).length, 1, '只在 resume 路径读回（createFresh 不动）')
})

// ────────────── 缺口四：纯函数（合成链） ──────────────

const BASE_TS = 1_700_000_000_000
interface Chain { events: SessionEventDTO[]; add(kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>): SessionEventDTO }
function chain(): Chain {
  const events: SessionEventDTO[] = []
  const add = (kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>) => {
    const e = { seq: events.length, ts: BASE_TS + events.length, actor: 'runtime', kind, turnId, payload, ...(meta ? { meta } : {}) } as unknown as SessionEventDTO
    events.push(e)
    return e
  }
  return { events, add }
}
const call = (c: Chain, t: string, tool: string, args: unknown, result: unknown = 'ok') => {
  const id = `c${c.events.length}`
  c.add('toolCall', t, { id, tool, args })
  c.add('toolResult', t, { id, result })
}
const todoWrite = (c: Chain, t: string, rows: Array<[string, string]>) => call(c, t, 'todo_write', { todos: rows.map(([content, status]) => ({ content, status })) }, { ok: true })
const joined = (c: Chain, t: string, reason: string) => c.add('system', t, { type: 'subagent/join', subagentId: 'sa1', reason, steps: 3, summaryChars: 10 })
const closeMax = (c: Chain, t: string) => c.add('turnEnd', t, null, { reason: 'error', detail: 'max-steps' })
const reads = (path: string) => (c: Chain, t: string) => call(c, t, 'fs_read', { path })
const S = (patch: Record<string, unknown> = {}, budget: Record<string, unknown> = {}): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), ...patch, budget: { ...run.factoryContinuationSettings().budget, ...budget } })

/** 逐轮推进一个 Run：每轮落（续轮叙事 + 续轮 user）→ 回合事件 → turnEnd → 检查点裁决；保留链与每轮的 Run 事实 */
function driveRounds(rounds: Array<(c: Chain, t: string) => void>, settings: run.ContinuationSettings = S()) {
  const c = chain()
  const verdicts: run.Verdict[] = []
  const facts: run.RunFact[] = []
  let reason: run.ContinuationReason = 'max-steps'
  rounds.forEach((body, i) => {
    const k = i + 1
    const t = `T${k}`
    if (k === 1) c.add('user', t, '做任务')
    else {
      c.add('system', `T${k - 1}`, { type: 'turn/continuation', outcome: 'scheduled', runId: 'T1', round: k, sourceTurnId: `T${k - 1}`, continuationTurnId: t, reason, attempt: k, maxAttempts: 16 })
      c.add('user', t, '[自动续跑 …', { source: 'continuation', runId: 'T1', round: k, reason })
    }
    body(c, t)
    closeMax(c, t)
    facts.push(run.runOf(c.events, t))
    const v = run.checkpointDecide(c.events, closeFactOf(c.events.at(-1))!, settings, BASE_TS + 10_000 + k)
    verdicts.push(v)
    if (v.kind === 'continue') reason = v.reason
  })
  return { c, verdicts, facts }
}
const kinds = (vs: run.Verdict[]): string[] => vs.map((v) => (v.kind === 'stop' ? `stop:${v.code ?? '-'}` : v.kind))
const counters = (r: { facts: run.RunFact[] }): string => r.facts.map((f) => `${f.stall}/${f.stale}`).join(' ')

test('zb43-6 草稿路径词法表：.tmp* / tmp.* / tmp_* / tmp-* / ~ 开头，.tmp/.temp/.bak/.swp/.orig/.rej/~ 结尾；不按目录名判、不认 draft / 草稿字样、大小写不敏感', () => {
  const draft = ['.tmp_k11.py', '.tmp_list.txt', '.tmp-rel', 'tmp.py', 'tmp_scan.py', 'tmp-x.md', '~tmp.py', 'notes.md~', 'a.bak', 'a.temp', 'a.swp', 'a.swo', 'a.orig', 'a.rej', 'a.TMP', '.TMP_X', 'src/.tmp_o1.txt', './.tmp_k19.py', 'D:\\w\\.tmp_k19.py']
  const real = ['monitor.py', '功能梳理报告.md', 'tmp_landing/common.js', 'temp/report.md', 'tmp/report.md', 'docs/draft.md', '报告草稿.md', '草稿-1.md', 'scratchpad.md', 'tmpnotes.md', 'src/gen1.py', 'a.tmp.md', '.gitignore', '~/.bashrc', 'out.md.bak2', 'a.py']
  for (const p of draft) assert.equal(run.isDraftPath(p), true, `草稿：${p}`)
  for (const p of real) assert.equal(run.isDraftPath(p), false, `正式：${p}`)
})

test('zb43-7 草稿类调用不计探索证据：每轮只写 / 读过程文件 → 无进展连击重新会涨（3 个检查点止损）；换成正式文件名照算；写入计数不受影响', () => {
  const draftRound = (n: number) => (c: Chain, t: string) => {
    call(c, t, 'fs_write', { path: `.tmp_k${n}.py`, content: `print(${n})` })
    call(c, t, 'fs_read', { path: `.tmp_k${n}.txt` })
  }
  const d = driveRounds([draftRound(1), draftRound(2), draftRound(3), draftRound(4)])
  assert.equal(counters(d), '1/1 2/2 3/3 4/4', '草稿的新写入键与首见签名都不算进展（旧判据下四轮恒 0）')
  assert.deepEqual(kinds(d.verdicts), ['continue', 'continue', 'stop:no-progress', 'stop:no-progress'])
  assert.equal(d.verdicts[2]!.kind === 'stop' && d.verdicts[2]!.message, '连续 3 个检查点没有进展（没有新的成功操作，待办也没有推进）', 'stall 触发 = 原文')
  assert.deepEqual(d.facts.map((f) => f.writes), [1, 2, 3, 4], '写入事实照记（只是不算进展证据）')

  const realRound = (n: number) => (c: Chain, t: string) => {
    call(c, t, 'fs_write', { path: `src/gen${n}.py`, content: `print(${n})` })
    call(c, t, 'fs_read', { path: `src/out${n}.txt` })
  }
  const r = driveRounds([realRound(1), realRound(2), realRound(3), realRound(4)])
  assert.deepEqual(kinds(r.verdicts), ['continue', 'continue', 'continue', 'continue'], '正式文件的新写入仍是探索证据（无待办的 Run 只看探索证据）')
  // 经 shell 的操作不归类（bash 命令不做词面解析）：新命令照旧是探索证据
  let n = 0
  const bashRound = (c: Chain, t: string) => call(c, t, 'bash_run', { command: `python .tmp_k${++n}.py > .tmp_k${n}.txt 2>&1` })
  assert.deepEqual(kinds(driveRounds([bashRound, bashRound, bashRound, bashRound]).verdicts), ['continue', 'continue', 'continue', 'continue'])
})

test('zb43-8 演练 Run 2 形态：待办卡在同一项 + 每轮新临时脚本 + 新命令 → stall 恒 0、stale 递增 → 第 4 个无推进检查点止损；提醒在止损前两个检查点起出现', () => {
  const stuck = (c: Chain, t: string) => todoWrite(c, t, [['梳理根目录', 'done'], ['阅读文档', 'done'], ['核对文档出入', 'in_progress'], ['写报告', 'pending']])
  let n = 0
  const tempRound = (c: Chain, t: string) => {
    n++
    call(c, t, 'fs_write', { path: `.tmp_k${n}.py`, content: `print(${n})` })
    call(c, t, 'bash_run', { command: `python .tmp_k${n}.py > .tmp_k${n}.txt 2>&1` })
    call(c, t, 'fs_read', { path: `.tmp_k${n}.txt` })
    call(c, t, 'bash_run', { command: `dir /b 功能梳理报告.md ${n}` }) // 每轮换个写法再查一遍——首见签名
  }
  const r = driveRounds([(c, t) => { stuck(c, t); tempRound(c, t) }, tempRound, tempRound, tempRound, tempRound])
  assert.equal(counters(r), '0/0 0/1 0/2 0/3 0/4', '旧判据 stall 全程为 0（演练实录同形）；无推进连击逐轮 +1')
  assert.deepEqual(kinds(r.verdicts), ['continue', 'continue', 'continue', 'continue', 'stop:no-progress'], '待办推进后的第 4 个无推进检查点止损（原为一路续到轮次上限）')
  const stop = r.verdicts[4]!
  assert.equal(stop.kind, 'stop', '止损裁决')
  if (stop.kind !== 'stop') return
  assert.deepEqual([stop.code, stop.reason, stop.wrapup], ['no-progress', 'max-steps', true], '原因码 / 可续成因 / 带收尾轮')
  assert.equal(stop.message, '连续 4 个检查点待办没有推进（完成数未增、交付物未写出——探索类操作不计进展）', '说明按触发的判据说实话')
  assert.deepEqual(
    r.verdicts.slice(0, 4).map((v) => (v.kind === 'continue' ? v.prompt.includes(NUDGE) : null)),
    [false, false, true, true],
    '提醒在止损前两个检查点起出现（无推进 1 轮时不催）',
  )
  assert.match(r.verdicts[2]!.kind === 'continue' ? r.verdicts[2]!.prompt : '', /待办完成数已连续 2 轮没有增加/, '提醒句带连续轮数')
  assert.match(r.verdicts[3]!.kind === 'continue' ? r.verdicts[3]!.prompt : '', /待办完成数已连续 3 轮没有增加/)
  // 待办全完成的 Run 继续空转同样会被止损（没有可推进的东西了）
  const allDone = (c: Chain, t: string) => todoWrite(c, t, [['a', 'done'], ['b', 'done']])
  const w = driveRounds([allDone, reads('f1'), reads('f2'), reads('f3'), reads('f4')])
  assert.deepEqual(kinds(w.verdicts), ['continue', 'continue', 'continue', 'continue', 'stop:no-progress'], '待办全部完成的 Run：其后只有探索 = 无推进')
})

test('zb43-9 推进证据清零无推进连击：待办完成数增 / 交付物写出 / 子 Agent 正常收口；失败的汇合不算；无待办的 Run 不受影响；阈值随设置缩放', () => {
  const plan = (done: boolean) => (c: Chain, t: string) => todoWrite(c, t, [['a', done ? 'done' : 'in_progress'], ['b', 'pending']])
  const a = driveRounds([plan(false), reads('f1'), reads('f2'), plan(true), reads('f3'), reads('f4'), reads('f5'), reads('f6')])
  assert.equal(counters(a), '0/1 0/2 0/3 0/0 0/1 0/2 0/3 0/4', '待办完成数增加 → 清零')
  assert.deepEqual(kinds(a.verdicts), ['continue', 'continue', 'continue', 'continue', 'continue', 'continue', 'continue', 'stop:no-progress'])

  const decl = (c: Chain, t: string) => todoWrite(c, t, [['调研', 'in_progress'], ['交付物：docs/r.md', 'pending']])
  const b = driveRounds([decl, reads('f1'), reads('f2'), (c, t) => { call(c, t, 'fs_write', { path: 'docs/r.md', content: '# 报告' }); reads('f3')(c, t) }, reads('f4'), reads('f5'), reads('f6'), reads('f7')])
  assert.equal(counters(b), '0/1 0/2 0/3 0/0 0/1 0/2 0/3 0/4', '交付物写出 → 清零（写出所在区间计入）')
  assert.deepEqual(kinds(b.verdicts), ['continue', 'continue', 'continue', 'continue', 'continue', 'continue', 'continue', 'stop:no-progress'])

  const g = driveRounds([plan(false), reads('f1'), reads('f2'), (c, t) => { reads('same.txt')(c, t); joined(c, t, 'completed') }, reads('f3'), reads('f4'), reads('f5'), reads('f6')])
  assert.equal(counters(g), '0/1 0/2 0/3 0/0 0/1 0/2 0/3 0/4', '子 Agent 正常收口 → 清零')
  const failedJoin = driveRounds([plan(false), reads('f1'), reads('f2'), (c, t) => { reads('same.txt')(c, t); joined(c, t, 'max-tokens') }])
  assert.deepEqual([counters(failedJoin), kinds(failedJoin.verdicts)], ['0/1 0/2 0/3 0/4', ['continue', 'continue', 'continue', 'stop:no-progress']], '失败 / 截断的汇合不算推进（该轮的首见读取仍是探索证据——stall 不涨，stale 照涨）')

  const noTodo = driveRounds([reads('f1'), reads('f2'), reads('f3'), reads('f4'), reads('f5'), reads('f6')])
  assert.deepEqual([counters(noTodo), kinds(noTodo.verdicts)], ['0/1 0/2 0/3 0/4 0/5 0/6', ['continue', 'continue', 'continue', 'continue', 'continue', 'continue']], '没有待办的 Run：无推进判据不生效（没有推进的标尺），维持只看探索证据')

  const tight = driveRounds([plan(false), reads('f1'), reads('f2')], S({ stallCheckpoints: 1 }))
  assert.deepEqual(kinds(tight.verdicts), ['continue', 'stop:no-progress', 'stop:no-progress'], '阈值 = 无进展阈值 + 探索宽限 1：随设置缩放')
})

test('zb43-10 提示词第六参与登记值：0 = 与五参形态逐字节一致；> 0 追加「只做探索不算进展」；宽限 1 / 提前量 2', () => {
  assert.equal(run.ADVANCE_GRACE_EXTRA, 1, '探索宽限：只比「毫无动静」多续 1 个检查点')
  assert.equal(run.ADVANCE_NUDGE_LEAD, 2, '提醒提前量')
  const plan = (c: Chain, t: string) => todoWrite(c, t, [['a', 'in_progress'], ['b', 'pending']])
  const todo = driveRounds([plan]).facts[0]!.todo
  const five = run.continuationPrompt('max-steps', 3, todo, null, false)
  assert.equal(run.continuationPrompt('max-steps', 3, todo, null, false, 0), five, '第六参 0 = 五参形态逐字节一致')
  assert.equal(run.continuationPrompt('max-steps', 3, todo).includes('只做探索不算进展'), false, '三参形态不带提醒')
  const nudged = run.continuationPrompt('max-steps', 3, todo, null, false, 2)
  assert.ok(nudged.startsWith('[自动续跑 · 第 3 轮]'), '仍以「[自动续跑」开头')
  assert.ok(nudged.includes('待办完成数已连续 2 轮没有增加：' + NUDGE), '提醒句：连续轮数 + 指路')
  assert.equal(nudged.replace('待办完成数已连续 2 轮没有增加：' + NUDGE, ''), five, '除提醒句外与五参形态逐字节一致（提醒紧跟待办一句）')
})

// ==================== 缺口五：内核熔断预检须同参数（修复在内核） ====================

let breakerAware: boolean | undefined
/**
 * 能力探测：钉住内核的 G9 熔断预检是否「同工具且同参数」才拦。同参数连败 2 次（连击 2）后换参数——
 * 放行（3 次都派发）= 含修复；拦截（第 3 次 no-dispatch）= 旧形态（内核 1.30.0 及更早只认工具名）。
 */
async function breakerPassesChangedArgs(): Promise<boolean> {
  if (breakerAware === undefined) {
    let dispatched = 0
    const failing = { declaredSideEffect: 'readonly', run: async () => { dispatched++; throw new Error('ENOENT: no such file or directory') } }
    const steps = [{ p: 1 }, { p: 1 }, { p: 2 }]
    let i = 0
    const model = async (): Promise<HostModelStep> => {
      const s = steps[i]
      if (!s) return { stopReason: 'stop', text: 'done' }
      i++
      return { stopReason: 'toolUse', toolCalls: [{ id: 'probe-' + i, tool: 'fs_read', args: s }] }
    }
    const log = new SessionLog()
    await runTurn({ log, turnId: 'T', tools: new Map([['fs_read', failing]]), model })
    breakerAware = dispatched === 3
  }
  return breakerAware
}

test('zb43-11 子 Agent 改对路径的重试不再被熔断（子链 monitorA 实录的回归面；钉住内核未含修复时按能力跳过）', async (t) => {
  const aware = await breakerPassesChangedArgs()
  if (!aware) {
    t.skip('钉住的内核 G9 预检只认工具名（参数变了也拦）——修复随内核发版并升级依赖后本用例自动启用')
    return
  }
  const root = mkdtempSync(join(tmpdir(), 'car-zb43-breaker-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  writeFileSync(join(root, 'monitor.py'), 'print("monitor")\n', 'utf8')
  const svc = createHostService({
    userDataDir: mkdtempSync(join(tmpdir(), 'car-zb43-breaker-ud-')),
    authzTimeoutMs: 120_000,
    modelFnOverride: (h) => {
      const script = [
        { tool: 'subagent_spawn', id: 'sp', args: { task: '读 monitor.py 并给结论', id: 'SA-FIX' } },
        { tool: 'subagent_join', id: 'jn', args: { id: 'SA-FIX' } },
        { text: '收口' },
      ]
      let i = 0
      return async (): Promise<HostModelStep> => {
        const s = script[i++] ?? { text: '（脚本尽）' }
        if ('tool' in s) return { stopReason: 'toolUse', toolCalls: [{ id: s.id, tool: s.tool, args: s.args }] }
        h.log.append('model', 'assistant', h.currentTurnId(), s.text)
        return { stopReason: 'stop', text: s.text }
      }
    },
    // 子链 monitorA 实录：同路径连败 2 次 → 改对路径 → 给结论（文本落子链 assistant——宿主模型面职责）
    childModelFnOverride: (o: ChildModelFnOpts) => {
      const steps: Array<{ tool: string; args: Record<string, unknown>; text?: string } | { text: string }> = [
        { tool: 'fs_read', args: { path: 'wrong/monitor.py' }, text: '先按子目录路径读 monitor' },
        { tool: 'fs_read', args: { path: 'wrong/monitor.py' } },
        { tool: 'fs_read', args: { path: 'monitor.py' }, text: '改用根目录路径' },
        { text: '子结论：读到 monitor.py' },
      ]
      let k = 0
      return async (): Promise<HostModelStep> => {
        const s = steps[k++] ?? steps[steps.length - 1]!
        if (s.text && s.text.length > 0) o.log.append('model', 'assistant', 'T1', s.text)
        if ('tool' in s) return { stopReason: 'toolUse', toolCalls: [{ id: `cc-${k}`, tool: s.tool, args: s.args }] }
        return { stopReason: 'stop', text: s.text }
      }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => {
    pushes.push(m)
    // 人审自动应答（subagent_spawn / join 在缺省策略下走人审门——k2 harness 同款）
    if (m.topic === 'push:authz-pending') {
      const p = m.payload as { requestId: string }
      setTimeout(() => {
        void svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'session' }).catch(() => { /* 已决 = 噪声 */ })
      }, 0)
    }
  })
  try {
    const w = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const sess = (await svc.dispatch('session:create', { workspaceId: w.id })) as { sessionId: string }
    await svc.dispatch('turn:send', { workspaceId: w.id, sessionId: sess.sessionId, text: '派一个子 Agent' })
    const deadline = Date.now() + 20_000
    for (;;) {
      const rep = (await svc.dispatch('audit:report', { workspaceId: w.id, sessionId: sess.sessionId })) as { events: Array<{ kind: string; turnId: string; meta?: Record<string, unknown> }> }
      if (rep.events.some((e) => e.kind === 'turnEnd' && !e.turnId.startsWith('authz:') && e.meta?.['reason'] === 'completed')) break
      if (Date.now() > deadline) throw new Error('等待父回合收口超时')
      await new Promise((r) => setTimeout(r, 50))
    }
    const join = pushes
      .filter((m) => m.topic === 'push:session-event')
      .map((m) => (m.payload as SessionEventPush).event)
      .filter((e) => e.kind === 'toolResult' && (e.payload as { id?: string })?.id === 'jn')
      .map((e) => (e.payload as { result?: Record<string, unknown> }).result)
      .at(-1)
    assert.equal(join?.['ok'], true, `改对路径的重试派发并成功 → 汇合成功态：${JSON.stringify(join)}`)
    assert.match(String(join?.['summary']), /子结论/)
  } finally {
    shutdown(svc)
  }
})
