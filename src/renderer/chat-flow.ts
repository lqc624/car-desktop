/**
 * 0.25.0 批 B（ZS-6 / ZS-8 / ZS-17②）：消息流行组织——纯函数面（node 可测）。
 *
 *  - 结果折叠（foldToolResult）：> 600 字符或 > 12 行默认只给头段（全文仍在链上，展开 / 复制由视图给）；
 *  - 连续工具段分组（groupToolRuns）：同回合相邻工具卡 ≥ 2 张成一组，摘要 = 按类别计数；策略自动放行的授权
 *    叙事行并入所在段（真实会话逐卡一条——不并入则分组零触发）；运行中的组恒展开；失败 / 被拒 / 结果不明的卡
 *    计入 attention——**折叠时永不吞**（fail-visible 红线）；
 *  - 超大消息预览（bigMessagePreview）：> 6000 字符或 > 200 行只给前缀 + 「显示全文」；
 *  - 稳定键与 memo 判据（rowKey / sameRows / splitTurnBlocks）：key = 种类前缀 + 链 seq；
 *    buildChatItems 每次重建都是新对象——回合段 memo 必须按**值**比较，否则 memo 形同虚设；
 *  - 窗口化（windowStartIndex）：只渲染最近 K 回合，起点锚定回合首 user 行（不按下标）；
 *  - 跟随状态机（followOnScroll / followOnSend / lastSeenSeqOf / newContentIndex / unreadCount）：贴底才跟随；
 *    离开贴底即脱钉，锚 = 此刻链头——其后新增 = 未读（分隔线与阅读位同源）；用户自己发送 = 回到最新。
 *
 * 渲染提示面纪律（1.19.0 延续）：不落链、不持久；屏面文字的事实本体仍是落链事件。
 */
import type { ChatItem, FailActions, LineItem, MsgItem, ThinkItem, ToolCard, ToolItem } from './chat-items.ts'
import type { CheckpointFact, ClosingSummaryFact, RunUsage } from './run-progress.ts'
// 相对导入带 .ts 后缀：本模块被 node（--experimental-transform-types）直接装载做行为测试——运行时导入无后缀解析不了
import { toolCategory, toolNeedsAttention, type ToolCategory } from './tool-rows.ts'
import { changeSourceOfCard, fileChangesOf } from './file-changes.ts'

// ────────────── 结果折叠 ──────────────

export const FOLD_RESULT_CHARS = 600
export const FOLD_RESULT_LINES = 12

export interface FoldedResult {
  folded: boolean
  /** 头段（未折叠 = 全文） */
  head: string
  chars: number
  lines: number
}

export function foldToolResult(text: string): FoldedResult {
  const chars = text.length
  const lines = text.split('\n').length
  if (chars <= FOLD_RESULT_CHARS && lines <= FOLD_RESULT_LINES) return { folded: false, head: text, chars, lines }
  const byChars = text.slice(0, FOLD_RESULT_CHARS)
  const byLines = text.split('\n').slice(0, FOLD_RESULT_LINES).join('\n')
  const head = byChars.length <= byLines.length ? byChars : byLines
  return { folded: true, head, chars, lines }
}

// ────────────── 超大消息预览 ──────────────

export const BIG_MESSAGE_CHARS = 6000
export const BIG_MESSAGE_LINES = 200
/** 预览上限（到段落 / 软边界截断） */
const BIG_MESSAGE_HEAD = 1500

const countLines = (text: string): number => {
  let n = 1
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++
  return n
}

export interface MessagePreview {
  previewed: boolean
  head: string
  chars: number
}

export function bigMessagePreview(text: string): MessagePreview {
  const chars = text.length
  if (chars <= BIG_MESSAGE_CHARS && countLines(text) <= BIG_MESSAGE_LINES) return { previewed: false, head: text, chars }
  // 段落边界优先；无段可断退软边界（句号 / 英文句点 / 换行 / 空格），都没有 = 硬截
  let cut = text.lastIndexOf('\n\n', BIG_MESSAGE_HEAD)
  if (cut < BIG_MESSAGE_HEAD * 0.4) {
    const soft = Math.max(text.lastIndexOf('\n', BIG_MESSAGE_HEAD), text.lastIndexOf('。', BIG_MESSAGE_HEAD), text.lastIndexOf('. ', BIG_MESSAGE_HEAD), text.lastIndexOf(' ', BIG_MESSAGE_HEAD))
    cut = soft > 0 ? soft + 1 : BIG_MESSAGE_HEAD
  }
  return { previewed: true, head: text.slice(0, cut) + '\n\n…', chars }
}

// ────────────── 分组 ──────────────

export interface ItemRow {
  kind: 'item'
  seq: number
  item: ChatItem
}

/** CR-2（R8）：工具组所属的 Run 与轮号——多轮 Run 的各轮工具段带同一 Run 标识（组头标「第 N 轮」） */
export interface RunSeg {
  runId: string
  round: number
}

export interface GroupRow {
  kind: 'group'
  /** 段首卡的链 seq（稳定键） */
  seq: number
  turnId: string
  /** 段内行（工具卡 + 其间的策略自动放行叙事行）——展开时按链序呈现；收起时只留需关注的卡 */
  items: ChatItem[]
  /** 段内工具卡数（摘要「N 张」/ 分页口径——叙事行不计） */
  cardCount: number
  counts: Partial<Record<ToolCategory, number>>
  /** 任一卡执行中（含等待授权）——恒展开 */
  running: boolean
  /** 需关注卡数（失败 / 被拒 / 未派发 / 结果不明 / 结果未落链）——折叠时照常全量呈现 */
  attention: number
  /** 段内有用户亲手批准过的卡（card.userApproved）——所属回合收口前保持展开 */
  userApproved: boolean
  /** 所属回合 = 运行回合（运行时快照 activeTurnId；与 card.running 同源） */
  turnActive: boolean
  /** 所属 Run 与轮号（多轮 Run 的工具段才有；普通回合的工具环无此键） */
  run?: RunSeg
}

export type FlowRow = ItemRow | GroupRow

const itemRow = (item: ChatItem): ItemRow => ({ kind: 'item', seq: item.seq, item })

/** 段首项恒为工具卡（自动放行叙事行只在段内已有卡时才并入） */
const firstCard = (run: readonly ChatItem[]): ToolItem => run[0] as ToolItem

const groupRow = (run: readonly ChatItem[], activeTurnId: string | undefined, seg: RunSeg | undefined): GroupRow => {
  const counts: Partial<Record<ToolCategory, number>> = {}
  let running = false
  let attention = 0
  let cardCount = 0
  let userApproved = false
  for (const it of run) {
    if (it.kind !== 'tool') continue
    cardCount++
    const c = toolCategory(it.card.tool)
    counts[c] = (counts[c] ?? 0) + 1
    if (it.card.running) running = true
    if (it.card.userApproved === true) userApproved = true
    if (toolNeedsAttention(it.card)) attention++
  }
  const first = firstCard(run)
  // 0.30.0 批 E（E1）：「修改 N 个文件」与变更摘要共用同一派生——按**去重的成功变更文件数**计
  // （同文件连写两次 = 1 个文件；写失败 / 被拒不算修改成功）；本段无成功变更时退回卡数——
  // 失败的写仍以「N 个文件」留在组头可见（折叠不吞失败）
  const writeCount = (() => {
    const cards = run.filter((it): it is ToolItem => it.kind === 'tool')
    if (!cards.some((it) => it.card.tool === 'fs_write' || it.card.tool === 'fs_delete')) return counts['write'] ?? 0
    const stats = fileChangesOf(cards.flatMap((it) => changeSourceOfCard(it.card)))
    return stats.length > 0 ? new Set(stats.map((c) => c.key)).size : counts['write'] ?? 0
  })()
  if ((counts['write'] ?? 0) > 0) counts['write'] = writeCount
  return { kind: 'group', seq: first.seq, turnId: first.card.turnId, items: [...run], cardCount, counts, running, attention, userApproved, turnActive: activeTurnId !== undefined && first.card.turnId === activeTurnId, ...(seg ? { run: seg } : {}) }
}

/**
 * 连续工具段成组：同回合相邻工具卡 ≥ minGroup 张 → 一组行；其它行原样。
 * 策略自动放行的授权叙事行（line.autoAuthz）并入所在段——真实会话在默认安全策略下**逐卡**落一条
 * 「授权决策 APPROVED（policy）」，不并入则分组在真实使用中零触发（终验同链抓出）；
 * 人工 / 超时 / 拒绝的决策行与其它任何行都照旧打断相邻性。
 * 关闭（enabled=false）= 逐项原样（零分组）。activeTurnId = 运行回合（组的 turnActive 判据；不传 = 无回合在跑）。
 * runOf（CR-2 / R8）：回合 → 所属 Run 与轮号——多轮 Run 的各轮工具段在组头标出轮次、带同一 Run 标识；
 * 段边界仍在回合边界（每轮各自的展开 / 分页态不变——跨轮合并会把运行中的尾巴压进前几轮的分页后面）。
 */
export function groupToolRuns(items: readonly ChatItem[], opts: { enabled?: boolean; minGroup?: number; activeTurnId?: string; runOf?: (turnId: string) => RunSeg | undefined } = {}): FlowRow[] {
  if (opts.enabled === false) return items.map(itemRow)
  const minGroup = Math.max(2, opts.minGroup ?? 2)
  const rows: FlowRow[] = []
  let run: ChatItem[] = []
  let runCards = 0
  const flushRun = (): void => {
    if (runCards >= minGroup) {
      const first = firstCard(run)
      rows.push(groupRow(run, opts.activeTurnId, opts.runOf?.(first.card.turnId)))
    } else for (const it of run) rows.push(itemRow(it))
    run = []
    runCards = 0
  }
  for (const item of items) {
    if (item.kind === 'tool') {
      if (runCards > 0 && firstCard(run).card.turnId !== item.card.turnId) flushRun() // 回合边界即段边界
      run.push(item)
      runCards++
    } else if (item.kind === 'line' && item.autoAuthz === true && runCards > 0) {
      run.push(item)
    } else {
      flushRun()
      rows.push(itemRow(item))
    }
  }
  flushRun()
  return rows
}

const CATEGORY_TEXT: Array<[ToolCategory, (n: number) => string]> = [
  ['read', (n) => `查阅 ${n} 项`],
  ['command', (n) => `执行 ${n} 条命令`],
  ['write', (n) => `修改 ${n} 个文件`],
  ['browser', (n) => `浏览器操作 ${n} 次`],
  ['code', (n) => `代码执行 ${n} 次`],
  ['agent', (n) => `子代理 ${n} 次`],
  ['ask', (n) => `提问 ${n} 次`],
  ['todo', (n) => `更新待办 ${n} 次`],
  ['other', (n) => `其它 ${n} 项`],
]

export function groupSummaryText(counts: Partial<Record<ToolCategory, number>>): string {
  return CATEGORY_TEXT.filter(([c]) => (counts[c] ?? 0) > 0)
    .map(([c, f]) => f(counts[c]!))
    .join(' · ')
}

/**
 * 工具组的自动展开态（用户没点过组头时的缺省）：运行中展开；含用户亲手批准过的卡 → 所属回合收口前
 * 保持展开（2026-12-13 裁决——刚批准的命令和退出码直接可见）；其余 = 完成即收起。
 */
export function groupAutoOpen(row: Pick<GroupRow, 'running' | 'userApproved' | 'turnActive'>): boolean {
  // 自主 Agent 主面：当前回合的执行过程默认展开，完成的历史回合仍自动收起。
  // 用户点过组头时以用户选择为准（组件内 userOpen 覆盖此缺省）。
  return row.running || row.turnActive
}

/**
 * 授权审计事件的 turnId（`authz:<authorizationId>`）→ 工具调用 id。宿主 / 内核的 authorizationId 形态 =
 * `<会话 id>:<作用域>:<工具或规则>:<调用 id>`（人工门 T<n> / 会话级授权 policy / 规则直判 rule / 只读工具
 * ro-tool……）；调用 id 取第三段之后的整体（自身含冒号不截断）。形态不符（无前缀 / 段数不足 / 调用 id
 * 为空）→ null（不猜——宁可不保持展开）。
 */
export function callIdOfAuthzId(turnId: string): string | null {
  if (!turnId.startsWith('authz:')) return null
  const callId = turnId.slice('authz:'.length).split(':').slice(3).join(':')
  return callId === '' ? null : callId
}

// ────────────── 稳定键 + memo 判据 ──────────────

const KEY_PREFIX: Record<ChatItem['kind'], string> = { msg: 'm', tool: 't', line: 'l', think: 'k' }

/** 行键 = 种类前缀 + 链 seq（user / agent 分前缀；组 = g + 段首 seq） */
export function rowKey(row: Pick<ItemRow, 'kind' | 'seq' | 'item'> | Pick<GroupRow, 'kind' | 'seq'>): string {
  if (row.kind === 'group') return `g${row.seq}`
  const it = row.item
  const prefix = it.kind === 'msg' ? (it.role === 'user' ? 'u' : 'a') : KEY_PREFIX[it.kind]
  return `${prefix}${it.seq}`
}

// args 按值比较的缓存（键 = 对象身份——链上事件的 payload 对象跨重建恒同一引用，命中即免序列化）
const ARGS_KEY = new WeakMap<object, string>()
const argsKey = (args: Record<string, unknown> | null): string => {
  if (args === null) return 'null'
  let k = ARGS_KEY.get(args)
  if (k === undefined) {
    try {
      k = JSON.stringify(args) ?? 'null'
    } catch {
      k = String(Object.keys(args).length)
    }
    ARGS_KEY.set(args, k)
  }
  return k
}

export function sameCard(a: ToolCard, b: ToolCard): boolean {
  if (a === b) return true
  if (a.callId !== b.callId || a.tool !== b.tool || a.argsPreview !== b.argsPreview || a.argsPath !== b.argsPath) return false
  if (a.authz !== b.authz || a.result !== b.result || a.error !== b.error) return false
  if (a.seq !== b.seq || a.turnId !== b.turnId || a.callTs !== b.callTs || a.running !== b.running) return false
  if (a.recovered !== b.recovered || a.bgTaskId !== b.bgTaskId || a.userApproved !== b.userApproved) return false
  if (a.args !== b.args && argsKey(a.args) !== argsKey(b.args)) return false
  const x = a.ask
  const y = b.ask
  if ((x === undefined) !== (y === undefined) || (x && y && (x.answered !== y.answered || x.count !== y.count))) return false
  const p = a.bgExit
  const q = b.bgExit
  if ((p === undefined) !== (q === undefined) || (p && q && (p.seq !== q.seq || p.exitCode !== q.exitCode || p.durationMs !== q.durationMs || p.stopped !== q.stopped))) return false
  const u = a.change
  const v = b.change
  if ((u === undefined) !== (v === undefined) || (u && v && (u.seq !== v.seq || u.kind !== v.kind))) return false
  return true
}

const sameFail = (a: FailActions | undefined, b: FailActions | undefined): boolean =>
  a === b || (!!a && !!b && a.causeText === b.causeText && a.retry.turnId === b.retry.turnId && a.retry.seq === b.retry.seq && a.retry.text === b.retry.text)

const sameCompactFact = (a: LineItem['compact'], b: LineItem['compact']): boolean =>
  a === b || (!!a && !!b && a.turns === b.turns && a.events === b.events && a.upTo === b.upTo && a.summary === b.summary)

// CR-2：续轮事实 / 段头 / 检查点事实按值比较（buildChatItems 每次重建都是新对象——回合段 memo 的前提）
const sameCont = (a: MsgItem['cont'], b: MsgItem['cont']): boolean =>
  a === b || (!!a && !!b && a.runId === b.runId && a.round === b.round && a.reason === b.reason && a.prompt === b.prompt && a.source === b.source)

const sameRunHead = (a: MsgItem['runHead'], b: MsgItem['runHead']): boolean =>
  a === b || (!!a && !!b && a.runId === b.runId && a.seq === b.seq && a.startTs === b.startTs && a.state === b.state && sameCheckpoint(a.last, b.last) && a.rounds.length === b.rounds.length && a.rounds.every((t, i) => t === b.rounds[i]))

const sameCounters = (a: Record<string, number>, b: Record<string, number>): boolean => {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k])
}
const sameUsage = (a: RunUsage | null, b: RunUsage | null): boolean =>
  a === b || (!!a && !!b && a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheCreation === b.cacheCreation && a.requests === b.requests)
// CR-3：收口汇总按值比较（展开面读的是它——数字变了行必须重渲）
const sameSummary = (a: ClosingSummaryFact | null, b: ClosingSummaryFact | null): boolean =>
  a === b || (!!a && !!b && sameCounters(a.byTool, b.byTool) && a.failed.total === b.failed.total && sameCounters(a.failed.byTool, b.failed.byTool) && a.denied === b.denied && a.files === b.files && a.retries === b.retries && a.verified === b.verified)

const sameCheckpoint = (a: CheckpointFact | null | undefined, b: CheckpointFact | null | undefined): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  return a.seq === b.seq && a.outcome === b.outcome && a.runId === b.runId && a.round === b.round && a.stepsTotal === b.stepsTotal && a.toolCalls === b.toolCalls && a.writes === b.writes
    && a.reason === b.reason && a.code === b.code && a.message === b.message && a.elapsedMs === b.elapsedMs && a.todo?.done === b.todo?.done && a.todo?.total === b.todo?.total
    && a.budget.rounds.used === b.budget.rounds.used && a.budget.steps.used === b.budget.steps.used && a.budget.wallClock.used === b.budget.wallClock.used && a.budget.requests.used === b.budget.requests.used
    && sameUsage(a.usage, b.usage) && sameSummary(a.summary, b.summary)
}

export function sameItem(a: ChatItem, b: ChatItem): boolean {
  if (a === b) return true
  if (a.kind !== b.kind || a.seq !== b.seq) return false
  switch (a.kind) {
    case 'msg': {
      const c = b as MsgItem
      return a.role === c.role && a.text === c.text && a.pending === c.pending && a.turnId === c.turnId && a.retracted === c.retracted && sameCont(a.cont, c.cont) && sameRunHead(a.runHead, c.runHead)
    }
    case 'tool':
      return sameCard(a.card, (b as ToolItem).card)
    case 'line': {
      const c = b as LineItem
      return a.tone === c.tone && a.text === c.text && a.autoAuthz === c.autoAuthz && a.subagentLink === c.subagentLink && a.auditJump === c.auditJump && a.turnFailed === c.turnFailed && sameFail(a.failActions, c.failActions) && sameCompactFact(a.compact, c.compact) && sameCheckpoint(a.checkpoint, c.checkpoint) && sameCheckpoint(a.stop, c.stop) && a.stop?.atTail === c.stop?.atTail && sameCheckpoint(a.wrapup, c.wrapup)
    }
    default: {
      const c = b as ThinkItem
      return a.turnId === c.turnId && a.text === c.text && a.chars === c.chars && a.blocks === c.blocks && a.durationMs === c.durationMs
    }
  }
}

export function sameRows(a: readonly FlowRow[], b: readonly FlowRow[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x === y) continue
    if (x.kind !== y.kind || x.seq !== y.seq) return false
    if (x.kind === 'item') {
      if (y.kind !== 'item' || !sameItem(x.item, y.item)) return false
    } else {
      if (y.kind !== 'group') return false
      if (x.turnId !== y.turnId || x.running !== y.running || x.attention !== y.attention || x.cardCount !== y.cardCount || x.items.length !== y.items.length) return false
      if (x.userApproved !== y.userApproved || x.turnActive !== y.turnActive) return false
      if (x.run?.runId !== y.run?.runId || x.run?.round !== y.run?.round) return false
      if (!sameCounts(x.counts, y.counts)) return false
      for (let j = 0; j < x.items.length; j++) if (!sameItem(x.items[j]!, y.items[j]!)) return false
    }
  }
  return true
}

const sameCounts = (a: Partial<Record<ToolCategory, number>>, b: Partial<Record<ToolCategory, number>>): boolean => {
  for (const c of CATEGORY_TEXT.map(([k]) => k)) if ((a[c] ?? 0) !== (b[c] ?? 0)) return false
  return true
}

export interface TurnBlockSlice {
  key: string
  rows: FlowRow[]
}

/** 按回合切分段：每条 user 消息起一段（段内 = 请求 → 过程 → 收口）；首段前的叙事行自成一段 */
export function splitTurnBlocks(rows: readonly FlowRow[]): TurnBlockSlice[] {
  const blocks: TurnBlockSlice[] = []
  let cur: FlowRow[] | null = null
  for (const row of rows) {
    const startsTurn = row.kind === 'item' && row.item.kind === 'msg' && row.item.role === 'user'
    if (cur === null || startsTurn) {
      cur = []
      blocks.push({ key: rowKey(row), rows: cur })
    }
    cur.push(row)
  }
  return blocks
}

// ────────────── 窗口化 ──────────────

export const CHAT_WINDOW_TURNS = 20

/** 回合起点下标（user 消息且 turnId 换新——steer 插队的 user 事件带独立 turnId，各成一段） */
function turnStarts(items: readonly ChatItem[]): number[] {
  const starts: number[] = []
  let lastTurn: string | null = null
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (it.kind === 'msg' && it.role === 'user' && (it.turnId ?? null) !== lastTurn) {
      starts.push(i)
      lastTurn = it.turnId ?? null
    }
  }
  return starts
}

export function countTurns(items: readonly ChatItem[]): number {
  return turnStarts(items).length
}

/** 窗口起点下标：留最近 keepTurns 个回合（起点 = 回合首 user 行）；回合数不足 = 全量 */
export function windowStartIndex(items: readonly ChatItem[], keepTurns: number): number {
  const starts = turnStarts(items)
  if (starts.length <= keepTurns) return 0
  return starts[starts.length - keepTurns]!
}

/**
 * 定位到链上 seq 所需的最小保留回合数——会话内查找 / 问题地图跳转到窗口外目标前先扩窗口
 * （方案 §4 ZS-10：「定位前先扩窗口到目标 seq」）。seq 不在链上 → null（不盲扩）。
 * 目标在首个回合起点之前（悬挂行）→ 全量（从链头渲染）。
 */
export function keepTurnsForSeq(items: readonly ChatItem[], seq: number): number | null {
  const idx = items.findIndex((it) => it.seq === seq)
  if (idx < 0) return null
  const starts = turnStarts(items)
  let k = -1
  for (let i = 0; i < starts.length; i++) {
    if (starts[i]! <= idx) k = i
    else break
  }
  if (k < 0) return starts.length
  return Math.min(starts.length, starts.length - k)
}

// ────────────── 跟随状态机 ──────────────

/** 距底 ≤ 此值即视为贴底（行高 / 亚像素余量） */
export const FOLLOW_BOTTOM_PX = 24

export interface FollowState {
  /** 贴底跟随（新内容到即滚到链头） */
  pinned: boolean
  /** 脱钉时刻的链头 seq——其后的行 = 未读（分隔线 / 未读计数 / 阅读位同源） */
  anchorSeq: number | null
}

export const followInitialState = (): FollowState => ({ pinned: true, anchorSeq: null })

/**
 * scroll 事件归约：atBottom = 距底在阈值内。
 * 离开贴底即脱钉（锚 = 此刻链头；脱钉期间链再增长锚不漂移——已读过的仍是已读）；回到底部 = 重新贴底。
 * 状态未变时返回原引用（React 态免重渲）。
 */
export function followOnScroll(s: FollowState, atBottom: boolean, headSeq: number | null): FollowState {
  if (atBottom) return s.pinned ? s : { pinned: true, anchorSeq: null }
  return s.pinned ? { pinned: false, anchorSeq: headSeq } : s
}

/**
 * 发送前的跟随归约：用户自己发送（输入框 / 入队并继续 / 【继续】/ 重发）= 明确要看链头——脱钉态即回到最新。
 * 上翻保护只针对「自己来的新内容」；审批 / 作答不走这里（用户没离开正在读的东西）。
 * 状态未变时返回原引用。
 */
export function followOnSend(s: FollowState): FollowState {
  return s.pinned ? s : followInitialState()
}

/** 留屏阅读位：贴底 = 读到链头；否则停在脱钉锚点 */
export function lastSeenSeqOf(s: FollowState, headSeq: number | null): number | null {
  if (headSeq === null) return null
  return s.pinned || s.anchorSeq === null ? headSeq : s.anchorSeq
}

/** 新内容分隔线插在下标何处：首个 seq > 阅读位的行之前（−1 = 不插） */
export function newContentIndex(rows: ReadonlyArray<{ seq: number }>, lastSeenSeq: number | null): number {
  if (lastSeenSeq === null) return -1
  return rows.findIndex((r) => r.seq > lastSeenSeq)
}

export function unreadCount(rows: ReadonlyArray<{ seq: number }>, s: FollowState): number {
  if (s.pinned || s.anchorSeq === null) return 0
  let n = 0
  for (const r of rows) if (r.seq > s.anchorSeq) n++
  return n
}
