/**
 * zb56（0.34.1 · LX-0 · LiveX Wiki 借鉴 LXD-1~LXD-5）：知识注入压缩存活——
 * 「模型此刻看得见」才是有效注入：被压缩折叠的七个注入面（memory-index / capability / wiki-page /
 * attachment / persona / user-profile / repo-wiki）在下一轮装配时重注**当前最新**文本；仍在模型视野里的
 * 注入不重复重注（未压缩链逐字节零漂移——存活时走该面原判据，一字不改）。
 *
 * 判活真值 = 内核投影（SessionLog.deriveMessages() 的字符串 system 集合）。本文件每个行为用例都以
 * 「该轮真实请求里的 system 消息」为判据（zb56-1 走真 chatStep + SSE 假网关的线形体；其余走与内核
 * 请求快照同参的 deriveMessages），并逐轮严格等该 turnId 的 turnEnd——LXD-5：不锚定本轮请求就读
 * 缓冲 = 吃压缩前旧请求体的假绿。
 *
 * 用例：
 *  - zb56-1 线形体：七面齐开 → 7 轮 → session:compact → 下一轮请求体七面各恰好一份、每面落链 2 行；
 *    再一轮不重注（仍是 2 行）；再 5 轮后二次压缩（K-5 合并）→ 同样恰一份（每面 3 行）；
 *  - zb56-2 纯函数 vs 手算内核投影（无压缩 / 常规 / 二次合并 / 回合内两种位置）+ 辅助函数边界 +
 *    前缀式不变量扫描；
 *  - zb56-3 未压缩零漂移：存活时原判据不改（设置变更照旧追加、spec 原地修改不重注、记忆新增不重注、
 *    页内容变更照旧重注、附件未折叠不重读盘）；
 *  - zb56-4 当轮自动压缩（约束 5）：压缩当轮请求里在场且仅一份；未命中压缩的对照组零新增行；
 *  - zb56-5 回合内压缩交叉：kept 保留的常驻注入不重注；被折叠的记忆索引下一轮装配重注；
 *  - zb56-6 重注超合并预算 fail-visible（R-LX-1）：显式抛错、user 未落链、不留忙态；撤引用后恢复；
 *  - zb56-7 压缩间隔期记忆被 edit → 重注的是最新索引（非旧文本）；
 *  - zb56-8 排队回合经内核 prepare 钩子同样走当轮自动压缩重注；
 *  - zb56-9 静态门：五个判重入口全部经 live 判活；lastCompact 死分支不再存在；
 *  - zb56-10 当轮自动压缩 × 同轮前段新注入：第二遍对链尾行幂等（每面本回合恰新增一行）；合并预算计入
 *    第一遍已落字符（重注索引超剩余额度 fail-visible；撤掉超限项后恢复）。
 */
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { MemoryStore, SessionLog, applyCompaction } from '@lqc123qwe/car-runtime'
import type { SessionEvent } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import { kernelPruneToolResults } from '../src/host-core/turnCompact.ts'
import { factoryContinuationSettings } from '../src/host-core/continuation-run.ts'
import {
  injectionAlive,
  injectionMatcher,
  lastInjectionEvent,
  liveInjectionKeys,
  liveSystemTextSet,
} from '../src/host-core/knowledgeInjectionLiveness.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import type { PersonalizationState } from '../src/shared/personalization.ts'
import type { MemoryEntryDTO, SessionEventDTO, SessionEventPush, SessionRuntimeState, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

type Meta = Record<string, unknown>
type Msg = { role?: string; content?: unknown }
const HAS_KERNEL = kernelPruneToolResults() !== null
const NEED_KERNEL = '需内核 ≥ 1.29（回合内压缩面——钉住态降级）'
const needKernel = (): false | string => (HAS_KERNEL ? false : NEED_KERNEL)

// ────────────── 夹具常量（每个标记只出现在它自己的来源里——计数即「在场份数」） ──────────────

const CAP_SPEC = '评审规范正文。CAPABILITY_SPEC_MARKER：先看边界条件，再看命名与错误处理。'
const CAP_SPEC_EDITED = '评审规范正文（已改）。CAPABILITY_SPEC_EDITED_MARKER：先看错误处理。'
const WIKI_OVERVIEW_MD = '# 项目总览\n\nWIKI_OVERVIEW_MARKER：CAR 桌面端 = 内核编排 + 宿主装配 + 渲染层。\n'
const WIKI_PAGE_MD = '# 架构说明\n\nWIKI_PAGE_MARKER：宿主装配层 = service.ts（会话/工具/安全面组装）。\n'
const ATTACHMENT_TEXT = '附件笔记正文。ATTACHMENT_MARKER：发布前核对清单。\n'

type Surface = 'capability' | 'wiki-page' | 'attachment' | 'memory-index' | 'persona' | 'user-profile' | 'repo-wiki'
const NEEDLES: Record<Surface, string> = {
  capability: 'CAPABILITY_SPEC_MARKER',
  'wiki-page': 'WIKI_PAGE_MARKER',
  attachment: 'ATTACHMENT_MARKER',
  'memory-index': 'MEMORY_INDEX_V1',
  persona: '回复风格：专业',
  'user-profile': '回答一律用中文',
  'repo-wiki': 'WIKI_OVERVIEW_MARKER',
}
const SURFACES = Object.keys(NEEDLES) as Surface[]

/** needle 在请求体 system 消息里的出现次数（非重叠子串计数——网关可能合并相邻 system） */
function occurrences(msgs: ReadonlyArray<Msg>, needle: string): number {
  let n = 0
  for (const m of msgs) {
    if (m.role !== 'system' || typeof m.content !== 'string') continue
    for (let i = m.content.indexOf(needle); i >= 0; i = m.content.indexOf(needle, i + needle.length)) n++
  }
  return n
}

function expectOnce(msgs: ReadonlyArray<Msg>, surfaces: readonly Surface[], label: string): void {
  for (const s of surfaces) {
    assert.equal(occurrences(msgs, NEEDLES[s]), 1, `${label}：${s} 面在本轮请求的 system 消息里应恰好一份`)
  }
}

const metaOf = (e: { meta?: unknown }): Meta => (e.meta ?? {}) as Meta
const isTextRow = (e: { kind: string; meta?: unknown }, key: string): boolean => {
  if (e.kind !== 'system') return false
  const meta = metaOf(e)
  return meta['injection'] === key && meta['op'] !== 'add' && meta['op'] !== 'remove'
}

// ────────────── SSE 假网关（线形体判据载体） ──────────────

interface Gateway {
  server: Server
  baseUrl: string
  /** 严格锚定：按「末条 user 正文」取该轮真实请求体（不吃陈旧缓冲） */
  bodyForTurn: (userText: string) => Msg[] | null
}

async function startGateway(): Promise<Gateway> {
  const byTurn = new Map<string, Msg[]>()
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString('utf8')))
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body) as { messages?: Msg[] }
        if (Array.isArray(parsed.messages)) {
          const lastUser = parsed.messages.filter((m) => m.role === 'user').at(-1)
          if (lastUser && typeof lastUser.content === 'string') byTurn.set(lastUser.content, parsed.messages)
        }
      } catch {
        /* 非 JSON 不捕获 */
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  const baseUrl = await new Promise<string>((r) =>
    server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as { port: number }).port}/v1`)),
  )
  return { server, baseUrl, bodyForTurn: (userText) => byTurn.get(userText) ?? null }
}

function useFakeEnvKey(): () => void {
  const prevKey = process.env.OPENAI_API_KEY
  const prevAllow = process.env.CAR_ALLOW_ENV_CREDENTIALS
  process.env.OPENAI_API_KEY = 'sk-test-zb56' // secrets-scan:allow（测试 fixture 假靶料，非真实凭据）
  process.env.CAR_ALLOW_ENV_CREDENTIALS = '1'
  return () => {
    process.env.OPENAI_API_KEY = prevKey
    process.env.CAR_ALLOW_ENV_CREDENTIALS = prevAllow
  }
}

// ────────────── 宿主服务级环境（模型回调覆盖 + 请求投影捕获） ──────────────

const CFG_PLAIN = "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n"
const CFG_AUTO =
  "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { enabled: true, thresholdEvents: 20, protectLastTurns: 2 } } }\n"
const CFG_NEVER =
  "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model', compaction: { enabled: true, thresholdEvents: 1000000, protectLastTurns: 2 } } }\n"

interface Captured {
  turn: string
  step: number
  /** 模型调用时刻的链长（= 内核刚落的请求快照 atSeq 口径） */
  atSeq: number
  /** 模型调用时刻的请求投影（与内核快照同参 deriveMessages——N1） */
  messages: Msg[]
}

interface SEnv {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
  reqs: Captured[]
  /** 放开被挂起的回合（holdTurn 首步在闸门上等待） */
  release: () => void
  /** 判活集合 ≠ 请求 system 集合的模型调用次数（每次调用都对拍——恒 0） */
  liveMismatch: { count: number }
}

interface SEnvOpts {
  carConfig?: string
  /** 走真 chatStep + 假网关（不覆盖模型回调） */
  realModel?: boolean
  holdTurn?: string
  /** 被挂起回合放开后、续轮之前追加的 assistant 行数（把事件数顶过 thresholdEvents） */
  linesWhileHeld?: number
  /** 指定回合首步追加的 assistant 填充行数 */
  filler?: { turn: string; lines: number }
}

function makeServiceEnv(opts: SEnvOpts = {}): SEnv {
  const userData = mkdtempSync(join(tmpdir(), 'car-zb56-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb56-ws-'))
  writeFileSync(join(root, 'car.config.ts'), opts.carConfig ?? CFG_PLAIN, 'utf8')
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const steps = new Map<string, number>()
  const reqs: Captured[] = []
  const liveMismatch = { count: 0 }
  const serviceOpts: { userDataDir: string; authzTimeoutMs: number; modelFnOverride?: (h: SessionHandle) => () => Promise<HostModelStep> } = {
    userDataDir: userData,
    authzTimeoutMs: 120_000,
  }
  if (!opts.realModel) {
    serviceOpts.modelFnOverride = (h) => async () => {
      const t = h.currentTurnId()
      const step = (steps.get(t) ?? 0) + 1
      steps.set(t, step)
      const messages = h.log.deriveMessages(h.log.events.length, { activeTurnId: t })
      reqs.push({ turn: t, step, atSeq: h.log.events.length, messages })
      // 判活真值对拍：liveSystemTextSet ≡ 本次请求出站的 system 集合（activeTurnId 对 system 面零影响）
      const wire = new Set(messages.filter((m) => m.role === 'system' && typeof m.content === 'string').map((m) => m.content as string))
      const live = liveSystemTextSet(h.log)
      if (wire.size !== live.size || [...wire].some((s) => !live.has(s))) liveMismatch.count++
      if (t === opts.holdTurn && step === 1) {
        // 挂起窗口：测试在此期间入队；放开后走一次 todo_write（自动放行）续轮
        await gate
        for (let i = 0; i < (opts.linesWhileHeld ?? 0); i++) h.log.append('model', 'assistant', t, `挂起期间追加行 ${i}`)
        return { stopReason: 'toolUse', toolCalls: [{ id: `c-${t}`, tool: 'todo_write', args: { todos: [] } }] }
      }
      if (t === opts.filler?.turn && step === 1) {
        for (let i = 0; i < opts.filler.lines; i++) h.log.append('model', 'assistant', t, `填充行 ${i}`)
      }
      const text = `done:${t}`
      h.log.append('model', 'assistant', t, text)
      return { stopReason: 'stop', text, secretsRedacted: 0 }
    }
  }
  const svc = createHostService(serviceOpts)
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  return { svc, ws: null!, sess: null!, root, userData, pushes, reqs, release, liveMismatch }
}

async function bootService(env: SEnv): Promise<SEnv> {
  env.ws = (await env.svc.dispatch('workspace:register', { path: env.root })) as WorkspaceInfo
  env.sess = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as { sessionId: string }
  return env
}

function eventsOf(env: SEnv): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

/** 指定注入面的**文本**注入行（add / remove 补偿事件是引用态，不算注入正文） */
function rowsOf(env: SEnv, key: string): SessionEventDTO[] {
  return eventsOf(env).filter((e) => isTextRow(e, key))
}

function countsOf(env: SEnv, surfaces: readonly Surface[] = SURFACES): number[] {
  return surfaces.map((s) => rowsOf(env, s).length)
}

function firstReq(env: SEnv, turn: string): Captured {
  const r = env.reqs.find((x) => x.turn === turn && x.step === 1)
  assert.ok(r, `${turn} 的首个请求已捕获`)
  return r
}

async function waitFor(pred: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function waitForTurnEnd(env: SEnv, turnId: string): Promise<SessionEventDTO> {
  await waitFor(() => eventsOf(env).some((e) => e.kind === 'turnEnd' && e.turnId === turnId), `${turnId} turnEnd`)
  return eventsOf(env).find((e) => e.kind === 'turnEnd' && e.turnId === turnId)!
}

function send(env: SEnv, text: string, memoryInject = true): Promise<{ turnId: string; steer?: boolean; runtime?: SessionRuntimeState }> {
  return env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text, memoryInject }) as Promise<{
    turnId: string
    steer?: boolean
    runtime?: SessionRuntimeState
  }>
}

/** 发一轮并严格等它收口（turn:send 在回合完成前即返回） */
async function runTurn(env: SEnv, text: string, memoryInject = true): Promise<string> {
  const sent = await send(env, text, memoryInject)
  assert.equal(sent.steer, undefined, `${text} 应作为普通回合发送`)
  await waitForTurnEnd(env, sent.turnId)
  return sent.turnId
}

function compactNow(env: SEnv): Promise<unknown> {
  return env.svc.dispatch('session:compact', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })
}

// ────────────── 夹具落种 ──────────────

function seedWiki(env: SEnv, pageMd: string): void {
  const dir = join(env.userData, 'repo-wiki', env.ws.id)
  mkdirSync(join(dir, 'pages'), { recursive: true })
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      workspaceId: env.ws.id,
      generatedAt: Date.now(),
      model: 'test-model',
      durationMs: 1,
      pages: [
        { id: '00', title: '项目总览', chars: WIKI_OVERVIEW_MD.length },
        { id: '01', title: '架构说明', chars: pageMd.length },
      ],
    }),
    'utf8',
  )
  writeFileSync(join(dir, 'pages', '00.md'), WIKI_OVERVIEW_MD, 'utf8')
  writeFileSync(join(dir, 'pages', '01.md'), pageMd, 'utf8')
}

/** 七面齐开：persona / 用户画像 / 回流总览 + 记忆 + 能力引用 + @页 + 附件全文 */
async function seedAll(env: SEnv, opts: { capabilitySpec?: string; pageMd?: string } = {}): Promise<{ memory: MemoryEntryDTO; notes: string }> {
  await env.svc.dispatch('personalization:set', { toneStyle: 'professional', customPrompt: '' })
  await env.svc.dispatch('user-profile:set', { enabled: true, entries: [{ kind: 'profile', text: '回答一律用中文' }] })
  seedWiki(env, opts.pageMd ?? WIKI_PAGE_MD)
  await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, backflowEnabled: true })
  const memory = (await env.svc.dispatch('memory:write', {
    workspaceId: env.ws.id,
    sessionId: env.sess.sessionId,
    text: '质保规则：交付前跑全量测试。MEMORY_TEXT_V1',
    tags: ['质保'],
    description: 'MEMORY_INDEX_V1 质保规则',
  })) as MemoryEntryDTO
  await env.svc.dispatch('capability:write', {
    workspaceId: env.ws.id,
    sessionId: env.sess.sessionId,
    entry: { id: 'code-review', kind: 'skill', name: '代码评审规范', spec: opts.capabilitySpec ?? CAP_SPEC },
  })
  await env.svc.dispatch('capability:ref-add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, refId: 'code-review' })
  await env.svc.dispatch('wikiPageRef:add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '01' })
  const notes = join(env.root, 'notes.txt')
  writeFileSync(notes, ATTACHMENT_TEXT, 'utf8')
  await env.svc.dispatch('attachment:add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, paths: [notes] })
  return { memory, notes }
}

/** 只开 persona + 记忆（自动压缩交叉用例的最小面） */
async function seedPersonaMemory(env: SEnv): Promise<void> {
  await env.svc.dispatch('personalization:set', { toneStyle: 'professional', customPrompt: '' })
  await env.svc.dispatch('memory:write', {
    workspaceId: env.ws.id,
    sessionId: env.sess.sessionId,
    text: '质保规则：交付前跑全量测试。MEMORY_TEXT_V1',
    tags: ['质保'],
    description: 'MEMORY_INDEX_V1 质保规则',
  })
}

// ────────────── zb56-2：纯函数 vs 手算内核投影 ──────────────

const textOf = (e: SessionEvent): string => String(e.payload ?? '')
const S = (log: SessionLog, text: string, meta: Meta): void => {
  log.append('user', 'system', 'system', text, meta)
}
const turn = (log: SessionLog, t: string, answer = `答${t}`): void => {
  log.append('user', 'user', t, `任务${t}`)
  log.append('model', 'assistant', t, answer)
  log.append('runtime', 'turnEnd', t, null, { reason: 'completed' })
}
const stepsOf = (log: SessionLog, t: string, ids: string[]): void => {
  log.append('user', 'user', t, `任务${t}`)
  for (const id of ids) {
    log.append('runtime', 'usage', t, { input: 90_000, output: 12, cacheRead: 0, cacheCreation: 0 })
    log.append('model', 'toolCall', t, { id, tool: 'todo_write', args: {} })
    log.append('plugin', 'toolResult', t, { id, result: 'ok' })
  }
}

/** 前缀式不变量：每个注入面的存活行必是后缀（折叠是前缀式的——只看最近一条即充分） */
function assertSuffixAlive(log: SessionLog, label: string): void {
  const live = liveSystemTextSet(log)
  const byKey = new Map<string, boolean[]>()
  for (const e of log.events) {
    if (e.kind !== 'system') continue
    const inj = metaOf(e)['injection']
    if (typeof inj !== 'string') continue
    const flags = byKey.get(inj) ?? []
    flags.push(live.has(textOf(e)))
    byKey.set(inj, flags)
  }
  for (const [key, flags] of byKey) {
    const first = flags.indexOf(true)
    assert.ok(first < 0 || flags.slice(first).every(Boolean), `${label}：${key} 面存活行须是后缀（实际 ${flags.map(Number).join('')}）`)
  }
}

test('zb56-2 纯函数 = 手算内核投影：无压缩全存活 / 常规折叠 / 二次合并 / 回合内两种位置；辅助函数边界；存活行前缀式', () => {
  // A 无压缩：三条注入全在投影里
  const a = new SessionLog('S-zb56-a')
  a.append('runtime', 'system', 'session', { type: 'session-start' })
  S(a, 'PERSONA_V1', { injection: 'persona' })
  turn(a, 'T1')
  S(a, 'USER_PROFILE_V1', { injection: 'user-profile' })
  turn(a, 'T2')
  S(a, 'PERSONA_V2', { injection: 'persona' })
  turn(a, 'T3')
  const liveA = liveSystemTextSet(a)
  assert.deepEqual([...liveA], ['PERSONA_V1', 'USER_PROFILE_V1', 'PERSONA_V2'], '无压缩 = 全部字符串 system 都存活')
  assert.equal(injectionAlive(liveA, lastInjectionEvent(a.events, injectionMatcher('persona'))), true)
  assert.equal(injectionAlive(liveA, lastInjectionEvent(a.events, injectionMatcher('user-profile'))), true)
  assert.equal(injectionAlive(liveA, undefined), false, '从未注入 = 不存活')
  assert.equal(injectionAlive(liveA, lastInjectionEvent(a.events, injectionMatcher('repo-wiki'))), false)
  assertSuffixAlive(a, 'A')

  // B 常规压缩 protectLastTurns=2：保护段 = T2 起（seq 6）——persona V1（seq 1）与 user-profile（seq 5）折叠，persona V2（seq 9）存活
  const b = new SessionLog('S-zb56-b')
  b.append('runtime', 'system', 'session', { type: 'session-start' })
  S(b, 'PERSONA_V1', { injection: 'persona' })
  turn(b, 'T1')
  S(b, 'USER_PROFILE_V1', { injection: 'user-profile' })
  turn(b, 'T2')
  S(b, 'PERSONA_V2', { injection: 'persona' })
  turn(b, 'T3')
  const cb = applyCompaction(b, { protectLastTurns: 2 })
  assert.equal((cb.payload as { compactedUpTo: number }).compactedUpTo, 6, '手算边界：最近 2 个 turn（T2/T3）的首事件最小 seq')
  const liveB = liveSystemTextSet(b)
  assert.equal(liveB.size, 2, '存活 = 摘要 + 保护段里的字符串 system')
  assert.ok([...liveB][0]!.startsWith('[会话压缩摘要] 折叠事件 5 条（1–5）'), '摘要本身是一条 system 消息（折叠 seq 1–5）')
  assert.equal([...liveB][1], 'PERSONA_V2', '保护段里的注入存活')
  assert.equal(liveB.has('PERSONA_V1'), false, '被折叠的注入不在存活集合')
  assert.equal(liveB.has('USER_PROFILE_V1'), false)
  assert.equal(injectionAlive(liveB, lastInjectionEvent(b.events, injectionMatcher('persona'))), true, 'persona 最近一条（V2）存活')
  assert.equal(injectionAlive(liveB, lastInjectionEvent(b.events, injectionMatcher('user-profile'))), false, 'user-profile 最近一条已折叠 → 该面须重注')
  assertSuffixAlive(b, 'B')

  // C 二次压缩 protectLastTurns=1 + K-5 合并：只剩合并摘要（V3 落在 T4 首事件之前，一并折叠）
  S(b, 'PERSONA_V3', { injection: 'persona' })
  turn(b, 'T4')
  const cc = applyCompaction(b, { protectLastTurns: 1, mergePriorSummaries: true })
  assert.deepEqual((cc.payload as { supersedes: number[] }).supersedes, [cb.seq], '合并摘要取代前序摘要')
  const liveC = liveSystemTextSet(b)
  assert.equal(liveC.size, 1, '存活 = 仅合并摘要')
  assert.ok([...liveC][0]!.startsWith('[合并摘要]'), '二次压缩的摘要是合并形态')
  assert.equal(injectionAlive(liveC, lastInjectionEvent(b.events, injectionMatcher('persona'))), false, '最近一条（V3）也折叠 → 该面须重注')
  assertSuffixAlive(b, 'C')
  S(b, 'PERSONA_V4', { injection: 'persona' })
  turn(b, 'T5')
  assert.equal(injectionAlive(liveSystemTextSet(b), lastInjectionEvent(b.events, injectionMatcher('persona'))), true, '压缩后新追加的注入存活')

  // D 内核侧观察（非桌面缺陷）：链首是字符串 system 提示时，常规压缩后它不在投影里——内核注释
  //   「首个 system 恒不被折叠」只是不进折叠区间（lowerBound = 首个 system.seq+1），挡不住 live 区间
  //   （seq >= compactedUpTo）的裁切。桌面 seq 0 恒为对象形 session-start（本就不投影），不受影响。
  const d = new SessionLog('S-zb56-d')
  d.append('user', 'system', 'session', 'SYS-PROMPT')
  for (const t of ['T1', 'T2', 'T3', 'T4', 'T5']) turn(d, t)
  applyCompaction(d, { protectLastTurns: 2 })
  assert.equal(liveSystemTextSet(d).has('SYS-PROMPT'), false, '内核 1.30.1 观察：链首字符串 system 压缩后不在投影（升级内核若翻转须复核本注记）')

  // E 回合内压缩：常驻注入落在上一回合末 turnEnd 之后 → kept 保留为原文（存活）
  const e = new SessionLog('S-zb56-e')
  e.append('runtime', 'system', 'session', { type: 'session-start' })
  turn(e, 'T0', '旧回答')
  S(e, 'PERSONA_STANDING', { injection: 'persona' })
  stepsOf(e, 'T1', ['c1', 'c2'])
  applyCompaction(e, { inTurn: { turnId: 'T1', protectLastSteps: 1 } })
  const liveE = liveSystemTextSet(e)
  assert.equal(liveE.has('PERSONA_STANDING'), true, 'kept 常驻段：上一 turnEnd 之后的字符串 system 保留为原文')
  assert.equal([...liveE].some((s) => s.startsWith('[回合内压缩摘要]')), true)
  assert.equal(injectionAlive(liveE, lastInjectionEvent(e.events, injectionMatcher('persona'))), true, '存活 → 不得重复重注')
  assertSuffixAlive(e, 'E')

  // F 回合内压缩：注入在上一回合内（早于末 turnEnd）→ 折叠，不在存活集合
  const f = new SessionLog('S-zb56-f')
  f.append('runtime', 'system', 'session', { type: 'session-start' })
  S(f, 'MEMORY_INDEX_V1', { injection: 'memory-index' })
  turn(f, 'T0', '旧回答')
  stepsOf(f, 'T1', ['c1', 'c2'])
  applyCompaction(f, { inTurn: { turnId: 'T1', protectLastSteps: 1 } })
  assert.equal(liveSystemTextSet(f).has('MEMORY_INDEX_V1'), false, '上一回合内的注入被回合内压缩折叠 → 下一轮装配重注')

  // 辅助函数边界
  const g = new SessionLog('S-zb56-g')
  g.append('runtime', 'system', 'session', { type: 'session-start' })
  S(g, '代码评审规范', { injection: 'capability', op: 'add', refId: 'code-review' })
  S(g, '## 代码评审规范（skill）', { injection: 'capability', op: 'inject', refs: ['code-review'] })
  S(g, 'LEGACY_MEMORY', { injection: 'memory' })
  S(g, 'MEMORY_INDEX_V1', { injection: 'memory-index' })
  S(g, 'ATTACH_A', { injection: 'attachment', path: 'a.txt' })
  S(g, 'ATTACH_B', { injection: 'attachment', path: 'b.txt' })
  // 非 system 事件带同款 meta 且正文与某存活注入相同——不算注入行（注入行 = kind=system + meta.injection）
  g.append('user', 'user', 'T1', 'ATTACH_B', { injection: 'attachment', path: 'c.txt' })
  const liveG = new Set(['## 代码评审规范（skill）', 'MEMORY_INDEX_V1', 'ATTACH_B'])
  const capInject = lastInjectionEvent(g.events, injectionMatcher('capability', 'inject'))
  assert.equal(capInject && textOf(capInject), '## 代码评审规范（skill）', 'op 过滤：跳过 add 补偿事件')
  S(g, 'code-review', { injection: 'capability', refId: 'code-review', op: 'remove' }) // 撤销补偿事件落在注入行**之后**——倒序扫描必须跳过它
  assert.equal(textOf(lastInjectionEvent(g.events, injectionMatcher('capability', 'inject'))!), '## 代码评审规范（skill）', 'op 过滤：注入行之后的 remove 补偿事件同样跳过')
  assert.equal(lastInjectionEvent(g.events, injectionMatcher('wiki-page', 'inject')), undefined, '无匹配 = undefined')
  assert.equal(injectionAlive(liveG, capInject), true)
  assert.equal(injectionAlive(liveG, lastInjectionEvent(g.events, injectionMatcher('attachment'))), true, '附件最近一条（b.txt）存活')
  assert.equal(String((lastInjectionEvent(g.events, injectionMatcher('attachment'))!.meta as Meta)['path']), 'b.txt', 'kind 限定：非 system 事件不算注入行')
  assert.deepEqual([...liveInjectionKeys(g.events, liveG, injectionMatcher('attachment'), (m) => String(m['path']))], ['b.txt'], '附件按键（path）维度：仅存活行入集')
  assert.deepEqual([...liveInjectionKeys(g.events, liveG, injectionMatcher('capability', 'inject'), (m) => String((m['refs'] as string[])[0]))], ['code-review'])
  const memMatcher = injectionMatcher(['memory', 'memory-index'])
  assert.equal(textOf(lastInjectionEvent(g.events, memMatcher)!), 'MEMORY_INDEX_V1', 'memory-index 兼容双 meta 键，取链序最近一条')
  S(g, 'MEMORY_LEGACY_AGAIN', { injection: 'memory' })
  assert.equal(textOf(lastInjectionEvent(g.events, memMatcher)!), 'MEMORY_LEGACY_AGAIN')
})

// ────────────── zb56-1：线形体（真 chatStep + SSE 假网关） ──────────────

test('zb56-1 线形体：七面齐开 → 7 轮 → session:compact → 下一轮真实请求体七面各恰好一份（每面 2 行）；再一轮不重注；二次压缩后同样恰一份（每面 3 行）', async () => {
  const gw = await startGateway()
  const restoreKey = useFakeEnvKey()
  const env = await bootService(makeServiceEnv({ realModel: true, carConfig: `export default { llm: { baseUrl: '${gw.baseUrl}', model: 'zb56-model' } }\n` }))
  try {
    await seedAll(env)
    for (let i = 1; i <= 7; i++) await runTurn(env, `T${i}`)
    assert.deepEqual(countsOf(env), [1, 1, 1, 1, 1, 1, 1], '压缩前每面恰一行')
    expectOnce(gw.bodyForTurn('T7') ?? [], SURFACES, '压缩前 T7')
    await compactNow(env)
    await runTurn(env, 'T8_AFTER_COMPACT')
    const body8 = gw.bodyForTurn('T8_AFTER_COMPACT')
    assert.ok(body8, 'T8 请求体已捕获（按本轮 user 锚定——不吃陈旧缓冲）')
    assert.match(String(body8[0]!.content), /^\[会话压缩摘要\]/, '请求以折叠摘要开头')
    expectOnce(body8, SURFACES, '压缩后 T8')
    assert.deepEqual(countsOf(env), [2, 2, 2, 2, 2, 2, 2], '压缩后每面恰重注一行')
    await runTurn(env, 'T9')
    expectOnce(gw.bodyForTurn('T9') ?? [], SURFACES, '压缩后 T9')
    assert.deepEqual(countsOf(env), [2, 2, 2, 2, 2, 2, 2], '存活期内不重注（仍是 2 行）')
    // 验收 4②：第二次压缩（保护段 = 最近 4 轮 → 前移到 T8 重注行之后；K-5 前序摘要合并）后依然重注且单次只有一份
    for (let i = 10; i <= 14; i++) await runTurn(env, `T${i}`)
    await compactNow(env)
    await runTurn(env, 'T16_AFTER_SECOND_COMPACT')
    const body16 = gw.bodyForTurn('T16_AFTER_SECOND_COMPACT')
    assert.ok(body16, '二次压缩后的请求体已捕获')
    assert.match(String(body16[0]!.content), /^\[(会话压缩摘要|合并摘要)\]/, '二次压缩后请求仍以折叠摘要开头')
    expectOnce(body16, SURFACES, '二次压缩后 T16')
    assert.deepEqual(countsOf(env), [3, 3, 3, 3, 3, 3, 3], '二次压缩后每面再恰重注一行')
    await runTurn(env, 'T17')
    expectOnce(gw.bodyForTurn('T17') ?? [], SURFACES, '二次压缩后 T17')
    assert.deepEqual(countsOf(env), [3, 3, 3, 3, 3, 3, 3], '存活期内不重注（仍是 3 行）')
  } finally {
    await new Promise<void>((r) => gw.server.close(() => r()))
    env.svc.dispose()
    restoreKey()
  }
})

// ────────────── zb56-3：未压缩零漂移 ──────────────

test('zb56-3 未压缩零漂移：存活时走原判据——设置变更照旧追加 / spec 原地修改不重注 / 记忆新增不重注 / 页内容变更照旧重注 / 附件不重读盘', async () => {
  const env = await bootService(makeServiceEnv())
  try {
    const seeded = await seedAll(env)
    const t1 = await runTurn(env, 'T1')
    expectOnce(firstReq(env, t1).messages, SURFACES, 'T1')
    assert.deepEqual(countsOf(env), [1, 1, 1, 1, 1, 1, 1])

    // persona 实时跟随：改设置 → 追加新注入；旧注入仍在前缀（append-only，模型以最近一份为准）
    await env.svc.dispatch('personalization:set', { toneStyle: 'efficient', customPrompt: '' })
    const m2 = firstReq(env, await runTurn(env, 'T2')).messages
    assert.equal(occurrences(m2, '回复风格：专业'), 1)
    assert.equal(occurrences(m2, '回复风格：高效'), 1, '新设置文本已追加')
    assert.equal(rowsOf(env, 'persona').length, 2)

    // capability：旧判据只比 refs——spec 原地修改不重注（LX-0 约束 4：本补丁不顺便改）
    await env.svc.dispatch('capability:edit', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, id: 'code-review', patch: { spec: CAP_SPEC_EDITED } })
    const m3 = firstReq(env, await runTurn(env, 'T3')).messages
    assert.equal(occurrences(m3, 'CAPABILITY_SPEC_EDITED_MARKER'), 0, 'spec 原地修改不重注（refs 未变——既有行为）')
    assert.equal(occurrences(m3, 'CAPABILITY_SPEC_MARKER'), 1)
    assert.equal(rowsOf(env, 'capability').length, 1)

    // memory-index：非压缩期新增记忆 → 索引仍首轮常驻（Z-5 语义；约束 3）
    await env.svc.dispatch('memory:write', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      text: '发布流程说明 MEMORY_TEXT_SECOND',
      tags: ['发布'],
      description: 'MEMORY_INDEX_SECOND 发布流程',
    })
    const m4 = firstReq(env, await runTurn(env, 'T4')).messages
    assert.equal(occurrences(m4, 'MEMORY_INDEX_SECOND'), 0, '索引首轮常驻——新增记忆不触发重注')
    assert.equal(occurrences(m4, 'MEMORY_INDEX_V1'), 1)
    assert.equal(rowsOf(env, 'memory-index').length, 1)

    // wiki-page：页内容变更 → 旧判据 textChanged 重注（新旧两份都在前缀）
    const pageV2 = '# 架构说明\n\nWIKI_PAGE_V2_MARKER：装配层已改版。\n'
    seedWiki(env, pageV2)
    const m5 = firstReq(env, await runTurn(env, 'T5')).messages
    assert.equal(occurrences(m5, 'WIKI_PAGE_V2_MARKER'), 1, '页内容变更照旧重注')
    assert.equal(occurrences(m5, 'WIKI_PAGE_MARKER'), 1)
    assert.equal(rowsOf(env, 'wiki-page').length, 2)

    // attachment：未折叠 = 同路径不重注、不重读盘（盘上内容变了请求体仍是旧全文）
    writeFileSync(seeded.notes, '附件笔记正文（已改）。ATTACHMENT_V2_MARKER：核对清单已更新。\n', 'utf8')
    const m6 = firstReq(env, await runTurn(env, 'T6')).messages
    assert.equal(occurrences(m6, 'ATTACHMENT_V2_MARKER'), 0, '附件按路径去重——未折叠不重读盘（既有行为）')
    assert.equal(occurrences(m6, 'ATTACHMENT_MARKER'), 1)
    assert.equal(rowsOf(env, 'attachment').length, 1)

    assert.equal(eventsOf(env).some((e) => e.kind === 'compact'), false, '全程无压缩')
    const expected: Record<Surface, number> = { capability: 1, 'wiki-page': 2, attachment: 1, 'memory-index': 1, persona: 2, 'user-profile': 1, 'repo-wiki': 1 }
    for (const s of SURFACES) assert.equal(rowsOf(env, s).length, expected[s], `${s} 面行数`)
    assert.equal(env.liveMismatch.count, 0, '判活集合 ≡ 每次请求出站的 system 集合')
  } finally {
    env.svc.dispose()
  }
})

// ────────────── zb56-4：当轮自动压缩（约束 5） ──────────────

interface AutoResult {
  compactSeq: number
  counts: number[]
  msgs: Msg[]
  reRows: SessionEventDTO[]
  userSeq: number
  atSeq: number
}

async function inPlaceAutoCompaction(cfg: string): Promise<AutoResult> {
  const env = await bootService(makeServiceEnv({ carConfig: cfg, filler: { turn: 'T2', lines: 30 } }))
  try {
    await seedPersonaMemory(env)
    await runTurn(env, 'T1')
    await runTurn(env, 'T2')
    assert.deepEqual(countsOf(env, ['memory-index', 'persona']), [1, 1], 'T1 装配后每面一行')
    const t3 = await runTurn(env, 'T3')
    const first = firstReq(env, t3)
    const compacts = eventsOf(env).filter((e) => e.kind === 'compact')
    const reRows = ['memory-index', 'persona'].flatMap((k) => rowsOf(env, k).slice(1))
    const user = eventsOf(env).find((e) => e.kind === 'user' && e.turnId === t3)!
    assert.equal(env.liveMismatch.count, 0, '判活集合 ≡ 每次请求出站的 system 集合')
    return { compactSeq: compacts[0]?.seq ?? -1, counts: countsOf(env, ['memory-index', 'persona']), msgs: first.messages, reRows, userSeq: user.seq, atSeq: first.atSeq }
  } finally {
    env.svc.dispose()
  }
}

test('zb56-4 当轮自动压缩：压缩当轮请求里在场且仅一份（重注行落在压缩之后、本轮 user 之前）；未命中压缩的对照组零新增行', async () => {
  const hit = await inPlaceAutoCompaction(CFG_AUTO)
  assert.ok(hit.compactSeq > 0, '事件阈值命中——自动压缩已执行')
  assert.match(String(hit.msgs[0]!.content), /^\[会话压缩摘要\]/, '请求以折叠摘要开头')
  expectOnce(hit.msgs, ['memory-index', 'persona'], 'T3（当轮自动压缩）')
  assert.deepEqual(hit.counts, [2, 2], '当轮各恰重注一行')
  assert.equal(hit.reRows.length, 2)
  for (const r of hit.reRows) {
    assert.ok(r.seq > hit.compactSeq && r.seq < hit.userSeq, `重注行（seq ${r.seq}）落在压缩（seq ${hit.compactSeq}）之后、本轮 user（seq ${hit.userSeq}）之前`)
  }
  assert.ok(hit.atSeq > hit.userSeq, '首个请求晚于本轮 user')
  const control = await inPlaceAutoCompaction(CFG_NEVER)
  assert.equal(control.compactSeq, -1, '对照组未命中压缩')
  assert.deepEqual(control.counts, [1, 1], '对照组零新增重注行（compactedHere 分支未误触发）')
  assert.deepEqual(control.reRows, [])
  expectOnce(control.msgs, ['memory-index', 'persona'], 'T3（对照）')
})

// ────────────── zb56-5：回合内压缩交叉（句柄级） ──────────────

interface HEnv {
  h: SessionHandle
  reqs: Array<{ turn: string; step: number; messages: Msg[] }>
}

async function makeHandleEnv(opts: { store: MemoryStore; persona: () => PersonalizationState; usage: Record<string, number[]> }): Promise<HEnv> {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb56-h-'))
  const reqs: HEnv['reqs'] = []
  const deps: SessionHandleDeps = {
    workspaceId: 'ws', authzTimeoutMs: 100, sessionsDir: dir,
    emitEvent: () => {}, emitAuthzPending: () => {}, emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }), contextWindow: 100_000,
    // 常规自动压缩只认事件维度（阈值抬高）：本用例只验证回合内压缩——不让常规压缩混进断言；
    // token 维度按窗口 100k × 80% = 80k 线，供回合内步前检查使用
    compactionCfg: { enabled: true, thresholdEvents: 1_000_000, thresholdRatio: 0.8, protectLastTurns: 4 },
    continuationSettings: () => ({ ...factoryContinuationSettings(), mode: 'off' }),
    memoryStore: opts.store,
    personalization: opts.persona,
  }
  const h = SessionHandle.createFresh({ sessionId: 'S-zb56-5', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  const steps = new Map<string, number>()
  h.attachModelFn(async () => {
    const t = h.currentTurnId()
    const step = (steps.get(t) ?? 0) + 1
    steps.set(t, step)
    reqs.push({ turn: t, step, messages: h.log.deriveMessages(h.log.events.length, { activeTurnId: t }) })
    h.log.append('runtime', 'usage', t, {
      model: 'test-model', adapterId: 'openai-compat',
      input: opts.usage[t]?.[step - 1] ?? 1_000, output: 12, cacheRead: 0, cacheCreation: 0, providerRaw: {},
    })
    if (step < 3) return { stopReason: 'toolUse', toolCalls: [{ id: `c-${t}-${step}`, tool: 'todo_write', args: { todos: [] } }] } as HostModelStep
    return { stopReason: 'stop', text: '完成', secretsRedacted: 0 } as HostModelStep
  })
  return { h, reqs }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function runHandle(env: HEnv, text: string): Promise<string> {
  const r = env.h.sendTurn(text, { memoryInject: true })
  for (let i = 0; i < 600 && env.h.busy; i++) await sleep(10)
  await sleep(30)
  assert.equal(env.h.busy, false, '回合收口（不留忙态）')
  return r.turnId
}

function handleRows(env: HEnv, key: string): SessionEvent[] {
  return env.h.log.events.filter((e) => isTextRow(e, key))
}

test('zb56-5 回合内压缩交叉：kept 保留的常驻注入不重注；被折叠的记忆索引下一轮装配重注', { skip: needKernel() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb56-m-'))
  const store = new MemoryStore(join(dir, 'memory'))
  let persona: PersonalizationState = { toneStyle: 'professional', customPrompt: '', addressName: '', personaText: '' }
  const env = await makeHandleEnv({ store, persona: () => persona, usage: { T2: [85_000, 1_000, 1_000] } })
  try {
    store.write(env.h.log, { text: '质保规则：交付前跑全量测试。MEMORY_TEXT_V1', tags: ['质保'], description: 'MEMORY_INDEX_V1 质保规则' })
    // 回合号自 T1 起：T1 装配记忆索引 + persona V1（专业）——都落在 T1 自己的 turnEnd 之前
    assert.equal(await runHandle(env, '旧任务'), 'T1')
    persona = { ...persona, toneStyle: 'efficient' } // T1 收口后、T2 开跑前改设置 → T2 装配追加 persona V2（高效）= kept 常驻段
    const t2 = await runHandle(env, '当前任务') // T2：首步用量过 80% 线 → 第 2 步前回合内压缩
    assert.equal(t2, 'T2')
    const events = env.h.log.events
    const compact = events.find((e) => e.kind === 'compact')!
    assert.ok(compact, '回合内压缩已发生')
    const cp = compact.payload as { mode?: string; turnId?: string; compactedEvents: number }
    assert.deepEqual([cp.mode, cp.turnId], ['in-turn', t2])
    assert.equal(events.filter((e) => e.kind === 'compact').length, 1, '恰一次压缩')
    // T2 首步请求（折叠前）：persona V1 / V2 与记忆索引都在
    const t2First = env.reqs.find((r) => r.turn === t2 && r.step === 1)!.messages
    assert.equal(occurrences(t2First, NEEDLES.persona), 1)
    assert.equal(occurrences(t2First, '回复风格：高效'), 1)
    assert.equal(occurrences(t2First, NEEDLES['memory-index']), 1)
    // 残余（设计登记，不在 0.34.1 范围）：回合内压缩折叠的注入在本回合内不中途补注——
    // 步前检查点之后、下一轮装配之前，记忆索引不在请求里；kept 常驻段（persona V2）照旧在场
    const later = env.reqs.filter((r) => r.turn === t2 && r.step >= 2)
    assert.equal(later.length, 2, 'T2 压缩后仍有两步请求')
    for (const r of later) {
      assert.equal(occurrences(r.messages, NEEDLES['memory-index']), 0, '残余：回合内被折叠的索引在本回合内不补注')
      assert.equal(occurrences(r.messages, '回复风格：高效'), 1, 'kept 常驻段在场')
      assert.equal(occurrences(r.messages, NEEDLES.persona), 0, '被折叠的旧 persona 不在场')
    }
    assert.equal(handleRows(env, 'persona').length, 2, 'persona 共两行（V1 + V2）')
    assert.equal(handleRows(env, 'memory-index').length, 1, 'T2 内不中途补注')
    // T3 装配：记忆索引已折叠 → 重注当前最新；persona V2 存活且文本未变 → 不重注
    const t3 = await runHandle(env, '后续任务')
    assert.equal(t3, 'T3')
    const t3First = env.reqs.find((r) => r.turn === t3 && r.step === 1)!.messages
    assert.equal(occurrences(t3First, NEEDLES['memory-index']), 1, '被回合内压缩折叠的记忆索引在下一轮装配重注')
    assert.equal(occurrences(t3First, '回复风格：高效'), 1)
    assert.equal(occurrences(t3First, NEEDLES.persona), 0, '旧 persona（V1）不重注——重注的恒是当前最新文本')
    assert.equal(handleRows(env, 'memory-index').length, 2, '被折叠的记忆索引恰重注一行')
    assert.equal(handleRows(env, 'persona').length, 2, 'kept 存活的 persona 不重复重注')
    const t2End = events.find((e) => e.kind === 'turnEnd' && e.turnId === t2)!
    assert.ok(handleRows(env, 'memory-index')[1]!.seq > t2End.seq, '重注落在 T2 收口之后（下一轮装配）')
  } finally {
    env.h.close()
  }
})

// ────────────── zb56-6：重注超合并预算 fail-visible（R-LX-1） ──────────────

const CAP_SPEC_BIG = `评审规范全文。CAPABILITY_SPEC_MARKER ${'甲'.repeat(5000)}`
const WIKI_PAGE_SMALL = '# 架构说明\n\nWIKI_PAGE_MARKER：短版。\n'
const WIKI_PAGE_BIG = `# 架构说明\n\nWIKI_PAGE_BIG_MARKER ${'乙'.repeat(4000)}`

test('zb56-6 重注超合并预算 fail-visible（R-LX-1）：压缩后重注超预算显式抛错、user 未落链、不留忙态；撤引用后下一轮恢复', async () => {
  const env = await bootService(makeServiceEnv())
  try {
    await seedAll(env, { capabilitySpec: CAP_SPEC_BIG, pageMd: WIKI_PAGE_SMALL })
    for (let i = 1; i <= 6; i++) await runTurn(env, `T${i}`) // T1 注入能力引用（≈5000 字符）+ 短页
    assert.deepEqual(countsOf(env, ['capability', 'wiki-page']), [1, 1])
    await compactNow(env)
    // 压缩间隔期页被重生成变大——重注时 capability ≈5020 + wiki ≈4020 > 合并预算 8000
    seedWiki(env, WIKI_PAGE_BIG)
    const endsBefore = eventsOf(env).filter((e) => e.kind === 'turnEnd').length
    await assert.rejects(() => send(env, 'T7_OVER_BUDGET'), /CAR-E-MEM-BUDGET/, '重注超合并预算显式抛错（禁静默截断）')
    assert.equal(eventsOf(env).filter((e) => e.kind === 'user' && e.payload === 'T7_OVER_BUDGET').length, 0, '失败的一轮 user 未落链')
    assert.equal(eventsOf(env).filter((e) => e.kind === 'turnEnd').length, endsBefore, '不留半截 turn')
    assert.deepEqual(countsOf(env, ['capability', 'wiki-page']), [2, 1], '预算检查按原序：能力引用先落链、页面引用超限抛出')
    // 不留忙态：撤销超限的页面引用后，下一轮照常可发
    await env.svc.dispatch('wikiPageRef:remove', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '01' })
    const after = await send(env, 'T7_AFTER_REMOVE')
    assert.equal(after.steer, undefined, '宿主不在忙态（否则本条会被排队）')
    assert.equal(after.runtime?.activeTurnId, after.turnId, '回包快照：本回合即活动回合')
    await waitForTurnEnd(env, after.turnId)
    const msgs = firstReq(env, after.turnId).messages
    assert.equal(occurrences(msgs, NEEDLES.capability), 1, '能力引用在场且仅一份（失败装配时已落链的那行——不重复重注）')
    assert.equal(occurrences(msgs, 'WIKI_PAGE_BIG_MARKER'), 0)
    assert.equal(occurrences(msgs, NEEDLES['wiki-page']), 0)
    assert.deepEqual(countsOf(env, ['capability', 'wiki-page']), [2, 1])
    assert.equal(env.liveMismatch.count, 0)
  } finally {
    env.svc.dispose()
  }
})

// ────────────── zb56-7：压缩间隔期记忆被 edit ──────────────

test('zb56-7 压缩间隔期记忆被 edit：重注的是当前最新索引（旧索引文本不回来）', async () => {
  const env = await bootService(makeServiceEnv())
  try {
    const seeded = await seedAll(env)
    for (let i = 1; i <= 6; i++) await runTurn(env, `T${i}`)
    await compactNow(env)
    await env.svc.dispatch('memory:edit', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      id: seeded.memory.id,
      text: '质保规则（修订）：交付前跑全量测试与回归。MEMORY_TEXT_V2',
      meta: { description: 'MEMORY_INDEX_V2 质保规则（修订）' },
    })
    const t7 = await runTurn(env, 'T7')
    const m7 = firstReq(env, t7).messages
    assert.equal(occurrences(m7, 'MEMORY_INDEX_V2'), 1, '重注的是 edit 后的最新索引')
    assert.equal(occurrences(m7, NEEDLES['memory-index']), 0, '不是压缩前的旧索引文本')
    assert.equal(rowsOf(env, 'memory-index').length, 2)
    expectOnce(m7, SURFACES.filter((s) => s !== 'memory-index'), 'T7')
    assert.equal(env.liveMismatch.count, 0)
  } finally {
    env.svc.dispose()
  }
})

// ────────────── zb56-8：排队回合（内核 prepare 钩子） ──────────────

test('zb56-8 排队回合：当轮自动压缩经内核 prepare 钩子同样重注——排队回合首个请求里在场且仅一份', async () => {
  const env = await bootService(makeServiceEnv({ carConfig: CFG_AUTO, holdTurn: 'T2', linesWhileHeld: 30 }))
  try {
    await seedPersonaMemory(env)
    await runTurn(env, 'T1')
    const t2 = (await send(env, 'T2')).turnId
    await waitFor(() => env.reqs.some((r) => r.turn === 'T2'), 'T2 首步请求（已挂起）')
    const s3 = await send(env, 'T3')
    assert.equal(s3.steer, true, 'busy 中发送 = 排队')
    assert.equal(s3.turnId, 'T3')
    env.release()
    await waitForTurnEnd(env, t2)
    await waitForTurnEnd(env, 'T3')
    const compacts = eventsOf(env).filter((e) => e.kind === 'compact')
    assert.equal(compacts.length, 1, '恰一次压缩（T3 轮到执行时触发）')
    const t3First = firstReq(env, 'T3')
    assert.match(String(t3First.messages[0]!.content), /^\[会话压缩摘要\]/, '排队回合请求以折叠摘要开头')
    expectOnce(t3First.messages, ['memory-index', 'persona'], 'T3（排队回合 + 当轮自动压缩）')
    assert.deepEqual(countsOf(env, ['memory-index', 'persona']), [2, 2])
    for (const r of ['memory-index', 'persona'].flatMap((k) => rowsOf(env, k).slice(1))) {
      assert.ok(r.seq > compacts[0]!.seq && r.seq < t3First.atSeq, `重注行（seq ${r.seq}）落在压缩之后、T3 首个请求之前`)
    }
    assert.equal(env.liveMismatch.count, 0)
  } finally {
    env.svc.dispose()
  }
})

// ────────────── zb56-10：当轮自动压缩 × 同轮前段新注入（约束 5：第二遍幂等 + 合并预算口径） ──────────────

const MEM_DESC_BIG = `MEMORY_INDEX_BIG_MARKER ${'丙'.repeat(3400)}` // 索引 ≈3450 字符：>（8000 − 前段 ≈5000），≤（8000 − 首轮小额前段）
const CAP2_SPEC = `部署规范正文。CAP2_MARKER ${'丁'.repeat(1000)}`
const WIKI_PAGE_V2_MD = `# 架构说明\n\nWIKI_PAGE_V2_MARKER ${'戊'.repeat(800)}\n`
const ATTACHMENT2_TEXT = `附件二正文。ATTACH2_MARKER ${'己'.repeat(600)}`
const CAP_BIG_SPEC = `评审规范全文。CAP_BIG_MARKER ${'甲'.repeat(5000)}`
const WIKI_PAGE_BIG_V2_MD = `# 架构说明\n\nWIKI_BIG_MARKER ${'乙'.repeat(5000)}\n`
const ATTACHMENT_BIG_TEXT = `附件三正文。ATTACH_BIG_MARKER ${'庚'.repeat(5000)}`

type FrontSurface = 'capability' | 'wiki-page' | 'attachment'
const BIG_NEEDLE: Record<FrontSurface, string> = { capability: 'CAP_BIG_MARKER', 'wiki-page': 'WIKI_BIG_MARKER', attachment: 'ATTACH_BIG_MARKER' }
/** 该面在链上的文本注入行总数（B 场景：首轮小额（附件面无）+ 第一遍新注的大面） */
const FRONT_ROWS_EXPECTED: Record<FrontSurface, number> = { capability: 2, 'wiki-page': 2, attachment: 1 }
/**
 * 撤掉超限项后的链态：能力引用集变 → 追加新注入行（最新一行不含超限项）；页面 / 附件撤销 → 零新增行。
 * 旧的大面注入行按 append-only 语义留在前缀直到下次压缩（既有行为——未压缩链上改引用同样新旧两份都在前缀）。
 */
const FRONT_AFTER_REMOVE: Record<FrontSurface, { rows: number; lastRowHasBig: boolean }> = {
  capability: { rows: 3, lastRowHasBig: false },
  'wiki-page': { rows: 2, lastRowHasBig: true },
  attachment: { rows: 1, lastRowHasBig: true },
}
const LX0_SURFACES = ['capability', 'wiki-page', 'attachment', 'memory-index', 'persona'] as const

/** A：T3 装配第一遍同时新注能力引用 / 页面 / 附件（三者都只能在第一遍落链）——当轮自动压缩后第二遍须对它们幂等 */
async function sameTurnFrontInjection(): Promise<{ msgs: Msg[]; counts: number[]; compactSeq: number; rows: Record<string, SessionEventDTO[]>; mismatch: number }> {
  const env = await bootService(makeServiceEnv({ carConfig: CFG_AUTO, filler: { turn: 'T2', lines: 30 } }))
  try {
    const sid = { workspaceId: env.ws.id, sessionId: env.sess.sessionId }
    await env.svc.dispatch('personalization:set', { toneStyle: 'professional', customPrompt: '' })
    await env.svc.dispatch('memory:write', { ...sid, text: '质保规则：交付前跑全量测试。MEMORY_TEXT_V1', tags: ['质保'], description: 'MEMORY_INDEX_V1 质保规则' })
    await env.svc.dispatch('capability:write', { ...sid, entry: { id: 'code-review', kind: 'skill', name: '代码评审规范', spec: CAP_SPEC } })
    await env.svc.dispatch('capability:ref-add', { ...sid, refId: 'code-review' })
    seedWiki(env, WIKI_PAGE_MD)
    await env.svc.dispatch('wikiPageRef:add', { ...sid, pageId: '01' })
    const notes = join(env.root, 'notes.txt')
    writeFileSync(notes, ATTACHMENT_TEXT, 'utf8')
    await env.svc.dispatch('attachment:add', { ...sid, paths: [notes] })
    await runTurn(env, 'T1')
    assert.deepEqual(countsOf(env, LX0_SURFACES), [1, 1, 1, 1, 1], 'T1 装配后每面一行')
    await runTurn(env, 'T2') // 首步追加 30 条填充行 → T3 装配时事件数过阈值
    // T3 开跑前三面同时有变：能力引用集变 / 页重写 / 新附件——都只能在 T3 的第一遍装配落链
    await env.svc.dispatch('capability:write', { ...sid, entry: { id: 'deploy', kind: 'skill', name: '部署规范', spec: CAP2_SPEC } })
    await env.svc.dispatch('capability:ref-add', { ...sid, refId: 'deploy' })
    seedWiki(env, WIKI_PAGE_V2_MD)
    const notes2 = join(env.root, 'notes2.txt')
    writeFileSync(notes2, ATTACHMENT2_TEXT, 'utf8')
    await env.svc.dispatch('attachment:add', { ...sid, paths: [notes2] })
    const t3 = await runTurn(env, 'T3')
    const compacts = eventsOf(env).filter((e) => e.kind === 'compact')
    assert.equal(compacts.length, 1, 'T3 装配时自动压缩恰一次')
    return {
      msgs: firstReq(env, t3).messages,
      counts: countsOf(env, LX0_SURFACES),
      compactSeq: compacts[0]!.seq,
      rows: Object.fromEntries(LX0_SURFACES.map((k) => [k, rowsOf(env, k)])) as Record<string, SessionEventDTO[]>,
      mismatch: env.liveMismatch.count,
    }
  } finally {
    env.svc.dispose()
  }
}

/**
 * B：T1 的记忆索引（≈3450 字符）存活在链前段 → T3 第一遍新注一个大面（≈5000 字符，落链尾不被折叠）→
 * 当轮自动压缩把 T1 的索引折叠 → 第二遍重注索引须按「8000 − 第一遍已落字符」判预算 → 超限抛 CAR-E-MEM-BUDGET。
 * 撤掉超限项后下一轮恢复（索引重注当前最新、不留忙态）。
 */
async function overBudgetAfterFront(surface: FrontSurface): Promise<{
  error: string | null
  userLogged: boolean
  turnEndDelta: number
  compactCount: number
  frontRows: number
  recovered: { steer: boolean; msgs: Msg[]; indexRows: number; frontRows: number; lastRowHasBig: boolean }
}> {
  const env = await bootService(makeServiceEnv({ carConfig: CFG_AUTO, filler: { turn: 'T2', lines: 30 } }))
  try {
    const sid = { workspaceId: env.ws.id, sessionId: env.sess.sessionId }
    await env.svc.dispatch('personalization:set', { toneStyle: 'professional', customPrompt: '' })
    await env.svc.dispatch('memory:write', { ...sid, text: '质保规则：交付前跑全量测试。MEMORY_TEXT_V1', tags: ['质保'], description: MEM_DESC_BIG })
    if (surface === 'capability') {
      await env.svc.dispatch('capability:write', { ...sid, entry: { id: 'code-review', kind: 'skill', name: '代码评审规范', spec: CAP_SPEC } })
      await env.svc.dispatch('capability:ref-add', { ...sid, refId: 'code-review' })
    }
    if (surface === 'wiki-page') {
      seedWiki(env, WIKI_PAGE_MD)
      await env.svc.dispatch('wikiPageRef:add', { ...sid, pageId: '01' })
    }
    await runTurn(env, 'T1')
    await runTurn(env, 'T2')
    const big = join(env.root, 'front-big.txt')
    if (surface === 'capability') {
      await env.svc.dispatch('capability:write', { ...sid, entry: { id: 'big', kind: 'skill', name: '大规范', spec: CAP_BIG_SPEC } })
      await env.svc.dispatch('capability:ref-add', { ...sid, refId: 'big' })
    }
    if (surface === 'wiki-page') seedWiki(env, WIKI_PAGE_BIG_V2_MD)
    if (surface === 'attachment') {
      writeFileSync(big, ATTACHMENT_BIG_TEXT, 'utf8')
      await env.svc.dispatch('attachment:add', { ...sid, paths: [big] })
    }
    const turnEndsBefore = eventsOf(env).filter((e) => e.kind === 'turnEnd').length
    let error: string | null = null
    await send(env, 'T3_OVER').then(
      () => undefined,
      (e: unknown) => {
        error = e instanceof Error ? e.message : String(e)
      },
    )
    const out = {
      error,
      userLogged: eventsOf(env).some((e) => e.kind === 'user' && e.payload === 'T3_OVER'),
      turnEndDelta: eventsOf(env).filter((e) => e.kind === 'turnEnd').length - turnEndsBefore,
      compactCount: eventsOf(env).filter((e) => e.kind === 'compact').length,
      frontRows: rowsOf(env, surface).length,
    }
    if (surface === 'capability') await env.svc.dispatch('capability:ref-remove', { ...sid, refId: 'big' })
    if (surface === 'wiki-page') await env.svc.dispatch('wikiPageRef:remove', { ...sid, pageId: '01' })
    if (surface === 'attachment') await env.svc.dispatch('attachment:remove', { ...sid, path: big })
    const after = await send(env, 'T3_AFTER_REMOVE')
    await waitForTurnEnd(env, after.turnId)
    const frontAfter = rowsOf(env, surface)
    return {
      ...out,
      recovered: {
        steer: after.steer === true,
        msgs: firstReq(env, after.turnId).messages,
        indexRows: rowsOf(env, 'memory-index').length,
        frontRows: frontAfter.length,
        lastRowHasBig: String(frontAfter.at(-1)?.payload ?? '').includes(BIG_NEEDLE[surface]),
      },
    }
  } finally {
    env.svc.dispose()
  }
}

test('zb56-10 当轮自动压缩 × 同轮前段新注入：第二遍对链尾行幂等（每面本回合恰新增一行）；合并预算计入第一遍已落字符（超限 fail-visible，撤掉超限项后恢复）', async () => {
  // A 幂等：第一遍在链尾落的行第二遍不重复重注；只补被本次压缩折叠的（记忆索引 / 旧附件 / persona）
  const a = await sameTurnFrontInjection()
  for (const needle of [NEEDLES.capability, 'CAP2_MARKER', 'WIKI_PAGE_V2_MARKER', NEEDLES.attachment, 'ATTACH2_MARKER', NEEDLES['memory-index'], NEEDLES.persona]) {
    assert.equal(occurrences(a.msgs, needle), 1, `A：${needle} 在 T3 请求里恰一份`)
  }
  assert.equal(occurrences(a.msgs, NEEDLES['wiki-page']), 0, 'A：被折叠的旧页文本不回来')
  assert.match(String(a.msgs[0]!.content), /^\[会话压缩摘要\]/, 'A：请求以折叠摘要开头')
  assert.deepEqual(a.counts, [2, 2, 3, 2, 2], 'A：capability / wiki-page / attachment / memory-index / persona——每行本回合恰新增一行（附件 = 新附件一行 + 被折叠的旧附件重注一行）')
  const seq = (key: string, n: number): number => a.rows[key]![n - 1]!.seq
  const pathOf = (e: SessionEventDTO): string => String((e.meta as Record<string, unknown>)['path'])
  assert.ok(seq('capability', 2) < a.compactSeq && seq('wiki-page', 2) < a.compactSeq, 'A：第一遍落的行在压缩之前（链尾——不被本次压缩折叠）')
  assert.ok(seq('memory-index', 2) > a.compactSeq && seq('persona', 2) > a.compactSeq, 'A：第二遍补的行在压缩之后')
  const att = a.rows['attachment']!
  assert.ok(att[1]!.seq < a.compactSeq && pathOf(att[1]!).endsWith('notes2.txt'), 'A：新附件在第一遍注入（压缩之前）')
  assert.ok(att[2]!.seq > a.compactSeq && pathOf(att[2]!).endsWith('notes.txt'), 'A：被折叠的旧附件在第二遍重注（压缩之后）')
  assert.equal(a.mismatch, 0, 'A：判活集合 ≡ 每次请求出站的 system 集合')

  // B 预算：第一遍新注的大面（≈5000 字符）占掉合并预算 → 第二遍重注索引（≈3450）超剩余额度 → fail-visible
  for (const surface of ['capability', 'wiki-page', 'attachment'] as const) {
    const b = await overBudgetAfterFront(surface)
    assert.match(b.error ?? '', /CAR-E-MEM-BUDGET: 记忆索引超预算/, `${surface}：第二遍重注的记忆索引按「8000 − 第一遍已落字符」判预算`)
    assert.equal(b.userLogged, false, `${surface}：失败的一轮 user 未落链`)
    assert.equal(b.turnEndDelta, 0, `${surface}：不留半截 turn`)
    assert.equal(b.compactCount, 1, `${surface}：压缩已执行（抛错在第二遍，不在压缩）`)
    assert.equal(b.frontRows, FRONT_ROWS_EXPECTED[surface], `${surface}：第一遍已注入的那行留痕、第二遍未重复落`)
    assert.equal(b.recovered.steer, false, `${surface}：撤销超限项后下一轮不被排队（宿主不在忙态）`)
    assert.equal(occurrences(b.recovered.msgs, 'MEMORY_INDEX_BIG_MARKER'), 1, `${surface}：恢复轮索引在场且恰一份`)
    assert.deepEqual(
      { rows: b.recovered.frontRows, lastRowHasBig: b.recovered.lastRowHasBig },
      FRONT_AFTER_REMOVE[surface],
      `${surface}：撤销后的链态——最新一行反映撤销后的引用集；旧的大面行按 append-only 留在前缀（到下次压缩）`,
    )
    assert.equal(b.recovered.indexRows, 2, `${surface}：索引恰重注一行`)
  }
})

// ────────────── zb56-9：静态门 ──────────────

test('zb56-9 静态门：五个判重入口全部经 live 判活；lastCompact 死分支不再存在；当轮自动压缩后重算 live 并重跑前段', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/host-core/session-handle.ts', import.meta.url)), 'utf8')
  assert.match(src, /import \{[^}]*\bliveSystemTextSet\b[^}]*\} from '\.\/knowledgeInjectionLiveness\.ts'/, '判活纯模块已接线')
  assert.doesNotMatch(src, /\['type'\] === 'compact'/, 'LXD-2：lastCompact 死分支（内核 compact 事件无 type 键）已移除')
  assert.match(src, /private injectCapabilityRefs\(live: ReadonlySet<string>\)/, '能力引用判重带 live')
  assert.match(src, /private injectWikiPageRefs\(budgetChars: number, live: ReadonlySet<string>\)/, '页面引用判重带 live')
  assert.match(src, /private injectAttachments\(budgetChars: number, live: ReadonlySet<string>\)/, '附件判重带 live')
  assert.match(src, /private chainNeedsConstantInjection\(key: 'persona' \| 'user-profile' \| 'repo-wiki', currentText: string, live: ReadonlySet<string>\)/, '常驻面判重带 live')
  assert.match(src, /compactedHere = true/, 'applyRegularCompaction 成功返回后置位')
  assert.equal((src.match(/live = liveSystemTextSet\(this\.log\)/g) ?? []).length, 2, '入口算一次 + 当轮自动压缩后重算一次')
})
