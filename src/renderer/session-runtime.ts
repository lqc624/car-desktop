/**
 * 会话运行时投影纯函数（批 B · 0.23.0 / 2026-12-04 会话交互复核 S-03 / S-04）
 *
 * 渲染层的等待卡与忙态不再只派生自零散推送和本地布尔量：宿主运行时快照为权威，按
 * (hostEpoch, rev) 字典序新者胜——旧代次 / 旧修订一律丢弃。
 *
 * 在途日志：session:open 的 RPC 响应与推送通道不保证到达序，而快照取于响应之前的某一刻。
 * 打开请求在途期间把观察到的快照与卡片增删按**到达序**记下（同一代次的推送之间保序），
 * 响应落地时以响应快照为基底逐条重放：晚于快照的变更被补上，早于快照的变更幂等无副作用。
 *
 * mergeOpenEvents = S-07 的最小半件（用「应用响应时的最新缓存」合并 + seq 去重）；空洞补拉
 * （headSeq）与打开代次（openGeneration）属批 D，不在此处。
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
}

/**
 * 打开响应落地：以响应快照为基底（无快照 = 只读回放，零卡空闲），按到达序重放在途日志。
 * 日志里的快照仅在比当前基底新时取代基底（绝对态）；卡片增删幂等叠加。
 */
export function settleOpenRuntime(response: SessionRuntimeState | undefined, log: readonly RuntimeFlightEntry[]): RuntimeAppliedView {
  let version: RuntimeVersion | null = response ? { hostEpoch: response.hostEpoch, rev: response.rev } : null
  let cards: WaitCards = response ? cardsFromRuntime(response) : { pendings: [], askCards: [] }
  let busy = response ? isTurnActive(response) : false
  for (const entry of log) {
    if (entry.kind === 'snapshot') {
      if (!runtimeIsNewer(version, entry.runtime)) continue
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
  return { version, cards, busy }
}

/**
 * 打开响应与**应用响应时的最新缓存**合并（禁用 await 前的旧引用——在途期间的现场推送已在
 * 缓存里）：按 seq 去重保序。响应 eventCount < 缓存长度 = 服务端权威覆盖（append-only 下
 * 不应发生，防御性保留旧分支语义）。
 */
export function mergeOpenEvents(
  latestCache: readonly SessionEventDTO[] | undefined,
  incoming: readonly SessionEventDTO[],
  eventCount: number,
): SessionEventDTO[] {
  if (!latestCache || eventCount < latestCache.length) return [...incoming]
  const seen = new Set<number>()
  const out: SessionEventDTO[] = []
  for (const e of [...latestCache, ...incoming]) {
    if (seen.has(e.seq)) continue
    seen.add(e.seq)
    out.push(e)
  }
  return out.sort((a, b) => a.seq - b.seq)
}
