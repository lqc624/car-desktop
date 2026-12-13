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
import { formatDuration } from './task-rows.ts'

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

/**
 * 0.25.0（ZS-7）：思考按响应轮分块。一个 turn 可有多轮模型响应（工具环每轮一次），thinking 事件是
 * 响应结束后一次性落链的——同轮各块相邻。段 = **相邻** thinking 事件的最大连续段（与内核 1.27.3
 * contiguity 同口径：非相邻即新轮），各段落在自己的链上位置。
 */
export interface ThinkingSegment extends ThinkingTurn {
  /** 本轮耗时 = 本轮响应落地时刻 − 上一非响应事件时刻（null = 链首无前驱 / 时钟倒挂——不编数） */
  durationMs: number | null
  /** 本轮起点事件 seq（上一非响应事件；null = 链首） */
  roundStartSeq: number | null
}

/** 响应自身的事件（不计入本轮起点——起点 = 上一件「外界」事：user 请求 / 工具结果 / 汇合…） */
const RESPONSE_KINDS = new Set(['thinking', 'usage', 'routing'])

export function thinkingSegmentsFrom(
  events: ReadonlyArray<{ kind: string; turnId: string; seq: number; ts?: number; payload: unknown }>,
): ThinkingSegment[] {
  const segments: ThinkingSegment[] = []
  let cur: ThinkingSegment | null = null
  let prevKind: string | null = null
  let roundStart: { seq: number; ts: number } | null = null
  for (const e of events) {
    if (!RESPONSE_KINDS.has(e.kind)) {
      // 外界事件：本轮起点 + 段边界
      if (typeof e.ts === 'number') roundStart = { seq: e.seq, ts: e.ts }
      cur = null
      prevKind = e.kind
      continue
    }
    if (e.kind === 'thinking') {
      const text = typeof e.payload === 'string' ? e.payload : ''
      if (text.length) {
        if (cur === null || prevKind !== 'thinking') {
          const firstTs = typeof e.ts === 'number' ? e.ts : null
          cur = {
            turnId: e.turnId,
            chars: 0,
            blocks: 0,
            firstSeq: e.seq,
            text: '',
            durationMs: firstTs !== null && roundStart !== null && firstTs >= roundStart.ts ? firstTs - roundStart.ts : null,
            roundStartSeq: roundStart?.seq ?? null,
          }
          segments.push(cur)
        }
        cur.chars += text.length
        cur.blocks += 1
        cur.text += text
      }
    }
    prevKind = e.kind
  }
  return segments
}

/**
 * 0.25.0（ZS-7）：思考行的展示口径——开关 ON = 按段（逐块归位 + 本轮耗时）；
 * OFF = turn 级聚合原样（与 thinkingTurnsFrom 同数据：一条计数行、零原文——D-C1 掩蔽态逐字节不变）。
 */
export interface ThinkDisplayRow extends ThinkingTurn {
  durationMs: number | null
  /** true = 响应轮分段（ON）；false = turn 级聚合（OFF 掩蔽态） */
  segment: boolean
}

export function thinkingRowsForDisplay(
  events: ReadonlyArray<{ kind: string; turnId: string; seq: number; ts?: number; payload: unknown }>,
  showThinking: boolean,
): ThinkDisplayRow[] {
  return showThinking
    ? thinkingSegmentsFrom(events).map(({ turnId, chars, blocks, firstSeq, text, durationMs }) => ({ turnId, chars, blocks, firstSeq, text, durationMs, segment: true }))
    : thinkingTurnsFrom(events).map(({ turnId, chars, blocks, firstSeq, text }) => ({ turnId, chars, blocks, firstSeq, text, durationMs: null, segment: false }))
}

/**
 * 0.25.0：思考块折叠头文案。时长是**本轮耗时**（上一件外界事件 → 本轮响应落地；链上不记流式时刻，
 * 算不出单独的思考时长）——2026-12-13 裁决：明写成「本轮耗时」并排在计数之后，不挂在「思考」名下
 * （真模型演练抓出：停等 / 超时场景「思考 · 本轮 2m00s」读起来像思考了 2 分钟，实际只想了约 1 秒）。
 * 不可得 = 明说（不编 0s）。
 */
export function thinkHeadText(item: { chars: number; blocks: number; durationMs: number | null }): string {
  const dur = item.durationMs == null ? '不可得' : ` ${formatDuration(item.durationMs)}`
  return `思考 · ~${item.chars} 字 · ${item.blocks} 块 · 本轮耗时${dur}`
}
