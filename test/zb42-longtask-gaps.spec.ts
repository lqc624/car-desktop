/**
 * zb42：长任务实战三项优化（2026-12-20，DeepSeek × spider-douyin 长任务跑后用户令「1、2、3」）。
 *
 *  - 项三 bash 输出回读：`bash_output` 工具（readonly）——bash_run 只回任务 id，模型此前无从回读输出；
 *    尾部窗口有界 + 运行中有界等待；读面在授权门 ⓪⁼ 直判（默认策略不弹人审、只读策略放行）。
 *  - 项二 子 Agent 汇合：join 摘要尾优先（末条结论必留）+ 上限 4000 → 12000；非正常收口 / 零输出 = ok:false
 *    + 成因提示（以值返回，不计工具失败）；subagent_read 分页读子链全文（跨运行按 id 回读，归属校验）；
 *    子 Agent 用量随汇合落父链，续轮驱动器计入 Run 请求预算与收口汇总。
 *  - 项一 交付物催办：声明 = 最近一次 todo_write 里的「交付物：<路径>」；写出 = 链上成功写入；续轮提示按状态
 *    与预算注入（未声明 → 要求声明；未写出 → 如实报告；预算过半 → 强制先写初稿）。驱动器仍是纯函数。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSessionLog, SessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { BashTaskManager } from '../src/host-core/bashTasks.ts'
import { assembleSummary, SUBAGENT_SUMMARY_MAX_CHARS } from '../src/host-core/subagent.ts'
import * as run from '../src/host-core/continuation-run.ts'
import { closeFactOf } from '../src/host-core/continuation.ts'
import * as rp from '../src/renderer/run-progress.ts'
import { toolArgSummary, toolVerb } from '../src/renderer/tool-rows.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import type { SessionEventDTO, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

// ────────────── 公共搭法（bash-tasks / k2 harness 同款：脚本模型 + 授权自动应答） ──────────────

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb42-${label}-`))
}

function makeWorkspace(label: string): string {
  const root = tmpDir(label)
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  return root
}

function autoAuthz(svc: HostService, pushes: PushMessage[]): void {
  svc.onPush((m) => {
    pushes.push(m)
    if (m.topic === 'push:authz-pending') {
      const p = m.payload as { requestId: string }
      setTimeout(() => {
        void svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'session' }).catch(() => { /* 已决 = 噪声 */ })
      }, 0)
    }
  })
}

type Step = { tool: string; id?: string; args: Record<string, unknown> } | { text: string }
type Script = Array<Step | ((h: SessionHandle) => Step)>

/** 父模型脚本：按会话分剧本（首个模型调用时才取剧本——惰性建句柄的会话也能事后登记）；脚本尽 = 自然收口 */
function parentModel(steps: Script, bySession?: Record<string, Script>) {
  return (h: SessionHandle) => {
    const counters = new Map<string, number>()
    return async (): Promise<HostModelStep> => {
      const sid = h.log.sessionId
      const script = bySession?.[sid] ?? steps
      const i = counters.get(sid) ?? 0
      counters.set(sid, i + 1)
      const s0 = script[i] ?? { text: '（脚本尽——自然收口）' }
      const s = typeof s0 === 'function' ? s0(h) : s0
      if ('tool' in s) return { stopReason: 'toolUse', toolCalls: [{ id: s.id ?? `call-${i}`, tool: s.tool, args: s.args ?? {} }] }
      if (s.text.length > 0) h.log.append('model', 'assistant', h.currentTurnId(), s.text)
      return { stopReason: 'stop', text: s.text }
    }
  }
}

type ChildStep = { tool: string; args?: Record<string, unknown>; text?: string } | { text: string; stop?: 'stop' | 'length' }

/** 子模型脚本：按子 sessionId 分剧本；text 落子链 assistant（宿主模型面职责——内核不代落）；带 tool 的步骤 = 文本 + 工具调用同批 */
function childModel(scripts: Record<string, ChildStep[]>) {
  return (o: ChildModelFnOpts) => {
    const steps = scripts[o.log.sessionId] ?? [{ text: '子结论：默认完成' }]
    let i = 0
    return async (): Promise<HostModelStep> => {
      const s = steps[i++] ?? { text: '子结论：完成' }
      if (s.text && s.text.length > 0) o.log.append('model', 'assistant', 'T1', s.text)
      if ('tool' in s) return { stopReason: 'toolUse', toolCalls: [{ id: `cc-${i}`, tool: s.tool, args: s.args ?? {} }] }
      return { stopReason: s.stop ?? 'stop', text: s.text }
    }
  }
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
}

async function makeEnv(model: ReturnType<typeof parentModel>): Promise<Env> {
  const userData = tmpDir('ud')
  const root = makeWorkspace('ws')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: model })
  const pushes: PushMessage[] = []
  autoAuthz(svc, pushes)
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes }
}

const shutdown = (svc: HostService): void => {
  svc.closeAll?.()
  svc.dispose()
}

const payloadOf = (e: { payload: unknown }): Record<string, unknown> => (e.payload && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : {})

/** toolResult 记录 → 结果面：成功 = payload.result（对象）；被拒 / 失败 = { error }；其余 = {} */
const toolResultOf = (p: Record<string, unknown>): Record<string, unknown> => {
  if (p['result'] && typeof p['result'] === 'object') return p['result'] as Record<string, unknown>
  return p['error'] !== undefined ? { error: p['error'] } : {}
}

/** 推送流里的工具结果（按调用 id；取最后一条 = 内核 last-wins——授权中间记录在其前） */
function resultsOf(env: Env, callId: string): Record<string, unknown> {
  const all = env.pushes
    .filter((m) => m.topic === 'push:session-event')
    .map((m) => (m.payload as { event: { kind: string; payload: unknown } }).event)
    .filter((e) => e.kind === 'toolResult' && payloadOf(e)['id'] === callId)
    .map((e) => toolResultOf(payloadOf(e)))
  return all.at(-1) ?? {}
}

async function sendTurn(env: Env, text: string): Promise<void> {
  await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })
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

const turnEnded = (env: Env) =>
  waitFor(
    () => env.pushes.some((m) => m.topic === 'push:session-event' && (m.payload as { event: { kind: string; turnId: string } }).event.kind === 'turnEnd' && !(m.payload as { event: { turnId: string } }).event.turnId.startsWith('authz:')),
    'turnEnd',
  )

/** 会话链上第 n 个 bash/start 的任务号（模型脚本按序取——bash_run 的返回值不进模型脚本） */
const taskIds = (h: SessionHandle): string[] =>
  h.log.events
    .filter((e) => e.kind === 'system' && payloadOf(e)['type'] === 'bash/start')
    .map((e) => String(payloadOf(e)['taskId']))

/** 轮询父会话直至出现满足条件的 turnEnd */
async function waitTurnEnd(svc: HostService, wid: string, sid: string, pred: (e: { kind: string; turnId: string; meta?: Record<string, unknown> }) => boolean, timeoutMs = 15_000): Promise<void> {
  const t0 = Date.now()
  for (;;) {
    const rep = (await svc.dispatch('audit:report', { workspaceId: wid, sessionId: sid })) as { events: Array<{ kind: string; turnId: string; meta?: Record<string, unknown> }> }
    if (rep.events.some((e) => e.kind === 'turnEnd' && !e.turnId.startsWith('authz:') && pred(e))) return
    if (Date.now() - t0 > timeoutMs) throw new Error('等待 turn 收口超时')
    await new Promise((r) => setTimeout(r, 50))
  }
}

function chainEvents(root: string, sid: string): Array<Record<string, unknown>> {
  const loaded = loadSessionLog(join(root, '.car', 'sessions', sid + '.jsonl'))
  assert.equal(loaded.brokenAt, null, `链 ${sid} 哈希链必须完整`)
  return loaded.log.events as unknown as Array<Record<string, unknown>>
}

const chainResult = (events: Array<Record<string, unknown>>, callId: string): Record<string, unknown> => {
  const all = events.filter((e) => e['kind'] === 'toolResult' && payloadOf(e)['id'] === callId).map((e) => toolResultOf(e['payload'] as Record<string, unknown>))
  return all.at(-1) ?? {}
}

const systemPayloads = (events: Array<Record<string, unknown>>, type: string): Array<Record<string, unknown>> =>
  events.filter((e) => e['kind'] === 'system' && (e['payload'] as Record<string, unknown> | null)?.['type'] === type).map((e) => e['payload'] as Record<string, unknown>)

// ────────────── 项三：bash_output ──────────────

test('zb42-1 工具面：bash_run + bash_output（readonly 声明）；bash_run 的描述与返回提示都点名 bash_output', () => {
  const m = new BashTaskManager({ parentLog: new SessionLog('zb42-tools'), workspaceRoot: process.cwd() })
  const tools = m.tools()
  assert.deepEqual(tools.map((t) => t.name), ['bash_run', 'bash_output'])
  assert.equal(tools[0]!.declaredSideEffect, 'write')
  assert.equal(tools[1]!.declaredSideEffect, 'readonly')
  assert.match(tools[0]!.description, /bash_output/, 'bash_run 描述写明输出须经 bash_output 取回')
  assert.deepEqual(Object.keys((tools[1]!.parameters as { properties: Record<string, unknown> }).properties), ['taskId', 'maxChars', 'waitMs'])
})

test('zb42-2 bash_output 全链：短命令一次调用即拿到输出尾部与退出码；读面直判（不进人审门）', async () => {
  const env = await makeEnv(
    parentModel([
      { tool: 'bash_run', id: 'run-1', args: { command: 'node -e console.log(42)' } },
      (h) => ({ tool: 'bash_output', id: 'out-1', args: { taskId: taskIds(h)[0]! } }),
      { text: '收口' },
    ]),
  )
  try {
    await sendTurn(env, '跑个快任务并回读输出')
    await turnEnded(env)
    const r = resultsOf(env, 'out-1')
    assert.equal(r['ok'], true)
    assert.equal(r['running'], false, '有界等待后任务已结束')
    assert.equal(r['exitCode'], 0)
    assert.match(String(r['tail']), /42/, 'tail = 输出真值')
    assert.equal(r['tailTruncated'], false)
    assert.match(String(r['note']), /正常结束/)
    assert.match(String((resultsOf(env, 'run-1'))['note']), /bash_output/, 'bash_run 返回提示指向 bash_output')
    const pendingTools = env.pushes.filter((m) => m.topic === 'push:authz-pending').map((m) => (m.payload as Record<string, unknown>)['tool'])
    assert.equal(pendingTools.includes('bash_output'), false, 'bash_output 读面直判——零人审弹窗')
  } finally {
    shutdown(env.svc)
  }
})

test('zb42-3 有界等待：waitMs=0 立即返回 running 与当前尾部；waitMs 足够则等到结束拿到结果', async () => {
  const slow = 'node -e "setTimeout(function(){console.log(\'DONE-SLOW\')},700)"'
  const env = await makeEnv(
    parentModel([
      { tool: 'bash_run', id: 'run-a', args: { command: slow } },
      { tool: 'bash_run', id: 'run-b', args: { command: slow } },
      (h) => ({ tool: 'bash_output', id: 'out-nowait', args: { taskId: taskIds(h)[0]!, waitMs: 0 } }),
      (h) => ({ tool: 'bash_output', id: 'out-wait', args: { taskId: taskIds(h)[1]!, waitMs: 5000 } }),
      { text: '收口' },
    ]),
  )
  try {
    await sendTurn(env, '两个慢任务：一个不等、一个等')
    await turnEnded(env)
    const nowait = resultsOf(env, 'out-nowait')
    assert.equal(nowait['running'], true, 'waitMs=0：不等待，如实返回运行中')
    assert.match(String(nowait['note']), /仍在运行/)
    const waited = resultsOf(env, 'out-wait')
    assert.equal(waited['running'], false, 'waitMs 足够：等到任务结束')
    assert.match(String(waited['tail']), /DONE-SLOW/)
    assert.match(String(waited['note']), /正常结束/)
  } finally {
    shutdown(env.svc)
  }
})

test('zb42-4 尾部窗口有界（缺省 4000 / 上限 12000 / 非法值回缺省）+ 读取面已脱敏', async () => {
  const FAKE_KEY = 'sk-abcdefghijklmnopqrstuvwxyz0123456789' // secrets-scan:allow——假密钥 fixture（脱敏断言的检测靶料，非真实凭据）
  const env = await makeEnv(
    parentModel([
      { tool: 'bash_run', id: 'run-long', args: { command: 'node -e "process.stdout.write(\'BEGIN-\' + \'x\'.repeat(20000) + \'-TAIL-END\')"' } },
      { tool: 'bash_run', id: 'run-key', args: { command: `node -e "console.log('token ${FAKE_KEY} ok')"` } },
      (h) => ({ tool: 'bash_output', id: 'out-default', args: { taskId: taskIds(h)[0]! } }),
      (h) => ({ tool: 'bash_output', id: 'out-100', args: { taskId: taskIds(h)[0]!, maxChars: 100 } }),
      (h) => ({ tool: 'bash_output', id: 'out-huge', args: { taskId: taskIds(h)[0]!, maxChars: 999999 } }),
      (h) => ({ tool: 'bash_output', id: 'out-bad', args: { taskId: taskIds(h)[0]!, maxChars: 'abc', waitMs: -5 } }),
      (h) => ({ tool: 'bash_output', id: 'out-key', args: { taskId: taskIds(h)[1]! } }),
      { text: '收口' },
    ]),
  )
  try {
    await sendTurn(env, '长输出与敏感串')
    await turnEnded(env)
    const d = resultsOf(env, 'out-default')
    assert.equal(String(d['tail']).length, 4000, '缺省尾部窗口 4000 字符')
    assert.ok(String(d['tail']).endsWith('-TAIL-END'), '尾部窗口取的是末尾：保留输出结尾标记')
    assert.equal(String(d['tail']).includes('BEGIN-'), false, '头部不在窗口里（不是取开头 N 字符）')
    assert.equal(d['tailTruncated'], true, '窗口之外还有输出 = 如实标注')
    assert.equal(String(resultsOf(env, 'out-100')['tail']).length, 100)
    assert.equal(String(resultsOf(env, 'out-huge')['tail']).length, 12000, '上限 12000——超大值不 fail-open 到无界')
    const bad = resultsOf(env, 'out-bad')
    assert.equal(String(bad['tail']).length, 4000, 'maxChars 非法 → 回缺省')
    assert.match(String(bad['note']), /正常结束|仍在运行/, 'waitMs 非法 → 回 0 不抛')
    const key = resultsOf(env, 'out-key')
    assert.equal(String(key['tail']).includes(FAKE_KEY), false, '读取面过内核 redact（K-FS-4）')
    assert.match(String(key['tail']), /sk-a\*\*\*\*6789/)
  } finally {
    shutdown(env.svc)
  }
})

test('zb42-5 只读策略：bash_output 放行（读面语义）——失败成因是「任务不存在」而非 authorization-denied', async () => {
  const env = await makeEnv(parentModel([{ tool: 'bash_output', id: 'out-ghost', args: { taskId: 'BK-ghost' } }, { text: '收口' }]))
  try {
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'readonly' })
    await sendTurn(env, '只读模式下回读一个不存在的任务')
    await turnEnded(env)
    const r = resultsOf(env, 'out-ghost')
    assert.match(String(r['error']), /后台任务不存在/, '越过了只读硬拒——落到工具自身的 fail-visible')
    assert.notEqual(r['error'], 'authorization-denied', '只读策略不拦读面')
  } finally {
    shutdown(env.svc)
  }
})

// ────────────── 项二：子 Agent 汇合 ──────────────

test('zb42-6 汇合摘要组装：尾优先——末条结论必留、装不下的头部过程输出省略并标注；单条超长留尾；短摘要逐字节不变', () => {
  const short = ['过程一', '过程二', '结论：完成']
  assert.deepEqual(assembleSummary(short), { summary: '过程一\n\n过程二\n\n结论：完成', truncated: false, totalChars: 3 + 3 + 5, droppedMessages: 0 })
  assert.deepEqual(assembleSummary([]), { summary: '', truncated: false, totalChars: 0, droppedMessages: 0 })

  const filler = (n: number): string[] => Array.from({ length: n }, (_, i) => `过程 ${i + 1}：${'调'.repeat(2990)}`)
  const conclusion = `结论：${'结'.repeat(2996)}`
  const msgs = [...filler(5), conclusion]
  const a = assembleSummary(msgs)
  assert.equal(a.truncated, true)
  assert.ok(a.summary.endsWith(conclusion), '末条结论整条保留在尾部')
  assert.ok(a.droppedMessages >= 1, '装不下的头部过程输出被省略')
  assert.ok(a.summary.startsWith(`…（前 ${a.droppedMessages} 条过程输出已省略`), '省略显性标注条数')
  assert.match(a.summary, /subagent_read/, '标注指向全文读取面')
  assert.ok(a.summary.length <= SUBAGENT_SUMMARY_MAX_CHARS, '截断态总长不超上限')
  assert.equal(a.totalChars, msgs.reduce((n, s) => n + s.length, 0))
  // 旧口径对照：旧实现取头部 4000 字符——结论不在其中（长任务实战缺口二的直接成因）
  const raw = msgs.join('\n\n')
  assert.equal(raw.slice(0, 4000).includes(conclusion.slice(0, 40)), false)
  assert.ok(SUBAGENT_SUMMARY_MAX_CHARS > 4000, '上限已放宽')

  const one = ['头' + '长'.repeat(5000)]
  const b = assembleSummary(one, 1000)
  assert.equal(b.truncated, true)
  assert.ok(b.summary.includes('仅保留尾部'))
  assert.ok(b.summary.endsWith(one[0]!.slice(-800)), '单条超长：尾部保留')
  assert.ok(b.summary.length <= 1000)
  assert.equal(b.droppedMessages, 0)
})

test('zb42-7 汇合如实两态：子回合 max-tokens → ok:false + 成因提示（不再 ok:true 空摘要）；正常收口但零输出同为 ok:false；父链 join 叙事带 ok / emptySummary / usage', async () => {
  const root = makeWorkspace('join-honest')
  const partial = '已经读到一部分内容，接下来'
  const svc = createHostService({
    userDataDir: tmpDir('ud'),
    authzTimeoutMs: 120_000,
    modelFnOverride: parentModel([
      { tool: 'subagent_spawn', id: 'sp-len', args: { task: '调研并给结论（会被截断）', id: 'SA-LEN' } },
      { tool: 'subagent_spawn', id: 'sp-empty', args: { task: '调研但什么都不说', id: 'SA-EMPTY' } },
      { tool: 'subagent_join', id: 'jn-len', args: { id: 'SA-LEN' } },
      { tool: 'subagent_join', id: 'jn-empty', args: { id: 'SA-EMPTY' } },
      { tool: 'subagent_read', id: 'rd-len', args: { id: 'SA-LEN' } },
      { text: '收口' },
    ]),
    childModelFnOverride: childModel({
      'SA-LEN': [{ text: partial, stop: 'length' }],
      'SA-EMPTY': [{ text: '' }],
    }),
  })
  const pushes: PushMessage[] = []
  autoAuthz(svc, pushes)
  const w = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: w.id })) as { sessionId: string }
  try {
    await svc.dispatch('turn:send', { workspaceId: w.id, sessionId: sess.sessionId, text: '派生两个子 Agent' })
    await waitTurnEnd(svc, w.id, sess.sessionId, (e) => (e.meta as Record<string, unknown>)?.['reason'] === 'completed', 20_000)
    const parent = chainEvents(root, sess.sessionId)

    const len = chainResult(parent, 'jn-len')
    assert.equal(len['ok'], false, 'max-tokens 收口 = 汇合失败态（如实）')
    assert.equal(len['reason'], 'max-tokens')
    assert.equal(len['summary'], partial, '已有输出的尾部照样带回')
    assert.match(String(len['note']), /max-tokens/, '成因')
    assert.match(String(len['note']), /subagent_read/, '下一步')
    assert.equal(len['emptySummary'], undefined)
    assert.equal(typeof (len['usage'] as Record<string, unknown>)['requests'], 'number', '汇合结果带子 Agent 用量')

    const empty = chainResult(parent, 'jn-empty')
    assert.equal(empty['ok'], false, '正常收口但零输出 = 没有可用结论')
    assert.equal(empty['reason'], 'completed')
    assert.equal(empty['emptySummary'], true)
    assert.equal(empty['summary'], '')
    assert.match(String(empty['note']), /没有任何输出文本/)

    assert.equal(chainResult(parent, 'rd-len')['text'], partial, '子链全文可读')
    assert.equal(chainResult(parent, 'rd-len')['nextOffset'], null)

    const joins = systemPayloads(parent, 'subagent/join')
    assert.equal(joins.length, 2)
    assert.equal(joins[0]!['ok'], false, '父链叙事如实记 ok:false')
    assert.equal(joins[1]!['emptySummary'], true)
    assert.equal(typeof (joins[0]!['usage'] as Record<string, unknown>)['requests'], 'number', '用量随汇合落父链')

    // 以值返回、不抛错：工具结果无 error 键，父回合照常 completed（不触发重复失败熔断）
    for (const id of ['jn-len', 'jn-empty']) {
      const e = parent.filter((x) => x['kind'] === 'toolResult' && payloadOf(x)['id'] === id).at(-1)!
      assert.equal('error' in payloadOf(e), false, `${id} 不以工具失败形态落链`)
    }
    const end = parent.filter((x) => x['kind'] === 'turnEnd' && !String(x['turnId']).startsWith('authz:')).at(-1)!
    assert.equal((end['meta'] as Record<string, unknown>)['reason'], 'completed')
  } finally {
    shutdown(svc)
  }
})

test('zb42-8 subagent_read：子链全文分页（含 join 摘要之外的过程输出）+ filesRead；跨运行按 id 回读；别人的子链不可读', async () => {
  const root = makeWorkspace('read')
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
  writeFileSync(join(root, 'src', 'b.ts'), 'export const b = 2\n', 'utf8')
  const userData = tmpDir('ud')
  // 过程一超长（单条 > 上限）→ join 摘要省略它；subagent_read 仍可分页读到
  const t1 = '过程一：' + '甲'.repeat(13000)
  const t2 = '过程二：' + '乙'.repeat(300)
  const conclusion = '结论：两处调用点都要改'
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: parentModel([
      { tool: 'subagent_spawn', id: 'sp-1', args: { task: '调研 src/a.ts 与 src/b.ts', id: 'SA-R1' } },
      { tool: 'subagent_join', id: 'jn-1', args: { id: 'SA-R1' } },
      { tool: 'subagent_read', id: 'rd-1', args: { id: 'SA-R1', offsetChars: 4, maxChars: 100 } },
      { text: '收口' },
    ]),
    childModelFnOverride: childModel({
      'SA-R1': [
        { tool: 'fs_read', args: { path: 'src/a.ts' }, text: t1 },
        { tool: 'fs_read', args: { path: 'src/b.ts' }, text: t2 },
        { text: conclusion },
      ],
    }),
  })
  const pushes: PushMessage[] = []
  autoAuthz(svc, pushes)
  const w = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: w.id })) as { sessionId: string }
  await svc.dispatch('turn:send', { workspaceId: w.id, sessionId: sess.sessionId, text: '派生、汇合、再读子链' })
  await waitTurnEnd(svc, w.id, sess.sessionId, (e) => (e.meta as Record<string, unknown>)?.['reason'] === 'completed', 20_000)
  const full = [t1, t2, conclusion].join('\n\n')
  const parent = chainEvents(root, sess.sessionId)
  const joined = chainResult(parent, 'jn-1')
  assert.equal(joined['ok'], true)
  assert.equal(joined['summaryTruncated'], true, '超长过程输出被省略')
  assert.equal(String(joined['summary']).includes('甲'), false, 'join 摘要不含被省略的过程一')
  assert.ok(String(joined['summary']).endsWith(`${t2}\n\n${conclusion}`), '末条结论与其前一条保留')
  const page = chainResult(parent, 'rd-1')
  assert.equal(page['text'], '甲'.repeat(100), '分页读到 join 摘要之外的过程输出')
  assert.deepEqual([page['offsetChars'], page['nextOffset'], page['totalChars'], page['running'], page['broken']], [4, 104, full.length, false, false])
  assert.deepEqual(page['filesRead'], ['src/a.ts', 'src/b.ts'], '子 Agent 读过的文件随读面带回')
  assert.match(String(page['note']), /续读/)
  shutdown(svc)

  // 跨运行：新宿主进程面（children 表为空）——同一父会话按 id 回读子链文件；别的会话读不到
  void pushes
  const scripts: Record<string, Script> = {}
  const svc2 = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: parentModel([], scripts) })
  const pushes2: PushMessage[] = []
  autoAuthz(svc2, pushes2)
  try {
    const w2 = (await svc2.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    scripts[sess.sessionId] = [{ tool: 'subagent_read', id: 'rd-2', args: { id: 'SA-R1', maxChars: 20 } }, { text: '收口' }]
    await svc2.dispatch('session:open', { workspaceId: w2.id, sessionId: sess.sessionId })
    await svc2.dispatch('turn:send', { workspaceId: w2.id, sessionId: sess.sessionId, text: '重启后再读一次子链' })
    // 链上已有 T1 的收口——必须等到新回合 T2 自己收口
    await waitTurnEnd(svc2, w2.id, sess.sessionId, (e) => e.turnId === 'T2' && (e.meta as Record<string, unknown>)?.['reason'] === 'completed', 20_000)
    const again = chainEvents(root, sess.sessionId)
    const r2 = chainResult(again, 'rd-2')
    assert.equal(r2['text'], full.slice(0, 20), '跨运行回读：同一份子链文本')
    assert.equal(r2['nextOffset'], 20)
    assert.equal(r2['running'], false)

    const foreign = (await svc2.dispatch('session:create', { workspaceId: w2.id })) as { sessionId: string }
    scripts[foreign.sessionId] = [{ tool: 'subagent_read', id: 'rd-3', args: { id: 'SA-R1' } }, { text: '收口' }]
    await svc2.dispatch('turn:send', { workspaceId: w2.id, sessionId: foreign.sessionId, text: '读别人的子链' })
    await waitTurnEnd(svc2, w2.id, foreign.sessionId, (e) => (e.meta as Record<string, unknown>)?.['reason'] === 'completed', 20_000)
    assert.match(String(chainResult(chainEvents(root, foreign.sessionId), 'rd-3')['error']), /CAR-E-SUBAGENT-UNKNOWN/, '子链归属校验——别人的子链不可读')
  } finally {
    shutdown(svc2)
  }
})

// ────────────── 项二（续轮驱动器）：子 Agent 用量入预算与汇总 ──────────────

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
const closeMax = (c: Chain, t: string) => c.add('turnEnd', t, null, { reason: 'error', detail: 'max-steps' })
const S = (patch: Record<string, unknown> = {}, budget: Record<string, unknown> = {}): run.ContinuationSettings =>
  run.sanitizeContinuationSettings({ ...run.factoryContinuationSettings(), ...patch, budget: { ...run.factoryContinuationSettings().budget, ...budget } })
const joined = (c: Chain, t: string, reason: string, usage?: Record<string, number>) =>
  c.add('system', t, { type: 'subagent/join', subagentId: 'sa1', reason, steps: 3, summaryChars: 10, ...(usage ? { usage } : {}) })

test('zb42-9 子 Agent 用量入 Run：请求预算与用量合计含子 Agent、收口汇总带 subagent；步数仍为主链口径；旧叙事（无 usage 键）不变', () => {
  const usage = { requests: 12, input: 3400, output: 500, cacheRead: 200, cacheCreation: 0 }
  const withUsage = chain()
  withUsage.add('user', 'T1', '做任务')
  call(withUsage, 'T1', 'subagent_spawn', { task: 't', id: 'sa1' })
  call(withUsage, 'T1', 'subagent_join', { id: 'sa1' }, { ok: true, summary: 'x' })
  joined(withUsage, 'T1', 'completed', usage)
  closeMax(withUsage, 'T1')
  const r = run.runOf(withUsage.events, 'T1')
  assert.equal(r.stepsTotal, 2, '步数 = 主链请求口径（不变）')
  assert.equal(r.requests, 12, '请求数预算含子 Agent 的 12 次请求（本合成链主链无 usage 事实 = 0）')
  assert.deepEqual(r.usage, { input: 3400, output: 500, cacheRead: 200, cacheCreation: 0, requests: 12 }, '用量合计含子 Agent')
  assert.deepEqual(r.summary.subagent, { joined: 1, requests: 12, input: 3400, output: 500 })

  // 失败的汇合（max-tokens）同样消耗——计入用量，但不算进展（既有 M12 口径）
  joined(withUsage, 'T1', 'max-tokens', { requests: 3, input: 900, output: 0, cacheRead: 0, cacheCreation: 0 })
  const r2 = run.runOf(withUsage.events, 'T1')
  assert.deepEqual([r2.requests, r2.summary.subagent.joined, r2.summary.subagent.requests], [15, 2, 15])

  // 预算裁决：请求数上限 15 → 止损 budget-requests；上限 16 → 续轮（now 取链上时刻——墙钟维不干扰）
  const close = closeFactOf(withUsage.events.filter((e) => e.kind === 'turnEnd').at(-1))!
  const stop = run.checkpointDecide(withUsage.events, close, S({}, { maxRequests: 15 }), BASE_TS + 10_000)
  assert.equal(stop.kind, 'stop')
  assert.equal(stop.kind === 'stop' ? stop.code : null, 'budget-requests')
  assert.match(stop.kind === 'stop' ? String(stop.message) : '', /15\/15 次请求/)
  assert.equal(run.checkpointDecide(withUsage.events, close, S({}, { maxRequests: 16 }), BASE_TS + 10_000).kind, 'continue')

  // 旧链：join 叙事无 usage 键——零加法（计数不变；零汇合的汇总不出 subagent 键 = 叙事形态与此前一致）
  const legacy = chain()
  legacy.add('user', 'T1', '做任务')
  call(legacy, 'T1', 'subagent_join', { id: 'sa1' }, { ok: true, summary: 'x' })
  joined(legacy, 'T1', 'completed')
  closeMax(legacy, 'T1')
  const l = run.runOf(legacy.events, 'T1')
  assert.deepEqual([l.requests, l.stepsTotal, l.usage.requests, 'subagent' in l.summary], [0, 1, 0, false])
})

// ────────────── 项一：交付物催办 ──────────────

/** 一轮 Run：待办声明一行 + 若干写类调用 → 交付物视图 */
function deliverableAfter(row: string | null, ops: Array<[tool: string, path: string]>): run.DeliverableView {
  const c = chain()
  c.add('user', 'T1', '做任务')
  call(c, 'T1', 'fs_read', { path: 'a.ts' })
  if (row) todoWrite(c, 'T1', [['调研代码', 'done'], [row, 'in_progress']])
  for (const [tool, path] of ops) call(c, 'T1', tool, { path, content: 'x' })
  closeMax(c, 'T1')
  return run.runOf(c.events, 'T1').deliverable
}

test('zb42-10 交付物判据：声明取最近待办里的「交付物：<路径>」；写出 = 链上成功写入（归一比较）或该条待办已勾完成', () => {
  assert.deepEqual(deliverableAfter(null, []), { state: 'none', path: null }, '没声明 = none')
  assert.deepEqual(deliverableAfter('调研代码', []), { state: 'none', path: null }, '没有冒号的「交付物」字样不算声明')
  assert.deepEqual(deliverableAfter('交付物：docs/x.md', []), { state: 'pending', path: 'docs/x.md' }, '已声明未写出 = pending')
  assert.deepEqual(deliverableAfter('交付物：docs/x.md', [['fs_write', 'docs/other.md']]), { state: 'pending', path: 'docs/x.md' }, '写了别的文件不算')
  assert.deepEqual(deliverableAfter('交付物：docs/x.md', [['fs_write', 'docs/x.md']]), { state: 'written', path: 'docs/x.md' })
  assert.deepEqual(deliverableAfter('交付物：docs/x.md', [['fs_write', '.\\docs\\x.md']]), { state: 'written', path: 'docs/x.md' }, '反斜杠 / ./ 前缀归一')
  assert.deepEqual(deliverableAfter('交付物：docs/x.md', [['fs_write', 'D:\\ws\\docs\\x.md']]), { state: 'written', path: 'docs/x.md' }, '绝对路径按后缀匹配')
  assert.deepEqual(deliverableAfter('交付物：docs/x.md', [['fs_write', 'Docs/X.md']]), { state: 'written', path: 'docs/x.md' }, '不分大小写')
  assert.deepEqual(deliverableAfter('交付物: `src/a.ts`（初稿）', [['fs_write', 'src/a.ts']]), { state: 'written', path: '`src/a.ts`（初稿）'.replace('（初稿）', '') }, '英文冒号 + 反引号包裹也可声明')
  assert.deepEqual(deliverableAfter('交付物：docs/x.md', [['fs_write', 'docs/x.md'], ['fs_delete', 'docs/x.md']]), { state: 'pending', path: 'docs/x.md' }, '写出后又删除 = 回到未写出')

  // 待办自报：声明条目勾成 done 而链上无该路径写入（如经 shell 写入——链上无法归因）= 视为已写出
  const c = chain()
  c.add('user', 'T1', '做任务')
  todoWrite(c, 'T1', [['交付物：docs/x.md', 'done']])
  closeMax(c, 'T1')
  assert.deepEqual(run.runOf(c.events, 'T1').deliverable, { state: 'written', path: 'docs/x.md' })

  // 多条声明取最后一条；最近一次待办删掉了声明 = none（即便早先写过）
  const d = chain()
  d.add('user', 'T1', '做任务')
  todoWrite(d, 'T1', [['交付物：docs/a.md', 'in_progress'], ['交付物：docs/b.md', 'pending']])
  call(d, 'T1', 'fs_write', { path: 'docs/a.md', content: 'x' })
  todoWrite(d, 'T1', [['收尾', 'in_progress']])
  closeMax(d, 'T1')
  assert.deepEqual(run.runOf(d.events, 'T1').deliverable, { state: 'none', path: null })
  const e = chain()
  e.add('user', 'T1', '做任务')
  todoWrite(e, 'T1', [['交付物：docs/a.md', 'in_progress'], ['交付物：docs/b.md', 'pending']])
  closeMax(e, 'T1')
  assert.deepEqual(run.runOf(e.events, 'T1').deliverable, { state: 'pending', path: 'docs/b.md' }, '多条声明取最后一条')
})

test('zb42-11 续轮提示注入：未声明 → 要求声明；未写出 → 如实报告；预算过半 → 强制先写初稿；已写出 → 一句确认；三参形态不变', () => {
  const decide = (body: (c: Chain, t: string) => void, settings = S()): run.Verdict => {
    const c = chain()
    c.add('user', 'T1', '做任务')
    call(c, 'T1', 'fs_read', { path: 'a.ts' })
    body(c, 'T1')
    closeMax(c, 'T1')
    return run.checkpointDecide(c.events, closeFactOf(c.events.at(-1))!, settings, BASE_TS + 10_000)
  }
  const promptOf = (v: run.Verdict): string => (v.kind === 'continue' ? v.prompt : `（非续轮：${v.kind}）`)
  const half = S({}, { maxRounds: 2 }) // 第 1/2 轮 = 50% → 过半

  const none = promptOf(decide(() => {}))
  assert.match(none, /声明最终交付物/)
  assert.doesNotMatch(none, /预算已过半|初稿/)
  assert.match(promptOf(decide(() => {}, half)), /尚未声明交付物且预算已过半.*初稿.*不要开始新的调研/)

  const pending = promptOf(decide((c, t) => todoWrite(c, t, [['交付物：docs/x.md', 'in_progress']])))
  assert.match(pending, /交付物 docs\/x\.md 尚未写出/)
  assert.doesNotMatch(pending, /预算已过半/)
  assert.match(pending, /应先写出初稿/)
  const forced = promptOf(decide((c, t) => todoWrite(c, t, [['交付物：docs/x.md', 'in_progress']]), half))
  assert.match(forced, /交付物 docs\/x\.md 尚未写出且预算已过半：本轮第一件事是把已有结论写成初稿/)
  assert.match(forced, /不要开始新的调研/)

  const written = promptOf(decide((c, t) => {
    todoWrite(c, t, [['交付物：docs/x.md', 'done']])
    call(c, t, 'fs_write', { path: 'docs/x.md', content: 'x' })
  }, half))
  assert.match(written, /交付物 docs\/x\.md 已写出。$/)
  assert.doesNotMatch(written, /初稿|预算已过半/)

  // 续轮提示仍以 [自动续跑 开头、三条既有指令在；三参形态与旧版逐字节一致且 ≤ 200 字
  assert.ok(none.startsWith('[自动续跑 · 第 2 轮]'))
  for (const s of ['不要假设先前的叙述仍然成立', '先核对已完成的工作', '仅当确实需要用户裁决']) assert.ok(none.includes(s), s)
  const base = run.continuationPrompt('max-steps', 3, null)
  assert.equal(base, run.continuationPrompt('max-steps', 3, null, null, false), '缺省不传催办参数 = 三参形态逐字节一致')
  assert.ok(base.length <= 200)
  assert.equal(run.continuationPrompt('max-steps', 3, { done: 2, total: 5, current: '写测试' }, { state: 'pending', path: 'a.md' }, true).includes('待办 2/5 已完成'), true)

  // 过半判据：四维里最紧的一维 ≥ 50%
  const b = (rounds: number, steps: number, wall: number, req: number) => ({ rounds: { used: rounds, max: 16 }, steps: { used: steps, max: 512 }, wallClock: { used: wall, max: 1000 }, requests: { used: req, max: 256 } })
  assert.equal(run.budgetOverHalf(b(1, 0, 0, 0)), false)
  assert.equal(run.budgetOverHalf(b(8, 0, 0, 0)), true, '轮次恰 50%')
  assert.equal(run.budgetOverHalf(b(1, 0, 500, 0)), true, '墙钟恰 50%')
  assert.equal(run.budgetOverHalf(b(1, 0, 499, 100)), false)
  assert.equal(run.budgetOverHalf({ rounds: { used: 99, max: 0 }, steps: { used: 0, max: 512 }, wallClock: { used: 0, max: 1000 }, requests: { used: 0, max: 256 } }), false, '上限非正的维不计')
})

// ────────────── 屏面 ──────────────

test('zb42-12 屏面：收口汇总列出子 Agent 用量（合计并入用量行）；工具卡动词与参数摘要认 bash_output / subagent_read', () => {
  const summary = {
    byTool: { bash_run: 2, subagent_join: 1 },
    failed: { total: 0, byTool: {} },
    denied: 0,
    files: 1,
    retries: 0,
    verified: 0,
    subagent: { joined: 1, requests: 30, input: 400_000, output: 9_000 },
  }
  const usage = { input: 1_200_000, output: 45_000, cacheRead: 0, cacheCreation: 0, requests: 126 }
  const budget = { rounds: { used: 1, max: 16 }, steps: { used: 96, max: 512 }, wallClock: { used: 0, max: 1 }, requests: { used: 126, max: 256 } }
  // 叙事 → 事实（checkpointOf 解析）：subagent 键可解析；旧叙事无此键 = null
  const narrative = {
    seq: 30,
    kind: 'system',
    turnId: 'T1',
    actor: 'runtime',
    ts: BASE_TS,
    payload: { type: 'turn/continuation', outcome: 'finished', runId: 'T1', round: 3, sourceTurnId: 'T3', progress: { stepsTotal: 96, toolCalls: 3, writes: 1, todo: null, elapsedMs: 0, usage }, budget, summary },
  } as unknown as Parameters<typeof rp.checkpointOf>[0]
  const parsed = rp.checkpointOf(narrative)!
  assert.ok(parsed)
  assert.deepEqual(parsed.summary?.subagent, { joined: 1, requests: 30, input: 400_000, output: 9_000 })
  const lines = rp.closingSummaryLines(parsed)
  assert.ok(lines.includes('用量（含子 Agent） in 1200.0k / out 45.0k（126 次请求）'), lines.join(' | '))
  assert.ok(lines.includes('其中子 Agent：1 次汇合 · 30 次请求 · in 400.0k / out 9000'), lines.join(' | '))

  const legacy = { ...parsed, summary: { ...parsed.summary!, subagent: null } } as rp.CheckpointFact
  const legacyLines = rp.closingSummaryLines(legacy)
  assert.ok(legacyLines.includes('用量 in 1200.0k / out 45.0k（126 次请求）'), '旧叙事：用量行措辞不变')
  assert.equal(legacyLines.some((l) => l.includes('子 Agent')), false)

  assert.equal(toolVerb('bash_output', 'running'), '回读输出中')
  assert.equal(toolVerb('bash_output', 'failed'), '输出回读失败')
  assert.equal(toolVerb('subagent_read', 'done'), '已读子链')
  assert.deepEqual(toolArgSummary('bash_output', { taskId: 'BK-1', maxChars: 100 }), { kind: 'task', text: 'BK-1', badge: '回读' })
  assert.deepEqual(toolArgSummary('subagent_read', { id: 'SA-1', offsetChars: 12 }), { kind: 'task', text: 'SA-1', badge: '读链@12' })
  assert.deepEqual(toolArgSummary('subagent_read', { id: 'SA-1' }), { kind: 'task', text: 'SA-1', badge: '读链' })
})
