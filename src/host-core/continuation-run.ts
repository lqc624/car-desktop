/**
 * CR-1 续轮驱动器（Run）——《桌面端连续执行与可读进度-详细设计-2026-12-18》§6.1~§6.8、§6.11、§6.12。
 *
 * 一次用户意图 = 一个 Run（runId = 首个回合的 turnId），跨 1~N 个内核回合；每轮收口之后是一个
 * **检查点**：复核续轮资格 → 预算 → 拒绝熔断 → 无进展 → 重试名额，产出续轮 / 止损 / 收尾三种裁决。
 *
 * 红线：
 *  - **纯函数**：全部判据只读链上事件（不调模型、不猜意图）；宿主收口回调只负责按裁决落叙事与排队。
 *    重开会话后从链上重放得到同一裁决；
 *  - **内核回合语义不变**：授权门、取消、回合级熔断、结算、FIFO 队列仍以内核回合为单位；
 *  - **fail-closed**：aborted（含工具主动停止）/ blocked / 装配错误 / 白名单外的 error 一律不续；
 *    max-tokens 不续（2026-12-19 用户裁决 Q-CR7）；
 *  - **只止损、不冒进**：任一预算维触达、连续无进展、拒绝累计达线即停，并落 stopped 叙事写明原因码。
 *
 * 步数口径（§6.9 的「每步一条 assistant 事件」实测不成立——纯工具响应没有 assistant 事件）：
 * turnEnd.meta.usage.requests（一次请求 = 一步）→ usage 事件数 → 响应起点数，见 turnStepsOf。
 *
 * CR-3（2026-12-19 用户裁决 Q-CR5）：有原因码的自动止损之后追加一轮**收尾轮**（§6.8——只交代不续跑，
 * 缺省开启、可关）；收尾轮收口后不再续轮（不变量 4）；止损 / 收尾叙事带**收口汇总**（R7——工具调用按
 * 类别 / 失败 / 被拒 / 写入文件数 / 重试 / 验证证据）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import { continuationFor, todoCountsOf, type ContinuationReason, type TurnCloseFact } from './continuation.ts'

// ────────────── 设置 ──────────────

export interface RunBudget {
  /** 轮次上限（含用户回合）；缺省 16 */
  maxRounds: number
  /** Run 内累计步数上限；缺省 512 */
  maxSteps: number
  /** 自 Run 起点起的墙钟上限（毫秒）；缺省 30 分钟 */
  maxWallClockMs: number
  /** 请求数上限（各回合 turnEnd.meta.usage.requests 之和）；缺省 256 */
  maxRequests: number
  /** 检查点间隔 = 传给内核的 preset.maxSteps；缺省 32（可取 24 / 32 / 48） */
  checkpointEverySteps: number
}

export interface ContinuationSettings {
  /** auto = 自动续轮；off = 撞限即停并显示【继续执行】 */
  mode: 'auto' | 'off'
  budget: RunBudget
  /** 连续多少个检查点区间无进展即止损；缺省 3 */
  stallCheckpoints: number
  /** Run 内 authorization-denied 累计达线即止损；缺省 5 */
  denyBudget: number
  /** 可续失败（含超窗降级）的自动重试上限；缺省 2 */
  maxRetries: number
  /** CR-3 收尾轮（§6.8）：有原因码的自动止损之后追加一轮收尾说明；缺省开（2026-12-19 用户裁决 Q-CR5） */
  wrapup: boolean
}

export function factoryContinuationSettings(): ContinuationSettings {
  return {
    mode: 'auto',
    budget: { maxRounds: 16, maxSteps: 512, maxWallClockMs: 30 * 60_000, maxRequests: 256, checkpointEverySteps: 32 },
    stallCheckpoints: 3,
    denyBudget: 5,
    maxRetries: 2,
    wrapup: true,
  }
}

const positiveInt = (v: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max ? v : fallback

/** 未知键丢弃、非法值回缺省（设置文件损坏 / 手改出错都不 fail-open） */
export function sanitizeContinuationSettings(raw: unknown): ContinuationSettings {
  const d = factoryContinuationSettings()
  if (!raw || typeof raw !== 'object') return d
  const r = raw as Record<string, unknown>
  const b = (r['budget'] && typeof r['budget'] === 'object' ? r['budget'] : {}) as Record<string, unknown>
  return {
    mode: r['mode'] === 'off' ? 'off' : 'auto',
    budget: {
      maxRounds: positiveInt(b['maxRounds'], d.budget.maxRounds),
      maxSteps: positiveInt(b['maxSteps'], d.budget.maxSteps),
      maxWallClockMs: positiveInt(b['maxWallClockMs'], d.budget.maxWallClockMs),
      maxRequests: positiveInt(b['maxRequests'], d.budget.maxRequests),
      checkpointEverySteps: positiveInt(b['checkpointEverySteps'], d.budget.checkpointEverySteps, 200),
    },
    stallCheckpoints: positiveInt(r['stallCheckpoints'], d.stallCheckpoints),
    denyBudget: positiveInt(r['denyBudget'], d.denyBudget),
    maxRetries: positiveInt(r['maxRetries'], d.maxRetries, 3),
    wrapup: typeof r['wrapup'] === 'boolean' ? r['wrapup'] : d.wrapup,
  }
}

/** 设置存储：`<userData>/continuation.json`（端侧元数据不落链——Q-ZS4 口径）；原子写，损坏回退出厂值 */
export interface ContinuationStore {
  get(): ContinuationSettings
  set(patch: { mode?: 'auto' | 'off'; budget?: Partial<RunBudget>; stallCheckpoints?: number; denyBudget?: number; maxRetries?: number; wrapup?: boolean }): ContinuationSettings
}

export function createContinuationStore(userDataDir: string): ContinuationStore {
  const file = path.join(userDataDir, 'continuation.json')
  let state = load()
  function load(): ContinuationSettings {
    if (!existsSync(file)) return factoryContinuationSettings()
    try {
      return sanitizeContinuationSettings(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      const factory = factoryContinuationSettings()
      persist(factory)
      return factory
    }
  }
  function persist(next: ContinuationSettings): void {
    mkdirSync(userDataDir, { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
  }
  return {
    get: () => state,
    set(patch) {
      state = sanitizeContinuationSettings({ ...state, ...patch, budget: { ...state.budget, ...patch.budget } })
      persist(state)
      return state
    },
  }
}

// ────────────── 裁决类型 ──────────────

/**
 * 可续失败白名单（§6.2.1）：仅限网关与传输层的瞬时故障。**错误码 → 类别映射确认前为空**（Q-CR4）
 * ——任何 error 都不自动续，保持现状；映射确认后在此登记 CAR-E-* slug。
 */
export const RETRYABLE_ERROR_CODES: readonly string[] = []

export type StopCode =
  | 'budget-rounds' | 'budget-steps' | 'budget-wall-clock' | 'budget-requests'
  | 'no-progress' | 'deny-budget' | 'retry-exhausted'
  | 'user-stopped' | 'continuation-off'

const STOP_CODES: ReadonlySet<string> = new Set<StopCode>([
  'budget-rounds', 'budget-steps', 'budget-wall-clock', 'budget-requests',
  'no-progress', 'deny-budget', 'retry-exhausted', 'user-stopped', 'continuation-off',
])
const isStopCode = (v: unknown): v is StopCode => typeof v === 'string' && STOP_CODES.has(v)

/**
 * CR-3 收尾轮的原因码全集（§6.8 / T8）：自动止损里**有原因码**的七种——止损是驱动器自己按预算 / 熔断 /
 * 名额做的决定，才需要模型交代一句「做到了哪」。用户停止（user-stopped）与连续执行关闭（continuation-off）
 * 是用户的决定，不出收尾轮；续轮中途以不可续成因收口的止损没有原因码，也不出。
 */
export const WRAPUP_CODES: ReadonlySet<StopCode> = new Set<StopCode>([
  'budget-rounds', 'budget-steps', 'budget-wall-clock', 'budget-requests',
  'no-progress', 'deny-budget', 'retry-exhausted',
])

/**
 * 收口汇总（R7）：止损 / 收尾叙事各带一份，事实本体在链、此处只是该检查点的快照。
 *  - byTool：Run 内工具调用按类别计数（含失败与被拒的调用）；
 *  - failed：有 error 的工具结果（授权被拒单列，不计入）；
 *  - files：写入去重后的文件数（成功的 fs_write / fs_delete，按路径）；
 *  - verified：验证证据——最后一次写入之后**成功退出**的测试命令数（见 isTestCommand）；0 = 链上没有
 *    独立验证证据，「完成」只是模型自报。
 */
export interface ClosingSummary {
  byTool: Record<string, number>
  failed: { total: number; byTool: Record<string, number> }
  denied: number
  files: number
  retries: number
  verified: number
}

export interface TodoView { done: number; total: number; current: string }

/** 进度快照（§6.9——事实本体在链：每个检查点的叙事各记一份） */
export interface ProgressFact {
  round: number
  stepsInRound: number
  stepsTotal: number
  toolCalls: number
  writes: number
  todo: TodoView | null
  elapsedMs: number
  usage: { input: number; output: number; cacheRead: number; cacheCreation: number; requests: number }
}

export interface BudgetSnapshot {
  rounds: { used: number; max: number }
  steps: { used: number; max: number }
  wallClock: { used: number; max: number }
  requests: { used: number; max: number }
}

export type Verdict =
  | {
      kind: 'continue'
      /** 刚收口的回合（续轮叙事挂在它名下） */
      sourceTurnId: string
      runId: string
      /** 即将执行的轮号 */
      round: number
      reason: ContinuationReason
      prompt: string
      /** 续轮前是否先做一次强制压缩（超窗降级） */
      forcedCompaction: boolean
      /** 重试类续轮的退避等待（毫秒；0 = 立即） */
      backoffMs: number
      progress: ProgressFact
      budget: BudgetSnapshot
    }
  | {
      kind: 'stop'
      /** 刚收口的回合 */
      sourceTurnId: string
      /** 止损原因码；续轮中途以不可续成因收口（非用户停止）= null，只有 cause */
      code: StopCode | null
      message: string | null
      /** 收口事实（turnEnd 的 detail / reason） */
      cause: string
      /** 本次检查点的可续成因（null = 没有可续成因；Run 的待办仍未完成时作提示性标注） */
      reason: ContinuationReason | null
      runId: string
      round: number
      progress: ProgressFact
      budget: BudgetSnapshot
      /** CR-3：带原因码的自动止损且开关开启 → 其后追加一轮收尾（宿主据此排收尾轮，不直接落 stopped） */
      wrapup: boolean
      /** CR-3：该检查点的收口汇总（落 stopped 叙事） */
      summary: ClosingSummary
    }
  | { kind: 'finish' }

export type ContinueVerdict = Extract<Verdict, { kind: 'continue' }>
export type StopVerdict = Extract<Verdict, { kind: 'stop' }>

export interface RunFact {
  runId: string
  /** 当前轮号（= 已执行的轮数） */
  round: number
  /** 本 Run 已执行的各轮 turnId（链序） */
  rounds: string[]
  /** Run 起点事件 seq / 时刻（首条 user 事件） */
  startSeq: number
  startTs: number
  stepsTotal: number
  requests: number
  toolCalls: number
  writes: number
  denies: number
  /** 已执行的重试轮数 */
  retries: number
  /** 本 Run 最近一次 todo_write 的清单（无 = null） */
  todo: TodoView | null
  /** 尾部连续无进展的检查点区间数 */
  stall: number
  usage: ProgressFact['usage']
  /** 收口汇总（R7） */
  summary: ClosingSummary
}

// ────────────── 链上派生 ──────────────

const WRITE_TOOLS: ReadonlySet<string> = new Set(['fs_write', 'fs_delete'])
const RETRY_REASONS: ReadonlySet<string> = new Set(['retryable-failure', 'context-limit'])
const CONTINUATION_REASONS: ReadonlySet<string> = new Set(['max-steps', 'incomplete-todos', 'retryable-failure', 'context-limit'])
const CONTINUATION_TYPE = 'turn/continuation'

type Payload = Record<string, unknown>
const payloadOf = (e: SessionEventDTO): Payload => (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Payload) : {})
const isContinuation = (e: SessionEventDTO): boolean => e.kind === 'system' && payloadOf(e)['type'] === CONTINUATION_TYPE
const toolOf = (e: SessionEventDTO): string => String((payloadOf(e)['tool'] ?? ''))
const isTodo = (e: SessionEventDTO): boolean => e.kind === 'toolCall' && toolOf(e) === 'todo_write'

/**
 * 测试命令的识别（收口汇总的验证证据口径）。启发式：只认链上调用参数里的命令原文；命中之后不得再接
 * shell 控制符 / 管道 / 命令替换——`npm test || true`、`npm test | tail` 的退出码不属于测试本身，
 * 不算证据。`cd x && npm test`、`npm test > out.log` 算（退出码仍是测试的）。
 */
const TEST_COMMAND = /(?:^|[\s;&|`$])(?:npx\s+(?:jest|vitest|mocha|playwright|ava)|npm\s+(?:run\s+)?test|pnpm\s+(?:test|jest|vitest)|yarn\s+(?:test|jest|vitest)|bun\s+(?:test|jest|vitest)|node\s+--test|python\d*\s+-m\s+(?:pytest|unittest)|pytest|go\s+test|cargo\s+test|jest|vitest|mocha|phpunit|dotnet\s+test|mvn\s+test|gradlew?\s+test)(?=\s|$)/
export function isTestCommand(command: string): boolean {
  const m = TEST_COMMAND.exec(command)
  return m !== null && !/[;|&`]|\$\(/.test(command.slice(m.index + m[0].length))
}

/** 一步 = 一次模型请求：usage 起点优先；usage 缺席（网关不回用量 / 假模型）时每次响应的起点计一步 */
function responseStarts(events: readonly SessionEventDTO[], turnId: string): number {
  let n = 0
  let prevKind: string | null = null
  for (const e of events) {
    if (e.turnId !== turnId) continue
    const responseSide = e.kind === 'usage' || e.kind === 'thinking' || e.kind === 'assistant' || e.kind === 'toolCall'
    if (responseSide) {
      const continues = prevKind === 'usage' || prevKind === 'thinking' || prevKind === 'assistant' || (prevKind === 'toolCall' && e.kind === 'toolCall')
      if (!continues) n++
    }
    prevKind = e.kind
  }
  return n
}

function usageEvents(events: readonly SessionEventDTO[], turnId: string): number {
  let n = 0
  for (const e of events) {
    if (e.kind !== 'usage' || e.turnId !== turnId || payloadOf(e)['purpose'] === 'compaction') continue
    n++
  }
  return n
}

function turnEndUsage(events: readonly SessionEventDTO[], turnId: string): Record<string, unknown> | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind !== 'turnEnd' || e.turnId !== turnId) continue
    const u = (e.meta ?? {})['usage']
    return u && typeof u === 'object' ? (u as Record<string, unknown>) : null
  }
  return null
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** 回合步数：turnEnd.meta.usage.requests → usage 事件数 → 响应起点数 */
export function turnStepsOf(events: readonly SessionEventDTO[], turnId: string): number {
  const u = turnEndUsage(events, turnId)
  if (u && typeof u['requests'] === 'number') return num(u['requests'])
  const usage = usageEvents(events, turnId)
  return usage > 0 ? usage : responseStarts(events, turnId)
}

/**
 * 本回合的预约叙事（continuationTurnId === turnId 的 scheduled / wrapup）；无 = 用户回合。
 * 收尾叙事同样把收尾轮挂到源回合名下——收尾轮算进同一个 Run（轮号 / 步数 / 进度快照）。
 */
function scheduledFor(events: readonly SessionEventDTO[], turnId: string): Payload | null {
  for (const e of events) {
    if (!isContinuation(e)) continue
    const p = payloadOf(e)
    if ((p['outcome'] === 'scheduled' || p['outcome'] === 'wrapup') && p['continuationTurnId'] === turnId) return p
  }
  return null
}

/** 自 turnId 沿预约叙事的 sourceTurnId 回溯到 Run 首轮（链序） */
function roundsUpTo(events: readonly SessionEventDTO[], turnId: string): string[] {
  const order = [turnId]
  let cur = turnId
  for (let guard = 0; guard < 10_000; guard++) {
    const sched = scheduledFor(events, cur)
    const source = sched?.['sourceTurnId']
    if (typeof source !== 'string' || order.includes(source)) break
    order.unshift(source)
    cur = source
  }
  return order
}

/** 本回合的收尾叙事（continuationTurnId === turnId 的 wrapup）；有 = 本回合是收尾轮 */
function wrapupFor(events: readonly SessionEventDTO[], turnId: string): Payload | null {
  const sched = scheduledFor(events, turnId)
  return sched?.['outcome'] === 'wrapup' ? sched : null
}

/** 归一化调用签名：工具名 + 去空白 / 时间戳 / 长十六进制 id 的参数（内核 failureSignature 同规则） */
function signatureOf(tool: string, args: unknown): string {
  // todo_write 的签名不含参数：列待办在本 Run 内只算一次进展，改措辞不算（完成数增加另算）
  if (tool === 'todo_write') return tool
  let s: string
  try {
    s = JSON.stringify(args ?? null) ?? 'null'
  } catch {
    s = String(args)
  }
  return `${tool}:${s.replace(/\s+/g, '').replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<ts>').replace(/\b[0-9a-f]{8,}\b/g, '<id>')}`
}

interface SuccessCall { seq: number; progress: boolean }
interface Scan {
  stepsTotal: number
  requests: number
  toolCalls: number
  writes: number
  denies: number
  usage: ProgressFact['usage']
  successCalls: SuccessCall[]
  todo: TodoView | null
  startSeq: number
  startTs: number
  // 收口汇总（R7）的原始计数
  byTool: Map<string, number>
  failedByTool: Map<string, number>
  failedTotal: number
  paths: Set<string>
  /** 最后一次成功写入的调用 seq（无写入 = -1）——验证证据的时间界 */
  lastWriteSeq: number
  /** 测试命令调用：调用 seq + 后台任务号（退出事实按任务号在链上找） */
  bashTests: { seq: number; taskId: string }[]
}

/** 扫描一个 Run 已执行的各轮：计数 + 进展证据（逐次成功调用标注是否构成进展）+ 收口汇总的原始计数 */
function scanRun(events: readonly SessionEventDTO[], rounds: readonly string[]): Scan {
  const inRun = new Set(rounds)
  const out: Scan = {
    stepsTotal: 0, requests: 0, toolCalls: 0, writes: 0, denies: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 },
    successCalls: [], todo: null, startSeq: 0, startTs: 0,
    byTool: new Map(), failedByTool: new Map(), failedTotal: 0, paths: new Set(), lastWriteSeq: -1, bashTests: [],
  }
  for (const t of rounds) {
    out.stepsTotal += turnStepsOf(events, t)
    const u = turnEndUsage(events, t)
    const req = u && typeof u['requests'] === 'number' ? num(u['requests']) : usageEvents(events, t)
    out.requests += req
    out.usage.requests += req
    if (u) {
      out.usage.input += num(u['input'])
      out.usage.output += num(u['output'])
      out.usage.cacheRead += num(u['cacheRead'])
      out.usage.cacheCreation += num(u['cacheCreation'])
    }
  }
  const first = events.find((e) => e.kind === 'user' && e.turnId === rounds[0])
  if (first) { out.startSeq = first.seq; out.startTs = first.ts }
  // 配对：结果归入其之前最近的同 id 调用（授权中间记录带 error 键——不算成功）
  const pending = new Map<string, SessionEventDTO>()
  const seen = new Set<string>()
  const written = new Set<string>()
  let todoDone = 0
  for (const e of events) {
    if (!inRun.has(e.turnId)) continue
    if (e.kind === 'toolCall') {
      out.toolCalls++
      out.byTool.set(toolOf(e), (out.byTool.get(toolOf(e)) ?? 0) + 1)
      pending.set(`${e.turnId}:${String(payloadOf(e)['id'])}`, e)
      continue
    }
    if (e.kind === 'system' && payloadOf(e)['type'] === 'subagent/join' && payloadOf(e)['reason'] === 'completed') {
      out.successCalls.push({ seq: e.seq, progress: true })
      continue
    }
    if (e.kind !== 'toolResult') continue
    const p = payloadOf(e)
    if (p['error'] === 'authorization-denied') {
      if (p['granted'] === false) out.denies++
      continue
    }
    const call = pending.get(`${e.turnId}:${String(p['id'])}`)
    if (!call) continue // 带结果的重复记录（内核 last-wins）——只认第一次配对
    pending.delete(`${e.turnId}:${String(p['id'])}`)
    const cp = payloadOf(call)
    const tool = toolOf(call)
    if (p['error'] !== undefined) {
      out.failedTotal++
      out.failedByTool.set(tool, (out.failedByTool.get(tool) ?? 0) + 1)
      continue
    }
    let progress = false
    const key = `${call.turnId}:${String(cp['id'])}`
    const path = cp['args'] && typeof cp['args'] === 'object' ? (cp['args'] as Record<string, unknown>)['path'] : undefined
    if (WRITE_TOOLS.has(tool)) {
      if (typeof path === 'string') out.paths.add(path)
      if (!written.has(key)) { written.add(key); out.writes++; progress = true }
      out.lastWriteSeq = call.seq
    }
    if (isTodo(call)) {
      const view = todoCountsOf(call)
      if (view) {
        if (view.done > todoDone) progress = true
        todoDone = Math.max(todoDone, view.done)
        out.todo = view
      }
    }
    const args = cp['args'] && typeof cp['args'] === 'object' ? (cp['args'] as Record<string, unknown>) : {}
    if (tool === 'bash_run' && typeof args['command'] === 'string' && isTestCommand(args['command'])) {
      const r = p['result'] && typeof p['result'] === 'object' ? (p['result'] as Record<string, unknown>)['taskId'] : undefined
      if (typeof r === 'string') out.bashTests.push({ seq: call.seq, taskId: r })
    }
    const sig = signatureOf(tool, cp['args'])
    if (!seen.has(sig)) { seen.add(sig); progress = true }
    out.successCalls.push({ seq: call.seq, progress })
  }
  return out
}

/**
 * 验证证据（R7）：测试命令成功退出的事实。后台任务的退出叙事 turnId 是 'session'（不归属任何回合），
 * 按 bash_run 结果里的任务号对应；只认最后一次成功写入**之后**发起的测试（其前的测试可能跑在旧代码上），
 * 且收口时仍在运行 / 被终止的不算。经 shell 的写入（`echo > file`）链上无法归因，不计入时间界。
 */
function verifiedOf(events: readonly SessionEventDTO[], scan: Scan): number {
  const exits = new Map<string, boolean>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const p = payloadOf(e)
    if (p['type'] !== 'bash/exit' || typeof p['taskId'] !== 'string') continue
    exits.set(p['taskId'], p['exitCode'] === 0 && p['stopped'] !== true)
  }
  return scan.bashTests.filter((b) => b.seq > scan.lastWriteSeq && exits.get(b.taskId) === true).length
}

/** Run 事实（纯链上派生）。旧版续段（预约叙事无 runId / user 事件无 meta）同样沿 sourceTurnId 归入源回合的 Run */
export function runOf(events: readonly SessionEventDTO[], turnId: string): RunFact {
  const rounds = roundsUpTo(events, turnId)
  const scan = scanRun(events, rounds)
  const checkpoints = events.filter((e) => isContinuation(e) && payloadOf(e)['outcome'] === 'scheduled' && rounds.includes(String(payloadOf(e)['sourceTurnId'])) && e.seq > scan.startSeq).map((e) => e.seq)
  // 无进展：区间 = （上一检查点 seq → 下一检查点 seq]，最后一个区间开到当前。自尾部向前数，
  // 遇到有进展的区间即停
  let stall = 0
  let upper = Number.MAX_SAFE_INTEGER
  for (let j = checkpoints.length; j >= 0; j--) {
    const lower = j === 0 ? scan.startSeq : checkpoints[j - 1]!
    if (scan.successCalls.some((c) => c.seq > lower && c.seq <= upper && c.progress)) break
    stall++
    upper = lower
  }
  let retries = 0
  for (let i = 1; i < rounds.length; i++) {
    const sched = scheduledFor(events, rounds[i]!)
    // 只数续轮预约：收尾叙事沿用了止损时的可续成因，不是一次重试
    if (sched?.['outcome'] !== 'scheduled') continue
    const reason = sched['reason']
    if (typeof reason === 'string' && RETRY_REASONS.has(reason)) retries++
  }
  return {
    runId: rounds[0]!, round: rounds.length, rounds,
    startSeq: scan.startSeq, startTs: scan.startTs,
    stepsTotal: scan.stepsTotal, requests: scan.requests, toolCalls: scan.toolCalls,
    writes: scan.writes, denies: scan.denies, usage: scan.usage,
    todo: scan.todo, retries, stall,
    summary: {
      byTool: Object.fromEntries(scan.byTool),
      failed: { total: scan.failedTotal, byTool: Object.fromEntries(scan.failedByTool) },
      denied: scan.denies,
      files: scan.paths.size,
      retries,
      verified: verifiedOf(events, scan),
    },
  }
}

function progressOf(events: readonly SessionEventDTO[], run: RunFact, turnId: string, now: number): ProgressFact {
  return {
    round: run.round,
    stepsInRound: turnStepsOf(events, turnId),
    stepsTotal: run.stepsTotal,
    toolCalls: run.toolCalls,
    writes: run.writes,
    todo: run.todo,
    elapsedMs: Math.max(0, now - run.startTs),
    usage: run.usage,
  }
}

export function budgetOf(run: RunFact, budget: RunBudget, now: number): BudgetSnapshot {
  return {
    rounds: { used: run.round, max: budget.maxRounds },
    steps: { used: run.stepsTotal, max: budget.maxSteps },
    wallClock: { used: Math.max(0, now - run.startTs), max: budget.maxWallClockMs },
    requests: { used: run.requests, max: budget.maxRequests },
  }
}

/**
 * CR-2（设计 §6.9 的末检查点）：Run 正常收口时的事实快照——轮号 / 步数 / 调用 / 待办 / 预算，与 scheduled /
 * stopped 叙事里的 progress 同构。**单轮即结束的普通回合返回 null**（不落收口叙事——链形态与 CR-1 之前
 * 逐字节一致）；只有被续过的 Run 才需要一条 finished 叙事，否则末轮的步数与调用在链上没有落点。
 */
export function runClosing(events: readonly SessionEventDTO[], turnId: string, budget: RunBudget, now: number): { run: RunFact; progress: ProgressFact; budget: BudgetSnapshot } | null {
  const run = runOf(events, turnId)
  if (run.round < 2) return null
  return { run, progress: progressOf(events, run, turnId, now), budget: budgetOf(run, budget, now) }
}

/** 续轮提示词：固定短模板（≤ 约 150 字），三条指令取自 DSH 的续轮与续跑提示词；以「[自动续跑」开头 */
export function continuationPrompt(reason: ContinuationReason, round: number, todo: TodoView | null): string {
  const retry = reason === 'retryable-failure' || reason === 'context-limit'
  const why = reason === 'max-steps'
    ? '上一轮达到单回合步数上限'
    : reason === 'incomplete-todos'
      ? '上一轮已收尾但待办未完成'
      : reason === 'retryable-failure'
        ? '上一轮请求失败'
        : '上一轮疑似超出上下文窗口，已尝试压缩'
  const head = retry ? `[自动续跑 · 重试]` : `[自动续跑 · 第 ${round} 轮]`
  return `${head}${why}。以工作区、工具结果与链上状态为准，不要假设先前的叙述仍然成立；先核对已完成的工作再继续，不要重复已完成的操作；仅当确实需要用户裁决或遇到不可绕过的外部阻塞时才停下并明确原因。${todo ? `待办 ${todo.done}/${todo.total} 已完成，当前项：${todo.current}。` : ''}`
}

/**
 * CR-3 收尾提示词（§6.8）：固定短模板，以「[收尾说明] 开头——自动止损之后让模型交代一句「做到了哪」。
 * 只交代、不续跑（不调工具；四项 = 已完成 / 未完成 / 如何验证 / 需要用户做什么），只写链上有据可查的事实。
 */
export function wrapupPrompt(message: string | null): string {
  return `[收尾说明] 连续执行已自动停止${message ? `：${message}` : ''}。不要调用工具，不要继续执行任务；按「已完成什么 / 未完成什么 / 如何验证 / 需要用户做什么」四项做简短交代，只写链上有据可查的事实，不要编造。`
}

function stopMessage(code: StopCode, run: RunFact, budget: RunBudget, settings: ContinuationSettings): string {
  switch (code) {
    case 'budget-rounds': return `已达到连续执行的轮次上限（${run.round}/${budget.maxRounds} 轮）`
    case 'budget-steps': return `已达到连续执行的步数预算（${run.stepsTotal}/${budget.maxSteps} 步）`
    case 'budget-wall-clock': return `已达到连续执行的时间预算（${Math.round((budget.maxWallClockMs) / 60_000)} 分钟）`
    case 'budget-requests': return `已达到连续执行的请求预算（${run.requests}/${budget.maxRequests} 次请求）`
    case 'no-progress': return `连续 ${run.stall} 个检查点没有进展（没有新的成功操作，待办也没有推进）`
    case 'deny-budget': return `连续执行期间累计 ${run.denies} 次授权被拒`
    case 'retry-exhausted': return `自动重试已用完（${settings.maxRetries} 次）`
    case 'user-stopped': return '已按你的停止指令结束'
    case 'continuation-off': return '连续执行已关闭——需要时手动继续'
  }
}

/**
 * 检查点裁决（纯函数）。events = 链上全量事件；close = 刚收口回合的 turnEnd 事实；now = 墙钟。
 * retryableCodes = 可续失败白名单（缺省 RETRYABLE_ERROR_CODES——映射确认前为空；测试可注入）。
 */
export function checkpointDecide(
  events: readonly SessionEventDTO[],
  close: TurnCloseFact,
  settings: ContinuationSettings,
  now = Date.now(),
  retryableCodes: readonly string[] = RETRYABLE_ERROR_CODES,
): Verdict {
  const run = runOf(events, close.turnId)
  const progress = progressOf(events, run, close.turnId, now)
  const snapshot = budgetOf(run, settings.budget, now)
  const todoLeft = run.todo !== null && run.todo.done < run.todo.total
  const stop = (code: StopCode | null, reason: ContinuationReason | null): StopVerdict => ({
    kind: 'stop', code, sourceTurnId: close.turnId,
    message: code ? stopMessage(code, run, settings.budget, settings) : null,
    cause: close.detail || close.reason || 'unknown',
    reason, runId: run.runId, round: run.round, progress, budget: snapshot,
    wrapup: code !== null && WRAPUP_CODES.has(code) && settings.wrapup,
    summary: run.summary,
  })
  // CR-3 收尾轮收口（§6.8 / 不变量 4）：不再续轮——沿用收尾叙事记下的原因码 / 说明 / 成因落 stopped
  // （说明不按收尾轮的步数重算）；收尾轮被用户停止 → user-stopped；叙事里的原因码被改坏 → 无原因码
  const wrap = wrapupFor(events, close.turnId)
  if (wrap) {
    if (close.reason === 'aborted') return stop('user-stopped', null)
    const code = isStopCode(wrap['code']) ? wrap['code'] : null
    const cause = wrap['cause']
    const reason = wrap['reason']
    return {
      kind: 'stop', code, sourceTurnId: close.turnId,
      message: code && typeof wrap['message'] === 'string' ? wrap['message'] : null,
      cause: typeof cause === 'string' && cause ? cause : close.detail || close.reason || 'unknown',
      reason: typeof reason === 'string' && CONTINUATION_REASONS.has(reason) ? (reason as ContinuationReason) : null,
      runId: run.runId, round: run.round, progress, budget: snapshot,
      wrapup: false, summary: run.summary,
    }
  }
  // 用户自己的回合不可续 = 静默收尾；续轮中途不可续 = stopped（用户停止单列原因码）
  const inRun = run.round > 1
  const notContinuable = (): Verdict => (!inRun ? { kind: 'finish' } : close.reason === 'aborted' ? stop('user-stopped', null) : stop(null, null))
  if (close.reason === 'aborted' || close.reason === 'blocked' || close.stage === 'prepare' || close.reason === 'max-tokens') return notContinuable()

  let reason: ContinuationReason
  let forcedCompaction = false
  let backoffMs = 0
  if (close.reason === 'error' && close.detail === 'max-steps') {
    reason = 'max-steps'
  } else if (close.reason === 'error') {
    // 可续失败：超窗降级（旧内核无 K-4）或白名单内的瞬时故障——按 Run 的重试名额计
    if (close.kind === 'context-limit-suspect') { reason = 'context-limit'; forcedCompaction = true }
    else if (retryableCodes.includes(close.slug ?? '') || (close.code !== undefined && retryableCodes.includes(close.code))) {
      reason = 'retryable-failure'
      backoffMs = run.retries === 0 ? 2000 : 8000
    } else {
      return notContinuable()
    }
    if (run.retries >= settings.maxRetries) return stop('retry-exhausted', reason)
  } else if (close.reason === 'completed') {
    // 待办判据只认本回合写过的 todo_write（continuationFor）。续轮整轮没动工具而 Run 的待办仍未完成
    // = 只说不做 → 止损（沿 v0 的止损叙事形态：reason 标注待办、cause 记收口事实）
    const decision = continuationFor(events, close)
    if (decision) reason = decision.reason
    else return inRun && todoLeft ? stop(null, 'incomplete-todos') : { kind: 'finish' }
  } else {
    return notContinuable()
  }
  if (settings.mode === 'off') return stop('continuation-off', reason)
  const b = snapshot
  if (b.rounds.used >= b.rounds.max) return stop('budget-rounds', reason)
  if (b.steps.used >= b.steps.max) return stop('budget-steps', reason)
  if (b.wallClock.used >= b.wallClock.max) return stop('budget-wall-clock', reason)
  if (b.requests.used >= b.requests.max) return stop('budget-requests', reason)
  if (settings.denyBudget > 0 && run.denies >= settings.denyBudget) return stop('deny-budget', reason)
  if (run.stall >= settings.stallCheckpoints) return stop('no-progress', reason)
  const round = run.round + 1
  return {
    kind: 'continue', sourceTurnId: close.turnId, runId: run.runId, round, reason,
    prompt: continuationPrompt(reason, round, run.todo),
    forcedCompaction, backoffMs,
    progress, budget: snapshot,
  }
}
