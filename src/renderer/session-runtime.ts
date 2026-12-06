/**
 * 会话运行时投影纯函数（批 B · 0.23.0 / 2026-12-04 会话交互复核 S-03 / S-04；批 C · S-06）
 *
 * 渲染层的等待卡与忙态不再只派生自零散推送和本地布尔量：宿主运行时快照为权威，按
 * (hostEpoch, rev) 字典序新者胜——旧代次 / 旧修订一律丢弃。
 *
 * 在途日志：session:open 的 RPC 响应与推送通道不保证到达序，而快照取于响应之前的某一刻。
 * 打开请求在途期间把观察到的快照与卡片增删按**到达序**记下（同一代次的推送之间保序），
 * 响应落地时以响应快照为基底逐条重放：晚于快照的变更被补上，早于快照的变更幂等无副作用。
 *
 * 事件投影的合并 / 空洞补拉（headSeq）/ 打开代次（openGeneration）自批 D（S-07）起由
 * session-projection 承载。本模块零运行时依赖（渲染层 bundler 解析不带扩展名，node 测试加载器
 * 却要求 .ts 扩展——被测的渲染层模块之间只允许 import type）。
 */
import type { AuthzPendingPush, QuestionPendingPush, SessionEventDTO, SessionRuntimeState } from '../shared/ipc-contract.ts'

export interface RuntimeVersion {
  hostEpoch: number
  rev: number
}

/** 新者胜：applied = null（尚无快照 / 宿主重启后已清）= 任何快照都算新 */
export function runtimeIsNewer(applied: RuntimeVersion | null, next: RuntimeVersion): boolean {
  if (!applied) return true
  return next.hostEpoch > applied.hostEpoch || (next.hostEpoch === applied.hostEpoch && next.rev > applied.rev)
}

export interface WaitCards {
  pendings: AuthzPendingPush[]
  askCards: QuestionPendingPush[]
}

export type RuntimeDelta =
  | { kind: 'authz-add'; card: AuthzPendingPush }
  | { kind: 'authz-remove'; requestId: string }
  | { kind: 'question-add'; card: QuestionPendingPush }
  | { kind: 'question-remove'; requestId: string }

export type RuntimeFlightEntry = { kind: 'snapshot'; runtime: SessionRuntimeState } | RuntimeDelta

/** 入队幂等（requestId 去重——多子 Agent / 父请求并发在途各自成卡） */
export function addPendingCard<T extends { requestId: string }>(list: readonly T[], card: T): T[] {
  return list.some((x) => x.requestId === card.requestId) ? [...list] : [...list, card]
}

export function removePendingCard<T extends { requestId: string }>(list: readonly T[], requestId: string): T[] {
  return list.some((x) => x.requestId === requestId) ? list.filter((x) => x.requestId !== requestId) : [...list]
}

export function cardsFromRuntime(r: SessionRuntimeState): WaitCards {
  return { pendings: [...r.pendingAuthz], askCards: [...r.pendingQuestions] }
}

/** 忙态 = 有活动回合（faulted / idle 均不忙——故障态不冒充运行中） */
export function isTurnActive(r: SessionRuntimeState): boolean {
  return r.activeTurnId !== null
}

export interface RuntimeAppliedView {
  version: RuntimeVersion | null
  cards: WaitCards
  busy: boolean
  /** 胜出的快照本体（批 C / S-06：activeTurnId / activeSince / queue 的直读数据源；无快照 = null） */
  runtime: SessionRuntimeState | null
}

/**
 * 打开响应落地：以响应快照为基底（无快照 = 只读回放，零卡空闲），按到达序重放在途日志。
 * 日志里的快照仅在比当前基底新时取代基底（绝对态）；卡片增删幂等叠加。
 */
export function settleOpenRuntime(response: SessionRuntimeState | undefined, log: readonly RuntimeFlightEntry[]): RuntimeAppliedView {
  let runtime: SessionRuntimeState | null = response ?? null
  let version: RuntimeVersion | null = response ? { hostEpoch: response.hostEpoch, rev: response.rev } : null
  let cards: WaitCards = response ? cardsFromRuntime(response) : { pendings: [], askCards: [] }
  let busy = response ? isTurnActive(response) : false
  for (const entry of log) {
    if (entry.kind === 'snapshot') {
      if (!runtimeIsNewer(version, entry.runtime)) continue
      runtime = entry.runtime
      version = { hostEpoch: entry.runtime.hostEpoch, rev: entry.runtime.rev }
      cards = cardsFromRuntime(entry.runtime)
      busy = isTurnActive(entry.runtime)
      continue
    }
    if (entry.kind === 'authz-add') cards = { ...cards, pendings: addPendingCard(cards.pendings, entry.card) }
    else if (entry.kind === 'authz-remove') cards = { ...cards, pendings: removePendingCard(cards.pendings, entry.requestId) }
    else if (entry.kind === 'question-add') cards = { ...cards, askCards: addPendingCard(cards.askCards, entry.card) }
    else cards = { ...cards, askCards: removePendingCard(cards.askCards, entry.requestId) }
  }
  return { version, cards, busy, runtime }
}

export interface ActiveTurnView {
  /** 运行中回合（null = 空闲 / 故障态 / 快照缺席） */
  turnId: string | null
  /** 运行中回合的起点时刻（宿主登记——不再取「最后一条 user 事件」的时间：排队消息一到就换道） */
  since: number | null
  /** 排队中的回合（FIFO 序——宿主 pendingSteerTurns 口径；空闲时可能有停止后留链的引导，如实直读） */
  queue: SessionRuntimeState['queue']
}

/**
 * 批 C（0.23.0 / S-06）：运行中回合的唯一口径 = 运行时快照直读。渲染层不再从本地布尔量与
 * user / turnEnd 事件推断「哪个回合在跑 / 跑了多久 / 排了几条」——T1 的 turnEnd 只结束 T1，
 * 不拥有全局忙态的写权；快照缺席（只读回放 / 宿主重启后）= 无运行回合。
 */
export function activeTurnOf(runtime: SessionRuntimeState | null): ActiveTurnView {
  if (!runtime) return { turnId: null, since: null, queue: [] }
  if (runtime.activeTurnId === null) return { turnId: null, since: null, queue: runtime.queue }
  return { turnId: runtime.activeTurnId, since: runtime.activeSince, queue: runtime.queue }
}

/**
 * 发送在途窗口（点击 → 回包）的运行回合乐观值：此时尚无快照确认，而刚发出消息的 user 事件
 * 推送可先于快照到达——取「最新的未闭合 T<n> user」，避免运行中的消息闪一帧待执行徽标。
 * 快照一到（回包或推送）即由 activeTurnId 接管；调用方仅在 sendInFlight 且无活动回合时取用
 * （会话本就忙时 activeTurnId 已知，排队的引导照常挂徽标）——渲染层此外不从事件推断运行回合。
 */
export function optimisticRunningTurn(events: readonly SessionEventDTO[]): string | undefined {
  const closed = new Set(events.filter((e) => e.kind === 'turnEnd').map((e) => e.turnId))
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind === 'user' && /^T\d+$/.test(e.turnId) && !closed.has(e.turnId)) return e.turnId
  }
  return undefined
}
