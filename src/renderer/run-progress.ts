/**
 * CR-2 可读进度（设计 §6.9 ~ §6.11）：消息流的进度派生——纯函数面（node 可测；零 React / 零 IPC）。
 *
 * 事实本体在链：各检查点的 `turn/continuation.progress` 是落链的快照；运行时快照的 `progress` 是同一套计数
 * 的实时值（宿主 runProgressOf）。本模块只做派生与文案，不新增事实源：
 *  - runsOf / runTurnsOf：多轮 Run 归一个视觉段（锚 = 首轮首条 user 事件）+ 回合 → Run / 轮号映射；
 *  - checkpointOf / checkpointRowText：检查点行（取代「自动续跑：… → T12」）与 Run 收口行；
 *  - resumedMaxSteps：断点改判——Run 中间轮的 error/max-steps 紧随同源续轮预约时不出失败行；
 *  - contFactOf / runDividerText：续轮 user 事件 = 段内细分隔线（不出用户气泡、不进问题地图）；
 *  - budget* / formatRunClock / runHeadView / runHeadText / activityView / progressSummary：段头、状态面板、
 *    当前活动行的取数与文案。
 *
 * CR-3 收尾与恢复（设计 §6.8 / §6.2.2 / §6.11 R7 / R9）：
 *  - wrapupFactOf / wrapupRowText：收尾叙事 → 收尾行；stopFactOf / continuationLineText：止损行（文案与
 *    App 的旧叙事分支同源）；stopAtTail / stopBarVisible：止损动作条只挂链尾、且本 Run 没在执行；
 *  - closingSummaryLines / completionLabel：收口汇总（R7）与完成标注——「完成」默认是模型自报，
 *    仅当链上有验证证据（最后一次写入之后有测试命令成功退出）才标已验证。
 *
 * 旧链兼容（T14 / T27）：续段叙事无 runId / progress、user 事件无 meta.source 的 12-17 之前的会话——以上
 * 各函数一律返回 null / 空集，调用方按现状渲染；0.26.0 的 stopped / finished 叙事没有 summary 键 = 不出汇总、不下结论。
 */
import type { RunBudgetCell, RunBudgetKey, RunProgressState } from '../shared/ipc-contract.ts'

type Payload = Record<string, unknown>
const payloadOf = (e: { payload: unknown }): Payload => (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Payload) : {})
const isContinuation = (e: { kind: string; payload: unknown }): boolean => e.kind === 'system' && payloadOf(e)['type'] === 'turn/continuation'

/** 链事件最小形态（派生只读这几键——宿主 DTO / 落盘行 / 测试夹具皆可传） */
export interface ChainEvent {
  seq: number
  ts: number
  kind: string
  turnId: string
  payload: unknown
  meta?: Record<string, unknown> | null
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)

// ────────────── 检查点事实（链上） ──────────────

export interface RunTodoView {
  done: number
  total: number
  current: string
}

export type CheckpointOutcome = 'scheduled' | 'finished' | 'stopped' | 'wrapup'

/** Run 累计用量（叙事 progress.usage 的快照；非法 = null） */
export interface RunUsage {
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  requests: number
}

/** 收口汇总（R7）的屏面事实——宿主 ClosingSummary 落在 stopped / wrapup / finished 叙事上；非法 = null */
export interface ClosingSummaryFact {
  byTool: Record<string, number>
  failed: { total: number; byTool: Record<string, number> }
  denied: number
  files: number
  retries: number
  verified: number
  /** 子 Agent 用量（2026-12-20 起的叙事带；旧叙事 / 叙事无此键 = null） */
  subagent?: { joined: number; requests: number; input: number; output: number } | null
}

/** 一条检查点叙事（CR-1 形态：带 runId + progress）的屏面事实 */
export interface CheckpointFact {
  seq: number
  outcome: CheckpointOutcome
  runId: string
  /** scheduled / wrapup = 即将执行的轮号；finished / stopped = 已执行的轮数 */
  round: number
  sourceTurnId: string
  reason: string | null
  /** 止损原因码（stopped；收尾叙事沿用止损的原因码） */
  code: string | null
  message: string | null
  /** Run 累计步数（一次请求 = 一步） */
  stepsTotal: number
  toolCalls: number
  /** Run 累计成功写操作 */
  writes: number
  todo: RunTodoView | null
  /** 自 Run 起点起到该检查点 */
  elapsedMs: number
  budget: Record<RunBudgetKey, RunBudgetCell>
  usage: RunUsage | null
  /** 收口汇总（CR-3 起的 stopped / wrapup / finished 叙事；scheduled 与 0.26.0 的叙事 = null） */
  summary: ClosingSummaryFact | null
  /** VB 批：finished 叙事的可选键 acceptance（验收路径才有——通过 / 确定性跳过 / 人工按现状收口） */
  acceptance: CheckpointAcceptanceFact | null
}

export interface CheckpointAcceptanceFact {
  specHash: string
  verdictSeq: number
  attempts: number
  skipped: boolean
  overridden: boolean
}

/** finished.acceptance 的解析：形态不全 = null（当作未走验收路径的普通收口） */
const acceptanceOf = (v: unknown): CheckpointAcceptanceFact | null => {
  const a = obj(v)
  if (!a || typeof a['specHash'] !== 'string' || !isNum(a['verdictSeq']) || !isNum(a['attempts'])) return null
  return { specHash: a['specHash'], verdictSeq: a['verdictSeq'], attempts: a['attempts'], skipped: a['skipped'] === true, overridden: a['overridden'] === true }
}

const cellOf = (v: unknown): RunBudgetCell => {
  const c = v && typeof v === 'object' ? (v as Record<string, unknown>) : {}
  return { used: Math.max(0, num(c['used'])), max: num(c['max']) }
}
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null)

const counterMap = (v: unknown): Record<string, number> | null => {
  const o = obj(v)
  if (!o) return null
  const out: Record<string, number> = {}
  for (const [k, x] of Object.entries(o)) {
    if (!isNum(x)) return null
    out[k] = x
  }
  return out
}

/** 收口汇总的解析：结构不全 / 计数非有限数 = null（不猜——旧链叙事没有这个键） */
const summaryOf = (v: unknown): ClosingSummaryFact | null => {
  const s = obj(v)
  if (!s) return null
  const byTool = counterMap(s['byTool'])
  const f = obj(s['failed'])
  const failedByTool = f ? counterMap(f['byTool']) : null
  if (!byTool || !f || !failedByTool || !isNum(f['total'])) return null
  const { denied, files, retries, verified } = s
  if (!isNum(denied) || !isNum(files) || !isNum(retries) || !isNum(verified)) return null
  const sa = obj(s['subagent'])
  const subagent = sa && isNum(sa['joined']) && isNum(sa['requests']) && isNum(sa['input']) && isNum(sa['output'])
    ? { joined: sa['joined'], requests: sa['requests'], input: sa['input'], output: sa['output'] }
    : null
  return { byTool, failed: { total: f['total'], byTool: failedByTool }, denied, files, retries, verified, subagent }
}

const usageOf = (v: unknown): RunUsage | null => {
  const u = obj(v)
  if (!u || !isNum(u['input']) || !isNum(u['output']) || !isNum(u['cacheRead']) || !isNum(u['cacheCreation']) || !isNum(u['requests'])) return null
  return { input: u['input'], output: u['output'], cacheRead: u['cacheRead'], cacheCreation: u['cacheCreation'], requests: u['requests'] }
}

/** 检查点叙事 → 事实；旧版续段叙事（无 runId / 无 progress）与非叙事事件 = null（调用方走旧文案） */
export function checkpointOf(e: ChainEvent): CheckpointFact | null {
  if (!isContinuation(e)) return null
  const p = payloadOf(e)
  const outcome = p['outcome']
  if (outcome !== 'scheduled' && outcome !== 'finished' && outcome !== 'stopped' && outcome !== 'wrapup') return null
  const runId = str(p['runId'])
  const progress = obj(p['progress'])
  if (!runId || !progress || typeof progress['stepsTotal'] !== 'number') return null
  const t = progress['todo']
  const budget = obj(p['budget']) ?? {}
  return {
    seq: e.seq,
    outcome,
    runId,
    round: num(p['round']),
    sourceTurnId: String(p['sourceTurnId'] ?? ''),
    reason: str(p['reason']),
    code: str(p['code']),
    message: str(p['message']),
    stepsTotal: num(progress['stepsTotal']),
    toolCalls: num(progress['toolCalls']),
    writes: num(progress['writes']),
    todo: t && typeof t === 'object' ? { done: num((t as Record<string, unknown>)['done']), total: num((t as Record<string, unknown>)['total']), current: String((t as Record<string, unknown>)['current'] ?? '') } : null,
    elapsedMs: Math.max(0, num(progress['elapsedMs'])),
    budget: { rounds: cellOf(budget['rounds']), steps: cellOf(budget['steps']), wallClock: cellOf(budget['wallClock']), requests: cellOf(budget['requests']) },
    usage: usageOf(progress['usage']),
    summary: summaryOf(p['summary']),
    acceptance: acceptanceOf(p['acceptance']),
  }
}

/** 出检查点行的叙事：scheduled（检查点 → 续轮）/ finished（Run 正常收口）；stopped 走止损行、wrapup 走收尾行、旧叙事走旧文案 */
export function checkpointRowOf(e: ChainEvent): CheckpointFact | null {
  const fact = checkpointOf(e)
  return fact && fact.outcome !== 'stopped' && fact.outcome !== 'wrapup' ? fact : null
}

/** CR-1 形态的止损叙事 → 事实（带动作条数据）；旧链止损叙事（无 runId / progress）= null（走旧文案，无动作条） */
export function stopFactOf(e: ChainEvent): CheckpointFact | null {
  const fact = checkpointOf(e)
  return fact && fact.outcome === 'stopped' ? fact : null
}

/** 收尾叙事 → 事实 */
export function wrapupFactOf(e: ChainEvent): CheckpointFact | null {
  const fact = checkpointOf(e)
  return fact && fact.outcome === 'wrapup' ? fact : null
}

/** 收尾行文案：连续执行为什么停的（止损叙事里的原因码与说明）+ 这一轮要模型做什么 */
export function wrapupRowText(f: CheckpointFact): string {
  return `收尾轮 · 第 ${f.round} 轮：连续执行已自动停止——${f.message ?? f.code ?? '原因未记录'}。其后不再自动续轮，只让模型交代「已完成什么 / 未完成什么 / 如何验证 / 需要用户做什么」；不需要收尾说明可在设置里关闭收尾轮。`
}

/** 用量数字的屏面口径（与收口行 fmtTok 同规则：万位起折成 k） */
export function formatTokens(n: number): string {
  return n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(n)
}

/** 源回合的用量（turnEnd.meta.usage）——检查点行承接原收口行的用量信息 */
export function sourceTurnUsage(events: readonly ChainEvent[], fromSeq: number, turnId: string): Record<string, number> | null {
  for (let j = fromSeq - 1; j >= 0; j--) {
    const e = events[j]!
    if (e.turnId !== turnId || e.kind !== 'turnEnd' || e.turnId.startsWith('authz:')) continue
    const u = (e.meta ?? {})['usage']
    return u && typeof u === 'object' ? (u as Record<string, number>) : null
  }
  return null
}

/** 检查点行 / 收口行文案；stopped = null（止损行走既有文案——CR-3 的收口汇总与动作条另案） */
export function checkpointRowText(fact: CheckpointFact, usage: Record<string, number> | null): string | null {
  if (fact.outcome === 'stopped') return null
  // VB 批：验收确定性跳过的单轮 Run 不出收口行（纯问答每轮都补一行「完成」是噪音）；多轮 Run 照常收口
  if (fact.outcome === 'finished' && fact.acceptance?.skipped && fact.round <= 1) return null
  const acc = fact.outcome === 'finished' && fact.acceptance
    ? fact.acceptance.overridden ? '✓ 人工按现状收口（验收未通过/未完成，原结论保留）'
      : fact.acceptance.skipped ? '✓ 连续执行完成（验收：确定性跳过）'
        : '✓ 验收通过'
    : null
  const parts = fact.outcome === 'finished'
    ? [acc ?? '✓ 连续执行完成', `第 ${fact.round} 轮`, `${fact.stepsTotal} 步`]
    : ['✓ 检查点', `第 ${fact.stepsTotal} 步`]
  parts.push(`${fact.toolCalls} 次工具调用`)
  if (fact.writes > 0) parts.push(`已写 ${fact.writes} 个文件`)
  if (fact.todo) parts.push(`待办 ${fact.todo.done}/${fact.todo.total}`)
  if (fact.outcome === 'finished') {
    if (fact.elapsedMs > 0) parts.push(formatRunClock(fact.elapsedMs))
  } else if (usage) {
    const cache = num(usage['cacheRead'])
    parts.push(`用量 in ${formatTokens(num(usage['input']))} / out ${formatTokens(num(usage['output']))}${cache > 0 ? ` / 缓存读 ${formatTokens(cache)}` : ''}`)
  }
  return parts.join(' · ')
}

// ────────────── Run 段（链上） ──────────────

export interface RunHead {
  runId: string
  /** 段首 = 首轮首条 user 事件的链 seq */
  seq: number
  startTs: number
  /** 各轮 turnId（链序；rounds[0] = 首轮） */
  rounds: string[]
  /** 链上最后一条检查点叙事（还没到过检查点 = null） */
  last: CheckpointFact | null
  /** finished = 正常收口；stopped = 止损；open = 仍在进行 / 链上没有收口叙事 */
  state: 'open' | 'finished' | 'stopped'
}

interface RunDraft {
  runId: string
  rounds: string[]
  last: CheckpointFact | null
  state: RunHead['state']
}

/**
 * 多轮 Run 的段头表：seq（首轮首条 user 事件）→ RunHead。只登记**被续过**的 Run（至少一条 scheduled 叙事，
 * 或 CR-3 的收尾叙事——止损后追加了一轮收尾）；单轮即结束的普通回合没有段头，消息流与此前逐项一致；
 * 旧链续段（叙事无 runId）不登记。
 */
export function runsOf(events: readonly ChainEvent[]): ReadonlyMap<number, RunHead> {
  const drafts = new Map<string, RunDraft>()
  for (const e of events) {
    const fact = checkpointOf(e)
    if (!fact) continue
    let d = drafts.get(fact.runId)
    if (!d) {
      d = { runId: fact.runId, rounds: [], last: null, state: 'open' }
      drafts.set(fact.runId, d)
    }
    if (d.rounds.length === 0) d.rounds.push(fact.sourceTurnId)
    if (fact.outcome === 'scheduled') {
      // 续轮链：这一条预约的 continuationTurnId 就是下一轮
      const next = str(payloadOf(e)['continuationTurnId'])
      if (next && !d.rounds.includes(next)) d.rounds.push(next)
      d.state = 'open'
    } else {
      if (fact.outcome === 'wrapup') {
        // 收尾轮是 Run 的最后一轮（其后只有 stopped / 让位叙事）
        const next = str(payloadOf(e)['continuationTurnId'])
        if (next && !d.rounds.includes(next)) d.rounds.push(next)
      }
      d.state = fact.outcome === 'finished' ? 'finished' : 'stopped'
    }
    d.last = fact
  }
  const heads = new Map<number, RunHead>()
  for (const d of drafts.values()) {
    if (d.rounds.length < 2) continue // 只有一条 scheduled 且没约到下一轮 = 链不完整，不成段
    const first = events.find((e) => e.kind === 'user' && e.turnId === d.rounds[0])
    if (!first) continue
    heads.set(first.seq, { runId: d.runId, seq: first.seq, startTs: first.ts, rounds: d.rounds, last: d.last, state: d.state })
  }
  return heads
}

/** 回合 → 所属 Run 与轮号（工具分组的 Run 维度；不在任何 Run 里的回合无条目） */
export function runTurnsOf(heads: ReadonlyMap<number, RunHead>): Map<string, { runId: string; round: number }> {
  const turns = new Map<string, { runId: string; round: number }>()
  for (const h of heads.values()) h.rounds.forEach((turnId, i) => turns.set(turnId, { runId: h.runId, round: i + 1 }))
  return turns
}

// ────────────── 断点改判（R4） ──────────────

/** 「夹着别的」事件：这些一旦出现在收口与续轮叙事之间，就不是紧随 */
const SUBSTANTIVE = new Set(['user', 'assistant', 'toolCall', 'toolResult', 'thinking', 'usage', 'routing'])

/**
 * Run 中间轮的 error/max-steps 收口是否紧随同源的续轮预约（scheduled / wrapup，且是带 progress 的 CR-1 形态
 * ——有检查点行承接成因与用量）。是 → 调用方不出失败行（检查点边界，不是失败）；否 → 保持失败块：
 * 退避等待中、被让位 / 止损、其后夹着别的回合的实质事件、旧版预约都算「否」。
 */
export function resumedMaxSteps(events: readonly ChainEvent[], idx: number): boolean {
  const e = events[idx]
  if (!e || e.kind !== 'turnEnd' || e.turnId.startsWith('authz:')) return false
  const meta = e.meta ?? {}
  if (meta['reason'] !== 'error' || meta['detail'] !== 'max-steps') return false
  for (let j = idx + 1; j < events.length; j++) {
    const n = events[j]!
    if (n.kind === 'turnEnd' && n.turnId.startsWith('authz:')) continue // 授权决策记录
    if (isContinuation(n)) {
      const outcome = payloadOf(n)['outcome']
      return payloadOf(n)['sourceTurnId'] === e.turnId && (outcome === 'wrapup' || (outcome === 'scheduled' && checkpointOf(n) !== null))
    }
    if (SUBSTANTIVE.has(n.kind)) return false
    // 其余（结算行 / 压缩叙事 / 对象形态 system 叙事）不构成「夹着别的」
  }
  return false
}

// ────────────── 续轮细分隔线（R2） ──────────────

/** 驱动器写入的 user 事件（meta.source = continuation 续轮 / wrapup 收尾轮）的来源事实 */
export interface ContFact {
  source: 'continuation' | 'wrapup'
  runId: string | null
  round: number | null
  reason: string | null
  /** 提示词原文（链上 payload） */
  prompt: string
}

/** 只认 meta.source = continuation / wrapup；旧链的续段 user 事件无 meta → null（照常出用户气泡） */
export function contFactOf(e: { payload: unknown; meta?: Record<string, unknown> | null }): ContFact | null {
  const meta = e.meta
  const source = meta?.['source']
  if (source !== 'continuation' && source !== 'wrapup') return null
  return { source, runId: str(meta!['runId']), round: typeof meta!['round'] === 'number' ? meta!['round'] : null, reason: str(meta!['reason']), prompt: String(e.payload ?? '') }
}

const RETRY_REASONS = new Set(['retryable-failure', 'context-limit'])

/** 续轮成因的人话标签（max-tokens 仅为旧链兼容——2026-12-19 Q-CR7 起不再因输出截断续段） */
export function continuationReasonLabel(r: string): string {
  return r === 'max-tokens'
    ? '输出达到长度上限'
    : r === 'max-steps'
      ? '达到单回合步数上限'
      : r === 'incomplete-todos'
        ? '待办尚未完成'
        : r === 'retryable-failure'
          ? '上一轮请求失败'
          : r === 'context-limit'
            ? '上下文疑似超窗，压缩后重试'
            : r === 'acceptance-retry'
              ? '验收未通过，按验收意见修复'
              : r
}

/** 细分隔线文案：第 N 轮 · 成因，自动续跑；排队中 / 已让位如实标注；收尾轮 = 收尾说明（其后不再自动续轮） */
export function runDividerText(fact: ContFact, state: { pending?: boolean; retracted?: boolean }): string {
  const head = fact.round !== null ? `第 ${fact.round} 轮` : '自动续跑'
  if (state.retracted) return `${head} · ${fact.source === 'wrapup' ? '收尾轮' : '自动续跑'}已让位（你新发的消息先执行）`
  if (fact.source === 'wrapup') return `${head} · 收尾说明（连续执行已自动停止，其后不再自动续轮）${state.pending ? ' · 待执行' : ''}`
  const retry = fact.reason !== null && RETRY_REASONS.has(fact.reason)
  const cause = fact.reason ? `${continuationReasonLabel(fact.reason)}，` : ''
  return `${head} · ${cause}自动${retry ? '重试' : '续跑'}${state.pending ? ' · 待执行' : ''}`
}

// ────────────── CR-3：止损行 / 止损动作条 / 收口汇总（R7 / R9） ──────────────

/**
 * 续段叙事的单行文案（scheduled / withdrawn / 止损——含旧链叙事）。App 的旧叙事分支与 CR-1 形态止损行
 * 共用这一个源：同一条叙事在两处的文字逐字节相同，止损行只是多带了动作条数据。
 */
export function continuationLineText(p: Record<string, unknown>): string {
  // 成因标签里的 max-tokens 仅为旧链兼容（2026-12-19 Q-CR7 起不再因输出截断续段）
  const pReason = String(p['reason'] ?? '')
  const reasonLabel = (r: string): string =>
    r === 'max-tokens' ? '输出达到长度上限'
      : r === 'max-steps' ? '达到单回合步数上限'
        : r === 'incomplete-todos' ? '待办尚未完成'
          : r === 'retryable-failure' ? '上一轮请求失败，自动重试'
            : r === 'context-limit' ? '上下文疑似超窗，压缩后重试'
              : r === 'acceptance-retry' ? '验收未通过，按验收意见修复'
                : r
  const reason = reasonLabel(pReason)
  const outcome = String(p['outcome'] ?? '')
  const cause = String(p['cause'] ?? '')
  // 旧叙事（无 runId）的「已自动续跑 N 次」读 maxAttempts；CR-1 起读轮号（续轮次数 = 轮号 − 1）
  const round = Number(p['round'] ?? p['attempt'] ?? 1)
  const times = p['runId'] ? String(Math.max(0, round - 1)) : String(p['maxAttempts'] ?? '1')
  // CR-1 止损行：有原因码（预算 / 无进展 / 拒绝熔断 / 重试用尽 / 用户停止 / 开关关闭）时按原因码说话
  const code = typeof p['code'] === 'string' ? p['code'] : ''
  const message = typeof p['message'] === 'string' ? p['message'] : ''
  // VB 批：验收挂起 / 重试用尽 / 边界 hold 超时 / 链残缺——四类新原因码各有说法（都不出收尾轮）
  const stopLabel = code === 'continuation-off'
    ? '连续执行已关闭'
    : code === 'acceptance-paused'
      ? '验收未通过/未完成，已暂停待人工处理'
      : code === 'acceptance-retry-exhausted'
        ? '验收重试已用完，已暂停待人工处理'
        : code === 'boundary-hold-timeout'
          ? '等待边界解除超时，自动动作已停止'
          : code === 'broken-boundary'
            ? '链结构残缺，自动动作已停止'
            : code.startsWith('budget-') ? '自动续跑已停止（预算触达）' : '自动续跑已停止'
  // stopped 行按「收口事实」说人话（旧链的 reason 可能是预约时的旧成因，以 cause 为准）
  const stoppedText = cause === 'max-tokens'
    ? '自动续跑已停止：续跑的输出达到长度上限——不再自动续（可手动继续）'
    : cause === 'completed'
      ? `自动续跑已停止：续跑后自然收尾，但待办仍有未完成项（已自动续跑 ${times} 次，可手动继续）`
      : pReason === 'max-steps' || cause === 'max-steps'
        ? `自动续跑已停止：续跑后又达到单回合步数上限（已自动续跑 ${times} 次，可手动继续）`
        : `自动续跑已停止：${reason || cause || '未收口'}（请查看当前进度，可手动继续）`
  if (outcome === 'scheduled') {
    return p['runId']
      ? `自动续跑：${reason} → 第 ${String(p['round'] ?? '?')} 轮 ${String(p['continuationTurnId'] ?? '?')}（已落链排队，继续执行而非等待追问）`
      : `自动续跑：${reason} → ${String(p['continuationTurnId'] ?? '?')}（已落链排队，继续执行而非等待追问）`
  }
  if (outcome === 'withdrawn') {
    // Q-CR3 人类优先（2026-12-19）：用户新消息先执行；让位的那段输入已撤回（行面置灰）
    return `自动续跑已让位：你新发的消息先执行（原任务停在「${reason || '未记录的边界'}」处，需要时手动继续）`
  }
  if (code) {
    // VB 批验收三码：人工三键就在行上——不附「需要时手动继续」的泛化提示
    if (code === 'acceptance-paused' || code === 'acceptance-retry-exhausted') return `${stopLabel}：${message || reason || cause}`
    return `${stopLabel}：${message || reason || cause}（需要时手动继续）`
  }
  return stoppedText
}

/** VB 批：验收挂起类止损（动作条换成人工三键） */
export const ACCEPTANCE_PAUSED_CODES: ReadonlySet<string> = new Set(['acceptance-paused', 'acceptance-retry-exhausted'])

/**
 * 止损动作条资格（§6.2.2 / T11）：止损叙事仍在链尾——其后没有用户或模型的新动作（新消息 = 用户已接手，
 * 不再摆一个指向旧 Run 的【继续执行】）。后台任务退出 / 撤回 / 授权决策 / 结算 / 压缩叙事不算链尾后移。
 */
export function stopAtTail(events: readonly ChainEvent[], idx: number): boolean {
  const e = events[idx]
  if (!e || stopFactOf(e) === null) return false
  for (let j = idx + 1; j < events.length; j++) {
    const n = events[j]!
    if (isContinuation(n) || SUBSTANTIVE.has(n.kind)) return false
    if (n.kind === 'turnEnd' && !n.turnId.startsWith('authz:')) return false
  }
  return true
}

/** 止损动作条是否可见：链尾 + 本 Run 没在执行（收尾轮 / 后续轮还在跑时不出；别的 Run 在跑照出） */
export function stopBarVisible(stop: { atTail: boolean; runId: string }, live: { runId: string } | null | undefined): boolean {
  return stop.atTail && live?.runId !== stop.runId
}

/**
 * 收口汇总（R7）的屏面行：工具调用按类别 / 写入与待办与重试 / 用量 / 失败汇总 / 验证证据。
 * 事实全在叙事的 summary 键里（宿主 ClosingSummary 的快照）；没有（0.26.0 的叙事）= 空集。
 */
export function closingSummaryLines(fact: CheckpointFact): string[] {
  const s = fact.summary
  if (!s) return []
  const lines: string[] = []
  const tools = Object.entries(s.byTool).map(([k, v]) => `${k} ${v}`)
  lines.push(`工具调用 ${fact.toolCalls}：${tools.length > 0 ? tools.join(' · ') : '无'}`)
  const done: string[] = []
  if (s.files > 0) done.push(`写入文件 ${s.files}`)
  if (fact.todo) done.push(`待办 ${fact.todo.done}/${fact.todo.total}`)
  if (s.retries > 0) done.push(`自动重试 ${s.retries} 轮`)
  if (done.length > 0) lines.push(done.join(' · '))
  if (fact.usage) {
    const u = fact.usage
    const cache = `${u.cacheRead > 0 ? ` / 缓存读 ${formatTokens(u.cacheRead)}` : ''}${u.cacheCreation > 0 ? ` / 缓存写 ${formatTokens(u.cacheCreation)}` : ''}`
    lines.push(`用量${s.subagent && s.subagent.joined > 0 ? '（含子 Agent）' : ''} in ${formatTokens(u.input)} / out ${formatTokens(u.output)}${cache}（${u.requests} 次请求）`)
  }
  // 2026-12-20 长任务实战缺口二：子 Agent 的消耗单列（合计已并入上一行——此前汇总是盲区）
  if (s.subagent && s.subagent.joined > 0) {
    lines.push(`其中子 Agent：${s.subagent.joined} 次汇合 · ${s.subagent.requests} 次请求 · in ${formatTokens(s.subagent.input)} / out ${formatTokens(s.subagent.output)}`)
  }
  if (s.failed.total === 0 && s.denied === 0) lines.push('失败汇总：无工具失败、无授权被拒')
  else {
    const failed: string[] = []
    if (s.failed.total > 0) {
      const by = Object.entries(s.failed.byTool).map(([k, v]) => `${k} ${v}`)
      failed.push(`工具失败 ${s.failed.total}${by.length > 0 ? `（${by.join(' · ')}）` : ''}`)
    }
    if (s.denied > 0) failed.push(`授权被拒 ${s.denied}`)
    lines.push(`失败汇总：${failed.join(' · ')}`)
  }
  lines.push(
    s.verified > 0
      ? `验证证据：最后一次写入之后有 ${s.verified} 条测试命令成功退出`
      : `验证证据：链上没有独立验证证据（${s.files > 0 ? '最后一次写入之后' : ''}没有成功退出的测试命令）`,
  )
  return lines
}

export type CompletionLabel = { kind: 'verified' | 'self-reported'; text: string } | { kind: 'none'; text: '' }

/**
 * 完成标注（R7 的「模型自报」口径）：finished 行才有——链上有验证证据 = 已验证；否则如实写「模型自报」。
 * 没有汇总事实（0.26.0 的叙事）= 不下结论；止损行不出（证据在它自己的汇总里）。
 */
export function completionLabel(fact: CheckpointFact): CompletionLabel {
  if (fact.outcome !== 'finished' || !fact.summary) return { kind: 'none', text: '' }
  return fact.summary.verified > 0
    ? { kind: 'verified', text: '已验证（测试命令成功退出）' }
    : { kind: 'self-reported', text: '完成：模型自报' }
}

// ────────────── 段头 / 状态面板 / 当前活动（取数与文案） ──────────────

/** 预算占比达到此比例转琥珀色（提示：预算维即将触达 = 即将止损） */
export const BUDGET_AMBER_RATIO = 0.8

const BUDGET_KEYS: readonly RunBudgetKey[] = ['rounds', 'steps', 'wallClock', 'requests']

/** 四维预算里最紧的一维（0 起，可超过 1）；没有可用上限（未配置 / max ≤ 0）= null */
export function budgetRatio(budget: Partial<Record<RunBudgetKey, RunBudgetCell>> | null | undefined): number | null {
  let top: number | null = null
  for (const k of BUDGET_KEYS) {
    const c = budget?.[k]
    if (!c || !(c.max > 0) || !Number.isFinite(c.used)) continue
    const r = Math.max(0, c.used) / c.max
    if (top === null || r > top) top = r
  }
  return top
}

/** 预算百分比（向下取整——不把 79.9% 显示成 80%） */
export function budgetPct(budget: Partial<Record<RunBudgetKey, RunBudgetCell>> | null | undefined): number | null {
  const r = budgetRatio(budget)
  return r === null ? null : Math.floor(r * 100)
}

export function budgetAmber(budget: Partial<Record<RunBudgetKey, RunBudgetCell>> | null | undefined): boolean {
  const r = budgetRatio(budget)
  return r !== null && r >= BUDGET_AMBER_RATIO
}

/** 时长的人话口径：秒 / 分 秒 / 小时 分；非法 = — */
export function formatRunClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`
  if (s < 60) return `${s} 秒`
  return sec > 0 ? `${m} 分 ${sec} 秒` : `${m} 分`
}

/** 执行相的人话标签（段头 / 状态面板共用） */
export function phaseLabel(phase: RunProgressState['phase']): string {
  switch (phase) {
    case 'checkpoint': return '续轮排队中'
    case 'awaiting-authz': return '等待授权'
    case 'awaiting-answer': return '等待作答'
    default: return '执行中'
  }
}

export interface RunHeadView {
  state: string
  round: number
  steps: number
  toolCalls: number
  elapsedMs: number
  pct: number | null
  amber: boolean
}

/**
 * 段头取数：运行时快照属于本 Run（live.runId === head.runId）→ 实时值，时长按 tick 续走
 * （runtimeTs = 快照时刻；缺席 = 停在快照值）；否则取链上末检查点（已完成 / 已止损 / 未收口）。
 */
export function runHeadView(head: RunHead, live: RunProgressState | null, now: number, runtimeTs: number | null): RunHeadView {
  if (live && live.runId === head.runId) {
    return {
      state: phaseLabel(live.phase),
      round: live.round,
      steps: live.stepsTotal,
      toolCalls: live.toolCalls,
      elapsedMs: live.elapsedMs + (runtimeTs === null ? 0 : Math.max(0, now - runtimeTs)),
      pct: budgetPct(live.budget),
      amber: budgetAmber(live.budget),
    }
  }
  const last = head.last
  return {
    state: head.state === 'finished' ? '已完成' : head.state === 'stopped' ? '已止损' : '未收口',
    round: last?.round ?? 1,
    steps: last?.stepsTotal ?? 0,
    toolCalls: last?.toolCalls ?? 0,
    elapsedMs: last?.elapsedMs ?? 0,
    pct: budgetPct(last?.budget),
    amber: budgetAmber(last?.budget),
  }
}

/** 段头文案：执行中 · 第 3 轮 · 96 步 · 67 次工具调用 · 5 分 11 秒 · 预算 62% */
export function runHeadText(v: RunHeadView): string {
  return `${v.state} · 第 ${v.round} 轮 · ${v.steps} 步 · ${v.toolCalls} 次工具调用 · ${formatRunClock(v.elapsedMs)}${v.pct !== null ? ` · 预算 ${v.pct}%` : ''}`
}

/** 单个工具运行超过此时长，当前活动行追加「可停止」 */
export const ACTIVITY_STOP_HINT_MS = 60_000

export interface ActivityView {
  kind: 'thinking' | 'tool'
  text: string
  stoppable: boolean
}

/** 当前活动行：动词 + 持续时间（正在执行 bash_run · 已 12 秒 / 思考中 · 已 8 秒） */
export function activityView(activity: RunProgressState['activity'], now: number): ActivityView | null {
  if (!activity) return null
  const elapsed = Math.max(0, now - activity.since)
  const verb = activity.kind === 'tool' ? `正在执行 ${activity.label}` : activity.label
  return { kind: activity.kind, text: `${verb} · 已 ${formatRunClock(elapsed)}`, stoppable: activity.kind === 'tool' && now - activity.since > ACTIVITY_STOP_HINT_MS }
}

/** 状态面板摘要：第 N 轮 · M 步 */
export function progressSummary(progress: RunProgressState): string {
  return `第 ${progress.round} 轮 · ${progress.stepsTotal} 步`
}
