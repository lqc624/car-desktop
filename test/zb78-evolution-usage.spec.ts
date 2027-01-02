/**
 * FR-2 · 演化侧用量四分量对齐 + 执行 / 演化分账观测（zb78；清单 H21 = A 立项小批，2027-01-02 用户令「开工」）
 *
 * 设计：《FlashRSI借鉴与CAR对照-2026-12-31》§5.3 设计契约 + §5.5 验收 1~4。
 * 现状：memoryEvolve 从一次性 log 的 usage 事件只取 input/output——缓存命中场景演化成本与主链 D-33
 * 四分量口径不一致；演化用量在叙事里、无合并观测面。
 *
 * 判据（LLM 直调 = 真 chatStep 经 loopback SSE，memory-evolve.spec 同款装配）：
 *  - 注入用例（核心）：SSE usage 尾包带 prompt_tokens_details.cached_tokens → 叙事 usage 四分量在场，
 *    与内核归一化逐字段一致（input = prompt − cached；cacheRead = cached；cacheCreation = 0 为 openai 系事实）；
 *    DTO usage 同四分量；叙事 purpose='evolution'；providerRaw 不重复落链；
 *  - 缓存命中探针（实跑，禁「配了就该生效」推断）：cached_tokens=1000 → cacheRead=1000 非 0；
 *  - 空态零漂移（核心）：SSE 无 usage 帧 → 叙事与 DTO 整个 usage 省键（禁估算）；无演化时 session:usage
 *    结果无 evolution 键、形态与改前逐字节一致（主链 input/output/cacheRead/requests/turns 不被演化改动）；
 *  - 分账观测：有带 usage 的演化叙事 → session:usage.evolution = { runs, 四分量求和 }；两次演化 runs=2；
 *  - 步数回归：turnStepsOf 对演化叙事不敏感（purpose 标记在叙事上，步数只看 usage 事件）；
 *  - 历史路径：usageOver 纯函数——旧形态两分量叙事计入（缓存分量 0 = 未记录）、垃圾 usage / 非演化叙事忽略；
 *  - 渲染层静态门：ctx-pop「其中演化」行以 usage.evolution 为条件渲染（渲染层只过 tsc + 本静态门）。
 *
 * 红绿对拍：四分量 / 分账 / purpose / 静态门 在 HEAD 为红；省键 / 主链不变 / 步数 为绿（守卫）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type Server } from 'node:http'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { usageOver } from '../src/host-core/session-handle.ts'
import { turnStepsOf } from '../src/host-core/continuation-run.ts'
import type { MemoryEvolveResultDTO, SessionEventDTO, SessionEventPush, SessionUsageResult, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const APP_TSX = fileURLToPath(new URL('../src/renderer/App.tsx', import.meta.url))

/** SSE 帧：正文 + finish + 独立 usage 尾包（官方形态；cachedTokens 缺省 = 不带缓存事实 → cacheRead 0） */
function sseBody(text: string, usage?: { prompt: number; completion: number; cachedTokens?: number }): string {
  const frames = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
  ]
  if (usage) {
    const details = usage.cachedTokens !== undefined ? { prompt_tokens_details: { cached_tokens: usage.cachedTokens } } : {}
    frames.push(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion, ...details } })}\n\n`)
  }
  frames.push('data: [DONE]\n\n')
  return frames.join('')
}

const CANDIDATES = JSON.stringify([{ op: 'add', text: '新增条目正文', tags: ['琐碎'], reason: '补缺口' }])

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  pushes: PushMessage[]
  close: () => Promise<void>
}

async function makeEnv(body: string): Promise<Env> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(body)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  const userData = mkdtempSync(join(tmpdir(), 'car-fr2-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-fr2-ws-'))
  writeFileSync(
    join(root, 'car.config.ts'),
    `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' }, ` +
      `modelPool: { endpoints: [{ id: 'live-ep', baseUrl: 'http://127.0.0.1:${port}', model: 'm-live', keyEnv: 'CAR_FR2_KEY' }], probe: { enabled: false } } }\n`,
    'utf8',
  )
  const prevKey = process.env.CAR_FR2_KEY
  process.env.CAR_FR2_KEY = 'sk-fr2-loopback-test' // secrets-scan:allow dummy loopback endpoint credential (fixture, not a real key)
  const svc = createHostService({ userDataDir: userData })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  await svc.dispatch('memory:write', { workspaceId: ws.id, sessionId: sess.sessionId, id: 'm-1', text: 'm-1 原始正文' })
  return {
    svc, ws, sess, pushes,
    close: async () => {
      if (prevKey === undefined) delete process.env.CAR_FR2_KEY
      else process.env.CAR_FR2_KEY = prevKey
      svc.dispose()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}

const narr = (env: Env, type: string): Array<Record<string, unknown>> =>
  env.pushes
    .filter((m) => m.topic === 'push:session-event')
    .map((m) => (m.payload as SessionEventPush).event)
    .filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === type)
    .map((e) => e.payload as Record<string, unknown>)

const evolve = (env: Env) =>
  env.svc.dispatch('memory:evolve', { workspaceId: env.ws.id, sessionId: env.sess.sessionId }) as Promise<MemoryEvolveResultDTO>
const sessionUsage = (env: Env) =>
  env.svc.dispatch('session:usage', { workspaceId: env.ws.id, sessionId: env.sess.sessionId }) as Promise<SessionUsageResult>

test('FR2-1 注入用例（核心）+ 缓存命中探针：cached_tokens=1000 → 叙事 usage 四分量 = 内核归一化值；purpose 在场；providerRaw 不落', async () => {
  const env = await makeEnv(sseBody(CANDIDATES, { prompt: 1200, completion: 80, cachedTokens: 1000 }))
  try {
    const r = await evolve(env)
    assert.deepEqual(r.usage, { input: 200, output: 80, cacheRead: 1000, cacheCreation: 0 }, 'DTO 四分量（input = prompt − cached）')
    const run = narr(env, 'memory/evolution').at(-1)!
    assert.deepEqual(run['usage'], { input: 200, output: 80, cacheRead: 1000, cacheCreation: 0 }, '叙事四分量与 DTO 同值')
    assert.equal((run['usage'] as Record<string, unknown>)['cacheRead'], 1000, '缓存命中场景 cacheRead 非 0（实跑探针）')
    assert.equal(run['purpose'], 'evolution', '用途标记在场')
    assert.equal('providerRaw' in (run['usage'] as object), false, 'providerRaw 不重复落链（对拍以主链为准）')
    assert.equal(JSON.stringify(run).includes('prompt_tokens'), false, '原始 usage 对象不进叙事')
    for (const k of ['runId', 'auto', 'model', 'pressure', 'candidates', 'dropped']) assert.ok(k in run, `旧键 ${k} 不变`)
    assert.equal(run['runId'], r.runId)
    assert.deepEqual(run['pressure'], r.pressure)
  } finally {
    await env.close()
  }
})

test('FR2-2 无缓存事实：cached_tokens 缺席 → cacheRead 0 为内核事实（非估算），四分量照带', async () => {
  const env = await makeEnv(sseBody(CANDIDATES, { prompt: 300, completion: 40 }))
  try {
    const r = await evolve(env)
    assert.deepEqual(r.usage, { input: 300, output: 40, cacheRead: 0, cacheCreation: 0 })
  } finally {
    await env.close()
  }
})

test('FR2-3 空态零漂移（核心）：无 usage 帧 → usage 省键；无演化 / 演化后主链累计与改前一致', async () => {
  const env = await makeEnv(sseBody(CANDIDATES))
  try {
    const before = await sessionUsage(env)
    assert.equal('evolution' in before, false, '无演化叙事 = 不带 evolution 键')
    const r = await evolve(env)
    assert.equal(r.usage, undefined, 'SSE 无 usage 帧 = 省键（禁估算，ME-1 既有断言同款）')
    const run = narr(env, 'memory/evolution').at(-1)!
    assert.equal('usage' in run, false, '叙事省键')
    const after = await sessionUsage(env)
    assert.equal('evolution' in after, false, '不带 usage 的演化叙事不计入分项')
    assert.equal(after.requests, before.requests, '主链请求数不被演化改动')
    assert.equal(after.turns, before.turns, 'turn 数不被演化改动')
    assert.deepEqual([after.input, after.output, after.cacheRead, after.cacheCreation], [before.input, before.output, before.cacheRead, before.cacheCreation], '主链四分量不变')
  } finally {
    await env.close()
  }
})

test('FR2-4 分账观测：带 usage 的演化叙事 → session:usage.evolution 单列求和；主链累计不变；两次 runs=2', async () => {
  const env = await makeEnv(sseBody(CANDIDATES, { prompt: 1200, completion: 80, cachedTokens: 1000 }))
  try {
    const before = await sessionUsage(env)
    const r1 = await evolve(env)
    const mid = await sessionUsage(env)
    assert.deepEqual(mid.evolution, { runs: 1, input: 200, output: 80, cacheRead: 1000, cacheCreation: 0 }, '演化分项单列')
    for (const k of ['turns', 'requests', 'turnsWithUsage', 'input', 'output', 'cacheRead', 'cacheCreation', 'coverage'] as const) {
      assert.deepEqual(mid[k], before[k], `主链 ${k} 不被演化改动`)
    }
    const r2 = await evolve(env)
    assert.notEqual(r2.runId, r1.runId)
    const end = await sessionUsage(env)
    assert.deepEqual(end.evolution, { runs: 2, input: 400, output: 160, cacheRead: 2000, cacheCreation: 0 }, '两次求和')
    assert.equal(end.input, before.input)
    assert.equal(end.requests, before.requests)
  } finally {
    await env.close()
  }
})

function ev(seq: number, kind: SessionEventDTO['kind'], turnId: string, payload: unknown): SessionEventDTO {
  return { seq, ts: 0, actor: 'runtime', kind, turnId, payload, prevHash: 'x', hash: 'h' + seq }
}

test('FR2-5 步数回归：turnStepsOf 对演化叙事不敏感（purpose 在叙事上，步数只看 usage 事件）', () => {
  const usage = (seq: number) => ev(seq, 'usage', 'T1', { input: 10, output: 2, cacheRead: 0, cacheCreation: 0 })
  const evolution = ev(1, 'system', 'T1', { type: 'memory/evolution', purpose: 'evolution', usage: { input: 200, output: 80, cacheRead: 1000, cacheCreation: 0 } })
  assert.equal(turnStepsOf([usage(0), usage(2)], 'T1'), 2)
  assert.equal(turnStepsOf([usage(0), evolution, usage(2)], 'T1'), 2, '插入演化叙事步数不变')
  // compaction 排除逻辑不动：purpose='compaction' 的 usage 事件仍不计步
  const compaction = ev(3, 'usage', 'T1', { input: 1, output: 1, purpose: 'compaction' })
  assert.equal(turnStepsOf([usage(0), evolution, usage(2), compaction], 'T1'), 2)
})

test('FR2-6 历史路径 usageOver 纯函数：旧两分量叙事计入（缓存分量 0）；垃圾 usage / 非演化叙事忽略；无则不带键', () => {
  const sys = (seq: number, payload: unknown) => ev(seq, 'system', 'narrative', payload)
  const base = [usageLike(0)]
  function usageLike(seq: number): SessionEventDTO { return ev(seq, 'usage', 'T1', { input: 10, output: 2, cacheRead: 3, cacheCreation: 4 }) }
  assert.equal('evolution' in usageOver(base), false, '无演化 = 不带键')
  const oldForm = sys(1, { type: 'memory/evolution', usage: { input: 5, output: 1 } })
  assert.deepEqual(usageOver([usageLike(0), oldForm]).evolution, { runs: 1, input: 5, output: 1, cacheRead: 0, cacheCreation: 0 }, '旧形态两分量：缓存分量 0 = 未记录')
  const junk = sys(2, { type: 'memory/evolution', usage: { input: 'x', output: 1 } })
  const other = sys(3, { type: 'memory/evolution-failed', usage: { input: 9, output: 9 } })
  const noUsage = sys(4, { type: 'memory/evolution', runId: 'EV-x' })
  const r = usageOver([usageLike(0), oldForm, junk, other, noUsage])
  assert.deepEqual(r.evolution, { runs: 1, input: 5, output: 1, cacheRead: 0, cacheCreation: 0 }, '垃圾 / 非演化 / 无 usage 的叙事忽略')
  assert.deepEqual([r.input, r.output, r.cacheRead, r.cacheCreation, r.requests], [10, 2, 3, 4, 1], '主链累计只看 usage 事件')
})

test('FR2-7 渲染层静态门：ctx-pop「其中演化」行以 usage.evolution 条件渲染；类型面加法在位', () => {
  const src = readFileSync(APP_TSX, 'utf8')
  assert.match(src, /\{usage\.evolution && \(/, '条件渲染（无演化 = 整行不渲染）')
  assert.match(src, /data-testid="usage-evolution-row"/, '可定位的演化分项行')
  assert.match(src, /usage\.evolution\.(runs|input|output|cacheRead|cacheCreation)/)
  const contract = readFileSync(new URL('../src/shared/ipc-contract.ts', import.meta.url), 'utf8')
  assert.match(contract, /evolution\?: \{ runs: number; input: number; output: number; cacheRead: number; cacheCreation: number \}/, 'SessionUsageResult.evolution 可选键')
  assert.match(contract, /usage\?: \{ input: number; output: number; cacheRead\?: number; cacheCreation\?: number \}/, 'MemoryEvolveResultDTO.usage 四分量（缓存键可选）')
})
