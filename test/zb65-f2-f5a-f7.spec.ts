/**
 * 0.37.0 · 清单 F2 / F5a / F7（zb65）
 *
 * 判据：
 *  - F2(d) 确认卡「因何问我」：主链与子链的 authz-pending 推送带 `reason` = 落到人审门前命中的 ask 规则——
 *    文件规则给规则 id、命令规则只列 id（注记由 commandRules 逐条承载）、其余给固定成因；**不带资源原文**
 *    （路径 / 命令 / URL / 参数不进 reason）；
 *  - F2(a) 决策行：DENIED / EXPIRED 附原因（内核固定句中文化、超时句带时限、附注随原因带出、长原因截断）；
 *    APPROVED 等 = 既有文案逐字节不变；
 *  - F2(b) 工具卡：授权中间结果取紧邻其前的授权留痕（批准放行不出原因；复查否决取后落的那条；无决策不猜）；
 *  - F2(c) 审计页授权行 = 决策 · 判定人 · 附注 · 原因；数据源 = `audit:report` 事件自带的 `meta`；
 *  - F5a 审计页注入行 = 注入类型 + 关键 meta（指纹取前 12、路径只出文件名、字符串数组前 5 项、非注入 = null）；
 *  - F7 工具面留痕——**装配期静默，运行期留痕**：`session/policy` 载荷带 `hidden`（只读裁掉的工具名；
 *    非只读 = 空数组）；建会话只落 session-start、打开零追加（子代理 / bash / 浏览器 / 知识工具 / 插件
 *    MCP 面的装配不落叙事——「空会话链长恒 1」「干净打开零追加」两条既有契约不动），初始面记在本句柄
 *    **首次派发的 turn/dispatch 载荷**（face / hidden，建会话与每次打开各一次，不多出事件）；此后活句柄上
 *    的实际摘挂（知识工具开关）各落一条对象形态 `toolface/change` 叙事（face / hidden 全量快照）；
 *    开关关且面上本无该工具 = 零变化不落；只读策略下挂载的工具进注册表不进面、在 hidden 里可见；
 *  - 静态门：渲染层接线（决策行 / 工具卡 / 确认卡 / 审计页）与宿主接线（policy 载荷、装配收尾、摘挂来源）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { ASK_WHY, askWhyCommandRules, askWhyFileRule } from '../src/shared/authzCardRules.ts'
import { auditAuthzRowText, auditInjectionRowText } from '../src/shared/auditRows.ts'
import {
  AUTHZ_WHY_MAX,
  authzCardReasonText,
  authzDecisionLineText,
  authzWhyText,
  newAuthzDecisionCursor,
  noteAuthzDecision,
  takeAuthzDenialReason,
} from '../src/renderer/authz-reason.ts'
import type { SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb65-${label}-`))
}

const CAR_CONFIG = "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n"

type ModelStep = { tool: string; args: Record<string, unknown> } | { text: string }
type Decision = 'once' | 'session' | 'deny'
interface PendingCard {
  requestId: string
  resource: string
  tool: string
  reason?: string
  commandRules?: Array<{ id: string; note?: string; granted?: boolean }>
}
interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
  cards: PendingCard[]
}
interface ChildStep {
  tool?: string
  args?: Record<string, unknown>
  text?: string
  before?: () => Promise<void> | void
}

function emitAssistant(h: SessionHandle, s: HostModelStep): HostModelStep {
  if (typeof s.text === 'string' && s.text.length > 0) h.log.append('model', 'assistant', h.currentTurnId(), s.text)
  return s
}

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
        if (step && 'tool' in step) return { stopReason: 'toolUse', toolCalls: [{ id: 'call-' + i, tool: step.tool, args: step.args }] }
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
  return { svc, ws, sess, root, userData, pushes, cards }
}

function eventsOf(pushes: PushMessage[]): SessionEventDTO[] {
  return pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}
function sessionPushes(env: Env, sessionId: string): PushMessage[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event' && (m.payload as SessionEventPush).sessionId === sessionId)
}
function dispatchPayloadOf(pushes: PushMessage[], turnId: string): Record<string, unknown> {
  const e = pushes
    .filter((m) => m.topic === 'push:session-event')
    .map((m) => (m.payload as SessionEventPush).event)
    .find((x) => x.kind === 'system' && x.turnId === turnId && (x.payload as Record<string, unknown> | null)?.['type'] === 'turn/dispatch')
  assert.ok(e, `链上缺 ${turnId} 的 turn/dispatch 叙事`)
  return e!.payload as Record<string, unknown>
}
function sysEventsOf(pushes: PushMessage[], type: string): SessionEventDTO[] {
  return eventsOf(pushes).filter((e) => e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === type)
}
function sysPayloads(pushes: PushMessage[], type: string): Array<Record<string, unknown>> {
  return sysEventsOf(pushes, type).map((e) => e.payload as Record<string, unknown>)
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

// ── F2(d)：确认卡「因何问我」 ────────────────────────────────────────────────

test('F2-1 主链确认卡带「因何问我」：文件规则给规则 id / 命令规则只列 id / 未命中给固定成因——都不带资源原文', async () => {
  const decisions: Decision[] = ['once', 'once', 'deny', 'deny']
  const env = await makeEnv(
    [
      { tool: 'fs_write', args: { path: 'w1.txt', content: 'x' } }, { text: '一轮收口' },
      { tool: 'bash_run', args: { command: 'echo hello-f2' } }, { text: '二轮收口' },
      { tool: 'bash_run', args: { command: 'git --version && npm -v' } }, { text: '三轮收口' },
      { tool: 'fs_write', args: { path: 'w2.txt', content: 'y' } }, { text: '四轮收口' },
    ],
    { onPending: async (_svc, _card, nth) => decisions[nth - 1] },
  )
  try {
    const t1 = await sendTurn(env, '写 w1')
    await waitForTurnEnd(env, t1)
    const t2 = await sendTurn(env, 'echo')
    await waitForTurnEnd(env, t2)
    await waitFor(() => sysPayloads(env.pushes, 'bash/exit').length >= 1, 'bash 任务退出')
    const t3 = await sendTurn(env, 'git/npm 版本')
    await waitForTurnEnd(env, t3)
    const t4 = await sendTurn(env, '写 w2')
    await waitForTurnEnd(env, t4)
    assert.equal(env.cards.length, 4, '四轮各一张卡')
    const [c1, c2, c3, c4] = env.cards as [PendingCard, PendingCard, PendingCard, PendingCard]
    assert.equal(c1.reason, '文件规则 preset-workspace', '文件规则 ask → 只给规则 id（规则表无注记字段）')
    assert.ok(c1.resource.includes('w1.txt') && !c1.reason!.includes('w1.txt'), 'reason 不带路径原文（路径在「目标」行）')
    assert.equal(c2.reason, ASK_WHY.noRule, '命令未命中任何规则 → 默认安全：规则外操作')
    assert.equal(c2.commandRules, undefined, '未命中命令规则不带清单')
    assert.ok(!c2.reason!.includes('echo'), 'reason 不带命令原文')
    assert.equal(c3.reason, '命令规则 preset-ask-git-global-opts、preset-ask-npm-global-opts', '命令规则 ask → 只列规则 id')
    assert.deepEqual(c3.commandRules?.map((r) => r.id), ['preset-ask-git-global-opts', 'preset-ask-npm-global-opts'], '注记与豁免状态由规则清单承载')
    assert.ok(!c3.reason!.includes('--version') && !c3.reason!.includes('npm -v'), 'reason 不带命令原文')
    assert.equal(c4.reason, '文件规则 preset-workspace')
    assert.equal(existsSync(join(env.root, 'w1.txt')), true, '批准的照常执行')
    assert.equal(existsSync(join(env.root, 'w2.txt')), false, '拒绝的不执行')
    assert.equal(sysPayloads(env.pushes, 'bash/start').length, 1, '被拒的复合命令零启动')
  } finally {
    env.svc.dispose()
  }
})

test('F2-2 子链确认卡带「因何问我」：run_code（无规则）/ 文件规则 ask 给规则 id；spawn 卡同口径', async () => {
  const outside = tmpDir('out')
  writeFileSync(join(outside, 'note.txt'), 'outside note\n', 'utf8')
  let ctx: Env | null = null
  const env = await makeEnv(
    [
      { tool: 'subagent_spawn', args: { task: 'ptc 读外目录', type: 'ptc', id: 'SA-f2-1' } },
      { tool: 'subagent_join', args: { id: 'SA-f2-1' } },
    ],
    {
      childScripts: {
        'SA-f2-1': [
          { tool: 'run_code', args: { code: 'console.log(1)', description: '无规则的调用' } }, // ck-1
          {
            before: async () => {
              await ctx!.svc.dispatch('fileSecurity:set', { rules: [{ id: 'u-ask-out', path: outside + '\\', read: 'ask', write: 'ask', delete: 'ask' }] })
            },
            tool: 'fs_read',
            args: { path: join(outside, 'note.txt') }, // ck-2：文件规则 ask
          },
          { text: '子结论：完成' },
        ],
      },
    },
  )
  ctx = env
  try {
    const t = await sendTurn(env, '派子代理')
    await waitForTurnEnd(env, t)
    const byTool = Object.fromEntries(env.cards.map((c) => [c.tool, c]))
    assert.equal(byTool['run_code']?.reason, ASK_WHY.noRule, 'run_code 无 path、无规则 → 固定成因')
    assert.ok(!byTool['run_code']!.reason!.includes('console.log'), 'reason 不带代码原文')
    assert.equal(byTool['fs_read']?.reason, '文件规则 u-ask-out', '子链读轴规则 ask → 规则 id')
    assert.ok(!byTool['fs_read']!.reason!.includes('note.txt'), 'reason 不带路径原文')
    assert.equal(byTool['subagent_spawn']?.reason, ASK_WHY.noRule, 'spawn 卡同口径')
  } finally {
    env.svc.dispose()
  }
})

test('F2-3 「因何问我」纯函数：固定成因字面 / 文件规则与命令规则的拼法（只给 id）', () => {
  assert.equal(ASK_WHY.noRule, '默认安全策略：规则外操作（该工具无自动放行规则）')
  assert.equal(ASK_WHY.fileFallbackInside, '工作区内未命中文件规则（默认安全：白名单外询问）')
  assert.equal(ASK_WHY.actRisk, '高危动作规则（提交 / 支付 / 发送 / 删除类——恒走人审）')
  assert.equal(askWhyFileRule('preset-ssh'), '文件规则 preset-ssh')
  assert.equal(askWhyCommandRules(['preset-ask-rm-rf']), '命令规则 preset-ask-rm-rf')
  assert.equal(askWhyCommandRules(['a', 'b']), '命令规则 a、b')
})

// ── F2(a)(b)：决策行与工具卡的原因（纯函数） ───────────────────────────────────

test('F2-4 决策行文案：DENIED / EXPIRED 附原因，APPROVED 逐字节不变', () => {
  const approved = authzDecisionLineText('APPROVED', 'user', 'S-1:T1:fs_write:c-1', { reason: 'user approved within timeout', note: '好的' })
  assert.equal(approved, '授权决策 APPROVED（user）· S-1:T1:fs_write:c-1', '批准行不带原因也不带附注（autoAuthz 折叠口径不动）')
  assert.equal(
    authzDecisionLineText('DENIED', 'policy', 'S-1:policy-ro:fs_write:c-2', { reason: 'session-policy:readonly deny write' }),
    '授权决策 DENIED（policy）· S-1:policy-ro:fs_write:c-2 · session-policy:readonly deny write',
    '宿主给的规则 / 策略原因原样呈现',
  )
  assert.equal(
    authzDecisionLineText('EXPIRED', 'timeout', 'S-1:T1:bash_run:c-3', { reason: 'approval timeout after 120000ms (default-deny)' }),
    '授权决策 EXPIRED（timeout）· S-1:T1:bash_run:c-3 · 超时默认拒绝（120000ms）',
    '内核超时句 → 超时默认拒绝（时限）',
  )
  assert.equal(
    authzDecisionLineText('DENIED', 'user', 'S-1:T1:fs_write:c-4', { reason: 'user denied within timeout', note: '不想写这个文件' }),
    '授权决策 DENIED（user）· S-1:T1:fs_write:c-4 · 用户拒绝（附注：不想写这个文件）',
    '用户拒绝 → 中文 + 确认卡附注',
  )
  assert.equal(authzDecisionLineText('DENIED', 'user', 'x', { reason: 'user denied within timeout', note: '' }), '授权决策 DENIED（user）· x · 用户拒绝', '空附注不出')
  assert.equal(authzDecisionLineText('DENIED', 'user', 'x', null), '授权决策 DENIED（user）· x', '无原因事实 = 既有文案')
  const long = 'r'.repeat(AUTHZ_WHY_MAX + 50)
  assert.equal(authzWhyText(long, null), 'r'.repeat(AUTHZ_WHY_MAX) + '…', '长原因截断到上限')
})

test('F2-5 工具卡原因配对：授权中间结果取紧邻其前的决策；批准不出原因；复查否决取后落的那条；无决策不猜', () => {
  const cursor = newAuthzDecisionCursor()
  assert.equal(takeAuthzDenialReason(cursor, false), undefined, '前面没有任何决策（旧链 / 重放片段）不猜')
  noteAuthzDecision(cursor, { decision: 'APPROVED', decidedBy: 'user', reason: 'user approved within timeout', note: null })
  assert.equal(takeAuthzDenialReason(cursor, true), undefined, '批准放行不出原因')
  assert.equal(takeAuthzDenialReason(cursor, false), undefined, '一条决策只配一次——再取为空')
  // 复查否决（C14②）：批准一条 + 否决一条连落 → 中间结果取后落的那条
  noteAuthzDecision(cursor, { decision: 'APPROVED', decidedBy: 'user', reason: 'user approved within timeout', note: null })
  noteAuthzDecision(cursor, { decision: 'DENIED', decidedBy: 'policy', reason: 'session-policy:readonly deny write（人审等待期间策略或规则变更——批准后复查不派发）', note: null })
  assert.equal(takeAuthzDenialReason(cursor, false), '原因：session-policy:readonly deny write（人审等待期间策略或规则变更——批准后复查不派发）')
  assert.equal(authzCardReasonText({ decision: 'EXPIRED', decidedBy: 'timeout', reason: 'approval timeout after 5000ms (default-deny)', note: null }), '原因：超时默认拒绝（5000ms）')
  assert.equal(authzCardReasonText(null), null)
  assert.equal(authzCardReasonText({ decision: 'APPROVED', decidedBy: 'user', reason: 'x', note: null }), null, '非拒绝不给原因')
})

test('F2-6 真实链上的拒绝：决策行原因取自链上 meta.reason，audit:report 的事件自带 meta（审计页数据源）', async () => {
  const env = await makeEnv([{ tool: 'fs_write', args: { path: 'd1.txt', content: 'x' } }, { text: '收口' }], { onPending: async () => 'deny' })
  try {
    const t = await sendTurn(env, '写 d1')
    await waitForTurnEnd(env, t)
    const denied = eventsOf(env.pushes).find((e) => e.turnId.startsWith('authz:') && (e.payload as Record<string, unknown>)['decision'] === 'DENIED')
    assert.ok(denied, '链上有拒绝留痕')
    const meta = (denied!.meta ?? {}) as Record<string, unknown>
    assert.equal(meta['reason'], 'user denied within timeout')
    const slice = denied!.turnId.slice(6, 26)
    assert.equal(authzDecisionLineText('DENIED', 'user', slice, { reason: meta['reason'], note: (denied!.payload as Record<string, unknown>)['note'] }), `授权决策 DENIED（user）· ${slice} · 用户拒绝`)
    assert.equal(takeAuthzDenialReason(Object.assign(newAuthzDecisionCursor(), { last: { decision: 'DENIED', decidedBy: 'user', reason: String(meta['reason']), note: null } }), false), '原因：用户拒绝')
    const report = (await env.svc.dispatch('audit:report', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as { events: SessionEventDTO[] }
    const row = report.events.find((e) => e.turnId === denied!.turnId)
    assert.ok(row && row.meta && row.meta['reason'] === 'user denied within timeout', 'audit:report 的事件带 meta（审计页授权行的数据源）')
    assert.equal(auditAuthzRowText(row!.payload as Record<string, unknown>, row!.meta), '决策 DENIED · user · 原因 user denied within timeout')
  } finally {
    env.svc.dispose()
  }
})

// ── F2(c) / F5a：审计页两类行（纯函数） ──────────────────────────────────────────

test('F2-7 审计页授权行：决策 · 判定人 · 附注 · 原因；缺落的部分不出', () => {
  assert.equal(auditAuthzRowText({ decision: 'DENIED', decidedBy: 'policy' }, { reason: 'file-rule:preset-ssh deny read' }), '决策 DENIED · policy · 原因 file-rule:preset-ssh deny read')
  assert.equal(auditAuthzRowText({ decision: 'DENIED', decidedBy: 'user', note: '不想动这个目录' }, { reason: 'user denied within timeout' }), '决策 DENIED · user · 附注 不想动这个目录 · 原因 user denied within timeout')
  assert.equal(auditAuthzRowText({ decision: 'DENIED', decidedBy: 'user', note: '   ' }, { reason: 'user denied within timeout' }), '决策 DENIED · user · 原因 user denied within timeout', '空白附注不出')
  assert.equal(auditAuthzRowText({ decision: 'APPROVED', decidedBy: 'user', note: '可以' }, null), '决策 APPROVED · user · 附注 可以', '无 meta = 只出决策 / 判定人 / 附注')
  assert.equal(auditAuthzRowText({ decision: 'EXPIRED', decidedBy: 'timeout' }, { reason: 'x'.repeat(300) }), `决策 EXPIRED · timeout · 原因 ${'x'.repeat(240)}…`, '超长原因截断')
})

test('F5a-1 审计页注入行：类型 + 关键 meta（指纹前 12 / 路径只出文件名 / 字符串数组前 5 项 / 对象不展开 / 非注入 = null）', () => {
  assert.equal(auditInjectionRowText({ injection: 'memory-recall', hits: ['a', 'b'], count: 2, chars: 345 }), '注入 memory-recall · hits=a、b · count=2 · chars=345')
  assert.equal(
    auditInjectionRowText({ injection: 'repo-wiki', wsId: 'W1', pageId: '00', pageSha256: '0123456789abcdef0123', chars: 8000, truncated: false, trustTier: 'unverified', baselineGitHead: '9f8e7d6c5b4a3921', stalePageCount: 0 }),
    '注入 repo-wiki · wsId=W1 · pageId=00 · pageSha256=0123456789ab · chars=8000 · truncated=false · trustTier=unverified · baselineGitHead=9f8e7d6c5b4a · stalePageCount=0',
    '指纹类键只出前 12 位；布尔 / 数字原样',
  )
  assert.equal(auditInjectionRowText({ injection: 'attachment', path: 'C:\\Users\\someone\\secret-plan.pdf', mime: 'application/pdf', chars: 1200, secretsRedacted: 2 }), '注入 attachment · file=secret-plan.pdf · mime=application/pdf · chars=1200 · secretsRedacted=2', '路径只出文件名（路径值不打印）')
  assert.equal(auditInjectionRowText({ injection: 'capability', op: 'inject', refs: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], count: 7, chars: 99 }), '注入 capability · op=inject · refs=a、b、c、d、e …共 7 · count=7 · chars=99', '字符串数组取前 5 项')
  assert.equal(auditInjectionRowText({ injection: 'wiki-page', refs: [{ id: 'x' }], count: 1, nested: { a: 1 }, empty: null }), '注入 wiki-page · refs=1 项 · count=1', '对象值数组只出长度；对象 / null 不展开')
  assert.equal(auditInjectionRowText({ count: 3 }), null, '无 injection 键 = 非注入行（调用方维持载荷预览）')
  assert.equal(auditInjectionRowText(null), null)
  assert.equal(auditInjectionRowText({ injection: 'persona' }), '注入 persona', '只有类型也可成行')
})

// ── F7：工具面留痕 ────────────────────────────────────────────────────────────

test('F7-1 session/policy 载荷带 hidden：只读 = 被裁的工具名（读取类不在内）；切回非只读 = 空数组', async () => {
  const env = await makeEnv([{ text: '收口' }])
  try {
    const policyOf = (policy: string) => sysPayloads(env.pushes, 'session/policy').find((p) => p['policy'] === policy)!
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'readonly' })
    const ro = policyOf('readonly')
    assert.deepEqual(Object.keys(ro).sort(), ['hidden', 'policy', 'type'], '载荷 = type + policy + hidden')
    // 只读裁掉的恰是写类工具；读取类与子代理编排面（readonly 声明——子链调用另过父策略门）不裁
    assert.deepEqual([...(ro['hidden'] as string[])].sort(), ['bash_run', 'fs_delete', 'fs_write'], '只读裁掉的面 = 写类三件')
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'session' })
    assert.deepEqual(policyOf('session')['hidden'], [], '会话内放行不裁面')
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'default' })
    assert.deepEqual(policyOf('default')['hidden'], [], '切回默认不裁面')
  } finally {
    env.svc.dispose()
  }
})

test('F7-2 装配期静默、首次派发带面：建会话只落 session-start（空会话链长 1）；活句柄打开零追加；首个回合的 turn/dispatch 带 face / hidden，第二回合不带', async () => {
  const env = await makeEnv([{ text: '收口' }])
  try {
    const events = () => eventsOf(sessionPushes(env, env.sess.sessionId))
    assert.deepEqual(events().map((e) => e.kind), ['system'], '建会话只落 session-start（子代理 / bash 面的装配不落叙事）')
    assert.equal((events()[0]!.payload as Record<string, unknown>)['type'], 'session-start')
    await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })
    assert.equal(events().length, 1, '活句柄打开零追加')
    const t1 = await sendTurn(env, '一')
    await waitForTurnEnd(env, t1)
    const p1 = dispatchPayloadOf(env.pushes, t1)
    assert.deepEqual(Object.keys(p1).sort(), ['face', 'hidden', 'turnId', 'type'], '首个回合的派发叙事带 face / hidden（对象形态；无未签名插件 = 不带 unsignedPlugins）')
    const face = p1['face'] as string[]
    for (const n of ['fs_read', 'fs_write', 'fs_delete', 'subagent_spawn', 'subagent_join', 'subagent_kill', 'subagent_read', 'bash_run', 'bash_output']) {
      assert.ok(face.includes(n), `面含 ${n}：${JSON.stringify(face)}`)
    }
    assert.ok(!face.includes('knowledge_read'), '知识工具开关关——不在面')
    assert.ok(!face.some((n) => n.startsWith('browser_')), '受控浏览器缺省关——不在面')
    assert.deepEqual(p1['hidden'], [], '默认安全策略不裁面')
    const t2 = await sendTurn(env, '二')
    await waitForTurnEnd(env, t2)
    assert.deepEqual(Object.keys(dispatchPayloadOf(env.pushes, t2)).sort(), ['turnId', 'type'], '同一句柄的后续回合不带面快照')
    assert.equal(sysPayloads(env.pushes, 'toolface/change').length, 0, '装配期不落 toolface/change')
  } finally {
    env.svc.dispose()
  }
})

test('F7-2b 跨运行：干净打开零追加；重开后的首个回合再记一次面（两次打开之间的开关 / 插件变化事后答得出）', async () => {
  const env = await makeEnv([{ text: '收口' }])
  let svc2: HostService | undefined
  try {
    const t1 = await sendTurn(env, '一')
    await waitForTurnEnd(env, t1)
    env.svc.dispose()
    const chainFile = join(env.root, '.car', 'sessions', env.sess.sessionId + '.jsonl')
    const before = loadSessionLog(chainFile).log.events.length
    svc2 = createHostService({
      userDataDir: env.userData,
      modelFnOverride: () => async () => ({ stopReason: 'stop', text: '续写', secretsRedacted: 0 as const }),
    })
    const pushes2: PushMessage[] = []
    svc2.onPush((m) => pushes2.push(m))
    const opened = (await svc2.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })) as { events: SessionEventDTO[] }
    assert.equal(opened.events.length, before, '干净打开零追加')
    assert.equal(loadSessionLog(chainFile).log.events.length, before, '盘面同样零追加')
    const t2 = ((await svc2.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '续' })) as { turnId: string }).turnId
    await waitFor(() => eventsOf(pushes2).some((e) => e.kind === 'turnEnd' && e.turnId === t2), '重开后的回合收口')
    const p2 = dispatchPayloadOf(pushes2, t2)
    assert.deepEqual(Object.keys(p2).sort(), ['face', 'hidden', 'turnId', 'type'], '重开后首个回合再记一次面')
    assert.ok((p2['face'] as string[]).includes('bash_run'))
  } finally {
    svc2?.dispose()
    env.svc.dispose()
  }
})

test('F7-3 知识工具开关 = 活句柄上的运行时摘挂：开 → toolface/change（added + face 含）；关 → 摘（removed + face 不含）；只读下 hidden 随面可见；开关开着时新建会话装配静默、面由首次派发承载', async () => {
  const env = await makeEnv([{ text: '收口' }])
  try {
    const changes = () => sysPayloads(env.pushes, 'toolface/change')
    assert.equal(changes().length, 0, '建会话不落摘挂叙事')
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, knowledgeToolEnabled: true })
    await waitFor(() => changes().length >= 1, '开关开落叙事')
    const on = changes().at(-1)!
    assert.deepEqual(Object.keys(on).sort(), ['added', 'face', 'hidden', 'removed', 'source', 'type'], '对象形态叙事：type + source + added / removed + face / hidden')
    assert.equal(on['source'], 'knowledge-tool')
    assert.deepEqual(on['added'], ['knowledge_read'])
    assert.deepEqual(on['removed'], [])
    assert.ok((on['face'] as string[]).includes('knowledge_read'))
    assert.deepEqual(on['hidden'], [])
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, knowledgeToolEnabled: false })
    await waitFor(() => changes().length >= 2, '开关关落叙事')
    const off = changes().at(-1)!
    assert.deepEqual(off['added'], [])
    assert.deepEqual(off['removed'], ['knowledge_read'])
    assert.ok(!(off['face'] as string[]).includes('knowledge_read'), '摘后面上不再有')
    // 只读策略：knowledge_read 是 readonly 声明——照常进面；写类工具进 hidden
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'readonly' })
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, knowledgeToolEnabled: true })
    await waitFor(() => changes().length >= 3, '只读下开关开落叙事')
    const ro = changes().at(-1)!
    assert.deepEqual(ro['added'], ['knowledge_read'])
    assert.ok((ro['face'] as string[]).includes('knowledge_read'), '只读不裁 readonly 声明的 knowledge_read')
    assert.deepEqual([...(ro['hidden'] as string[])].sort(), ['bash_run', 'fs_delete', 'fs_write'], '只读裁掉的写类工具在 hidden 里（随面快照可见）')
    const n = changes().length
    await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sess.sessionId }) // 活句柄 open 不重挂
    assert.equal(changes().length, n, '活句柄打开不重复落叙事')
    // 开关开着时新建会话：装配期静默（链长 1、不落 toolface/change），面由该句柄的首次派发承载
    const sess2 = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as { sessionId: string }
    assert.equal(eventsOf(sessionPushes(env, sess2.sessionId)).length, 1, '新建会话链长 1（装配期不落叙事）')
    assert.equal(changes().length, n, '不落 toolface/change')
    const t2 = ((await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: sess2.sessionId, text: '跑' })) as { turnId: string }).turnId
    await waitForTurnEnd(env, t2)
    const p2 = dispatchPayloadOf(env.pushes, t2)
    assert.ok((p2['face'] as string[]).includes('knowledge_read'), '开关开着时新建的会话：首次派发的面带 knowledge_read')
    assert.equal(changes().length, n, '回合执行本身不落 toolface/change')
  } finally {
    env.svc.dispose()
  }
})

// ── 静态门（渲染层与宿主接线） ──────────────────────────────────────────────────

test('F2-8 / F5a-2 / F7-4 静态门：决策行 / 工具卡 / 确认卡 / 审计页接线；policy 载荷与摘挂来源', () => {
  const read = (rel: string) => readFileSync(join(import.meta.dirname, '..', 'src', ...rel.split('/')), 'utf8')
  const app = read('renderer/App.tsx')
  assert.match(app, /const authzCursor = newAuthzDecisionCursor\(\)/, '扫描态：授权决策游标')
  assert.match(app, /const why = takeAuthzDenialReason\(authzCursor, p\['granted'\]\)\s*\n\s*if \(why !== undefined\) card\.authzReason = why/, '授权中间结果 → 工具卡原因（granted 形态）')
  assert.match(app, /const why = takeAuthzDenialReason\(authzCursor, false\)\s*\n\s*if \(why !== undefined\) card\.authzReason = why/, '授权中间结果 → 工具卡原因（无 granted 形态）')
  assert.match(app, /noteAuthzDecision\(authzCursor, fact\)/, '授权留痕到达即记为待消费决策')
  assert.match(app, /text: authzDecisionLineText\(decision, by, e\.turnId\.slice\(6, 26\), fact\)/, '决策行文案走纯函数（批准行逐字节不变）')
  assert.match(app, /\{p\.reason !== undefined && p\.reason\.length > 0 && !\(p\.commandRules !== undefined && p\.commandRules\.length > 0\) && \(/, '确认卡「因何问我」——命令规则卡不重复出')
  assert.match(app, /因何问我：\{p\.reason\}/)
  const stream = read('renderer/ChatStream.tsx')
  assert.match(stream, /\{card\.authzReason !== undefined && \(/, '工具卡：有原因才出展开钮')
  assert.match(stream, /data-testid="tool-authz-reason-toggle"/)
  assert.match(stream, /<div className="tc-authz-reason" data-testid="tool-authz-reason">\{card\.authzReason\}<\/div>/)
  const items = read('renderer/chat-items.ts')
  assert.match(items, /authzReason\?: string/)
  const audit = read('renderer/views/AuditView.tsx')
  assert.match(audit, /\? auditAuthzRowText\(\(e\.payload \?\? \{\}\) as Record<string, unknown>, metaOf\(e\)\)/, '审计页授权行走纯函数')
  assert.match(audit, /const injectionText = e\.kind === 'system' \? auditInjectionRowText\(metaOf\(e\)\) : null/, '审计页注入行走纯函数（只认 system 事件）')
  const handle = read('host-core/session-handle.ts')
  assert.match(handle, /this\.appendNarrative\('session\/policy', \{ policy, hidden: this\.toolFaceFact\(\)\.hidden \}\)/, 'policy 载荷带 hidden（裁剪后取面）')
  assert.match(handle, /if \(!this\.faceTraceArmed\) return\s*\n\s*if \(!added\.length && !removed\.length\) return/, '装配期静默 + 无实际增删不落')
  assert.match(handle, /const faceFact = this\.faceSnapshotDue \? this\.toolFaceFact\(\) : null\s*\n\s*if \(faceFact\) this\.faceSnapshotDue = false/, '本句柄首次派发带面快照（只带一次）')
  assert.match(handle, /\? \{ face: faceFact\.face, hidden: faceFact\.hidden, \.\.\.\(this\.unsignedPlugins\.length \? \{ unsignedPlugins:/, '面快照载荷：face / hidden / unsignedPlugins')
  assert.match(handle, /this\.traceToolFaceChange\('knowledge-tool', def \? \[def\.name\] : \[\], removed \? \['knowledge_read'\] : \[\]\)/)
  assert.doesNotMatch(handle, /attachTools\(m\.tools\(\), '/, '装配期接线不带留痕来源（静默）')
  const svc = read('host-core/service.ts')
  assert.equal(svc.split('handle.armFaceTrace()').length - 1, 2, '建会话 / 打开两条建句柄路径装配收尾各 arm 一次')
  assert.match(handle, /\{ reason: askWhy \},\s*\)/, '主链 ③ 人审门带因何问我')
  assert.match(handle, /\{ reason: ASK_WHY\.actRisk \}/, '高危动作卡的成因')
  assert.match(handle, /reason: askWhyCommandRules\(askRules\.map\(\(r\) => r\.id\)\),/, '命令规则卡只列 id')
  const sub = read('host-core/subagent.ts')
  assert.match(sub, /reason: askWhy, \/\/ 0\.37\.0（清单 F2 d）/, '子链人审门带因何问我')
})
