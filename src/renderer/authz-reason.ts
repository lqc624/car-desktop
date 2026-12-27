/**
 * 0.37.0（清单 F2 a / b）：授权原因上屏的纯函数——决策行（DENIED / EXPIRED 附原因）与工具卡
 * （授权拒绝的原因，可展开）。数据源 = 授权留痕事件（turnId `authz:*` 的 turnEnd：payload 的
 * decision / decidedBy / note，meta.reason）。只做展示投影、零 I/O；批准行逐字节不变
 * （0.25.0 ZS-6 的 autoAuthz 分组折叠口径不动）。
 *
 * 配对口径（F2 b）：内核先落授权留痕、紧接着写这次调用的授权中间结果（`authorization-denied` +
 * `granted`），同一次调用成对出现——扫描时记下最近一条授权决策，中间结果到达时消费。复查否决
 * （0.36.1 C14②）= 批准一条 + 否决一条连落，中间结果取到的是后落的那条 = 实际生效的原因。
 */

/** 一条授权决策的展示事实（reason / note 取不到 = null） */
export interface AuthzDecisionFact {
  decision: string
  decidedBy: string
  reason: string | null
  note: string | null
}

/** 扫描态：最近一条尚未被授权中间结果消费的决策 */
export interface AuthzDecisionCursor {
  last: AuthzDecisionFact | null
}

export const newAuthzDecisionCursor = (): AuthzDecisionCursor => ({ last: null })

/** 原因上屏的长度上限（超出截断加省略号——规则 / 策略原因通常远短于此） */
export const AUTHZ_WHY_MAX = 200

const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) + '…' : s)

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)

/** 内核两句固定原因的中文面（规则 / 策略 / 复查原因是宿主给的描述串，原样呈现） */
const KERNEL_REASON_LABEL: Record<string, string> = {
  'user denied within timeout': '用户拒绝',
  'user approved within timeout': '用户批准',
}

/** 原因面：内核固定句 → 中文；超时句 → 「超时默认拒绝（Nms）」；其余原样；附注（确认卡上填的理由）随原因带出 */
export function authzWhyText(reason: string | null, note: string | null): string | null {
  const notePart = note ? `（附注：${clip(note, AUTHZ_WHY_MAX)}）` : ''
  if (!reason) return note ? `附注：${clip(note, AUTHZ_WHY_MAX)}` : null
  const timeout = /^approval timeout after (\d+)ms/.exec(reason)
  const base = timeout ? `超时默认拒绝（${timeout[1]}ms）` : KERNEL_REASON_LABEL[reason] ?? clip(reason, AUTHZ_WHY_MAX)
  return notePart ? `${base}${notePart}` : base
}

const isDenial = (decision: string): boolean => decision === 'DENIED' || decision === 'EXPIRED'

/** 决策行文案：APPROVED 等 = 既有文案逐字节不变；DENIED / EXPIRED 追加原因 */
export function authzDecisionLineText(decision: string, decidedBy: string, idSlice: string, fact?: { reason?: unknown; note?: unknown } | null): string {
  const base = `授权决策 ${decision}（${decidedBy}）· ${idSlice}`
  if (!isDenial(decision)) return base
  const why = authzWhyText(str(fact?.reason), str(fact?.note))
  return why ? `${base} · ${why}` : base
}

/** 工具卡原因（授权拒绝）：`原因：…`；非拒绝或无原因事实 = null（卡维持旧的固定文案） */
export function authzCardReasonText(fact: AuthzDecisionFact | null): string | null {
  if (!fact || !isDenial(fact.decision)) return null
  const why = authzWhyText(fact.reason, fact.note)
  return why ? `原因：${why}` : null
}

/** 授权留痕事件到达：记为待消费的最近一条决策 */
export function noteAuthzDecision(cursor: AuthzDecisionCursor, fact: AuthzDecisionFact): void {
  cursor.last = fact
}

/**
 * 授权中间结果到达：取最近一条决策给工具卡，并清空（一条决策只配一次调用）。granted=true（批准后
 * 放行）不出原因；中间结果前没有任何决策（旧链 / 重放片段）= undefined，不猜。
 */
export function takeAuthzDenialReason(cursor: AuthzDecisionCursor, granted: unknown): string | undefined {
  const fact = cursor.last
  cursor.last = null
  if (granted === true) return undefined
  return authzCardReasonText(fact) ?? undefined
}
