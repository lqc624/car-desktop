/**
 * 0.34.0 P1-6：会话列表增强——纯函数面（node 可测；App.tsx 只做接线）。
 *
 * 口径（对照《CAR桌面端会话窗口评估-2026-12-23》P1-6）：
 *  - 归档三态：hide（隐藏归档，默认）/ all（主列表 + 归档区）/ only（仅归档）——点击循环 hide → all → only → hide；
 *  - 排序三档：created / updated / manual；manual 按工作区端侧手动顺序（localStorage `car-desktop.manualOrder`），
 *    未登记的新会话按最近更新追加在后；置顶行恒排前（与既有口径一致）；
 *  - 内容搜索：标题 / id 命中原 matchesQuery；内容命中（Host 会话内容搜索会话级结果）作为补充命中集；
 *  - 水位线：每个工作区默认 5 条（展开后全量；当前打开会话所在工作区 / 搜索 / 仅归档态自动展开——避免把正在读的会话隐藏）；
 *  - 富 hover 卡：纯派生数据（完整标题 / 工作区 / 路径 / id / 创建与更新完整时刻 / 事件数 / 徽标）。
 */
import {
  archivedSessions,
  matchesQuery,
  sortSessions,
  type SessionRowLike,
  type SessionSort,
} from './session-list.ts'

export type ArchiveFilter = 'hide' | 'all' | 'only'
export type SessionSortMode = SessionSort | 'manual'

export const ARCHIVE_FILTER_KEY = 'car-desktop.archiveFilter'
export const MANUAL_ORDER_KEY = 'car-desktop.manualOrder'
export const SESSION_WATERLINE = 5

export const ARCHIVE_FILTER_LABEL: Record<ArchiveFilter, string> = {
  hide: '隐藏归档',
  all: '归档全部',
  only: '仅归档',
}

export function normalizeArchiveFilter(raw: unknown): ArchiveFilter {
  return raw === 'all' || raw === 'only' ? raw : 'hide'
}

export function nextArchiveFilter(cur: ArchiveFilter): ArchiveFilter {
  return cur === 'hide' ? 'all' : cur === 'all' ? 'only' : 'hide'
}

export function normalizeSortMode(raw: unknown): SessionSortMode {
  return raw === 'updated' || raw === 'manual' ? raw : 'created'
}

/** 排序：manual 走工作区手动顺序（置顶恒前）；其余两档沿用 session-list.sortSessions */
export function sortSessionsMode<T extends SessionRowLike>(
  list: readonly T[],
  sort: SessionSortMode,
  manualOrder: readonly string[] = [],
): T[] {
  if (sort !== 'manual') return sortSessions(list, sort)
  const idx = new Map<string, number>()
  manualOrder.forEach((id, i) => {
    if (!idx.has(id)) idx.set(id, i)
  })
  const fallback = sortSessions(list, 'updated')
  const fallbackIdx = new Map<string, number>()
  fallback.forEach((s, i) => fallbackIdx.set(s.sessionId, i))
  return [...list].sort((a, b) => {
    const pa = a.pinned === true ? 1 : 0
    const pb = b.pinned === true ? 1 : 0
    if (pa !== pb) return pb - pa
    const ia = idx.get(a.sessionId)
    const ib = idx.get(b.sessionId)
    if (ia !== undefined && ib !== undefined) return ia - ib
    if (ia !== undefined) return -1
    if (ib !== undefined) return 1
    return (fallbackIdx.get(a.sessionId) ?? 0) - (fallbackIdx.get(b.sessionId) ?? 0)
  })
}

/** 手动拖拽重排：把 dragging 插到 target 之前（target = null → 末尾）；返回去重后的新 id 顺序 */
export function reorderSessionIds(order: readonly string[], dragging: string, target: string | null): string[] {
  const rest = order.filter((id) => id !== dragging)
  if (target === null || target === dragging) return [...rest, dragging]
  const at = rest.indexOf(target)
  if (at < 0) return [...rest, dragging]
  return [...rest.slice(0, at), dragging, ...rest.slice(at)]
}

/** 内容命中会话 id 集（Host 内容搜索结果 → 行命中补充） */
export function contentHitIdSet(hits: ReadonlyArray<{ sessionId: string }> | null | undefined): ReadonlySet<string> {
  return new Set((hits ?? []).map((h) => h.sessionId))
}

/** 行级命中：标题 / id 命中原口径；否则看内容命中集 */
export function rowMatchesQuery(s: SessionRowLike, query: string, contentHitIds?: ReadonlySet<string>): boolean {
  if (matchesQuery(s, query)) return true
  const q = query.trim()
  return q.length > 0 && contentHitIds?.has(s.sessionId) === true
}

/** 主列表（非归档）+ 归档区（按三态过滤；两区都走搜索/排序/手动序） */
export function filteredSessionGroups<T extends SessionRowLike>(
  sessions: readonly T[],
  opts: { query: string; sort: SessionSortMode; archive: ArchiveFilter; manualOrder?: readonly string[]; contentHitIds?: ReadonlySet<string> },
): { top: T[]; archived: T[]; archivedTotal: number } {
  const hits = opts.contentHitIds
  const match = (s: T): boolean => rowMatchesQuery(s, opts.query, hits)
  const topSource = sessions.filter((s) => !s.parentSessionId && s.archived !== true && match(s))
  const archivedSource = sessions.filter((s) => !s.parentSessionId && s.archived === true && match(s))
  const top = sortSessionsMode(topSource, opts.sort, opts.manualOrder)
  const archived = sortSessionsMode(archivedSource, opts.sort, opts.manualOrder)
  const archivedTotal = sessions.filter((s) => !s.parentSessionId && s.archived === true).length
  if (opts.archive === 'hide') return { top, archived: [], archivedTotal }
  if (opts.archive === 'only') return { top: [], archived, archivedTotal }
  return { top, archived, archivedTotal }
}

export interface WaterlineResult<T> {
  visible: T[]
  hidden: T[]
  hiddenCount: number
  /** 是否处于「已越过水位线」状态（隐藏条数 > 0） */
  beyond: boolean
}

/** 水位线：默认前 limit 条；expanded / forceExpand 时全量 */
export function applyWaterline<T>(list: readonly T[], expanded: boolean, forceExpand = false, limit: number = SESSION_WATERLINE): WaterlineResult<T> {
  if (expanded || forceExpand || list.length <= limit) return { visible: [...list], hidden: [], hiddenCount: 0, beyond: false }
  return { visible: list.slice(0, limit), hidden: list.slice(limit), hiddenCount: list.length - limit, beyond: true }
}

/** 富 hover 卡数据（端侧只读派生——不落链） */
export interface SessionHoverInfo {
  title: string
  sessionId: string
  wsName: string
  wsPath: string
  createdFull: string
  updatedFull: string
  updatedFromCreate: boolean
  eventCount: number
}

export function sessionHoverInfo(
  s: SessionRowLike & { eventCount?: number },
  ws: { name: string; path: string },
  updatedLabel: { short: string; full: string; fromCreate: boolean },
): SessionHoverInfo {
  const createdFull = formatFull(s.createdAt)
  return {
    title: s.title,
    sessionId: s.sessionId,
    wsName: ws.name,
    wsPath: ws.path,
    createdFull,
    updatedFull: updatedLabel.full,
    updatedFromCreate: updatedLabel.fromCreate,
    eventCount: s.eventCount ?? 0,
  }
}

function formatFull(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** 手动顺序端侧持久化（KV 降级不阻塞） */
export interface KVLike {
  getItem(k: string): string | null
  setItem(k: string, v: string): void
}

export function readManualOrders(store: KVLike | null): Record<string, string[]> {
  if (!store) return {}
  try {
    const raw = store.getItem(MANUAL_ORDER_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, string[]> = {}
    for (const [wsId, v] of Object.entries(parsed)) {
      if (!Array.isArray(v)) continue
      const ids = v.filter((x): x is string => typeof x === 'string' && x.length > 0)
      if (ids.length > 0) out[wsId] = [...new Set(ids)]
    }
    return out
  } catch {
    return {}
  }
}

export function writeManualOrders(store: KVLike | null, orders: Record<string, string[]>): boolean {
  if (!store) return false
  try {
    store.setItem(MANUAL_ORDER_KEY, JSON.stringify(orders))
    return true
  } catch {
    return false
  }
}

// 说明：archivedSessions 仍从 session-list 保留导出（旧调用方/测试不受影响）
void archivedSessions