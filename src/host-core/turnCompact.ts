/**
 * 0.26.0 CR-5b / CR-5c（《桌面端连续执行与可读进度-详细设计-2026-12-18》§13）：回合内压缩的内核出平面。
 *
 * 内核 1.29 加法（S94）四项同批发布——以 pruneToolResults 在位与否判别整批能力（seam 新增两个运行时符号：
 * pruneToolResults + planCompaction，51 → 53）：
 *  - K-1 runTurn.beforeStep（步前检查钩子）与 K-4 runTurn.recover（超窗恢复回调）由宿主经 runTurn 可选项
 *    接入——钉旧内核时两个可选项被忽略（步前检查不生效、超窗仍以 error 收口，设计 §13.13 降级形态）；
 *  - K-2 applyCompaction 的回合内模式（按步保护）、K-3 pruneToolResults（工具结果修剪）经本模块的包装调用；
 *  - planCompaction 单独探测：宿主在请求模型生成的检查点摘要之前取折叠区间与保留集合（Q-CR9，见
 *    turnCheckpoint.ts）；缺席 = 只用内核的确定性摘要。
 *  - K-5 前序摘要合并（内核 1.30，设计 §13.13）：以 liveSummaries 在位与否判别能力——在位 = 宿主的六个压缩
 *    调用点（回合内三处经 applyInTurnCompaction、常规三处经 applyRegularCompaction）都开启合并：新摘要由
 *    「当时活着的前序摘要 + 本次折叠区间」生成并取代它们（compact 载荷尾键 supersedes），任一时刻上下文里至多
 *    一份摘要；缺席（钉旧内核）= 不传新选项，维持各自顺延（1.29 形态）。
 *
 * 红线：
 *  - **检查点必须排在请求快照之前**（内核 K-1）——宿主不在模型回调里追加压缩事件（否则实际发出的请求
 *    与此前留下的快照不一致，违反「模型可见即已落链」）；
 *  - **压力事实只认链上用量**（最近一条常规 usage 的 input + cacheRead + cacheCreation，摘要请求的除外），
 *    禁估算；窗口未知 = 没有比例线，回合内压缩不启用；
 *  - **先修剪、后摘要**：同一条用量事实只处理一次——修剪之后不在同一步生成摘要，等下一步请求的用量报告
 *    （即修剪后的真实结果）再定；
 *  - **失败只告警，回合继续**：抛错落 context/compact { outcome:'skipped' } 叙事，由内核 K-1 兜住不收口。
 */
import * as carRuntime from '@lqc123qwe/car-runtime'
import type { DoctorRow } from './doctor.ts'
import type { SessionEvent, SessionLog } from '@lqc123qwe/car-runtime'

export const IN_TURN_NEEDS_KERNEL =
  '回合内压缩不可用：当前内核未提供 pruneToolResults（内核 1.29 seam 出面）——步前检查不生效、超窗仍以 error 收口；需内核 ≥ 1.29（升级内核依赖后恢复）'

/** 回合内压缩缺省保护步数（设计 §13.5：保留最近 8 步原文——保守起步） */
export const IN_TURN_PROTECT_STEPS = 8

type PruneFn = (log: SessionLog, opts: { turnId: string; minChars?: number; headChars?: number; tailChars?: number }) => Array<{ seq: number; chars: number }>
type InTurnApply = (log: SessionLog, opts: { turnId?: string; inTurn: { turnId: string; protectLastSteps?: number }; summarize?: (events: readonly SessionEvent[], prior?: readonly PriorSummary[]) => string; mergePriorSummaries?: boolean }) => SessionEvent
type RegularApply = (log: SessionLog, opts: { turnId?: string; protectLastTurns?: number; mergePriorSummaries?: boolean }) => SessionEvent

/** K-5：内核活着的前序摘要（liveSummaries 的返回项——结构子集；钉旧内核的类型声明里没有它，故本地定义） */
export interface PriorSummary {
  seq: number
  mode?: 'in-turn'
  summary: string
}
type LiveSummariesFn = (log: SessionLog) => PriorSummary[]

/**
 * K-5（内核 1.30）前序摘要合并在位性：liveSummaries 出面 = 可合并；缺席 = null（钉旧内核——前序摘要各自顺延）。
 * 类型面经 unknown 读取（钉旧内核的类型声明里没有这个导出）。
 */
export function kernelLiveSummaries(ns: unknown = carRuntime): LiveSummariesFn | null {
  const fn = (ns as { liveSummaries?: unknown }).liveSummaries
  return typeof fn === 'function' ? (fn as LiveSummariesFn) : null
}

/** 合并选项：内核在位 = 开启；缺席 = 空对象（不向旧内核传它不认识的选项——调用形态不变）。只经下面两个包装交给内核 */
export function mergePriorOpt(ns: unknown = carRuntime): { mergePriorSummaries?: boolean } {
  return kernelLiveSummaries(ns) ? { mergePriorSummaries: true } : {}
}

/** compact 事件取代了几份前序摘要（payload.supersedes 长度）；无键 / 空数组 / 非数组 = 0（不注明） */
export function mergedCountOf(payload: unknown): number {
  const p = (payload ?? null) as { supersedes?: unknown } | null
  return Array.isArray(p?.supersedes) ? p.supersedes.length : 0
}

/** K-3 写入点在位性：缺席 = null（钉已发布的旧内核） */
export function kernelPruneToolResults(ns: unknown = carRuntime): PruneFn | null {
  const fn = (ns as { pruneToolResults?: unknown }).pruneToolResults
  return typeof fn === 'function' ? (fn as PruneFn) : null
}

/** K-2 回合内压缩（按步保护）：内核缺席 = null（调用方按降级处理，禁私补）；内核 ≥ 1.30 时开启前序摘要合并 */
export function applyInTurnCompaction(
  log: SessionLog,
  opts: { turnId?: string; inTurn: { turnId: string; protectLastSteps?: number }; summarize?: (events: readonly SessionEvent[], prior?: readonly PriorSummary[]) => string },
  ns: unknown = carRuntime,
): SessionEvent | null {
  if (!kernelPruneToolResults(ns)) return null
  return (ns as { applyCompaction: InTurnApply }).applyCompaction(log, { ...opts, ...mergePriorOpt(ns) })
}

/**
 * 常规压缩（立即压缩 session:compact / 回合开始前的自动压缩 / 超窗降级的强制压缩）：内核 ≥ 1.30 时开启前序
 * 摘要合并——否则一次常规压缩会把此前的检查点摘要整份丢掉（1.14 起的既有行为，有了合并之后不再保留）。
 */
export function applyRegularCompaction(
  log: SessionLog,
  opts: { turnId?: string; protectLastTurns?: number },
  ns: unknown = carRuntime,
): SessionEvent {
  return (ns as { applyCompaction: RegularApply }).applyCompaction(log, { ...opts, ...mergePriorOpt(ns) })
}

export interface InTurnPlan {
  events: readonly SessionEvent[]
  inTurn?: { turnId: string; compactedSteps: number; keptSeqs: number[] }
}
type PlanFn = (log: SessionLog, opts: { inTurn: { turnId: string; protectLastSteps?: number } }) => InTurnPlan

/**
 * K-2 折叠区间规划（纯函数零落链）：宿主为回合内压缩准备模型生成的检查点摘要之前，先取折叠区间与保留集合
 * （inTurn.keptSeqs）。内核未出面 planCompaction（1.29 首批构建 / 更早）= null → 只用确定性摘要。
 */
export function kernelPlanCompaction(ns: unknown = carRuntime): PlanFn | null {
  const fn = (ns as { planCompaction?: unknown }).planCompaction
  return typeof fn === 'function' ? (fn as PlanFn) : null
}

/** doctor 行：回合内压缩在位性——绿 = 内核 ≥ 1.29；红 = 钉旧内核的降级形态如实陈述 */
export function inTurnDoctorRow(ns: unknown = carRuntime): DoctorRow {
  if (!kernelPruneToolResults(ns)) return { label: '回合内压缩', ok: false, detail: IN_TURN_NEEDS_KERNEL }
  const summary = kernelPlanCompaction(ns)
    ? '检查点摘要由模型生成（未成退回确定性摘要）'
    : '内核未出面 planCompaction——检查点摘要只用确定性摘要'
  // K-5：前序摘要合并的在位性如实陈述（钉旧内核 = 各自顺延）
  const merge = kernelLiveSummaries(ns)
    ? '前序摘要合并已接入（内核 1.30 seam 出面 liveSummaries）——任一时刻上下文里至多一份摘要'
    : '内核未出面 liveSummaries——前序摘要各自顺延（不合并）'
  return { label: '回合内压缩', ok: true, detail: `内核 pruneToolResults 在位（内核 1.29 seam 出面）——步前检查、按步保护、超窗重试已接入；${summary}；${merge}` }
}

interface CompactLike { kind: string; seq: number; turnId?: string; payload?: unknown }

/** 链上最近一条常规用量（摘要请求的除外）：seq + 全上下文（input + cacheRead + cacheCreation）；无 = null */
export function pressureFactOf(events: readonly CompactLike[]): { seq: number; total: number } | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind !== 'usage') continue
    const p = (e.payload ?? {}) as Record<string, unknown>
    if (p['purpose'] === 'compaction') continue
    const num = (v: unknown) => (typeof v === 'number' ? v : 0)
    return { seq: e.seq, total: num(p['input']) + num(p['cacheRead']) + num(p['cacheCreation']) }
  }
  return null
}

/** 最近一次「瘦身」的 seq：压缩事件（compact）与修剪叙事（tool/prune）——其前的用量事实已不代表现状 */
export function lastShrinkSeq(events: readonly CompactLike[]): number {
  let last = -1
  for (const e of events) {
    if (e.kind === 'compact') { last = e.seq; continue }
    if (e.kind === 'system' && ((e.payload ?? null) as { type?: unknown } | null)?.type === 'tool/prune') last = e.seq
  }
  return last
}

/**
 * 步前检查的裁决（纯函数）：返回需要处理的用量事实 seq，null = 本步不动作。
 *  - 窗口未知 / 未武装（thresholdTokens 缺席）= 没有比例线 → 不启用；
 *  - 用量事实早于上一次瘦身 → 陈旧（压缩之后下一条用量落地前仍显示过线）→ 不重复触发；
 *  - 同一条用量事实已处理过（handledSeq）→ 不重复触发；
 *  - 未过线 → 不动作。
 */
export function inTurnPressureSeq(
  events: readonly CompactLike[],
  thresholdTokens: number | undefined,
  handledSeq: number | undefined,
): number | null {
  if (thresholdTokens === undefined) return null
  const fact = pressureFactOf(events)
  if (!fact) return null
  if (fact.seq <= lastShrinkSeq(events)) return null
  if (handledSeq !== undefined && fact.seq === handledSeq) return null
  return fact.total >= thresholdTokens ? fact.seq : null
}

/** 事件类型面（与内核 SessionEvent 结构兼容的最小形态——宿主链上事件直接可传） */
export type { SessionEvent }
