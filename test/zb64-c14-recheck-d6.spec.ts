/**
 * 0.36.1 · 清单 C14② / D6（zb64）
 *
 * 判据：
 *  - C14② 人审等待后复查（主链 humanGate → recheckAfterHumanWait）：策略 / 规则的检查都在
 *    `await decideByUser` 之前——确认卡挂着期间会话策略切「只读」或规则改 deny，批准返回后：
 *    不派发 + 补记（链上本次 APPROVED/user 之后追加一条 DENIED 复查叙事，reason 带尾注）+
 *    resolved 推送带 veto（outcome 仍是用户实答）+ 不写 grant；
 *    ① 切只读（'session' 实答不留 grant——策略恢复后同操作再次弹卡）；
 *    ② 文件规则改 deny（否决原因带 ruleId）；规则被删、目标落到工作区外（fallback-outside）同否决；
 *    ③ 命令规则改 deny（零 bash/start）；
 *    ④ 对照组：等待期间无变更 = 照常派发、零复查叙事、grant 照写（复查不误伤）；
 *  - C14② 子链 childRecheckAfterHumanWait：子链卡挂着时父切「只读」→ 子链 APPROVED 之后补
 *    DENIED、run_code 未执行、'session' 实答不留 grant（策略恢复后同操作再次弹卡）；读轴规则改 deny 同否决；
 *  - C14② 打开会话以宿主实际策略为准：session:open 返回 policy = 句柄现值（活句柄 / 重启后
 *    新句柄按安全中心默认值——链上旧的 session/policy 不再冒充当前执行策略）；
 *  - C14① doctor「插件签名」行纯函数三态（未装载 / 无登记 / 未签名 / 装载失败 / 全过验签）；
 *  - F1（内核 1.30.2）桌面联调：会话内放行的授权留痕 reason 只带遮蔽形态——核到桌面的生产调用点
 *    （dep 钉 1.30.1 时能力探测跳过并说明；升依赖后自动生效）；
 *  - 静态门：主链与子链复查接线（否决 → 不写 grant / 不派发 / 推送带 veto）+ 插件面板读 warning
 *    + 渲染层 veto 状态行与 open 策略取值 + D6 文案（策略菜单与安全中心设置面写明放行态
 *    bash_run 无文件系统边界，含 .car\memory 与 .car\sessions）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AuthzService, SessionLog, loadSessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { summarizePluginSignatures } from '../src/host-core/doctor.ts'
import { AUTHZ_RECHECK_TAIL } from '../src/shared/authzCardRules.ts'
import type { PluginState } from '../src/host-core/toolSources.ts'
import type { AuthzResolvedPush, SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb64-${label}-`))
}

const CAR_CONFIG = "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n"

type ModelStep = { tool: string; args: Record<string, unknown> } | { text: string; hangMs?: number }
type Decision = 'once' | 'session' | 'deny'

interface PendingCard {
  requestId: string
  resource: string
  tool: string
  sessionId: string
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
  cards: PendingCard[]
}

function emitAssistant(h: SessionHandle, s: HostModelStep): HostModelStep {
  if (typeof s.text === 'string' && s.text.length > 0) h.log.append('model', 'assistant', h.currentTurnId(), s.text)
  return s
}

/**
 * 脚本形态：每次模型调用依序回放一步（toolCall 单调用；脚本尽 = done）。
 * onPending：确认卡挂着时执行的动作（切策略 / 改规则——「人审等待窗口」的变更源），返回决议。
 */
async function makeEnv(
  script: ModelStep[],
  opts: { onPending?: (svc: HostService, card: PendingCard, nth: number) => Promise<Decision | undefined>; childScripts?: Record<string, ChildStep[]> } = {},
): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), CAR_CONFIG, 'utf8')
  const svc = createHostService({
    userDataDir: userData,
    modelFnOverride: (h: SessionHandle) => {
      let i = 0
      return async (): Promise<HostModelStep> => {
        const step = script[i++]
        if (step && 'tool' in step) {
          if (step.hangMs) await new Promise((r) => setTimeout(r, step.hangMs))
          return { stopReason: 'toolUse', toolCalls: [{ id: 'call-' + i, tool: step.tool, args: step.args }] }
        }
        return emitAssistant(h, { stopReason: 'stop', text: step && 'text' in step ? step.text : 'done' })
      }
    },
    childModelFnOverride: (o: ChildModelFnOpts): HostModelFn => {
      const steps = opts.childScripts?.[o.log.sessionId] ?? [{ text: '子结论：默认完成' }]
      let i = 0
      return async (): Promise<HostModelStep> => {
        const s = steps[i++] ?? { text: '子结论：完成' }
        if (s.before) await s.before()
        if (s.tool) return { stopReason: 'toolUse', toolCalls: [{ id: 'ck-' + i, tool: s.tool, args: s.args ?? {} }] }
        const text = s.text ?? ''
        if (text.length > 0) o.log.append('model', 'assistant', 'T1', text)
        return { stopReason: 'stop', text, secretsRedacted: 0 }
      }
    },
  })
  const pushes: PushMessage[] = []
  const cards: PendingCard[] = []
  svc.onPush((m) => {
    pushes.push(m)
    if (m.topic !== 'push:authz-pending') return
    const p = m.payload as PendingCard
    cards.push(p)
    // 延迟应答（push 同步期内 waiter 尚未注册——emit→respond 竞态；30ms 后 waiter 已在册）
    setTimeout(() => {
      void (async () => {
        const d = opts.onPending ? await opts.onPending(svc, p, cards.length) : 'once'
        if (!d) return
        await svc.dispatch('authz:respond', { requestId: p.requestId, decision: d }).catch(() => { /* 已决 = 噪声 */ })
      })()
    }, 30)
  })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, pushes, cards }
}

interface ChildStep {
  tool?: string
  args?: Record<string, unknown>
  text?: string
  /** 工具调用前执行的钩子（改父会话策略 / 改规则——子链两步之间的变更源） */
  before?: () => Promise<void> | void
}

function eventsOf(pushes: PushMessage[]): SessionEventDTO[] {
  return pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

function sysPayloads(pushes: PushMessage[], type: string): Array<Record<string, unknown>> {
  return eventsOf(pushes)
    .filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === type)
    .map((e) => e.payload as Record<string, unknown>)
}

function toolErrorsOf(pushes: PushMessage[]): string[] {
  return eventsOf(pushes)
    .filter((e) => e.kind === 'toolResult')
    .map((e) => e.payload as Record<string, unknown>)
    .filter((p) => typeof p['error'] === 'string')
    .map((p) => String(p['error']))
}

interface AuthzTrace {
  seq: number
  authorizationId: string
  decision: unknown
  decidedBy: unknown
  reason: string
}

/** 授权留痕（turnId 以 authz: 起头的 turnEnd；reason 在 meta）——按链序 */
function authzTracesOf(pushes: PushMessage[]): AuthzTrace[] {
  return eventsOf(pushes)
    .filter((e) => e.turnId.startsWith('authz:'))
    .map((e) => {
      const p = e.payload as Record<string, unknown>
      return {
        seq: e.seq,
        authorizationId: String(p['authorizationId']),
        decision: p['decision'],
        decidedBy: p['decidedBy'],
        reason: String((e.meta as Record<string, unknown> | null)?.['reason'] ?? ''),
      }
    })
}

function resolvedOf(pushes: PushMessage[]): AuthzResolvedPush[] {
  return pushes.filter((m) => m.topic === 'push:authz-resolved').map((m) => m.payload as AuthzResolvedPush)
}

async function sendTurn(env: Env, text: string): Promise<string> {
  return ((await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }).turnId
}

async function waitForTurnEnd(env: Env, turnId: string, timeoutMs = 8000): Promise<SessionEventDTO> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const e = eventsOf(env.pushes).find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (e) return e
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${turnId}）`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function waitFor<T>(fn: () => T | undefined | false, what: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

function chainEvents(file: string): Array<Record<string, unknown>> {
  const loaded = loadSessionLog(file)
  assert.equal(loaded.brokenAt, null, `链 ${file} 哈希链必须完整`)
  return loaded.log.events as unknown as Array<Record<string, unknown>>
}

/** 某 callId 的最后一条 toolResult（失败 = { __error }） */
function lastToolResult(events: Array<Record<string, unknown>>, callId: string): Record<string, unknown> {
  const rows = events
    .filter((e) => e['kind'] === 'toolResult' && ((e['payload'] as Record<string, unknown> | undefined)?.['id'] ?? '') === callId)
    .map((e) => {
      const p = e['payload'] as Record<string, unknown>
      if (p['result'] && typeof p['result'] === 'object') return p['result'] as Record<string, unknown>
      return { __error: p['error'] !== undefined ? p['error'] : JSON.stringify(p) }
    })
  return rows.at(-1) ?? {}
}

/** 子链授权留痕（turnId 以 authz: 起头的 turnEnd；reason 在 meta）——按链序 */
function childTraces(events: Array<Record<string, unknown>>): Array<{ turnId: string; p: Record<string, unknown>; reason: string }> {
  return events
    .filter((e) => e['kind'] === 'turnEnd' && String(e['turnId']).startsWith('authz:'))
    .map((e) => ({ turnId: String(e['turnId']), p: e['payload'] as Record<string, unknown>, reason: String((e['meta'] as Record<string, unknown> | null)?.['reason'] ?? '') }))
}

// ── C14② 主链：人审等待后复查 ────────────────────────────────────────────────

test('C14-1 主链（C14②）：确认卡挂着时切「只读」→ 批准返回后不派发 + 补记 + resolved 带 veto + 不写 grant', async () => {
  const env = await makeEnv(
    [
      { tool: 'fs_write', args: { path: 'a-ro.txt', content: 'x' } }, { text: '一轮收口' },
      { tool: 'fs_write', args: { path: 'a-ro.txt', content: 'x' } }, { text: '二轮收口' },
    ],
    {
      // 第一张卡挂着时把会话策略切成只读，再以 'session' 批准；之后的卡 = once
      onPending: async (svc, _card, nth) => {
        if (nth === 1) await svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'readonly' })
        return nth === 1 ? 'session' : 'once'
      },
    },
  )
  const file = join(env.root, 'a-ro.txt')
  try {
    const turnId = await sendTurn(env, '写 a-ro')
    await waitForTurnEnd(env, turnId)
    const expected = `session-policy:readonly deny write${AUTHZ_RECHECK_TAIL}`
    assert.equal(existsSync(file), false, '旧缺陷 = 批准后照样执行；现 = 只读复查不派发')
    assert.ok(toolErrorsOf(env.pushes).includes('authorization-denied'), '模型收到 authorization-denied')
    const traces = authzTracesOf(env.pushes)
    const approved = traces.find((t) => t.authorizationId.includes(':fs_write:') && t.decision === 'APPROVED')
    const rechecks = traces.filter((t) => t.authorizationId.includes(':recheck:'))
    assert.ok(approved && approved.decidedBy === 'user', '链上本次用户批准留痕照落（不改写）')
    assert.equal(rechecks.length, 1, '恰一条复查叙事')
    assert.equal(rechecks[0]!.authorizationId, `${env.sess.sessionId}:recheck:fs_write:${approved.authorizationId.split(':').at(-1)}`, '复查留痕 id 按工具与调用 id 锚定')
    assert.equal(rechecks[0]!.decision, 'DENIED')
    assert.equal(rechecks[0]!.decidedBy, 'policy')
    assert.equal(rechecks[0]!.reason, expected, '否决原因 = 只读策略 + 复查尾注')
    assert.ok(rechecks[0]!.seq > approved.seq, '补记在批准之后（append-only）')
    // resolved 推送：outcome 仍是用户实答，veto 标明未执行
    const resolved = resolvedOf(env.pushes).find((r) => r.requestId === env.cards[0]!.requestId)
    assert.ok(resolved)
    assert.equal(resolved!.outcome, 'approved')
    assert.equal(resolved!.decidedBy, 'user')
    assert.equal(resolved!.veto, expected)
    // 不写 grant：策略恢复「默认安全」后同一操作再次弹卡（若 grant 已写则免卡直放）
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'default' })
    const cardsBefore = env.cards.length
    const turn2 = await sendTurn(env, '恢复后再写 a-ro')
    await waitForTurnEnd(env, turn2)
    assert.equal(env.cards.length, cardsBefore + 1, '复查否决没有留下 grant——同操作再次人审')
    assert.equal(existsSync(file), true, '对照组：无变更的批准照常执行')
    assert.equal(authzTracesOf(env.pushes).filter((t) => t.authorizationId.includes(':recheck:')).length, 1, '第二轮无复查叙事')
  } finally {
    env.svc.dispose()
  }
})

test('C14-2 主链（C14②）：确认卡挂着时文件规则改 deny → 批准返回后不派发（否决原因带 ruleId）', async () => {
  const env = await makeEnv([{ tool: 'fs_write', args: { path: 'locked/a.txt', content: 'x' } }, { text: '收口' }], {
    onPending: async (svc) => {
      await svc.dispatch('fileSecurity:set', {
        rules: [{ id: 'u-deny-locked', path: join(env.root, 'locked') + '\\', read: 'deny', write: 'deny', delete: 'deny' }],
      })
      return 'once'
    },
  })
  const dir = join(env.root, 'locked')
  mkdirSync(dir)
  try {
    const turnId = await sendTurn(env, '写 locked/a')
    await waitForTurnEnd(env, turnId)
    assert.equal(existsSync(join(dir, 'a.txt')), false, '规则改 deny 后批准 ≠ 执行（目录在场——能写而未写）')
    const rechecks = authzTracesOf(env.pushes).filter((t) => t.authorizationId.includes(':recheck:'))
    assert.equal(rechecks.length, 1)
    assert.equal(rechecks[0]!.decision, 'DENIED')
    assert.equal(rechecks[0]!.reason, `file-rule:u-deny-locked deny write${AUTHZ_RECHECK_TAIL}`)
    const resolved = resolvedOf(env.pushes).find((r) => r.requestId === env.cards[0]!.requestId)
    assert.ok(resolved && resolved.veto === rechecks[0]!.reason)
    assert.ok(toolErrorsOf(env.pushes).includes('authorization-denied'))
  } finally {
    env.svc.dispose()
  }
})

test('C14-2b 主链（C14②）：确认卡挂着时规则被删、目标落到工作区外 → 批准返回后不派发（fallback-outside）', async () => {
  const outside = tmpDir('out')
  writeFileSync(join(outside, 'note.txt'), 'outside note\n', 'utf8')
  const env = await makeEnv([{ tool: 'fs_read', args: { path: join(outside, 'note.txt') } }, { text: '收口' }], {
    onPending: async (svc) => {
      await svc.dispatch('fileSecurity:set', { rules: [] }) // 问询规则被删 → 目标回到「工作区外未命中」
      return 'once'
    },
  })
  try {
    // 工作区外目录先挂一条 ask 规则——读取走得到人审门
    await env.svc.dispatch('fileSecurity:set', { rules: [{ id: 'u-ask-out', path: outside + '\\', read: 'ask', write: 'ask', delete: 'ask' }] })
    const t = await sendTurn(env, '读工作区外 note')
    await waitForTurnEnd(env, t)
    assert.equal(env.cards.length, 1, 'ask 规则 → 人审门弹卡')
    assert.ok(toolErrorsOf(env.pushes).includes('authorization-denied'), '批准 ≠ 执行')
    const rechecks = authzTracesOf(env.pushes).filter((x) => x.authorizationId.includes(':recheck:'))
    assert.equal(rechecks.length, 1)
    assert.equal(rechecks[0]!.decision, 'DENIED')
    assert.equal(rechecks[0]!.reason, `file-fallback:outside-workspace deny read${AUTHZ_RECHECK_TAIL}`)
  } finally {
    env.svc.dispose()
  }
})

test('C14-3 主链（C14②）：确认卡挂着时命令规则改 deny → 批准返回后零 bash/start', async () => {
  const env = await makeEnv([{ tool: 'bash_run', args: { command: 'echo hello-c14' } }, { text: '收口' }], {
    onPending: async (svc) => {
      const cur = (await svc.dispatch('commandSecurity:get')) as { rules: Array<Record<string, unknown>> }
      await svc.dispatch('commandSecurity:set', {
        rules: [...cur.rules, { id: 'u-deny-c14', pattern: 'echo hello-c14', kind: 'prefix', tier: 'deny' }] as never,
      })
      return 'once'
    },
  })
  try {
    const turnId = await sendTurn(env, 'echo hello-c14')
    await waitForTurnEnd(env, turnId)
    assert.equal(sysPayloads(env.pushes, 'bash/start').length, 0, '规则改 deny 后批准 ≠ 执行（零启动）')
    assert.ok(toolErrorsOf(env.pushes).includes('authorization-denied'))
    const rechecks = authzTracesOf(env.pushes).filter((t) => t.authorizationId.includes(':recheck:'))
    assert.equal(rechecks.length, 1)
    assert.equal(rechecks[0]!.reason, `command-rule:u-deny-c14 deny（echo hello-c14）${AUTHZ_RECHECK_TAIL}`)
  } finally {
    env.svc.dispose()
  }
})

test('C14-4 对照组（C14②）：等待期间策略与规则无变更 → 照常派发、零复查叙事、grant 照写', async () => {
  const env = await makeEnv(
    [
      { tool: 'fs_write', args: { path: 'locked/a.txt', content: 'x' } }, { text: '一轮收口' },
      { tool: 'fs_write', args: { path: 'locked/b.txt', content: 'y' } }, { text: '二轮收口' },
    ],
    { onPending: async () => 'session' },
  )
  const dir = join(env.root, 'locked')
  mkdirSync(dir)
  try {
    const t1 = await sendTurn(env, '写 a')
    await waitForTurnEnd(env, t1)
    assert.equal(existsSync(join(dir, 'a.txt')), true, '批准后执行')
    assert.equal(authzTracesOf(env.pushes).filter((t) => t.authorizationId.includes(':recheck:')).length, 0, '无变更 = 零复查叙事')
    const resolved = resolvedOf(env.pushes)
    assert.equal(resolved.length, 1)
    assert.equal(resolved[0]!.outcome, 'approved')
    assert.equal(resolved[0]!.veto, undefined, '无否决不带 veto 字段')
    const t2 = await sendTurn(env, '写 b')
    await waitForTurnEnd(env, t2)
    assert.equal(env.cards.length, 1, "'session' 实答复查通过 → grant 照写（第二轮免卡）")
    assert.equal(existsSync(join(dir, 'b.txt')), true)
    assert.ok(authzTracesOf(env.pushes).some((t) => t.authorizationId.includes(':policy:fs_write:') && t.decidedBy === 'policy'), '第二轮走 grant 面（policy 直判落链）')
  } finally {
    env.svc.dispose()
  }
})

// ── C14② 子链：人审等待后复查 ────────────────────────────────────────────────

test('C14-5 子链（C14②）：挂卡期间父切「只读」→ 补 DENIED、不写 grant；规则改 deny → 读轴同样否决', async () => {
  const outside = tmpDir('out')
  writeFileSync(join(outside, 'note.txt'), 'outside note\n', 'utf8')
  let ctx: Env | null = null
  const env = await makeEnv(
    [
      { tool: 'subagent_spawn', args: { task: 'ptc 计算 + 中途切只读', type: 'ptc', id: 'SA-c14-1' } },
      { tool: 'subagent_join', args: { id: 'SA-c14-1' } },
    ],
    {
      // spawn 自身也走人审门（首张卡）——照常放行；ck-1 的 run_code 卡挂着时把父会话切成只读并以
      // 'session' 批准；ck-3 的 fs_read 卡挂着时把读轴规则改成 deny
      onPending: async (svc, card) => {
        if (card.requestId.includes(':run_code:ck-1')) {
          await svc.dispatch('session:set-policy', { workspaceId: ctx!.ws.id, sessionId: ctx!.sess.sessionId, policy: 'readonly' })
          return 'session'
        }
        if (card.tool === 'fs_read') {
          await svc.dispatch('fileSecurity:set', {
            rules: [{ id: 'u-deny-out', path: outside + '\\', read: 'deny', write: 'deny', delete: 'deny' }],
          })
        }
        return 'once'
      },
      childScripts: {
        'SA-c14-1': [
          { tool: 'run_code', args: { code: 'console.log(1)', description: '挂卡期间父切只读' } }, // ck-1：复查否决（'session' 实答不留 grant）
          {
            before: async () => {
              void ctx!.svc.dispatch('session:set-policy', { workspaceId: ctx!.ws.id, sessionId: ctx!.sess.sessionId, policy: 'default' })
              // 读轴规则先放宽到 ask（工作区外目录）——ck-3 才走得到人审门
              await ctx!.svc.dispatch('fileSecurity:set', {
                rules: [{ id: 'u-ask-out', path: outside + '\\', read: 'ask', write: 'ask', delete: 'ask' }],
              })
            },
            tool: 'run_code',
            args: { code: 'console.log(2)', description: '策略恢复后同操作' }, // ck-2：grant 未写 → 再次弹卡 → 执行
          },
          { tool: 'fs_read', args: { path: join(outside, 'note.txt') } }, // ck-3：卡挂着时规则改 deny → 否决
          { text: '子结论：完成' },
        ],
      },
    },
  )
  ctx = env
  try {
    const t = await sendTurn(env, '派 ptc 子代理')
    await waitForTurnEnd(env, t)
    const child = chainEvents(join(env.root, '.car', 'sessions', 'SA-c14-1.jsonl'))
    const traces = childTraces(child)
    assert.deepEqual(
      traces.map((a) => [a.turnId, a.p['decision'], a.p['decidedBy']]),
      [
        ['authz:SA-c14-1:T1:run_code:ck-1', 'APPROVED', 'user'],
        ['authz:SA-c14-1:recheck:run_code:ck-1', 'DENIED', 'policy'],
        ['authz:SA-c14-1:T1:run_code:ck-2', 'APPROVED', 'user'],
        ['authz:SA-c14-1:T1:fs_read:ck-3', 'APPROVED', 'user'],
        ['authz:SA-c14-1:recheck:fs_read:ck-3', 'DENIED', 'policy'],
      ],
      '子链：用户批准留痕照落 → 复查否决补记；ck-2 再次走人审门（ck-1 的 session 实答没留下 grant）',
    )
    assert.equal(traces[1]!.reason, `session-policy:readonly deny run_code${AUTHZ_RECHECK_TAIL}`)
    assert.equal(traces[4]!.reason, `file-rule:u-deny-out deny read${AUTHZ_RECHECK_TAIL}`)
    assert.match(JSON.stringify(lastToolResult(child, 'ck-1')), /authorization-denied/, 'ck-1 run_code 未执行')
    assert.equal(lastToolResult(child, 'ck-2')['ok'], true, 'ck-2 策略恢复、无变更 → 照常执行')
    assert.match(JSON.stringify(lastToolResult(child, 'ck-3')), /authorization-denied/, 'ck-3 fs_read 未执行')
    const resolved = resolvedOf(env.pushes)
    assert.equal(resolved.find((r) => r.requestId === 'SA-c14-1:T1:run_code:ck-1')?.veto, traces[1]!.reason, '父面 resolved 推送带 veto')
    assert.equal(resolved.find((r) => r.requestId === 'SA-c14-1:T1:run_code:ck-2')?.veto, undefined, '复查通过不带 veto')
  } finally {
    env.svc.dispose()
  }
})

// ── C14② 打开会话：以宿主实际策略为准 ────────────────────────────────────────

test('C14-6 打开会话（C14②）：session:open 返回宿主实际执行的策略：活句柄 = 现值；重启后 = 安全中心默认值（链上旧 session/policy 不冒充）', async () => {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), CAR_CONFIG, 'utf8')
  const model = () => async (): Promise<HostModelStep> => ({ stopReason: 'stop', text: 'x', secretsRedacted: 0 as const })
  const svc = createHostService({ userDataDir: userData, modelFnOverride: model })
  let ws: WorkspaceInfo
  let sessionId: string
  try {
    ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    sessionId = ((await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }).sessionId
    await svc.dispatch('session:set-policy', { workspaceId: ws.id, sessionId, policy: 'readonly' })
    const alive = (await svc.dispatch('session:open', { workspaceId: ws.id, sessionId })) as { policy?: string }
    assert.equal(alive.policy, 'readonly', '活句柄：open 返回句柄现值')
  } finally {
    svc.dispose()
  }
  // 重启：同 userData / 同工作区新宿主——句柄按安全中心默认值（default）重建
  const svc2 = createHostService({ userDataDir: userData, modelFnOverride: model })
  try {
    const ws2 = (await svc2.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const reopened = (await svc2.dispatch('session:open', { workspaceId: ws2.id, sessionId })) as { policy?: string; events: SessionEventDTO[] }
    assert.equal(reopened.policy, 'default', '重启后 open 返回宿主实际策略（安全中心默认值）')
    const lastPolicy = [...reopened.events].reverse().find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'session/policy')
    assert.equal((lastPolicy!.payload as Record<string, unknown>)['policy'], 'readonly', '链上最后一条 session/policy 仍是 readonly（旧逻辑会把它当当前策略显示）')
    // 只读回放（断链）无句柄：policy 缺省
    const broken = join(root, '.car', 'sessions', 'S-broken-c14.jsonl')
    writeFileSync(broken, '{"kind":"user","seq":1,"turnId":"T1","payload":{"text":"x"},"ts":1,"prevHash":"0","hash":"deadbeef"}\n', 'utf8')
    const ro = (await svc2.dispatch('session:open', { workspaceId: ws2.id, sessionId: 'S-broken-c14' })) as { policy?: string }
    assert.equal(ro.policy, undefined, '只读回放无句柄 = policy 缺省（渲染层回退链上值）')
  } finally {
    svc2.dispose()
  }
})

// ── F1（内核 1.30.2）桌面联调：授权留痕 reason 脱敏核到桌面的生产调用点 ──────────

/** 假 key：拼接形态（secrets-scan 的 `sk-[A-Za-z0-9]{20,}` 行级不触发）；redactSecrets 按 sk- 形态命中 */
const FAKE_KEY = 'sk-' + 'Probe7Kq2x9Lm4Vb8Tq3Zn6Wd5Rc1Hy0Ee9FAKE'

test('F1-1 授权留痕脱敏（内核 F1 桌面联调）：会话内放行的 bash_run，链上 reason 只带遮蔽形态', async (t) => {
  // 能力探测：内核 AuthzService 落链前是否脱敏 reason（@lqc123qwe/car-runtime ≥ 1.30.2）——dep 仍钉
  // 1.30.1 时跳过并说明；升依赖后自动生效（本文件 skip 读数 +1 即此条）
  const probe = new SessionLog('S-f1-probe')
  new AuthzService({ log: probe, timeoutMs: 1_000 }).decideByRule(
    { authorizationId: 'f1-probe', actor: 'user', capability: 'fs-write', resource: 'r' },
    { decision: 'APPROVED', reason: `probe ${FAKE_KEY}` },
  )
  const probed = probe.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'authz:f1-probe')
  if (!probed || String((probed.meta as Record<string, unknown> | null)?.['reason']).includes(FAKE_KEY)) {
    t.skip('内核未脱敏授权留痕 reason——需 @lqc123qwe/car-runtime ≥ 1.30.2（清单 F1；dep 仍钉 1.30.1）')
    return
  }
  const env = await makeEnv([{ tool: 'bash_run', args: { command: `echo ${FAKE_KEY}` } }, { text: '收口' }])
  try {
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'session' })
    const turnId = await sendTurn(env, '会话内放行下的 bash')
    await waitForTurnEnd(env, turnId)
    await waitFor(() => sysPayloads(env.pushes, 'bash/exit').length >= 1, 'bash 任务退出')
    const trace = authzTracesOf(env.pushes).find((x) => x.authorizationId.includes(':policy-session:bash_run:'))
    assert.ok(trace, '会话内放行 = policy 直判落链（reason 带资源描述）')
    assert.ok(!trace!.reason.includes(FAKE_KEY), '留痕 reason 不带原文密钥（修前 = 带命令原文）')
    assert.match(trace!.reason, /sk-P\*{4}FAKE/, '遮蔽形态：保留首尾 4')
  } finally {
    env.svc.dispose()
  }
})

// ── C14① doctor「插件签名」行（纯函数） ────────────────────────────────────────

test('C14-7 doctor 插件签名行：未装载 / 无登记 / 未签名 / 装载失败 / 全过验签 五态', () => {
  assert.deepEqual(summarizePluginSignatures(null), { label: '插件签名', ok: true, detail: '尚未装载（创建会话时发生）' })
  assert.deepEqual(summarizePluginSignatures([]), { label: '插件签名', ok: true, detail: '无登记插件' })
  const signed: PluginState = { id: 'p-signed', name: 'signed-one', version: '1.0.0', status: 'loaded', tools: ['t'] }
  const unsigned: PluginState = { id: 'p-unsigned', name: 'unsigned-one', version: '1.0.0', status: 'loaded', tools: [], warning: 'CAR-W-SIG: unsigned plugin（…）[fp:0123456789ab]' }
  const failed: PluginState = { id: 'p-failed', name: null, version: null, status: 'failed', tools: [], error: 'CAR-E-DESKTOP: 插件文件指纹变化（C:\\secret\\plugin.js）' }
  const green = summarizePluginSignatures([signed])
  assert.equal(green.ok, true)
  assert.match(green.detail, /1 登记插件 · 1 已装载 · 0 未签名（warn 放行）/)
  assert.match(green.detail, /均过验签/)
  const red = summarizePluginSignatures([signed, unsigned, failed])
  assert.equal(red.ok, false, '未签名装载 / 装载失败 = 红行')
  assert.match(red.detail, /3 登记插件 · 2 已装载 · 1 未签名（warn 放行）/)
  assert.match(red.detail, /1 装载失败/)
  assert.match(red.detail, /unsigned-one/, '点名未签名插件（manifest 名）')
  assert.ok(!red.detail.includes('[fp:') && !red.detail.includes('C:\\secret'), '值不打印：指纹与路径不出 doctor 面')
  const failedOnly = summarizePluginSignatures([signed, failed])
  assert.equal(failedOnly.ok, false, '仅装载失败同样红行')
  assert.ok(!failedOnly.detail.includes('未签名装载只有指纹钉兜底'), '无非签名装载时不带未签名注记')
})

// ── 静态门（复查接线 / 渲染层取值 / D6 文案） ─────────────────────────────────

test('C14-8 / D6 静态门：主链与子链复查接线、面板读 warning、渲染层 veto 与 open 策略取值、D6 两面文案', () => {
  assert.equal(AUTHZ_RECHECK_TAIL, '（人审等待期间策略或规则变更——批准后复查不派发）', '复查尾注字面（用例期望值取自常量——常量本身在此钉死）')
  const read = (rel: string) => readFileSync(join(import.meta.dirname, '..', 'src', ...rel.split('/')), 'utf8')
  const handle = read('host-core/session-handle.ts')
  assert.match(handle, /const veto = decision\.decision === 'APPROVED' \? this\.recheckAfterHumanWait\(call\) : null/, '主链：批准返回后复查一次')
  assert.match(handle, /if \(!veto && decision\.decision === 'APPROVED' && answered\.v\?\.response === 'session'\) \{/, '主链：否决不写 grant')
  assert.match(handle, /return decision\.decision === 'APPROVED' && !veto/, '主链：否决不派发')
  assert.match(handle, /\.\.\.\(veto \? \{ veto \} : \{\}\),/, '主链：resolved 推送带 veto')
  assert.match(handle, /authorizationId: `\$\{this\.sessionId\}:recheck:\$\{call\.tool\}:\$\{call\.id\}`/, '主链：复查留痕 id 锚定工具与调用')
  const sub = read('host-core/subagent.ts')
  assert.match(sub, /const veto = decision\.decision === 'APPROVED' \? this\.childRecheckAfterHumanWait\(call, action, hasPath\) : null/, '子链：批准返回后复查一次')
  assert.match(sub, /if \(!veto && decision\.decision === 'APPROVED' && answered\.v\?\.response === 'session'\) child\.grants\.add\(call\.tool\)/, '子链：否决不写 grant')
  assert.match(sub, /return decision\.decision === 'APPROVED' && !veto/, '子链：否决不派发')
  const app = read('renderer/App.tsx')
  assert.match(app, /if \(p\.veto\) setStatus\(`已批准但未执行——\$\{p\.veto\}`\)/, '渲染层：复查否决状态行')
  assert.match(app, /if \(r\.policy\) \{\s*setPolicy\(r\.policy\)/, '渲染层：打开会话以宿主实际策略为准')
  // CW-2（Q-CW5 合并只留一处）：策略菜单移入执行上下文条——D6 局限文案随之迁至 WorkbenchContextBar
  const ctxBar = read('renderer/WorkbenchContextBar.tsx')
  assert.match(ctxBar, /bash_run 无文件系统边界/, 'D6：策略菜单「会话内放行」写明局限（CW-2 合并进执行上下文条）')
  const sec = read('renderer/views/SecurityView.tsx')
  assert.match(sec, /已知局限（D6）/, 'D6：安全中心设置面写明局限')
  assert.match(sec, /\.car\\memory/)
  assert.match(sec, /\.car\\sessions/)
  const plugins = read('renderer/views/PluginsView.tsx')
  assert.match(plugins, /\{s\.warning && \(/, 'C14①：插件面板读 warning')
  assert.match(plugins, /未签名装载/)
  assert.match(plugins, /s\.warning \? 'warn' : 'ok'/, 'C14①：未签名装载用告警横幅底色（不再显示为纯绿）')
  const svcSrc = read('host-core/service.ts')
  assert.match(svcSrc, /handle\.noteUnsignedPlugins\(pluginStates\)/, 'C14①：两条建句柄路径登记未签名插件（留痕随首次派发的 turn/dispatch）')
  assert.match(svcSrc, /summarizePluginSignatures\(lastPluginLoad\)/, 'C14①：doctor 装配插件签名行')
})
