/**
 * 0.29.0 批 D（ZS-11 / ZS-13 / ZS-14）：会话列表派生——纯函数面（node 可测；App.tsx 只做接线）。
 *
 * 口径：
 *  - 徽标 = 运行时快照（宿主注册表为权威）+ 未读（端侧 lastSeenSeq < 链头 seq）的派生，最多两枚：
 *    状态位一枚（待批 > 待答 > 失败 > 运行中 / 暂停）+ 未读位一枚；零状态零未读 = 无徽标；
 *  - 搜索 = 标题 / 会话 id 子串（大小写不敏感、首尾空白忽略）；置顶恒在非置顶前，再按创建 / 最近更新
 *    降序，同刻按 id 稳定排序（禁随机漂移）；归档会话不进主列表（归档区单独列出）；
 *  - 子链归父：parentSessionId 非空的行不单独成行（归到父行「N 子链」入口——渲染层过滤，列表面不改）；
 *  - 工作区组头聚合：N 会话 · a 运行 · b 待批 · c 待答 · d 失败 · e 未读（为零的项不列）；
 *  - 最新更新日期（2026-12-21）：行内短标签按本地日历日分档（今天 / 昨天 HH:mm · 同年 MM-DD HH:mm · 跨年 YYYY-MM-DD），
 *    数据源 = 链尾事件 ts（lastEventAt），空链回退创建时刻（createdAt）；hover 完整时刻 YYYY-MM-DD HH:mm:ss。
 */
import type { SessionRuntimeState } from '../shared/ipc-contract.ts'

export type SessionBadge = 'authz' | 'question' | 'faulted' | 'running' | 'paused' | 'unread'

export const BADGE_LABEL: Record<SessionBadge, string> = {
  authz: '待批',
  question: '待答',
  faulted: '失败',
  running: '运行中',
  paused: '暂停',
  unread: '未读',
}

/** 列表派生所需的最小会话形状（SessionInfo 子集——测试可用字面量） */
export interface SessionRowLike {
  sessionId: string
  title: string
  titleAuto?: boolean
  parentSessionId?: string | null
  pinned?: boolean
  archived?: boolean
  headSeq?: number | null
  createdAt: number
  lastEventAt?: number | null
}

export type SessionSort = 'created' | 'updated'

export interface SessionListOptions {
  /** 搜索串（标题 / id 子串；空串 = 不过滤） */
  query: string
  sort: SessionSort
}

/**
 * 行徽标：状态位（优先级 待批 > 待答 > 失败 > 运行中 / 暂停）+ 未读位。
 * 快照缺省（宿主未报 / 已退出）= 只看未读；活动回合存在即运行中（暂停位只在有排队回合时为真）。
 */
export function sessionBadges(r: SessionRuntimeState | undefined, unread: boolean): SessionBadge[] {
  const out: SessionBadge[] = []
  if (r) {
    if (r.pendingAuthz.length > 0 || r.phase === 'waiting-authz') out.push('authz')
    else if (r.pendingQuestions.length > 0 || r.phase === 'waiting-question') out.push('question')
    else if (r.phase === 'faulted') out.push('faulted')
    else if (r.phase === 'running' || r.activeTurnId !== null) out.push(r.queuePaused === true ? 'paused' : 'running')
  }
  if (unread) out.push('unread')
  return out
}

/** 搜索匹配：标题 / id 子串（大小写不敏感） */
export function matchesQuery(s: SessionRowLike, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return s.title.toLowerCase().includes(q) || s.sessionId.toLowerCase().includes(q)
}

/** 排序：置顶优先 → 排序键降序（创建 / 最近更新，缺省回退 createdAt）→ createdAt 降序 → id 升序 */
export function sortSessions<T extends SessionRowLike>(list: readonly T[], sort: SessionSort): T[] {
  const keyOf = (s: T): number => (sort === 'updated' ? (s.lastEventAt ?? s.createdAt) : s.createdAt)
  return [...list].sort((a, b) => {
    const pa = a.pinned === true ? 1 : 0
    const pb = b.pinned === true ? 1 : 0
    if (pa !== pb) return pb - pa
    const ka = keyOf(a)
    const kb = keyOf(b)
    if (ka !== kb) return kb - ka
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
    return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
  })
}

/** 顶层行 = 非子链、未归档、匹配搜索 */
export function topLevelSessions<T extends SessionRowLike>(sessions: readonly T[], opts: SessionListOptions): T[] {
  return sortSessions(
    sessions.filter((s) => !s.parentSessionId && s.archived !== true && matchesQuery(s, opts.query)),
    opts.sort,
  )
}

/** 归档区 = 已归档的顶层行（同样匹配搜索、同序） */
export function archivedSessions<T extends SessionRowLike>(sessions: readonly T[], opts: SessionListOptions): T[] {
  return sortSessions(
    sessions.filter((s) => !s.parentSessionId && s.archived === true && matchesQuery(s, opts.query)),
    opts.sort,
  )
}

/** 某父会话的直接子链（列表内行序） */
export function childrenOf<T extends SessionRowLike>(sessions: readonly T[], parentSessionId: string): T[] {
  return sessions.filter((s) => s.parentSessionId === parentSessionId)
}

/**
 * 工作区组头聚合文案：`N 会话 · a 运行 · b 待批 · c 待答 · d 失败 · e 未读`（为零的项不列；
 * 子链随父计入运行 / 待批 / 待答——子链在跑 = 父在等它，组头只看「有没有事在等我」）。
 */
export function wsHeadSummary<T extends SessionRowLike>(sessions: readonly T[], badgeOf: (s: T) => SessionBadge[]): string {
  const counts = { running: 0, authz: 0, question: 0, faulted: 0, unread: 0 }
  for (const s of sessions) {
    for (const b of badgeOf(s)) {
      if (b === 'running' || b === 'paused') counts.running++
      else if (b === 'authz') counts.authz++
      else if (b === 'question') counts.question++
      else if (b === 'faulted') counts.faulted++
      else counts.unread++
    }
  }
  const parts = [`${sessions.length} 会话`]
  if (counts.running > 0) parts.push(`${counts.running} 运行`)
  if (counts.authz > 0) parts.push(`${counts.authz} 待批`)
  if (counts.question > 0) parts.push(`${counts.question} 待答`)
  if (counts.faulted > 0) parts.push(`${counts.faulted} 失败`)
  if (counts.unread > 0) parts.push(`${counts.unread} 未读`)
  return parts.join(' · ')
}

/** 子链徽标文案：`N 子链`；有在跑 / 等待中的子链时附状态计数（`N 子链 · 1 运行`） */
export function childChainLabel<T extends SessionRowLike>(children: readonly T[], badgeOf: (s: T) => SessionBadge[]): string {
  const active = children.filter((c) => badgeOf(c).some((b) => b === 'running' || b === 'paused' || b === 'authz' || b === 'question'))
  return active.length > 0 ? `${children.length} 子链 · ${active.length} 活跃` : `${children.length} 子链`
}

// ──────── 会话区布局（2026-12-21）：每个会话显示「最新更新日期」——纯函数面 ────────

const pad2 = (n: number): string => String(n).padStart(2, '0')

/**
 * 会话「最新更新时刻」：链尾事件 ts（lastEventAt）优先；空链（尚无事件）回退文件创建时刻（createdAt）。
 * 非法 / ≤0 → null（行上不渲染时间，禁显示 1970 之类假日期）。
 */
export function sessionUpdatedAt(s: Pick<SessionRowLike, 'lastEventAt' | 'createdAt'>): number | null {
  const ev = s.lastEventAt
  const t = typeof ev === 'number' && Number.isFinite(ev) && ev > 0 ? ev : s.createdAt
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : null
}

/**
 * 会话行「最新更新」短标签（按本地日历日分档——聊天列表惯例，精确到分）：
 *  - 今天 → `今天 HH:mm`；昨天 → `昨天 HH:mm`（含跨年夜）
 *  - 同年更早 → `MM-DD HH:mm`
 *  - 跨年 → `YYYY-MM-DD`（年份必须可见，时分只在 hover 完整提示里）
 * 时间戳非法 / ≤0 → ''（不占位）。
 */
export function formatSessionTime(ts: number | null | undefined, now: number = Date.now()): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  const n = new Date(now)
  const dayStart = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const dayDiff = Math.round((dayStart(n) - dayStart(d)) / 86_400_000)
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  if (dayDiff === 0) return `今天 ${hm}`
  if (dayDiff === 1) return `昨天 ${hm}`
  if (d.getFullYear() === n.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 完整本地时刻：`YYYY-MM-DD HH:mm:ss`（会话行 hover 提示用）；非法 / ≤0 → '' */
export function formatFullTime(ts: number | null | undefined): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}
