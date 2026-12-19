/**
 * zb36：回合内压缩的模型生成检查点摘要（Q-CR9——《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.9；
 * §12 默认建议「是，仅回合内压缩启用」，未推翻按默认执行）。§10 T25。
 *
 * 口径：
 *  - 通道 = 旁路直调（一次性内存 log）：摘要请求不进会话主链——不留进入投影的消息，用量不计入压力事实；
 *  - 摘要输入 = 折叠区间去掉保留为原文的事件（内核 planCompaction 的 inTurn.keptSeqs）；前序摘要：钉住态
 *    （内核 1.29）各自顺延不合并；内核 ≥ 1.30（K-5）合并为一份（两态按探测分支，合并本身见 zb38）；
 *  - 失败退回：请求失败 / 空 / 超时 → 内核确定性摘要，回合不中断；
 *  - 钩子不让出：不动作与同步确定性摘要两条路同步返回（宿主「发送的同一拍请求已在途」时序不变），
 *    只有真的去等模型摘要时才返回 Promise。
 *
 * 两态：纯函数与静态门两态都跑；宿主级行为用例依赖内核 1.29 加法（钉住态跳过并注明原因，覆盖联调态执行）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import { kernelLiveSummaries, kernelPlanCompaction, kernelPruneToolResults } from '../src/host-core/turnCompact.ts'
import { factoryContinuationSettings } from '../src/host-core/continuation-run.ts'
import {
  buildCheckpointPrompt,
  CHECKPOINT_HEAD_KEEP_CHARS,
  CHECKPOINT_MAX_CHARS,
  CHECKPOINT_SECTIONS,
  CHECKPOINT_TRANSCRIPT_CHARS,
  checkpointTextOf,
  describeCheckpointFailure,
  renderCheckpointLine,
  renderCheckpointTranscript,
  type CheckpointEvent,
  type CheckpointOutcome,
} from '../src/host-core/turnCheckpoint.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

const HAS_KERNEL = kernelPlanCompaction() !== null && kernelPruneToolResults() !== null
const HAS_MERGE = kernelLiveSummaries() !== null
const needKernel = (): false | string => (HAS_KERNEL ? false : '需内核 ≥ 1.29（覆盖联调态执行；钉住态为降级形态——见 zb35-12 与 doctor 红行）')

const ev = (seq: number, kind: string, turnId: string, payload?: unknown, meta?: unknown): CheckpointEvent => ({ seq, kind, turnId, payload, meta })

// ────────────── 纯函数 ──────────────

test('zb36-1 记录行渲染：用户 / 助手 / 工具调用 / 工具结果 / 回合收口进记录；usage / 叙事 / thinking / 前序摘要不进；长结果截断、已修剪的结果留首尾', () => {
  assert.equal(renderCheckpointLine(ev(1, 'user', 'T0', '修登录 bug')), '【用户·T0】修登录 bug')
  assert.equal(renderCheckpointLine(ev(2, 'assistant', 'T0', '好的，先看日志')), '【助手·T0】好的，先看日志')
  assert.equal(renderCheckpointLine(ev(3, 'assistant', 'T0', '   ')), null, '空白助手文本不进记录')
  assert.equal(renderCheckpointLine(ev(4, 'toolCall', 'T0', { tool: 'fs_read', args: { path: 'a.ts' } })), '【工具调用·T0】fs_read {"path":"a.ts"}')
  assert.equal(renderCheckpointLine(ev(5, 'toolResult', 'T0', { id: 'c', result: { ok: 1 } })), '【工具结果·T0】{"ok":1}')
  assert.equal(renderCheckpointLine(ev(6, 'toolResult', 'T0', { id: 'c', error: 'ENOENT: no such file' })), '【工具结果·T0】错误：ENOENT: no such file')
  assert.equal(renderCheckpointLine(ev(7, 'turnEnd', 'T0', null, { reason: 'completed' })), '【回合收口·T0】completed')
  assert.equal(renderCheckpointLine(ev(8, 'turnEnd', 'T0', null, { reason: 'error', detail: 'x'.repeat(500) })), '【回合收口·T0】error：' + 'x'.repeat(200) + '…（截断，原长 500 字符）', '收口详情截到 200')
  for (const e of [ev(9, 'usage', 'T0', { input: 1 }), ev(10, 'thinking', 'T0', '想一想'), ev(11, 'system', 'T0', { type: 'turn/dispatch' }), ev(12, 'compact', 'compaction', { summary: '前序摘要' })]) {
    assert.equal(renderCheckpointLine(e), null, `${e.kind} 不进记录`)
  }
  const long = renderCheckpointLine(ev(13, 'toolResult', 'T0', { id: 'c', result: 'x'.repeat(5000) }))!
  assert.ok(long.length < 1400 && long.includes('截断，原长 5000 字符'), '逐事件截断')
  const longUser = renderCheckpointLine(ev(15, 'user', 'T0', 'u'.repeat(4000)))!
  assert.ok(longUser.length < 3200 && longUser.includes('截断，原长 4000 字符'), '用户消息截到 3000（比助手与工具记录留得多——任务描述在这里）')
  const pruned = renderCheckpointLine(ev(14, 'toolResult', 'T0', { id: 'c', result: 'A'.repeat(3000) + 'B'.repeat(2000) }), true)!
  assert.ok(pruned.startsWith('【工具结果·T0】AAA') && pruned.includes('中段已省略，原长 5000 字符') && pruned.endsWith('BBB'), '已修剪的结果保留首尾两段')
  assert.equal(CHECKPOINT_SECTIONS.length, 8)
})

test('zb36-2 执行记录总量封顶：不超封顶 = 全量；超封顶 = 开头 + 结尾，中间按整行省略并写明省略量', () => {
  const lines = Array.from({ length: 200 }, (_, i) => ev(i, 'toolCall', 'T9', { tool: 't', args: { i, pad: 'p'.repeat(400) } }))
  assert.equal(renderCheckpointTranscript(lines, 1_000_000).split('\n').length, 200, '不超封顶 = 全量')
  const capped = renderCheckpointTranscript(lines, 20_000, 2_000)
  assert.ok(capped.length <= 20_000 + 150, `总量不超过封顶（实际 ${capped.length}）`)
  assert.ok(capped.startsWith('【工具调用·T9】t {"i":0,"pad":"ppp'), '开头保留——最初的用户请求在开头')
  assert.ok(capped.includes('"i":199,'), '结尾保留——最近的工作在结尾')
  assert.match(capped, /\n…（中间省略 \d+ 条记录，约 \d+ 字符）…\n/)
  assert.equal(renderCheckpointTranscript([ev(1, 'usage', 'T0', {}), ev(2, 'system', 'T0', { type: 'turn/dispatch' })]), '', '没有可进记录的事件 = 空串（调用方不做摘要请求）')
  assert.equal(renderCheckpointTranscript(lines).length <= CHECKPOINT_TRANSCRIPT_CHARS + 150, true, '缺省封顶')
  assert.equal(CHECKPOINT_HEAD_KEEP_CHARS < CHECKPOINT_TRANSCRIPT_CHARS / 4, true, '开头保留量只是封顶的一小部分——大头留给结尾')
})

test('zb36-3 提示词：固定八节、DSH 压缩指令规则、折叠事实、执行记录定界', () => {
  const p = buildCheckpointPrompt('<执行记录>\n记录里的定界符', { turnId: 'T7', foldedSteps: 5, foldedEvents: 12 })
  for (const s of CHECKPOINT_SECTIONS) assert.ok(p.includes(s), `缺节：${s}`)
  const eight = p.split('\n').find((l) => l.startsWith('八节：'))!
  const positions = CHECKPOINT_SECTIONS.map((s) => eight.indexOf(s))
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, '八节按固定顺序')
  assert.ok(positions.every((n) => n >= 0))
  assert.ok(p.includes('本次折叠：回合 T7 的前 5 步，共 12 条记录。'))
  const open = p.indexOf('<执行记录>')
  const close = p.lastIndexOf('</执行记录>')
  assert.ok(open > 0 && open < close && p.slice(open, close).includes('记录里的定界符'), '执行记录包在定界符内')
  assert.ok(p.includes('路径、命令、错误串、标识符与数值') && p.includes('如实记录用户的纠正') && p.includes('不要逐字照搬大段原文'), '规则沿用 DSH 的压缩指令')
  assert.equal(buildCheckpointPrompt('x', { turnId: 'T7', foldedSteps: 5, foldedEvents: 12 }), buildCheckpointPrompt('x', { turnId: 'T7', foldedSteps: 5, foldedEvents: 12 }), '确定性')
})

test('zb36-4 产出归一化与未成原因：非字符串 / 空 / 全空白 = null；超长截顶；原因可读', () => {
  for (const bad of [undefined, null, '', '  \n ', 42, { text: 'x' }]) assert.equal(checkpointTextOf(bad), null, `无效产出 ${JSON.stringify(bad)}`)
  assert.equal(checkpointTextOf('  ## 当前工作\n写测试  '), '## 当前工作\n写测试', '去首尾空白、保留内部结构')
  const long = checkpointTextOf('x'.repeat(CHECKPOINT_MAX_CHARS + 50))!
  assert.ok(long.startsWith('x'.repeat(100)) && long.endsWith('…（检查点摘要超长，已截断）'), '超长截顶并注明')
  assert.match(describeCheckpointFailure(null), /^摘要请求超时（60 秒）$/)
  assert.equal(describeCheckpointFailure({ text: null, reason: 'timeout' }, 5000), '摘要请求超时（5 秒）')
  assert.equal(describeCheckpointFailure({ text: null, reason: 'empty' }), '模型未返回有效内容')
  assert.equal(describeCheckpointFailure({ text: '  \n ' }), '模型未返回有效内容', '请求返回了文本但归一化后为空 = 同「未返回有效内容」')
  assert.equal(describeCheckpointFailure({ text: null, reason: 'failed', detail: 'HTTP 500' }), '摘要请求失败：HTTP 500')
  assert.equal(describeCheckpointFailure({ text: null, reason: 'failed' }), '摘要请求失败', '没有详情时不成「失败：」')
  assert.equal(describeCheckpointFailure({ text: null, reason: 'failed', detail: 'e'.repeat(500) }).length < 220, true, '失败详情截到 200')
})

test('zb36-5 接线静态门：钩子只在等模型摘要时返回 Promise；摘要经内核缝注入；service 旁路通道；渲染行', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
  const handle = read('../src/host-core/session-handle.ts')
  assert.match(handle, /private beforeStepCheck\(turnId: string\): void \| Promise<void>/)
  assert.match(handle, /return typeof compacted === 'boolean' \? undefined : compacted\.then/, '不动作 / 同步确定性摘要都不让出')
  assert.match(handle, /if \(!this\.deps\.checkpointRequest \|\| !planFn\) \{/, '无通道 = 确定性摘要')
  assert.match(handle, /\.\.\.\(text \? \{ summarize: \(\) => text \} : \{\}\)/, '模型摘要经内核摘要缝注入；未成不注入 = 内核确定性摘要')
  assert.match(handle, /private recoverFromContextLimit\(turnId: string, _err: unknown\): boolean \| Promise<boolean>/, '超窗恢复同样可等模型摘要')
  const service = read('../src/host-core/service.ts')
  assert.equal(service.split('checkpointRequest: checkpointRequestFor(workspaceId, sessionId, runtime)').length - 1, 2, '创建与续写两处都注入通道')
  assert.match(service, /if \(!runtime \|\| opts\.modelFnOverride\) return undefined/, '模型未装配 / 测试覆盖 = 通道缺席')
  assert.match(service, /currentTurnId: \(\) => 'compaction',\r?\n\s+currentModel: \(\) => handle\?\.sessionModel \?\? '',\r?\n\s+toolDefs: \[\],/, '旁路直调：独立回合号、会话现用模型、工具面空')
  const app = read('../src/renderer/App.tsx')
  assert.match(app, /p\['outcome'\] === 'checkpoint'/)
  assert.match(app, /检查点摘要由模型生成（输入 /)
  assert.match(app, /已用确定性摘要：/)
})

// ────────────── 宿主级（真实 SessionHandle + 假模型 + 假摘要通道） ──────────────

interface Env {
  h: SessionHandle
  /** 每次模型调用时刻的链上事件数（= 该次请求快照的边界） */
  calls: number[]
  requests: Array<{ prompt: string; aborted: () => boolean }>
}
interface Opts {
  /** 模型步数（缺省 3） */
  steps?: number
  /** 每步落链的用量 input（缺省 85_000——窗口 100k 的 85%，过 80% 线） */
  usageInput?: number
  /** 这些调用序（从 1 起）抛疑似超窗 */
  throwAt?: number[]
  /** 检查点摘要通道（假）；缺席 = 无通道 */
  request?: (prompt: string, signal: { aborted: boolean }) => Promise<CheckpointOutcome | null>
  checkpointTimeoutMs?: number
  /** 全新会话：T1 之前没有历史回合 */
  noHistory?: boolean
}
const MODEL_TEXT = [
  '## 主要请求与意图', '整理发票目录', '## 关键技术概念', '（无）', '## 文件与代码', 'invoices/a.csv（1 行）',
  '## 错误与修复', '（无）', '## 待办事项', '（无）', '## 当前工作', '已读完 a.csv', '## 下一步', '继续', '## 关键背景', '（无）',
].join('\n')

async function makeEnv(opts: Opts): Promise<Env> {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb36-'))
  const env = { calls: [], requests: [] } as Env
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: 100_000,
    compactionCfg: { enabled: true, protectLastTurns: 4 },
    // 本文件只验证回合内压缩的摘要通道：关闭连续执行，不让驱动器因未完成待办续轮
    continuationSettings: () => ({ ...factoryContinuationSettings(), mode: 'off' }),
    ...(opts.request
      ? {
          checkpointRequest: async (prompt: string, signal: { aborted: boolean }) => {
            env.requests.push({ prompt, aborted: () => signal.aborted })
            return opts.request!(prompt, signal)
          },
        }
      : {}),
    ...(opts.checkpointTimeoutMs !== undefined ? { checkpointTimeoutMs: opts.checkpointTimeoutMs } : {}),
  }
  env.h = SessionHandle.createFresh({ sessionId: 'S-zb36', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  if (!opts.noHistory) {
    env.h.log.append('user', 'user', 'T0', '旧任务：整理发票')
    env.h.log.append('model', 'assistant', 'T0', '先看一下目录')
    env.h.log.append('model', 'toolCall', 'T0', { id: 'c0', tool: 'fs_read', args: { path: 'invoices/a.csv' } })
    env.h.log.append('plugin', 'toolResult', 'T0', { id: 'c0', result: 'date,amount\n2026-01-01,100' })
    env.h.log.append('model', 'assistant', 'T0', '共 1 行')
    env.h.log.append('runtime', 'turnEnd', 'T0', null, { reason: 'completed' })
  }
  let calls = 0
  const maxSteps = opts.steps ?? 3
  const throwAt = new Set(opts.throwAt ?? [])
  env.h.attachModelFn(async () => {
    calls++
    env.calls.push(env.h.log.events.length)
    if (throwAt.has(calls)) throw await overWindowError()
    const t = env.h.currentTurnId()
    env.h.log.append('runtime', 'usage', t, {
      model: 'test-model', adapterId: 'openai-compat',
      input: opts.usageInput ?? 85_000, output: 12, cacheRead: 0, cacheCreation: 0, providerRaw: {},
    })
    if (calls < maxSteps) {
      return { stopReason: 'toolUse', toolCalls: [{ id: `c${calls}`, tool: 'todo_write', args: { todos: [{ content: `第 ${calls} 步`, status: 'in_progress' }] } }] } as HostModelStep
    }
    return { stopReason: 'stop', text: '完成', secretsRedacted: 0 } as HostModelStep
  })
  return env
}

/** 内核的疑似超窗错误（与 llm.ts 的 4xx 分型同形——类实例取自内核 dist，保证 instanceof 成立） */
async function overWindowError(): Promise<Error> {
  const file = join(fileURLToPath(new URL('..', import.meta.url)), 'node_modules', '@lqc123qwe', 'car-runtime', 'dist', 'runtime-core', 'errors.js')
  const mod = (await import(pathToFileURL(file).href)) as { CarM8Error: new (...a: unknown[]) => Error }
  return new mod.CarM8Error('B080001', 'CAR-E-LLM-UNREACHABLE', 'provider HTTP 400：context length exceeded', undefined, true, 'context-limit-suspect')
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function waitUntil(fn: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 6000
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(10)
  }
}
async function run(env: Env): Promise<void> {
  env.h.sendTurn('当前任务')
  for (let i = 0; i < 600 && env.h.busy; i++) await sleep(10)
  await sleep(30)
}
const payloadOf = (e: { payload?: unknown }) => (e.payload ?? {}) as Record<string, unknown>
const compactsOf = (env: Env) => env.h.log.events.filter((e) => e.kind === 'compact')
const notesOf = (env: Env, outcome: string) => env.h.log.events.filter((e) => e.kind === 'system' && payloadOf(e)['type'] === 'context/compact' && payloadOf(e)['outcome'] === outcome)
const endOf = (env: Env) => env.h.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === 'T1')!

test('zb36-6 模型检查点摘要（Q-CR9 / T25）：折叠区间渲染成执行记录 → 旁路请求 → 摘要经内核缝落链；摘要请求不进主链、其用量不触发再压缩', { skip: needKernel() }, async () => {
  const env = await makeEnv({
    steps: 4,
    request: async () => ({ text: `  ${MODEL_TEXT}\n`, usage: { input: 1200, output: 80 } }),
  })
  try {
    await run(env)
    const events = env.h.log.events
    assert.equal(env.requests.length, 1, '只请求一次（其后整回合保护 = 无可折叠区间，不发请求）')
    const prompt = env.requests[0]!.prompt
    assert.ok(prompt.includes('【用户·T0】旧任务：整理发票'))
    assert.ok(prompt.includes('【工具调用·T0】fs_read {"path":"invoices/a.csv"}'))
    assert.ok(prompt.includes('【工具结果·T0】date,amount\n2026-01-01,100'), '工具结果内容进记录（字符串结果按原文渲染——确定性摘要完全没有的部分）')
    assert.ok(prompt.includes('【回合收口·T0】completed'))
    assert.equal(prompt.includes('当前任务'), false, '本回合用户原话保留为活消息——不进摘要输入')
    assert.ok(prompt.includes('本次折叠：回合 T1 的前 0 步'))
    const compacts = compactsOf(env)
    assert.equal(compacts.length, 1, '4 步内不重复压缩：压缩后下一条用量落地前陈旧；新用量过线时整回合保护 = 无可折叠区间')
    const cp = payloadOf(compacts[0]!)
    assert.deepEqual([cp['mode'], cp['turnId'], cp['compactedSteps']], ['in-turn', 'T1', 0])
    const summary = String(cp['summary'])
    assert.ok(summary.startsWith('[回合内压缩摘要] 回合 T1'), '内核头行在前')
    assert.ok(summary.endsWith(MODEL_TEXT), '模型摘要（已归一化）在后')
    assert.equal(summary.includes('旧任务'), false, '模型摘要生效时不再拼确定性摘要')
    assert.ok(compacts[0]!.seq < env.calls[1]!, '落在第 2 步请求快照之前')
    assert.deepEqual(payloadOf(notesOf(env, 'checkpoint')[0]!), { type: 'context/compact', outcome: 'checkpoint', source: 'model', chars: MODEL_TEXT.length, usage: { input: 1200, output: 80 } }, '摘要请求的用量在此落链（它不在主链的 usage 事件里）')
    assert.equal(events.filter((e) => e.kind === 'usage').length, env.calls.length, 'T25：主链上只有模型步的 usage——摘要请求的用量不进主链')
    const atStep2 = env.h.log.deriveMessages(env.calls[1]!)
    assert.equal(atStep2.filter((m) => m.role === 'system' && String(m.content).includes('## 下一步')).length, 1, '模型摘要以 system 消息进入下一步请求（恰一条）')
    assert.equal(atStep2.some((m) => m.role === 'user' && m.content === '当前任务'), true, '用户原话仍是活消息')
    assert.equal(atStep2.some((m) => m.role === 'assistant' && m.content === '共 1 行'), false, '被折叠的 T0 原文不再出现')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
    const meta = (endOf(env).meta ?? {}) as Record<string, unknown>
    assert.deepEqual([meta['reason'], 'beforeStepFailed' in meta], ['completed', false], '摘要路径不算钩子失败')
  } finally { env.h.close() }
})

test('zb36-7 失败退回（§13.9）：请求抛错 / 返回空 / 返回 null / 超时 → 内核确定性摘要，回合不中断，原因上屏', { skip: needKernel() }, async () => {
  const cases: Array<{ name: string; request: NonNullable<Opts['request']>; timeoutMs?: number; why: RegExp }> = [
    { name: '抛错', request: async () => { throw new Error('网络抖动') }, why: /^摘要请求失败：网络抖动$/ },
    { name: '空白文本', request: async () => ({ text: '   \n ' }), why: /^模型未返回有效内容$/ },
    { name: 'null', request: async () => null, why: /^模型未返回有效内容$/ },
    {
      name: '超时', timeoutMs: 80, why: /^摘要请求超时/,
      request: (_prompt, signal) => new Promise((_resolve, reject) => {
        const timer = setInterval(() => { if (signal.aborted) { clearInterval(timer); reject(new Error('aborted')) } }, 5)
      }),
    },
  ]
  for (const c of cases) {
    let sawAborted = false
    const env = await makeEnv({ steps: 2, checkpointTimeoutMs: c.timeoutMs, request: c.request })
    try {
      await run(env)
      const compacts = compactsOf(env)
      assert.equal(compacts.length, 1, `${c.name}：仍完成了一次压缩`)
      const summary = String(payloadOf(compacts[0]!)['summary'])
      assert.ok(summary.startsWith('[回合内压缩摘要] 回合 T1') && summary.includes('[T0] 用户：旧任务：整理发票'), `${c.name}：退回内核确定性摘要`)
      assert.equal(summary.includes('## 下一步'), false)
      const note = notesOf(env, 'checkpoint')
      assert.equal(note.length, 1, `${c.name}：退回留痕`)
      assert.deepEqual([payloadOf(note[0]!)['source'], payloadOf(note[0]!)['usage']], ['deterministic', undefined])
      assert.match(String(payloadOf(note[0]!)['reason']), c.why)
      assert.equal((endOf(env).meta as Record<string, unknown>)['reason'], 'completed', `${c.name}：回合不中断`)
      sawAborted = env.requests[0]!.aborted()
    } finally { env.h.close() }
    if (c.name === '超时') assert.equal(sawAborted, true, '超时经信号面传到请求侧（在途请求据此中断）')
  }
})

test('zb36-8 钩子不让出：无摘要通道 = 同步确定性摘要；有通道但未过线 = 不动作——首个请求都与发送同拍', { skip: needKernel() }, async () => {
  const plain = await makeEnv({ steps: 2 })
  try {
    plain.h.sendTurn('当前任务')
    assert.equal(plain.calls.length, 1, '无通道：步前检查同步返回，首个请求与发送同拍')
    await waitUntil(() => !plain.h.busy, '收口')
    const compacts = compactsOf(plain)
    assert.equal(compacts.length, 1)
    assert.ok(String(payloadOf(compacts[0]!)['summary']).includes('[T0] 用户：旧任务：整理发票'), '确定性摘要')
    assert.deepEqual(notesOf(plain, 'checkpoint'), [], '没有摘要请求 = 没有 checkpoint 留痕')
  } finally { plain.h.close() }
  const under = await makeEnv({ steps: 2, usageInput: 50_000, request: async () => ({ text: MODEL_TEXT }) })
  try {
    under.h.sendTurn('当前任务')
    assert.equal(under.calls.length, 1, '未过线：不动作，不让出')
    await waitUntil(() => !under.h.busy, '收口')
    assert.deepEqual([under.requests.length, compactsOf(under).length], [0, 0])
  } finally { under.h.close() }
})

test('zb36-9 摘要请求进行中被用户停止：请求侧收到取消、不再压缩、回合按停止收口（不留半截事件）', { skip: needKernel() }, async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const env = await makeEnv({
    steps: 3,
    request: async () => { await gate; return { text: MODEL_TEXT } },
  })
  try {
    env.h.sendTurn('当前任务')
    await waitUntil(() => env.requests.length === 1, '摘要请求进行中')
    assert.equal(env.h.busy, true, '内核在等钩子（K-1 等待 Promise）')
    assert.equal(env.h.abortTurn(), 'aborted')
    assert.equal(env.requests[0]!.aborted(), true, '停止经信号面传到请求侧')
    release()
    await waitUntil(() => !env.h.busy && !!endOf(env), '停止收口')
    assert.deepEqual([compactsOf(env).length, notesOf(env, 'checkpoint').length], [0, 0], '停止后不再压缩、不留 checkpoint 留痕')
    assert.deepEqual([(endOf(env).meta as Record<string, unknown>)['reason'], (endOf(env).meta as Record<string, unknown>)['abortedAt']], ['aborted', 'before-request'])
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb36-10 超窗恢复也用模型摘要：强制压缩（只保留最近 1 步）折叠的区间渲染成记录 → 摘要落链 → 重试同一步成功', { skip: needKernel() }, async () => {
  const prompts: string[] = []
  const env = await makeEnv({
    steps: 5, throwAt: [3],
    request: async (prompt) => { prompts.push(prompt); return { text: MODEL_TEXT, usage: { input: 900, output: 60 } } },
  })
  try {
    await run(env)
    assert.equal(prompts.length, 2, '第 2 步前的过线压缩一次 + 超窗恢复一次')
    assert.ok(prompts[1]!.includes('【工具调用·T1】todo_write') && prompts[1]!.includes('本次折叠：回合 T1 的前 1 步'), '强制压缩的摘要输入 = 被折叠的那一步')
    assert.equal(prompts[1]!.includes('当前任务'), false)
    const compacts = compactsOf(env)
    assert.deepEqual(compacts.map((e) => payloadOf(e)['compactedSteps']), [0, 1])
    assert.ok(String(payloadOf(compacts[1]!)['summary']).endsWith(MODEL_TEXT))
    assert.deepEqual(notesOf(env, 'checkpoint').map((e) => payloadOf(e)['source']), ['model', 'model'])
    const meta = (endOf(env).meta ?? {}) as Record<string, unknown>
    assert.deepEqual([meta['reason'], meta['contextRetry']], ['completed', 1], '重试同一步成功')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb36-11 长回合折叠自己的早期步：本回合用户原话落在折叠区间内——保留为原文、不进摘要输入；只折叠被保护窗口让出的那一步', { skip: needKernel() }, async () => {
  const env = await makeEnv({ steps: 11, request: async () => ({ text: MODEL_TEXT }) })
  try {
    await run(env)
    // 第 2 步前：整回合保护，折叠 T0（摘要请求 1）；第 3~9 步前：整回合保护 = 无可折叠区间（不发请求）；
    // 第 10、11 步前：活动回合超过 8 步，各折叠让出保护窗口的 1 步（摘要请求 2、3）
    assert.deepEqual([env.requests.length, compactsOf(env).map((e) => payloadOf(e)['compactedSteps'])], [3, [0, 1, 1]])
    for (const r of env.requests) {
      assert.equal(r.prompt.includes('当前任务'), false, '本回合用户原话保留为原文——任何一次摘要输入都不含它')
      assert.equal(r.prompt.includes('【用户·T1】'), false)
    }
    assert.ok(env.requests[1]!.prompt.includes('【工具调用·T1】todo_write') && env.requests[1]!.prompt.includes('本次折叠：回合 T1 的前 1 步'))
    assert.equal(env.requests[0]!.prompt.includes('【用户·T0】旧任务：整理发票'), true, '更早回合的用户消息照常进记录')
    assert.deepEqual(notesOf(env, 'checkpoint').map((e) => payloadOf(e)['source']), ['model', 'model', 'model'])
    const last = env.h.log.deriveMessages(env.calls[10]!)
    // 三次检查点摘要：内核 < 1.30 各自顺延保留（不合并）；内核 ≥ 1.30（K-5，zb38-6）合并为一份
    assert.equal(last.filter((m) => m.role === 'system' && String(m.content).endsWith(MODEL_TEXT)).length, HAS_MERGE ? 1 : 3, HAS_MERGE ? '内核 ≥ 1.30：恰一份（合并取代）' : '三次检查点摘要各自顺延保留（不合并）')
    assert.equal(last.some((m) => m.role === 'user' && m.content === '当前任务'), true, '用户原话仍是活消息')
    assert.deepEqual(env.h.log.assertModelVisibleLogged(), { ok: true })
  } finally { env.h.close() }
})

test('zb36-12 无可折叠区间（全新会话、整回合保护）：不发摘要请求，只落跳过说明', { skip: needKernel() }, async () => {
  const env = await makeEnv({ steps: 2, noHistory: true, request: async () => ({ text: MODEL_TEXT }) })
  try {
    await run(env)
    assert.deepEqual([env.requests.length, compactsOf(env).length, notesOf(env, 'checkpoint').length], [0, 0, 0])
    assert.equal(notesOf(env, 'skipped').length, 1)
    assert.match(String(payloadOf(notesOf(env, 'skipped')[0]!)['reason']), /CAR-E-COMPACT-NORANGE/)
    assert.equal((endOf(env).meta as Record<string, unknown>)['reason'], 'completed')
  } finally { env.h.close() }
})
