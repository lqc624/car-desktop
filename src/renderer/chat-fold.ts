/**
 * 0.33.0 会话窗口 P0-5：过程折叠档位 + 收起时机——纯函数面（node 可测）。
 *
 * 口径：
 *  - 只折叠「过程行」：工具卡 / 工具组 / 思考块；消息气泡、叙事行（失败 / 拒绝 / 检查点 / 压缩 / 止损 / 收尾）
 *    永不进折叠（fail-visible：需关注的过程段默认展开；失败 / 被拒 / 待授权的卡仍可见）；
 *  - expanded（完全展开）= 缺省档：完全不折，行渲染与 0.32.0 逐行一致（既有 e2e 不受影响）；
 *  - detailed（详细）：仅超长过程段（≥ 6 个过程行）折叠；
 *  - standard（标准）：≥ 2 个过程行连续段折叠；
 *  - concise（简洁）：任一段过程行（含单个思考块 / 单张工具卡）折叠；
 *  - finalOnly（仅最终回答）：同 concise 折叠，但只在含需关注项时默认展开（运行中不自动展开）；
 *  - collapseTiming：onComplete = 完成即收起；onNextSend = 最新回合的过程段保持展开，等用户发出下一条消息
 *    （新回合出现 = 不再是 latestTurn）再收起；
 *  - 默认展开规则：有需关注项（失败 / 被拒 / 结果不明 / 未派发）恒展开；有运行中的工具卡时展开（finalOnly 除外）；
 *    onNextSend 且 latestTurn 时展开。
 */
import type { FlowRow, GroupRow } from './chat-flow.ts'
import { toolNeedsAttention } from './tool-rows.ts'

export const FOLD_MODES = ['concise', 'standard', 'detailed', 'finalOnly', 'expanded'] as const
export type FoldMode = (typeof FOLD_MODES)[number]
export const DEFAULT_FOLD_MODE: FoldMode = 'expanded'

export const COLLAPSE_TIMINGS = ['onComplete', 'onNextSend'] as const
export type CollapseTiming = (typeof COLLAPSE_TIMINGS)[number]
export const DEFAULT_COLLAPSE_TIMING: CollapseTiming = 'onComplete'

export const FOLD_MODE_LABEL: Record<FoldMode, string> = {
  concise: '简洁',
  standard: '标准',
  detailed: '详细',
  finalOnly: '仅最终回答',
  expanded: '完全展开',
}

export const FOLD_MODE_HINT: Record<FoldMode, string> = {
  concise: '过程折叠为一行摘要：思考块 / 工具卡 / 工具组全部收起（可点开；需关注项默认展开）',
  standard: '连续 2 行及以上的过程段折叠为摘要（单张工具卡 / 单个思考块照常显示）',
  detailed: '仅超长过程段（≥6 行）折叠为摘要，其余逐行显示',
  finalOnly: '只保留最终回答：过程段一律折叠为摘要，仅需关注项（失败 / 被拒等）默认展开',
  expanded: '完全展开：不折过程段（缺省——与逐行视图一致）',
}

export const COLLAPSE_TIMING_LABEL: Record<CollapseTiming, string> = {
  onComplete: '完成时收起',
  onNextSend: '下条消息时收起',
}

export function normalizeFoldMode(v: unknown): FoldMode {
  return typeof v === 'string' && (FOLD_MODES as readonly string[]).includes(v) ? (v as FoldMode) : DEFAULT_FOLD_MODE
}

export function normalizeCollapseTiming(v: unknown): CollapseTiming {
  return typeof v === 'string' && (COLLAPSE_TIMINGS as readonly string[]).includes(v) ? (v as CollapseTiming) : DEFAULT_COLLAPSE_TIMING
}

/** 详细档折叠阈值：过程行 ≥ 6 才折（少见的超长环） */
export const DETAILED_FOLD_MIN_ROWS = 6
/** 标准档折叠阈值：连续过程行 ≥ 2 才折 */
export const STANDARD_FOLD_MIN_ROWS = 2

export interface FoldSummary {
  /** 思考块数 */
  thinking: number
  /** 工具卡数（组按 cardCount 累计） */
  tools: number
  /** 需关注项（失败 / 被拒 / 结果不明 / 未派发 / 未落链） */
  attention: number
  /** 段内有运行中的工具卡 */
  running: boolean
}

export type FoldSegment =
  | { kind: 'row'; key: string; row: FlowRow }
  | { kind: 'fold'; key: string; rows: FlowRow[]; summary: FoldSummary; defaultOpen: boolean; summaryText: string }

/** 行是否属于「过程行」：工具组 / 工具卡 / 思考块（消息与叙事行不算） */
export function isProcessRow(row: FlowRow): boolean {
  if (row.kind === 'group') return true
  return row.kind === 'item' && (row.item.kind === 'tool' || row.item.kind === 'think')
}

const rowKeyOf = (row: FlowRow): string =>
  row.kind === 'group' ? `g-${row.seq}` : row.item.kind === 'tool' ? `t-${row.seq}` : row.item.kind === 'think' ? `k-${row.seq}` : `i-${row.seq}`

function summarize(rows: readonly FlowRow[]): FoldSummary {
  const summary: FoldSummary = { thinking: 0, tools: 0, attention: 0, running: false }
  for (const row of rows) {
    if (row.kind === 'group') {
      const g: GroupRow = row
      summary.tools += g.cardCount
      summary.attention += g.attention
      if (g.running) summary.running = true
      continue
    }
    if (row.item.kind === 'think') {
      summary.thinking++
    } else if (row.item.kind === 'tool') {
      summary.tools++
      if (row.item.card.running) summary.running = true
      if (toolNeedsAttention(row.item.card)) summary.attention++
    }
  }
  return summary
}

export function foldSummaryText(summary: FoldSummary, mode: FoldMode): string {
  const steps = summary.thinking + summary.tools
  const parts: string[] = [`过程 ${steps} 步`]
  if (summary.thinking > 0) parts.push(`思考 ${summary.thinking} 段`)
  if (summary.tools > 0) parts.push(`工具 ${summary.tools} 次`)
  if (mode === 'finalOnly') parts.unshift('仅最终回答')
  return parts.join(' · ')
}

function defaultOpenOf(summary: FoldSummary, mode: FoldMode, timing: CollapseTiming, latestTurn: boolean): boolean {
  if (summary.attention > 0) return true
  if (mode === 'finalOnly') return false
  if (summary.running) return true
  if (timing === 'onNextSend' && latestTurn) return true
  return false
}

/**
 * 把一回合（或任意连续行集）的过程行切成渲染段：普通行原样 / 连续过程行合成一个 fold 段。
 * 折叠规则见文件头；`latestTurn` = 该行集是否属于最近一个用户回合（onNextSend 用）。
 */
export function foldProcessRows(rows: readonly FlowRow[], opts: { mode?: FoldMode; collapseTiming?: CollapseTiming; latestTurn?: boolean } = {}): FoldSegment[] {
  const mode = normalizeFoldMode(opts.mode)
  const timing = normalizeCollapseTiming(opts.collapseTiming)
  const latestTurn = opts.latestTurn === true
  const segments: FoldSegment[] = []
  let run: FlowRow[] = []
  const flush = (): void => {
    if (run.length === 0) return
    const minRows = mode === 'detailed' ? DETAILED_FOLD_MIN_ROWS : mode === 'standard' ? STANDARD_FOLD_MIN_ROWS : 1
    if (mode === 'expanded' || run.length < minRows) {
      for (const r of run) segments.push({ kind: 'row', key: rowKeyOf(r), row: r })
      run = []
      return
    }
    const summary = summarize(run)
    segments.push({
      kind: 'fold',
      key: `fold-${run[0]!.seq}`,
      rows: [...run],
      summary,
      defaultOpen: defaultOpenOf(summary, mode, timing, latestTurn),
      summaryText: foldSummaryText(summary, mode),
    })
    run = []
  }
  for (const row of rows) {
    if (isProcessRow(row)) {
      run.push(row)
    } else {
      flush()
      segments.push({ kind: 'row', key: rowKeyOf(row), row })
    }
  }
  flush()
  return segments
}

/** 段内是否含需关注项（供折叠态额外挂「需关注」徽标——即便折叠也不吞失败事实） */
export function foldHasAttention(seg: Extract<FoldSegment, { kind: 'fold' }>): boolean {
  return seg.summary.attention > 0
}