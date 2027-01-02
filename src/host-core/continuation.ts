/**
 * 0.26.0 自主连续执行面（宿主编排，不修改内核回合与 FIFO 语义）。
 *
 * 本文件 = 续轮**资格**（可续成因的判定，纯函数）；Run 的预算 / 无进展 / 拒绝熔断 / 止损裁决在
 * continuation-run.ts（CR-1 续轮驱动器，取代 v0 的「至多自动续 1 段」）。
 *
 * 一次用户意图可能对应多个内核 turn：32 步上限 / 有待办却自然收尾，都可以把
 * 「继续当前任务」作为新的排队意图交回既有泵。每次都新分配 turnId、落 turn/dispatch，
 * 因而不再自动重跑已收口回合，也不绕过用户队列。真正故障、拒绝、blocked、用户停止不在此面。
 *
 * 2026-12-19 用户裁决：
 *  - Q-CR7：输出截断（max-tokens）不再自动续——采 DSH 口径（续轮驱动器遇 max-tokens 即撤权）；
 *  - 待办判据只认本回合写过的 todo_write：旧任务留下的未完成待办不跨回合催动；自动续段整段
 *    没动工具时例外——回看它要续的源回合待办（止损判据）。
 *
 * 待办只读链上 todo_write 全量覆写，绝不替模型把 pending/in_progress 标成 done。
 */
import type { SessionEventDTO } from '../shared/ipc-contract.ts'

/**
 * 续轮成因。max-steps / incomplete-todos 是 v0 的两种；retryable-failure / context-limit 是 CR-1 的重试类
 * （按 Run 的自动重试次数计——continuation-run.ts）。max-tokens 不在其中（Q-CR7）。
 * acceptance-retry（VB 批 §5.4 / §7.1）：验收 fail 后的反馈续轮——只由验收门显式构造裁决时传入，不参与
 * continuationFor 的自动推导，也**不进 RETRY_REASONS**（验收次数由 acceptanceRetries 独立计数，与可续失败重试的账目互不污染）。
 */
export type ContinuationReason = 'max-steps' | 'incomplete-todos' | 'retryable-failure' | 'context-limit' | 'acceptance-retry'

export interface TurnCloseFact {
  turnId: string
  reason: string
  detail?: string
  /** CR-1：内核 error 收口的失败细类（turnEnd.meta.kind——如 context-limit-suspect）；非 error / 无细类 = 缺席 */
  kind?: string
  /** CR-1：错误码（turnEnd.meta.code） */
  code?: string
  /** CR-1：装配钩子抛错的分型标记（stage:'prepare'——不可续） */
  stage?: string
  /** CR-1：detail 里的错误 slug（`CAR-E-XXX: …`；内核对普通 Error 落的 detail 带「Error: 」名前缀——容忍） */
  slug?: string
}

export interface ContinuationDecision {
  reason: ContinuationReason
  prompt: string
}

export function closeFactOf(event: SessionEventDTO | undefined): TurnCloseFact | null {
  if (!event || event.kind !== 'turnEnd' || event.turnId.startsWith('authz:')) return null
  const meta = (event.meta ?? {}) as Record<string, unknown>
  const detail = typeof meta['detail'] === 'string' ? meta['detail'] : undefined
  const slug = detail?.match(/^(?:[A-Za-z]*Error: )?(CAR-E-[A-Z0-9-]+):/)?.[1]
  return {
    turnId: event.turnId,
    reason: String(meta['reason'] ?? ''),
    ...(detail !== undefined ? { detail } : {}),
    ...(typeof meta['kind'] === 'string' ? { kind: meta['kind'] } : {}),
    ...(typeof meta['code'] === 'string' ? { code: meta['code'] } : {}),
    ...(typeof meta['stage'] === 'string' ? { stage: meta['stage'] } : {}),
    ...(slug ? { slug } : {}),
  }
}

export interface TodoContinuationFact {
  total: number
  done: number
  pending: number
  inProgress: number
  next: string | null
}

/**
 * 该回合最近一次 todo_write 全量覆写即待办真值（**只看该回合写的**——别的回合留下的未完成待办
 * 不算本回合的收尾证据）；该回合无 todo_write / 全部完成 / 清单非法均返回 null。
 */
export function incompleteTodoOf(events: readonly SessionEventDTO[], turnId: string): TodoContinuationFact | null {
  let latest: SessionEventDTO | undefined
  for (const e of events) {
    if (e.kind !== 'toolCall' || e.turnId !== turnId) continue
    if (((e.payload ?? {}) as { tool?: string }).tool === 'todo_write') latest = e
  }
  return latest ? todoFactOf(latest) : null
}

/** 一次 todo_write 调用的清单计数（完成 / 总数 / 当前项）——清单非法 = null；全部完成也如实计数 */
export function todoCountsOf(call: SessionEventDTO): { total: number; done: number; current: string } | null {
  const args = (call.payload as { args?: unknown }).args
  const raw = args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)['todos']
    : null
  if (!Array.isArray(raw)) return null
  const rows: Array<{ content: string; status: 'pending' | 'in_progress' | 'done' }> = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const r = item as Record<string, unknown>
    if (typeof r['content'] !== 'string' || !['pending', 'in_progress', 'done'].includes(String(r['status']))) continue
    rows.push({ content: r['content'], status: r['status'] as 'pending' | 'in_progress' | 'done' })
  }
  if (rows.length === 0) return null
  const active = rows.filter((r) => r.status !== 'done')
  const current = active.find((r) => r.status === 'in_progress') ?? active[0] ?? rows.at(-1)!
  return { total: rows.length, done: rows.length - active.length, current: current.content }
}

/** 一次 todo_write 调用的清单事实；清单非法 / 全部完成 → null */
function todoFactOf(call: SessionEventDTO): TodoContinuationFact | null {
  const counts = todoCountsOf(call)
  if (!counts || counts.done === counts.total) return null
  const rows = todoRowsOf(call)!
  return {
    total: counts.total,
    done: counts.done,
    pending: rows.filter((r) => r.status === 'pending').length,
    inProgress: rows.filter((r) => r.status === 'in_progress').length,
    next: counts.current,
  }
}

function todoRowsOf(call: SessionEventDTO): Array<{ content: string; status: 'pending' | 'in_progress' | 'done' }> | null {
  const args = (call.payload as { args?: unknown }).args
  const raw = args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)['todos']
    : null
  if (!Array.isArray(raw)) return null
  const rows: Array<{ content: string; status: 'pending' | 'in_progress' | 'done' }> = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const r = item as Record<string, unknown>
    if (typeof r['content'] !== 'string' || !['pending', 'in_progress', 'done'].includes(String(r['status']))) continue
    rows.push({ content: r['content'], status: r['status'] as 'pending' | 'in_progress' | 'done' })
  }
  return rows.length ? rows : null
}

/**
 * 判定是否需要自动续段（「会续」的裁决；至多 1 段的上限在宿主收口回调处落）。
 * 步数边界优先于待办（它本身就是明确的续跑成因）。输出截断（max-tokens）不在可续成因内（Q-CR7）。
 *
 * 自然收尾时的待办判据：
 *  - 本回合调过工具 → 只有「本回合最后一次工具调用就是那次未写完的 todo_write」才算提前收尾
 *    （写完计划还调过别的工具 = 正常工具环，不误续）；
 *  - 本回合没调过工具 → 看调用方给的 sourceTurnId：自动续段整段只说不做时，回看它要续的源回合的
 *    待办（止损判据）；普通用户回合不给来源 = 不续（旧任务留下的待办不跨回合催动）。
 */
export function continuationFor(
  events: readonly SessionEventDTO[],
  close: TurnCloseFact,
  sourceTurnId?: string,
): ContinuationDecision | null {
  if (close.reason === 'error' && close.detail === 'max-steps') {
    return { reason: 'max-steps', prompt: '[自动续跑 · max-steps] 上一次执行达到单回合步数上限，任务尚未完成。请从当前进度继续执行，不要从头重复；优先完成当前待办并及时更新 todo_write。' }
  }
  if (close.reason !== 'completed') return null
  let todo: TodoContinuationFact | null = null
  let lastTool: SessionEventDTO | undefined
  let toolCalls = 0
  for (const e of events) {
    if (e.kind !== 'toolCall' || e.turnId !== close.turnId) continue
    toolCalls++
    lastTool = e
  }
  if (toolCalls > 0) {
    if (lastTool && ((lastTool.payload ?? {}) as { tool?: string }).tool === 'todo_write') todo = todoFactOf(lastTool)
  } else if (sourceTurnId !== undefined) {
    todo = incompleteTodoOf(events, sourceTurnId)
  }
  if (!todo) return null
  return {
    reason: 'incomplete-todos',
    prompt: `[自动续跑] 当前待办清单仍有 ${todo.pending + todo.inProgress} 项未完成（${todo.done}/${todo.total} 已完成），当前项：${todo.next}。请继续实际执行，不要用任务说明、方案或提问代替执行；仅当确实需要用户裁决或遇到不可绕过的外部阻塞时才停下并明确原因。`,
  }
}
