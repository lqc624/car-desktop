/**
 * 0.32.0 子代理后台输出流（翻案⑧ · S1）：子链实时视图归并器——纯函数面（node 可测；App.tsx 只做接线）。
 *
 * 口径（《子代理后台输出流-设计注记-2026-12-20》§2）：
 *  - **事实源唯一 = 子链落链事件**：事件按 seq 去重保序并入（mergeProjected——同 seq 不同 hash 即冲突，
 *    禁静默择一）；流式增量只是渲染提示，子链 assistant 全文到达即清掉同回合缓冲（与主面 0.19.0 同口径，
 *    屏幕无第二事实源）；
 *  - **四态**：loading（种子在途）→ live（实时跟随：子链仍在跑）/ paused（用户上翻：内容照并、不拽回）
 *    → settled（子链 turnEnd 到达）；打开时子链已收口 = snapshot（批 D 的只读快照形态不变）；error（缺口
 *    补拉超限 / hash 冲突——fail-visible，不显示假完整链）；
 *  - **缺口不静默拼接**：并入后若 seq 出现空洞，记首缺 seq（gap）交 App 走补拉；补拉的全量回包经
 *    seedChainLive 合并——洞补齐则 gap 清；超限由调用方 markChainAlignFailed；
 *  - **增量只进运行态**：live / paused 并入；settled / snapshot / error 一律丢弃（迟到增量不得上屏）；
 *    thinking 落链只清思考缓冲（原文由落链块接管）、toolCall 落链清整份（本响应轮收口）——与
 *    stream-throttle 的 settle 同纪律。
 */
import type { SessionDeltaPush, SessionEventDTO, SessionRuntimeState } from '../shared/ipc-contract.ts'
import { firstGapOf, mergeProjected } from './session-projection.ts'
import { applyStreamDelta, type StreamBuf } from './stream-thinking.ts'

export type ChainLiveMode = 'loading' | 'live' | 'paused' | 'settled' | 'snapshot' | 'error'

export interface ChainLiveState {
  workspaceId: string
  childId: string
  /** 父会话 id（视图头「父会话 P」与尾部行归属判定用；缺省 = 未知） */
  parentSessionId?: string
  mode: ChainLiveMode
  /** 子链事件投影（seq 去重保序——与主面同一合并函数） */
  events: SessionEventDTO[]
  /** 在途流式增量缓冲（渲染提示面——assistant / turnEnd 到达即收口） */
  stream: StreamBuf | null
  /** 最近一次种子（session:open 回包）到达时刻；加载中 / 失败 = null */
  loadedAt: number | null
  /** 子链收口时刻（子链 turnEnd 的 ts）；未收口 = null */
  settledAt: number | null
  /** 投影内首个缺失 seq（null = 连续）；非 null 交 App 补拉 */
  gap: number | null
  error: string | null
}

export interface ChainLiveTarget {
  workspaceId: string
  childId: string
  parentSessionId?: string
}

/** 缺口补拉轮次上限（超限 = error，fail-visible） */
export const CHAIN_LIVE_MAX_ALIGN = 3

const isTurnEnd = (e: Pick<SessionEventDTO, 'kind' | 'turnId'>): boolean => e.kind === 'turnEnd' && !e.turnId.startsWith('authz:')

/**
 * 子链是否仍在运行（打开时刻的判定）：
 *  - 链上有 user 事件：**链是事实本体**——最后一个 user 之后没有 turnEnd = 在跑；turnEnd 已落 = 已收口
 *    （即便运行时快照还说在跑——快照可能滞后，链不会）；
 *  - 链上没有 user（只有 session-start / 空链）：以宿主运行时快照为准（活动回合存在即运行中）。
 */
export function chainRunningOf(events: ReadonlyArray<Pick<SessionEventDTO, 'kind' | 'seq' | 'turnId'>>, rt: SessionRuntimeState | undefined): boolean {
  let lastUser = -1
  let lastTurnEnd = -1
  for (const e of events) {
    if (e.kind === 'user') lastUser = e.seq
    else if (isTurnEnd(e)) lastTurnEnd = e.seq
  }
  if (lastUser >= 0) return lastTurnEnd < lastUser
  return rt != null && (rt.activeTurnId !== null || rt.phase === 'running' || rt.phase === 'waiting-authz' || rt.phase === 'waiting-question')
}

/** 收口时刻 = 链上最后一个 turnEnd 的 ts（无 = null） */
function settledAtOf(events: readonly SessionEventDTO[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (isTurnEnd(e)) return e.ts
  }
  return null
}

/** 初始态：种子在途（loading）——视图先出骨架 */
export function initChainLive(target: ChainLiveTarget): ChainLiveState {
  return { ...target, mode: 'loading', events: [], stream: null, loadedAt: null, settledAt: null, gap: null, error: null }
}

/**
 * 种子（session:open 回包）并入：同一目标 = 合并（去重保序，补洞）；其它目标 = 重建。
 * 跟随态：运行中 → 保持 live / paused（已处于运行态不被种子打回）；未运行 → snapshot（已收口）；
 * loading 态按 running 落 live / snapshot。增量缓冲只在仍运行且同回合时保留。
 */
export function seedChainLive(
  prev: ChainLiveState | null,
  target: ChainLiveTarget,
  events: readonly SessionEventDTO[],
  running: boolean,
  loadedAt: number = Date.now(),
): ChainLiveState {
  const same = prev !== null && prev.workspaceId === target.workspaceId && prev.childId === target.childId
  const base: ChainLiveState = same ? prev : initChainLive(target)
  const merged = mergeProjected(base.events, events)
  const settledAt = settledAtOf(merged)
  const stillRunning = running && settledAt === null
  // 打开后收口（补拉时链上已有 turnEnd）= 已收口；打开时就已收口 = 只读快照
  const mode: ChainLiveMode = stillRunning ? (base.mode === 'paused' ? 'paused' : 'live') : base.mode === 'live' || base.mode === 'paused' ? 'settled' : 'snapshot'
  const stream = stillRunning ? base.stream : null
  return { ...base, events: merged, mode, loadedAt, settledAt: stillRunning ? null : settledAt, gap: firstGapOf(merged), error: null, stream }
}

/**
 * 子链落链事件并入（调用方按子链 id 过滤后调用）。
 *  - 同 seq 同 hash（或任一侧 hash 缺席）= 幂等；同 seq 不同 hash 抛 ProjectionConflictError（调用方 markChainError）；
 *  - running 态（live / paused）：assistant 清同回合缓冲、thinking 清思考缓冲、toolCall 清整份、turnEnd → settled；
 *  - snapshot / settled 态：只并事件（收口后子链仍可能有事件，如 join 时的 subagent/usage），模式不变；
 *  - loading / error 态：只并事件（种子会带全量；error 不自动恢复——关闭重开）。
 * 无新增且状态不变 = 返回原引用（React 状态免重渲）。
 */
export function applyChainEvent(state: ChainLiveState, event: SessionEventDTO): ChainLiveState {
  const events = mergeProjected(state.events, [event])
  const running = state.mode === 'live' || state.mode === 'paused'
  let stream = state.stream
  let mode = state.mode
  let settledAt = state.settledAt
  if (running && isTurnEnd(event)) {
    mode = 'settled'
    settledAt = event.ts
    stream = null
  } else if (running) {
    if (event.kind === 'assistant') {
      if (stream && stream.turnId === event.turnId) stream = null
    } else if (event.kind === 'thinking') {
      if (stream && stream.turnId === event.turnId) stream = { ...stream, thinking: '' }
    } else if (event.kind === 'toolCall') {
      if (stream && stream.turnId === event.turnId) stream = null
    }
  }
  const gap = firstGapOf(events)
  if (events === state.events && stream === state.stream && mode === state.mode && gap === state.gap) return state
  return { ...state, events, stream, mode, settledAt, gap }
}

/** 子链流式增量并入：仅 live / paused；其它态原样返回（迟到增量丢弃） */
export function applyChainDelta(state: ChainLiveState, p: SessionDeltaPush): ChainLiveState {
  if (state.mode !== 'live' && state.mode !== 'paused') return state
  return { ...state, stream: applyStreamDelta(state.stream, p) }
}

/** 跟随开关（滚动位置驱动）：只在 live / paused 之间切换；其它态原样返回 */
export function setChainFollow(state: ChainLiveState, follow: boolean): ChainLiveState {
  const next: ChainLiveMode = follow ? 'live' : 'paused'
  if (state.mode !== 'live' && state.mode !== 'paused') return state
  if (state.mode === next) return state
  return { ...state, mode: next }
}

/** 缺口补拉超限（或投影冲突）→ error（fail-visible：不显示假完整链） */
export function markChainAlignFailed(state: ChainLiveState, rounds: number): ChainLiveState {
  return {
    ...state,
    mode: 'error',
    error: `CAR-E-DESKTOP-CHAIN-LIVE: 子链投影缺口补拉超限（${rounds} 轮后仍无法对齐宿主链头，游标 ${String(state.gap)}）——禁静默拼成假完整链`,
  }
}

export function markChainError(state: ChainLiveState, err: unknown): ChainLiveState {
  return { ...state, mode: 'error', error: err instanceof Error ? err.message : String(err) }
}

const hhmmss = (ts: number): string => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })

/** 头部徽标文案（四态 + 读取中 + 异常） */
export function chainLiveBadge(state: Pick<ChainLiveState, 'mode' | 'loadedAt' | 'settledAt'>): string {
  switch (state.mode) {
    case 'loading':
      return '读取中…'
    case 'live':
      return '实时 · 跟随中'
    case 'paused':
      return '已暂停跟随'
    case 'settled':
      return `已收口 · ${hhmmss(state.settledAt ?? Date.now())}`
    case 'error':
      return '视图异常'
    default:
      return `只读快照 · ${hhmmss(state.loadedAt ?? Date.now())}`
  }
}

export const CHAIN_LIVE_RUNNING = (mode: ChainLiveMode): boolean => mode === 'live' || mode === 'paused'
