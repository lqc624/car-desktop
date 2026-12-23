/**
 * 0.24.0 批 A（ZS-1 / ZS-2 / ZS-3 / 2026-12-08《ZCode会话交互借鉴与CAR桌面优化方案》用户裁决）：
 * 队列与失败回合的渲染层纯函数面——buildChatItems / 横幅 / 失败块动作钮的数据源。
 *
 * 纪律同 task-rows.ts / todo-rows.ts / stream-thinking.ts：纯函数可测、不落链、不持久；链即真值。
 *
 *  - retractedTurnsOf：已撤回回合集——镜像内核单点规则（session/retract.ts：kind='system' 且
 *    payload.type='turn/retract'，回合取事件归属 e.turnId）。渲染层只拿到事件流，故须自行派生；
 *    规则同形由 zb28 与内核 retractQueuedTurn 产出对拍钉死（禁漂移成两套语义）。
 *  - failedTurnRetryOf：error（含 max-steps）/ max-tokens 收口回合 → 【重发为新回合】数据源
 *    （turnId / seq / 原文；宿主 retryOf 校验白名单同口径——session-handle RETRYABLE_CLOSE_REASONS）。
 *  - queueBannerOf：队列横幅三态（不显 / 续跑提示 / 暂停）——queuePaused 旧宿主缺省键 = 不暂停。
 */

/** 渲染层事件最小形态（SessionEventDTO 子集——纯函数只取所需键） */
export interface QueueEventLite {
  kind: string
  turnId: string
  seq: number
  payload: unknown
  meta?: Record<string, unknown> | null
}

/** 运行时快照最小形态（queueBannerOf 只读 queue / queuePaused 两键） */
export interface QueueRuntimeLite {
  queue: ReadonlyArray<{ turnId: string }>
  /** 0.24.0（ZS-1）：旧宿主缺省键 = 不暂停 */
  queuePaused?: boolean
}

/** 已撤回回合集（前缀派生——叙事之前 = 尚未撤回；其它叙事 / 异形态载荷不误判） */
export function retractedTurnsOf(events: ReadonlyArray<QueueEventLite>): ReadonlySet<string> {
  const out = new Set<string>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    if (typeof e.payload !== 'object' || e.payload === null) continue
    if ((e.payload as { type?: unknown }).type === 'turn/retract') out.add(e.turnId)
  }
  return out
}

/** 可重发的收口态（与宿主白名单同口径——error 含 max-steps；completed / aborted / blocked 不在表） */
export const RETRYABLE_CLOSE_REASONS: readonly string[] = ['error', 'max-tokens']

export interface FailedTurnRetry {
  turnId: string
  /** 来源回合首个 user 事件 seq（retryOf 锚点） */
  seq: number
  /** 原始用户输入（重发原文——不改写） */
  text: string
}

/**
 * 失败 / 截断收口回合的重发数据源；非可重发收口态 / 回合不存在 / 无 user 输入 = null。
 * （interrupted 收口走恢复报告的重发条——S-10 既有面，不在此重复。）
 */
export function failedTurnRetryOf(events: ReadonlyArray<QueueEventLite>, turnId: string): FailedTurnRetry | null {
  const end = events.find((e) => e.kind === 'turnEnd' && e.turnId === turnId)
  if (!end || !RETRYABLE_CLOSE_REASONS.includes(String(end.meta?.['reason'] ?? ''))) return null
  const src = events.find((e) => e.kind === 'user' && e.turnId === turnId)
  if (!src || typeof src.payload !== 'string') return null
  return { turnId, seq: src.seq, text: src.payload }
}

export interface QueueBanner {
  /** 是否显示队列横幅（队列非空才显——暂停位残留而队列已空不显） */
  show: boolean
  /** 暂停态（停止 / 失败收口后——给【继续队列】入口） */
  paused: boolean
  /** 排队回合数 */
  count: number
}

/** 队列横幅三态：无队列不显；续跑中 = 提示；暂停 = 提示 + 继续入口 */
export function queueBannerOf(runtime: QueueRuntimeLite | null): QueueBanner {
  const count = runtime?.queue.length ?? 0
  if (count === 0) return { show: false, paused: false, count: 0 }
  return { show: true, paused: runtime?.queuePaused === true, count }
}

// ──────── 0.34.0 P1-7：Queue dock（排队消息独立停靠的数据源） ────────

export interface QueuedEntry {
  turnId: string
  seq: number
  text: string
  /** 已撤回（置灰展示——不可再编辑 / 撤回） */
  retracted: boolean
}

/**
 * 宿主队列条目（按 runtime.queue 顺序；文本取该回合首个 user 事件原文，撤回态取 retractedTurnsOf）。
 * 查不到 user 文本的条目跳过（半截入队 / 损坏数据——不凭空造文本）。
 */
export function queuedEntriesOf(events: ReadonlyArray<QueueEventLite>, runtime: QueueRuntimeLite | null): QueuedEntry[] {
  const queue = runtime?.queue ?? []
  if (queue.length === 0) return []
  const retracted = retractedTurnsOf(events)
  const out: QueuedEntry[] = []
  for (const q of queue) {
    const src = events.find((e) => e.kind === 'user' && e.turnId === q.turnId)
    if (!src || typeof src.payload !== 'string') continue
    out.push({ turnId: q.turnId, seq: src.seq, text: src.payload, retracted: retracted.has(q.turnId) })
  }
  return out
}
