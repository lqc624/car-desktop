/**
 * VB 批 · 续轮边界守卫（L0，纯函数）——《桌面端独立验收器与续轮边界守卫-详细设计-2026-12-28》§3.1 / §4
 *
 * 回答「此刻允不允许进入验收 / 自动续轮」。零模型调用；输出联合类型里**没有 'pass' 字面量**——
 * 边界未就绪不得被翻译成验收通过（反学 Strands goal.py 的 passed=True 兜底）。
 *
 * 三个调用位置、同一份纯函数，策略参数 mode 区分严格度（§4.1）：
 *  - continuation：所有自动续轮入队前（CR-1 continue / 验收反馈续轮）——只补安全缺口，不收紧已拍板的 FIFO 行为；
 *  - acceptance：触发验收器前——后台结果未送达、队列里有人类消息、证据未闭合一律 hold；
 *  - resume-after-verify：验收 fail 已返回、准备发反馈续轮前——人类新消息排队时让位。
 *
 * 规则矩阵（§4.3，自上而下先命中先出）：
 *  R1 已停止 → stop(user-stopped)         R2 queuePaused → 续轮 stop(queue-paused) / 验收 hold
 *  R3 等人（提问 / 授权在途）→ hold        R4 链结构残缺（工具调用未配对）→ stop(broken-boundary)
 *  R5 本 Run 后台任务仍在跑 → 续轮放行 / 验收 hold(background-running)
 *  R6 后台结果未送达对话 → 续轮放行（PG-2 已先 flush）/ 验收 hold(background-result-undelivered)
 *  R7 队列里有人类新消息 → 续轮放行（Q-CR3 FIFO）/ 验收 hold(human-message-queued) / 反馈落地 hold
 *  R8 验收在途 → hold(acceptance-in-flight)
 *
 * 链上派生项在守卫内部从 events 自算（防口径分叉）；唯一例外 = queuedTurns：内核 pendingSteerTurns 以
 * SessionLog 为入参（seam 出面；retractedTurnIds 在负面清单不出面——已撤回回合由它排除），由调用方在**同一同步
 * tick** 采集后传入（§6.1 防 TOCTOU：采集 → 裁决 → 入队之间不留 await）。
 * R5 只统计**本 Run 内启动**的后台任务（Run 起点 startSeq 之后、经 bash_run 结果 taskId / subagent/spawn 的
 * parentTurnId 归属）——会话更早遗留的常驻任务（dev server）不阻断验收。
 */
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import type { TurnCloseFact } from './continuation.ts'
import { runOf, type RunFact } from './continuation-run.ts'

export type BoundaryMode = 'continuation' | 'acceptance' | 'resume-after-verify'
export type BoundaryHoldCode =
  | 'queue-paused' | 'awaiting-human-input' | 'background-running'
  | 'background-result-undelivered' | 'human-message-queued' | 'acceptance-in-flight'
export type BoundaryStopCode = 'user-stopped' | 'queue-paused' | 'broken-boundary'
/** 唤醒源（§4.4）：事件驱动，不轮询 */
export type WakePlan = 'resume-queue' | 'respond-question' | 'authz-settle' | 'bash-exit' | 'subagent-settle' | 'queue-drain' | 'none'

export type BoundaryGateDecision =
  | { kind: 'proceed' }
  | { kind: 'hold'; code: BoundaryHoldCode; waitingOn: string[]; message: string; wake: WakePlan }
  | { kind: 'stop'; code: BoundaryStopCode; message: string }

export interface QueuedTurnFact {
  turnId: string
  seq: number
  /** user 事件 meta.source（continuation / wrapup = 自动回合；缺席 = 人类消息或 C7 引导） */
  source?: string
  text?: unknown
}

/** 句柄 / 服务层只读内存快照（调用点同步采集，值拷贝） */
export interface BoundaryProbes {
  /** 内核 pendingSteerTurns(log, { excludeTurnId: close.turnId })——同一同步 tick 采集 */
  queuedTurns: readonly QueuedTurnFact[]
  abortSignalAborted: boolean
  queuePaused: boolean
  chainActive: boolean
  questionWaiterCount: number
  /** 本 session 在途授权等待数（pendingAuthzFor——子链卡携父会话 id 同注册表）；null = 宿主无只读口（最小测试形态） */
  authzWaiterCount: number | null
  /** C7 缓冲里尚未 flush 的完成通知数 */
  pendingWakeCount: number
  /** 链尾 seq（防 TOCTOU 锚点；落 hold 叙事用） */
  lastEventSeq: number
  /** 当前是否有未结算的验收调用（重入保护） */
  acceptanceInFlightToken: number | null
}

export interface BoundaryPolicy {
  mode: BoundaryMode
  /** hold 兜底上限（毫秒；只许更短不许突破 Run 墙钟预算） */
  holdMaxMs: number
  /** 验收契约声明 detachTasks: true——本 Run 后台任务不阻断验收（§4.3 关键边界） */
  detachTasks: boolean
}

export const BOUNDARY_HOLD_MAX_MS = 10 * 60_000
export const C7_NOTICE_PREFIX = '[后台任务完成通知]'

type Payload = Record<string, unknown>
const payloadOf = (e: SessionEventDTO): Payload => (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Payload) : {})
const isSys = (e: SessionEventDTO, type: string): boolean => e.kind === 'system' && payloadOf(e)['type'] === type
const isC7Notice = (q: QueuedTurnFact): boolean => typeof q.text === 'string' && q.text.startsWith(C7_NOTICE_PREFIX)
const isAutoTurn = (q: QueuedTurnFact): boolean => q.source === 'continuation' || q.source === 'wrapup'

/** 本 Run 的链上后台事实（R4 / R5 / R6 的派生项；EvidencePack 同源复用） */
export interface RunBackgroundFacts {
  /** 本 Run 经 bash_run 启动的后台任务：退出事实 + 完成引导是否已落链 */
  bash: { taskId: string; startCallSeq: number; exitSeq: number | null; exitCode: number | null; stopped: boolean; notified: boolean }[]
  /** 本 Run 派生、链上无 join / kill / exit 的子代理 */
  openSubagentIds: string[]
  /** 本 Run 内 toolCall 无配对 toolResult 的数量（授权中间记录带 error 键——算已配对） */
  unpairedToolCalls: number
}

export function runBackgroundFacts(events: readonly SessionEventDTO[], run: RunFact): RunBackgroundFacts {
  const inRun = new Set(run.rounds)
  const bash = new Map<string, { taskId: string; startCallSeq: number; exitSeq: number | null; exitCode: number | null; stopped: boolean; notified: boolean }>()
  const spawned = new Map<string, number>()
  const pendingCalls = new Map<string, SessionEventDTO>()
  let unpaired = 0
  for (const e of events) {
    if (e.seq < run.startSeq) continue
    const p = payloadOf(e)
    if (e.kind === 'toolCall' && inRun.has(e.turnId)) {
      pendingCalls.set(`${e.turnId}:${String(p['id'])}`, e)
      continue
    }
    if (e.kind === 'toolResult' && inRun.has(e.turnId)) {
      const call = pendingCalls.get(`${e.turnId}:${String(p['id'])}`)
      pendingCalls.delete(`${e.turnId}:${String(p['id'])}`)
      if (!call) continue
      const cp = payloadOf(call)
      if (cp['tool'] !== 'bash_run' || p['error'] !== undefined) continue
      const r = p['result'] && typeof p['result'] === 'object' ? (p['result'] as Record<string, unknown>)['taskId'] : undefined
      if (typeof r === 'string') bash.set(r, { taskId: r, startCallSeq: call.seq, exitSeq: null, exitCode: null, stopped: false, notified: false })
      continue
    }
    if (e.kind !== 'system') continue
    if (p['type'] === 'bash/exit' && typeof p['taskId'] === 'string') {
      const b = bash.get(p['taskId'])
      if (b) { b.exitSeq = e.seq; b.exitCode = typeof p['exitCode'] === 'number' ? p['exitCode'] : null; b.stopped = p['stopped'] === true }
      continue
    }
    if (p['type'] === 'subagent/spawn' && typeof p['subagentId'] === 'string') {
      // 宿主派生的验收器不是 Run 的「后台任务」——它是验收门自己的在途调用（R8 另算）
      if (p['subagentType'] !== 'verifier' && typeof p['parentTurnId'] === 'string' && inRun.has(p['parentTurnId'])) spawned.set(p['subagentId'], e.seq)
      continue
    }
    if ((p['type'] === 'subagent/join' || p['type'] === 'subagent/kill' || p['type'] === 'subagent/exit') && typeof p['subagentId'] === 'string') {
      spawned.delete(p['subagentId'])
    }
  }
  unpaired = pendingCalls.size
  // 完成引导是否已落链：退出之后有 C7 引导 user 事件点名该 taskId
  if (bash.size > 0) {
    const notices: SessionEventDTO[] = []
    for (const e of events) {
      if (e.kind !== 'user' || typeof e.payload !== 'string' || !e.payload.startsWith(C7_NOTICE_PREFIX)) continue
      notices.push(e)
    }
    for (const b of bash.values()) {
      const exitSeq = b.exitSeq
      if (exitSeq === null) continue
      b.notified = notices.some((n) => n.seq > exitSeq && (n.payload as string).includes(b.taskId))
    }
  }
  return { bash: [...bash.values()], openSubagentIds: [...spawned.keys()], unpairedToolCalls: unpaired }
}

export interface BoundaryFacts {
  run: RunFact
  bg: RunBackgroundFacts
  humanQueuedCount: number
  /** 等待对象清单（落 hold 叙事） */
  waitingOn(code: BoundaryHoldCode): string[]
}

function factsOf(events: readonly SessionEventDTO[], close: TurnCloseFact, probes: BoundaryProbes): BoundaryFacts {
  const run = runOf(events, close.turnId)
  const bg = runBackgroundFacts(events, run)
  const humanQueuedCount = probes.queuedTurns.filter((q) => !isAutoTurn(q) && !isC7Notice(q)).length
  const waitingOn = (code: BoundaryHoldCode): string[] => {
    switch (code) {
      case 'background-running': return [...bg.bash.filter((b) => b.exitSeq === null).map((b) => `task:${b.taskId}`), ...bg.openSubagentIds.map((s) => `subagent:${s}`)]
      case 'background-result-undelivered': return [
        ...bg.bash.filter((b) => b.exitSeq !== null && !b.notified && !b.stopped).map((b) => `task:${b.taskId}`),
        ...probes.queuedTurns.filter(isC7Notice).map((q) => `turn:${q.turnId}`),
        ...(probes.pendingWakeCount > 0 ? [`wake-buffer:${probes.pendingWakeCount}`] : []),
      ]
      case 'human-message-queued': return probes.queuedTurns.filter((q) => !isAutoTurn(q) && !isC7Notice(q)).map((q) => `turn:${q.turnId}`)
      case 'awaiting-human-input': return [...(probes.questionWaiterCount > 0 ? [`question-waiters:${probes.questionWaiterCount}`] : []), ...((probes.authzWaiterCount ?? 0) > 0 ? [`authz-waiters:${probes.authzWaiterCount}`] : [])]
      case 'queue-paused': return ['queue-paused']
      case 'acceptance-in-flight': return [`acceptance-token:${String(probes.acceptanceInFlightToken)}`]
    }
  }
  return { run, bg, humanQueuedCount, waitingOn }
}

const HOLD_MESSAGES: Record<BoundaryHoldCode, string> = {
  'queue-paused': '队列已暂停——等用户【继续队列】或新消息',
  'awaiting-human-input': '等待用户答复提问 / 授权——不向等待人的边界塞自动回合',
  'background-running': '本任务启动的后台任务仍在运行——不评半成品，等任务退出后重算',
  'background-result-undelivered': '后台任务已完成但结果尚未送达对话——先消费完成通知',
  'human-message-queued': '队列里有用户的新消息——先把控制权交回 FIFO，不在新需求前面抢着验收旧契约',
  'acceptance-in-flight': '本任务已有验收在途——不重复派生',
}

const WAKE_OF: Record<BoundaryHoldCode, WakePlan> = {
  'queue-paused': 'resume-queue',
  'awaiting-human-input': 'respond-question',
  'background-running': 'bash-exit',
  'background-result-undelivered': 'queue-drain',
  'human-message-queued': 'queue-drain',
  'acceptance-in-flight': 'subagent-settle',
}

/** hold 期间进度面的活动标签（句柄 sideWork——短标签，说明见 HOLD_MESSAGES） */
export const HOLD_LABELS: Record<BoundaryHoldCode, string> = {
  'queue-paused': '队列已暂停，等待继续',
  'awaiting-human-input': '等待用户答复 / 授权',
  'background-running': '等待后台任务完成',
  'background-result-undelivered': '等待后台结果送达',
  'human-message-queued': '队列里有新消息，等待执行',
  'acceptance-in-flight': '验收在途',
}

/**
 * 守卫裁决（纯函数）。events = 链上全量事件；close = 刚收口回合的 turnEnd 事实；now = 墙钟。
 */
export function boundaryGate(
  events: readonly SessionEventDTO[],
  close: TurnCloseFact,
  probes: BoundaryProbes,
  policy: BoundaryPolicy,
): BoundaryGateDecision {
  const mode = policy.mode
  const hold = (code: BoundaryHoldCode, f: BoundaryFacts): BoundaryGateDecision =>
    ({ kind: 'hold', code, waitingOn: f.waitingOn(code), message: HOLD_MESSAGES[code], wake: WAKE_OF[code] })
  // R1：已停止（用户停止 / 回合被中断）。abort 旗标由 sendTurn / 泵起新回合时复位——回合链在途时读到 true
  // 即用户停过；空闲后旗标不清（残留），人工动作（重试验收）/ hold 兜底到期重算时 chainActive=false，不拿残留旗标当停止
  if (close.reason === 'aborted' || (probes.abortSignalAborted && probes.chainActive)) {
    return { kind: 'stop', code: 'user-stopped', message: '已按你的停止指令结束' }
  }
  const f = factsOf(events, close, probes)
  // R2：暂停位已置——不把自动动作留进暂停队列等未来引爆
  if (probes.queuePaused) {
    return mode === 'acceptance' ? hold('queue-paused', f) : { kind: 'stop', code: 'queue-paused', message: '已按你的停止指令结束' }
  }
  // R3：等人边界（提问 / 授权在途）
  if (probes.questionWaiterCount > 0 || (probes.authzWaiterCount ?? 0) > 0) return hold('awaiting-human-input', f)
  // R4：链结构残缺——不可作为验收或续跑依据（fail-closed）
  if (f.bg.unpairedToolCalls > 0) return { kind: 'stop', code: 'broken-boundary', message: `链上有 ${f.bg.unpairedToolCalls} 个工具调用没有配对结果——链结构残缺，已停止自动动作` }
  // R5：本 Run 后台任务仍在跑
  const running = f.bg.bash.some((b) => b.exitSeq === null) || f.bg.openSubagentIds.length > 0
  if (mode === 'acceptance' && running && !policy.detachTasks) return hold('background-running', f)
  // R6：后台结果未送达对话（验收前先同步触发 C7 flush——由调用点在守卫前完成；此处只判）。三个形态：
  // 缓冲里还没 flush / 已 flush 但引导回合仍在队列里没被模型消费 / 链上根本没有引导（autoWakeup 关——
  // 调用点须自己补一条，见 session-handle enterAcceptance）。被停止收口的任务（stopped）没有「结果要送达」
  const undelivered = probes.pendingWakeCount > 0 || probes.queuedTurns.some(isC7Notice) || f.bg.bash.some((b) => b.exitSeq !== null && !b.notified && !b.stopped)
  if (mode === 'acceptance' && undelivered && !policy.detachTasks) return hold('background-result-undelivered', f)
  // R7：队列里有人类新消息
  if (f.humanQueuedCount > 0 && mode !== 'continuation') return hold('human-message-queued', f)
  // R8：验收在途（重入保护）
  if (mode === 'acceptance' && probes.acceptanceInFlightToken !== null) return hold('acceptance-in-flight', f)
  return { kind: 'proceed' }
}

/** hold 的墙钟兜底：min(now + holdMaxMs, Run 起点 + 墙钟预算)——hold 期间预算照算 */
export function holdDeadlineMs(run: RunFact, holdMaxMs: number, maxWallClockMs: number, now: number): number {
  return Math.min(now + holdMaxMs, run.startTs + maxWallClockMs)
}
