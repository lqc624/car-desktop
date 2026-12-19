/**
 * 0.26.0 批 D（P1 / P3）：会话压缩的展示面与预检——纯函数面（node 可测，不落链、不持久）。
 *
 *  - compactFactOf / compactLineText：从链上 `compact` 事件 payload 取压缩事实，生成「历史已压缩：折叠 N 回合 / M 条事件」
 *    叙事分隔条文案（老链缺字段 → 返回 null，调用方退化回旧文案）；K-5（内核 1.30）：supersedes → 尾部
 *    「（合并了 N 份前序摘要）」注记（mergedSuffix——检查点叙事行共用）；
 *  - compactAvailability：与内核 `planCompaction` 同口径的前端预检——保护起点（最近 4 个回合首事件）落在
 *    下界（上次压缩边界与首个 system 之后）以内 = 当前不可压缩。只做菜单置灰提示，真值仍由内核兜底（fail-visible）。
 */
import type { CompactFact } from './chat-items.ts'

/** 保护段最近回合数（与内核 compact.ts 的 protectLastTurns 缺省一致） */
export const COMPACT_PROTECT_TURNS = 4

const NO_RANGE_REASON = '会话太短，暂无可压缩区间（保护段 = 首个 system + 最近 4 回合）'

export interface CompactEventLike {
  kind: string
  seq: number
  turnId?: string
  payload?: unknown
}

export interface CompactAvailability {
  compactable: boolean
  /** 不可压缩时的用户可读原因（空串 = 可压缩） */
  reason: string
}

/** 前端预检：最近保护段之前是否还有可折叠区间（保守判定；toolPair 回退等边角交内核兜底） */
export function compactAvailability(events: readonly CompactEventLike[], protectLastTurns: number = COMPACT_PROTECT_TURNS): CompactAvailability {
  let floor = 0
  for (const e of events) {
    if (e.kind !== 'compact') continue
    const p = (e.payload ?? null) as Record<string, unknown> | null
    const up = p?.['compactedUpTo']
    if (typeof up === 'number' && up > floor) floor = up
  }
  const turnFirst = new Map<string, number>()
  for (const e of events) {
    if (e.turnId === 'compaction' || e.turnId === undefined || e.turnId === '') continue
    if (!turnFirst.has(e.turnId)) turnFirst.set(e.turnId, e.seq)
  }
  const recent = [...turnFirst.values()].slice(-protectLastTurns)
  const protectStart = recent.length > 0 ? Math.min(...recent) : events.length
  const firstSystem = events.find((e) => e.kind === 'system')
  const lowerBound = firstSystem ? Math.max(floor, firstSystem.seq + 1) : floor
  if (protectStart <= lowerBound) return { compactable: false, reason: NO_RANGE_REASON }
  return { compactable: true, reason: '' }
}

/** 从 compact 事件 payload 提取展示事实；turns / events / summary 全缺 = 老链（返回 null 走退化文案） */
export function compactFactOf(payload: unknown): CompactFact | null {
  const p = (payload ?? null) as Record<string, unknown> | null
  const turns = typeof p?.['compactedTurns'] === 'number' ? (p['compactedTurns'] as number) : null
  const events = typeof p?.['compactedEvents'] === 'number' ? (p['compactedEvents'] as number) : null
  const upTo = typeof p?.['compactedUpTo'] === 'number' ? (p['compactedUpTo'] as number) : null
  const summary = typeof p?.['summary'] === 'string' ? (p['summary'] as string) : ''
  if (turns === null && events === null && summary === '') return null
  // CR-5b（内核 1.29 K-2）：回合内压缩——mode='in-turn' 且带活动回合号
  const inTurn = p?.['mode'] === 'in-turn' && typeof p['turnId'] === 'string'
    ? { turnId: p['turnId'], compactedSteps: typeof p['compactedSteps'] === 'number' ? (p['compactedSteps'] as number) : null }
    : undefined
  // K-5（内核 1.30）：supersedes = 被本次摘要取代的前序摘要 seq——长度即合并份数；非法 / 空 = 不注明
  const supersedes = p?.['supersedes']
  const merged = Array.isArray(supersedes) && supersedes.length > 0 && supersedes.every((n) => typeof n === 'number') ? supersedes.length : undefined
  return { turns, events, upTo, summary, ...(inTurn ? { inTurn } : {}), ...(merged ? { merged } : {}) }
}

/** K-5：合并注记——「（合并了 N 份前序摘要）」；非正整数（含无键）= 空串（1.26 文案不变）。分隔条与检查点叙事共用 */
export function mergedSuffix(merged: unknown): string {
  return typeof merged === 'number' && Number.isInteger(merged) && merged > 0 ? `（合并了 ${merged} 份前序摘要）` : ''
}

/** 分隔条主文案：`历史已压缩：折叠 7 回合 / 56 条事件`（缺项按有项拼；全缺 = `历史已压缩`）；
 *  回合内压缩 = `回合内压缩：折叠前 N 步`（本回合的用户原话、常驻注入与最近几步保留原文）；
 *  合并过前序摘要的（K-5）尾部带「（合并了 N 份前序摘要）」 */
export function compactLineText(fact: CompactFact): string {
  const note = mergedSuffix(fact.merged)
  if (fact.inTurn) {
    return fact.inTurn.compactedSteps !== null && fact.inTurn.compactedSteps > 0
      ? `回合内压缩：折叠前 ${fact.inTurn.compactedSteps} 步（本回合的用户原话与最近几步保留原文）${note}`
      : `回合内压缩：只折叠了更早的内容（本回合的步尚未折叠）${note}`
  }
  const bits: string[] = []
  if (fact.turns !== null) bits.push(`折叠 ${fact.turns} 回合`)
  if (fact.events !== null) bits.push(`${fact.events} 条事件`)
  return (bits.length > 0 ? `历史已压缩：${bits.join(' / ')}` : '历史已压缩') + note
}