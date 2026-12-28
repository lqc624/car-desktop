/**
 * 0.38.0（清单 C 组 · Harness² H2-5）：条目级「收益-代价-时效」判据（借 RRSI pruner，弃 critic）
 *
 * 桌面侧纯投影，零内核改动；作用于记忆条目与 T-ME 进化候选。纯函数、只读链上事实、不落链、不改
 * MemoryEntry。所需事实已全部在链上：每轮召回以 `injection:'memory-recall'` + `hits:[{id,matchedKeys}]`
 * 落链（零命中轮不落链——缺席无需取证，Z5-1 实证）；代价维度复用 `memoryPressureOf`（chars / CAP）。
 *
 * 硬限制（写死，不得弱化）：召回零命中的轮次不落链，因此 `prune-candidate` **只能**由
 * 「recallRounds ≥ N 且 hitCount === 0」触发，措辞必须是「在有召回记录的 N 轮中未命中」，
 * **不得**表述为「从未被召回」——全程零命中与「压根没跑过召回」在链上不可区分。
 *
 * 约束：不自动删（只产出建议交 MemoryView，处置由用户裁决）；不改召回匹配键面（tags ∪ keywords）；
 * 不进注入预算口径；与 H2-1 evidence 正交（一个管准入、一个管退役）。advice 阈值显式，禁估算 / 禁 LLM。
 */
import type { SessionEventDTO } from './ipc-contract.ts'
import { memoryPressureOf } from './memory-evolution.ts'

export interface EntryUsage {
  id: string
  /** 该 id 出现在 memory-recall hits 中的次数 */
  hitCount: number
  /** 最近一次命中的链 seq（无命中 = null） */
  lastHitSeq: number | null
  /** 观察窗内有召回事件的轮次数（= memory-recall 事件数；零命中轮不落链） */
  recallRounds: number
  /** recallRounds − hitCount（≥0） */
  missRounds: number
  /** 正文字符数（复用 memoryPressureOf 口径） */
  chars: number
  /** 代价百分比（chars / CAP，复用 memoryPressureOf） */
  pressurePct: number
  /** 时效：观察窗内链上回合数（按 turn 计数，不用墙钟） */
  ageTurns: number
  advice: 'keep' | 'review' | 'prune-candidate'
  /** 建议理由（prune-candidate 必含「在有召回记录的 N 轮中未命中」限定语） */
  note: string
}

export interface UsageOpts {
  /** prune-candidate 的最小召回轮次阈值（缺省 3） */
  pruneMinRounds?: number
}

export const PRUNE_MIN_ROUNDS = 3

const isRealTurn = (turnId: string): boolean => /^T\d+$/.test(turnId)
const metaOf = (e: SessionEventDTO): Record<string, unknown> => (e.meta ?? {}) as Record<string, unknown>

/**
 * 条目级收益-代价-时效投影。纯函数、零模型调用、不落链、不改 entries / events。
 */
export function usageOf(
  entries: ReadonlyArray<{ id: string; text: string }>,
  events: readonly SessionEventDTO[],
  opts: UsageOpts = {},
): EntryUsage[] {
  const pruneMinRounds = opts.pruneMinRounds ?? PRUNE_MIN_ROUNDS
  const recallEvents = events.filter((e) => e.kind === 'system' && metaOf(e)['injection'] === 'memory-recall')
  const recallRounds = recallEvents.length
  const ageTurns = events.filter((e) => e.kind === 'turnEnd' && isRealTurn(e.turnId)).length

  const hitCount = new Map<string, number>()
  const lastHitSeq = new Map<string, number>()
  for (const e of recallEvents) {
    const hits = metaOf(e)['hits']
    if (!Array.isArray(hits)) continue
    for (const h of hits as Array<{ id?: unknown }>) {
      if (!h || typeof h.id !== 'string') continue
      hitCount.set(h.id, (hitCount.get(h.id) ?? 0) + 1)
      const prev = lastHitSeq.get(h.id)
      if (prev === undefined || e.seq > prev) lastHitSeq.set(h.id, e.seq)
    }
  }

  return entries.map((entry) => {
    const hc = hitCount.get(entry.id) ?? 0
    const pressure = memoryPressureOf([entry])
    const missRounds = Math.max(0, recallRounds - hc)
    let advice: EntryUsage['advice']
    let note: string
    if (recallRounds >= pruneMinRounds && hc === 0) {
      advice = 'prune-candidate'
      note = `在有召回记录的 ${recallRounds} 轮中未命中`
    } else if (hc > 0) {
      advice = 'keep'
      note = ''
    } else {
      advice = 'review'
      note = recallRounds === 0
        ? '观察窗内无召回记录，收益不可证'
        : `在有召回记录的 ${recallRounds} 轮中未命中（未达清理阈值 ${pruneMinRounds}）`
    }
    return {
      id: entry.id,
      hitCount: hc,
      lastHitSeq: lastHitSeq.get(entry.id) ?? null,
      recallRounds,
      missRounds,
      chars: pressure.chars,
      pressurePct: pressure.pct,
      ageTurns,
      advice,
      note,
    }
  })
}