/**
 * v0.9.0 · thinking 消费批纯函数面（内核 1.22 / D-SD2~D-SD4）
 *
 *  - StreamBuf / applyStreamDelta：流式增量归并（1.19.0 面扩展——thinkingDelta 追加，
 *    按 turnId 换道重建；thinking 与 text 独立流，可共存到达）；
 *  - thinkingRowsFrom：thinking 事件 → 叙事 chip 派生（内核 1.22 一块一事件——同 turn
 *    聚合块数与字数；主面零原文纪律：chip 只显计数，原文唯一展示面 = 审计页）。
 *
 * 渲染提示面纪律（1.19.0 延续）：不落链、不持久；事实本体仍以落盘行为准。
 */
import type { SessionDeltaPush } from '../shared/ipc-contract'

export interface StreamBuf {
  turnId: string
  text: string
  toolName: string | null
  /** v0.9.0：思考掩蔽流缓冲（内核侧已脱敏——D-C1 主面即时态；assistant/turnEnd 到达清零） */
  thinking: string
}

/** 流式增量归并（纯函数——按 turnId 换道重建，textDelta/thinkingDelta 追加，toolName 首见钉住） */
export function applyStreamDelta(prev: StreamBuf | null, p: SessionDeltaPush): StreamBuf {
  const base = prev && prev.turnId === p.turnId ? prev : { turnId: p.turnId, text: '', toolName: null, thinking: '' }
  return {
    turnId: base.turnId,
    text: base.text + (p.textDelta ?? ''),
    toolName: p.toolName ?? base.toolName,
    thinking: base.thinking + (p.thinkingDelta ?? ''),
  }
}

/** thinking 叙事 chip 派生（纯函数——同 turn 聚合；块数 = thinking 事件数〔一块一事件〕；字数 = payload 长度合计） */
export interface ThinkingRow {
  turnId: string
  chars: number
  blocks: number
  /** 首块 seq（叙事行插入位——chip 出现在该 turn thinking 首事件位置） */
  firstSeq: number
}

/**
 * v0.20.0：turn 级 thinking 聚合（chip 计数 + 展开面原文——同一次遍历双产出）。
 * text = 同 turn 各块按链序拼接（一块一事件原文即 payload；空块跳过）。
 * 展示面纪律：原文仅开关 ON 态的主面折叠块消费（用户显式选择）；OFF 态回到
 * v0.9.0 掩蔽面（chip 计数 + 审计页跳转）——不落链不持久（渲染提示面纪律延续）。
 */
export interface ThinkingTurn extends ThinkingRow {
  /** 同 turn 全部块拼接原文（链即真值——零新事实源） */
  text: string
}

export function thinkingTurnsFrom(
  events: ReadonlyArray<{ kind: string; turnId: string; seq: number; payload: unknown }>,
): ThinkingTurn[] {
  const rows = new Map<string, ThinkingTurn>()
  for (const e of events) {
    if (e.kind !== 'thinking') continue
    const p = typeof e.payload === 'string' ? e.payload : ''
    if (!p.length) continue
    const cur = rows.get(e.turnId) ?? { turnId: e.turnId, chars: 0, blocks: 0, firstSeq: e.seq, text: '' }
    cur.chars += p.length
    cur.blocks += 1
    cur.text += p
    rows.set(e.turnId, cur)
  }
  return [...rows.values()]
}

export function thinkingRowsFrom(
  events: ReadonlyArray<{ kind: string; turnId: string; seq: number; payload: unknown }>,
): ThinkingRow[] {
  // chip 面 = turn 聚合去 text（v0.9.0 形态不变——展开面 ON 态才消费 text）
  return thinkingTurnsFrom(events).map(({ turnId, chars, blocks, firstSeq }) => ({ turnId, chars, blocks, firstSeq }))
}
