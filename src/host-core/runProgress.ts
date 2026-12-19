/**
 * CR-2 可读进度（设计 §6.10）：运行时快照的 progress 投影——纯函数，只读链上事实与宿主注册表现状。
 *
 *  - 计数口径与检查点叙事 `turn/continuation.progress` **同源**：Run 事实走 continuation-run 的 runOf
 *    （步数 = 一次请求一步：turnEnd 用量 → usage 事件 → 响应起点），屏面数字 = 链上数字；
 *  - 当前活动取自最近一条运行中的工具卡或最近一条在途请求（含回合内压缩的旁路摘要请求）——零新增模型调用；
 *  - phase 由既有事实派生：等待卡 → 工具在跑 → 请求在途；两轮之间（续轮排队 / 退避等待）= checkpoint；
 *    空闲时不出投影（快照整体不带 progress 键）。
 */
import type { RunProgressState, SessionEventDTO } from '../shared/ipc-contract.ts'
import { budgetOf, runOf, turnStepsOf, type RunBudget } from './continuation-run.ts'

type Payload = Record<string, unknown>
const payloadOf = (e: SessionEventDTO): Payload => (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Payload) : {})
const idOf = (e: SessionEventDTO): string => String(payloadOf(e)['id'] ?? '')

/** 请求在途时的活动标签 */
export const THINKING_LABEL = '思考中'

/**
 * 运行中的工具卡：该回合最近一条尚无**最终结果**的 toolCall。授权中间记录（error=authorization-denied 且
 * granted=true——内核「先落决策后放行」）不是最终结果，卡仍在跑；并行调用各自配对，最近的一条胜出。
 */
export function runningToolOf(events: readonly SessionEventDTO[], turnId: string): { tool: string; since: number; seq: number } | null {
  const open = new Map<string, { tool: string; since: number; seq: number }>()
  let latest: { tool: string; since: number; seq: number } | null = null
  for (const e of events) {
    if (e.turnId !== turnId) continue
    if (e.kind === 'toolCall') {
      const call = { tool: String(payloadOf(e)['tool'] ?? ''), since: e.ts, seq: e.seq }
      open.set(idOf(e), call)
      latest = call
    } else if (e.kind === 'toolResult' && open.has(idOf(e))) {
      const p = payloadOf(e)
      if (p['error'] === 'authorization-denied' && p['granted'] === true) continue
      open.delete(idOf(e))
      // 仍在途的调用里取链序最近的一条（并行调用后到的结果不该清掉先发的那张卡）
      latest = null
      for (const c of open.values()) if (latest === null || c.seq > latest.seq) latest = c
    }
  }
  return latest
}

export interface RunProgressInput {
  events: readonly SessionEventDTO[]
  budget: RunBudget
  /** 墙钟（毫秒） */
  now: number
  /** 执行中的回合（null = 无） */
  activeTurnId: string | null
  /** 在途模型请求的起点（null = 无请求在途） */
  requestSince: number | null
  /** 在途授权卡 / 提问卡数（本会话） */
  pendingAuthz: number
  pendingQuestions: number
  /** 两轮之间：已排入 / 退避等待中的续轮（sourceTurnId = 刚收口的回合；null = 无） */
  queued: { sourceTurnId: string; upcomingRound: number } | null
  /** 回合内的旁路工作（检查点摘要请求——没有主请求也没有工具在跑时的当前活动） */
  sideWork: { label: string; since: number } | null
}

/** Run 进度投影：有回合在跑或两轮之间才有值；空闲 = undefined（调用方不带 progress 键） */
export function runProgressOf(i: RunProgressInput): RunProgressState | undefined {
  if (i.activeTurnId !== null) {
    const run = runOf(i.events, i.activeTurnId)
    const tool = runningToolOf(i.events, i.activeTurnId)
    const inFlight = i.requestSince !== null
    const activity = tool
      ? { kind: 'tool' as const, label: tool.tool, since: tool.since }
      : inFlight
        ? { kind: 'thinking' as const, label: THINKING_LABEL, since: i.requestSince! }
        : i.sideWork
          ? { kind: 'thinking' as const, label: i.sideWork.label, since: i.sideWork.since }
          : null
    const phase: RunProgressState['phase'] =
      i.pendingQuestions > 0 ? 'awaiting-answer' : i.pendingAuthz > 0 ? 'awaiting-authz' : tool ? 'running-tool' : 'thinking'
    return {
      runId: run.runId,
      round: run.round,
      step: turnStepsOf(i.events, i.activeTurnId) + (inFlight ? 1 : 0),
      stepsTotal: run.stepsTotal,
      toolCalls: run.toolCalls,
      writes: run.writes,
      todo: run.todo,
      elapsedMs: Math.max(0, i.now - run.startTs),
      budget: budgetOf(run, i.budget, i.now),
      activity,
      phase,
    }
  }
  if (!i.queued) return undefined
  const run = runOf(i.events, i.queued.sourceTurnId)
  return {
    runId: run.runId,
    round: i.queued.upcomingRound,
    step: 0,
    stepsTotal: run.stepsTotal,
    toolCalls: run.toolCalls,
    writes: run.writes,
    todo: run.todo,
    elapsedMs: Math.max(0, i.now - run.startTs),
    budget: budgetOf(run, i.budget, i.now),
    activity: null,
    phase: 'checkpoint',
  }
}
