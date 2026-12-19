/**
 * K5-C 桌面接线测试（内核 1.18.0 D-51 消费面 · V4 = 窗口 × 0.78；2026-12-19 用户裁决改为 窗口 × 0.80
 * ——「上下文超过 80%」触发，见 k5-7 边界用例）
 *
 * 判据：
 *  - token 维度缺省装配：compaction 开启 + 无显式 thresholdTokens + 会话窗口（model/set）
 *    或端点窗口在册 → 自动挂载点按 窗口×0.80 触发（事件阈值永不命中的场景下独走）
 *  - 无窗口不装配：sessionWindow/contextWindow 皆无 → token 维度不武装（禁估算，D-C5 同口径）
 *  - 显式 thresholdTokens 压过缺省：car.config 单一事实源
 * 前提纪律：全注入临时目录；E2E 经宿主公共 API（turn:send / session:set-model）驱动；
 * usage 事实由 modelFn 注入（chatStep 生产面同形态——payload 七键）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { kernelPruneToolResults } from '../src/host-core/turnCompact.ts'
import type { SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

/**
 * 内核 ≥ 1.29（回合内压缩加法在位，pruneToolResults 可探）：回合开始前的压缩按保护规则跳过之后，新回合
 * 首步的步前检查接手折叠更早的回合（设计 §13.4 / §13.11）——触发线同为装配出的同一份 thresholdTokens。
 * 钉旧内核（1.28.0）时步前检查不生效，只有回合开始前的压缩一个检查点。
 */
const IN_TURN = kernelPruneToolResults() !== null
const modeOf = (x: SessionEventDTO): unknown => (x.payload as Record<string, unknown> | null)?.['mode']

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-k5-${label}-`))
}

/** 模型回调：先落 usage 事实（chatStep 生产形态）再回 assistant——token 维度的事实源 */
function emitAssistantWithUsage(h: SessionHandle, s: HostModelStep, input: number): HostModelStep {
  h.log.append('runtime', 'usage', h.currentTurnId(), {
    model: 'test-model', adapterId: 'openai-compat',
    input, output: 12, cacheRead: 0, cacheCreation: 0, providerRaw: {},
  })
  if (typeof s.text === 'string' && s.text.length > 0) {
    h.log.append('model', 'assistant', h.currentTurnId(), s.text)
  }
  return s
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
}

async function makeEnv(
  opts: { carConfigFull?: string; usageInput?: number } = {},
): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  const usageInput = opts.usageInput ?? 90_000
  writeFileSync(
    join(root, 'car.config.ts'),
    (opts.carConfigFull ??
      `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { enabled: true, thresholdEvents: 9999, protectLastTurns: 1 } } }`) + '\n',
    'utf8',
  )
  const svc = createHostService({
    userDataDir: userData,
    modelFnOverride: (h: SessionHandle) => async () => emitAssistantWithUsage(h, { stopReason: 'stop', text: 'ok' }, usageInput),
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes }
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

async function sendTurn(env: Env, text: string): Promise<string> {
  const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }
  const deadline = Date.now() + 8000
  for (;;) {
    if (eventsOf(env).some((x) => x.kind === 'turnEnd' && x.turnId === t.turnId)) return t.turnId
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${t.turnId}）`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('k5-1 token 维度缺省装配：会话窗口 100k → 80k 阈值，事件阈值 9999 永不命中下独走触发', async () => {
  const env = await makeEnv() // usage input 90000 ≥ 80000
  try {
    await sendTurn(env, 'a')
    assert.ok(!eventsOf(env).some((x) => x.kind === 'compact'), '首轮前无 usage 不触发')
    await env.svc.dispatch('session:set-model', {
      workspaceId: env.ws.id, sessionId: env.sess.sessionId, model: 'test-model', contextWindow: 100_000,
    })
    const idB = await sendTurn(env, 'b')
    const compactsOf = () => eventsOf(env).filter((x) => x.kind === 'compact')
    const legacyOf = () => compactsOf().filter((x) => modeOf(x) !== 'in-turn')
    assert.equal(legacyOf().length, 0, '第二个 sendTurn 仅 T1 一个 turn（protectLastTurns=1 全保护）——回合开始前的压缩 NORANGE 跳过（best-effort 语义）')
    if (IN_TURN) {
      // 1.29：回合开始前的压缩跳过后，T2 首步的步前检查按 窗口×0.80 同一条线折叠 T1
      const userB = eventsOf(env).filter((x) => x.kind === 'user' && x.payload === 'b').at(-1)!
      const first = compactsOf()[0]!
      assert.deepEqual(compactsOf().length, 1)
      assert.deepEqual([modeOf(first), (first.payload as Record<string, unknown>)['turnId'], (first.payload as Record<string, unknown>)['compactedSteps']], ['in-turn', idB, 0], 'T2 首步折叠 T1（T2 尚无响应 = 整回合保护，只折叠更早回合）')
      assert.ok(first.seq > userB.seq, '步前检查在回合之内（user 事件已落链）——与回合开始前挂载点的位置不同')
    } else {
      assert.equal(compactsOf().length, 0)
    }
    await sendTurn(env, 'c')
    const evs = eventsOf(env)
    const compactEv = evs.find((x) => x.kind === 'compact')
    assert.ok(compactEv, '第三个 sendTurn：token 命中（90000 ≥ 100000×0.80）触发自动压缩')
    const userC = evs.filter((x) => x.kind === 'user' && x.payload === 'c').at(-1)!
    if (IN_TURN) {
      // 上次折叠边界 = T2 起点 → 回合开始前的压缩仍跳过；T3 首步再折叠 T2
      assert.equal(evs.filter((x) => x.kind === 'compact').length, 2)
      const second = evs.filter((x) => x.kind === 'compact')[1]!
      assert.equal((second.payload as Record<string, unknown>)['compactedUpTo'], userC.seq, 'T3 整回合保护：折叠边界 = T3 的 user 事件')
    } else {
      assert.ok(compactEv!.seq < userC.seq, '先压缩后 append user（S5 挂载点语义不变）')
    }
  } finally {
    env.svc.dispose()
  }
})

test('k5-2 无窗口不装配：sessionWindow/contextWindow 皆无 → usage 再大也不触发（禁估算）', async () => {
  const env = await makeEnv()
  try {
    await sendTurn(env, 'a')
    await sendTurn(env, 'b')
    await sendTurn(env, 'c')
    await sendTurn(env, 'd')
    assert.ok(!eventsOf(env).some((x) => x.kind === 'compact'), '无窗口真值 = token 维度不武装')
  } finally {
    env.svc.dispose()
  }
})

test('k5-3 显式 thresholdTokens 压过缺省：95000 > usage 90000 不触发；50000 无窗口也触发', async () => {
  const explicitHigh = await makeEnv({
    carConfigFull: `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { enabled: true, thresholdEvents: 9999, thresholdTokens: 95000, protectLastTurns: 1 } } }`,
  })
  try {
    for (const t of ['a', 'b', 'c', 'd']) await sendTurn(explicitHigh, t)
    assert.ok(!eventsOf(explicitHigh).some((x) => x.kind === 'compact'), '显式 95000 > 90000 → 不触发（显式值非缺省乘积）')
  } finally {
    explicitHigh.svc.dispose()
  }
  const explicitLow = await makeEnv({
    carConfigFull: `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { enabled: true, thresholdEvents: 9999, thresholdTokens: 50000, protectLastTurns: 1 } } }`,
  })
  try {
    await sendTurn(explicitLow, 'a')
    await sendTurn(explicitLow, 'b')
    await sendTurn(explicitLow, 'c')
    assert.ok(eventsOf(explicitLow).some((x) => x.kind === 'compact'), '显式 50000 ≤ 90000 → 第三个 sendTurn 触发（无需窗口真值）')
  } finally {
    explicitLow.svc.dispose()
  }
})

// ==================== K5-D（V1）：桌面压缩缺省开三态 ====================

test('k5-4 缺省开：car.config 无 compaction 键 → { enabled: true } 装配（窗口×0.80 自动武装）', async () => {
  const env = await makeEnv({
    carConfigFull: `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }`,
  })
  try {
    await sendTurn(env, 'a')
    await env.svc.dispatch('session:set-model', {
      workspaceId: env.ws.id, sessionId: env.sess.sessionId, model: 'test-model', contextWindow: 100_000,
    })
    // 缺省 protectLastTurns = 4：钉旧内核时第 6 个 sendTurn 前 5 turn 已完、保护 4 → T1 可折叠；
    // 内核 ≥ 1.29 时更早——第 2 个 sendTurn 的首步步前检查即折叠 T1（下方断言两种形态都成立）
    for (const t of ['b', 'c', 'd', 'e']) await sendTurn(env, t)
    await sendTurn(env, 'f')
    const evs = eventsOf(env)
    const compactEv = evs.find((x) => x.kind === 'compact')
    assert.ok(compactEv, '无 compaction 键 = 缺省开——token 命中触发（V1-a；缺省 protectLastTurns=4）')
    const userF = evs.filter((x) => x.kind === 'user' && x.payload === 'f').at(-1)!
    assert.ok(compactEv!.seq < userF.seq, '先压缩后 append user')
  } finally {
    env.svc.dispose()
  }
})

test('k5-5 退关通道：compaction { enabled: false } 显式压过缺省开 → 永不触发', async () => {
  const env = await makeEnv({
    carConfigFull: `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { enabled: false } } }`,
  })
  try {
    await sendTurn(env, 'a')
    await env.svc.dispatch('session:set-model', {
      workspaceId: env.ws.id, sessionId: env.sess.sessionId, model: 'test-model', contextWindow: 100_000,
    })
    for (const t of ['b', 'c', 'd']) await sendTurn(env, t)
    assert.ok(!eventsOf(env).some((x) => x.kind === 'compact'), '显式 enabled: false = 全局关（car.config 单一事实源）')
  } finally {
    env.svc.dispose()
  }
})

test('k5-6 键在场 enabled 缺席 = 内核语义原样（关）——显式配置优先于桌面缺省开', async () => {
  const env = await makeEnv({
    carConfigFull: `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { thresholdEvents: 9999, protectLastTurns: 1 } } }`,
  })
  try {
    await sendTurn(env, 'a')
    await env.svc.dispatch('session:set-model', {
      workspaceId: env.ws.id, sessionId: env.sess.sessionId, model: 'test-model', contextWindow: 100_000,
    })
    for (const t of ['b', 'c', 'd']) await sendTurn(env, t)
    assert.ok(!eventsOf(env).some((x) => x.kind === 'compact'), 'compaction 键在场（enabled 缺席）= 内核 1.13 兼容线关——不被缺省开翻转')
  } finally {
    env.svc.dispose()
  }
})

// ==================== 2026-12-19 用户裁决：上下文超过窗口 80% 触发 ====================

test('k5-7 触发线 = 窗口 × 80%：79k 不触发（旧线 78k 会触发）/ 80k 触发', async () => {
  const below = await makeEnv({ usageInput: 79_000 })
  try {
    await sendTurn(below, 'a')
    await below.svc.dispatch('session:set-model', {
      workspaceId: below.ws.id, sessionId: below.sess.sessionId, model: 'test-model', contextWindow: 100_000,
    })
    for (const t of ['b', 'c', 'd']) await sendTurn(below, t)
    assert.ok(!eventsOf(below).some((x) => x.kind === 'compact'), '79000 < floor(100000×0.80)=80000 → 不触发')
  } finally {
    below.svc.dispose()
  }
  const atLine = await makeEnv({ usageInput: 80_000 })
  try {
    await sendTurn(atLine, 'a')
    await atLine.svc.dispatch('session:set-model', {
      workspaceId: atLine.ws.id, sessionId: atLine.sess.sessionId, model: 'test-model', contextWindow: 100_000,
    })
    await sendTurn(atLine, 'b')
    await sendTurn(atLine, 'c')
    assert.ok(eventsOf(atLine).some((x) => x.kind === 'compact'), '80000 ≥ 80000 → 触发（钉旧内核：第三个 sendTurn 起点；内核 ≥ 1.29：第二个 sendTurn 的首步步前检查即触发）')
  } finally {
    atLine.svc.dispose()
  }
})
