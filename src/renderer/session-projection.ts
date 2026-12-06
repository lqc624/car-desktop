/**
 * 会话投影存储纯函数（批 D · 0.23.0 / 2026-12-04 会话交互复核 S-07）
 *
 * 渲染层对一条会话链的本地投影（事件缓存）从此只经本模块合并：
 *  - **按 seq 去重、按序排列**：现场推送与 open 响应任意交错不丢不重（S2 原设计「seq 对齐，
 *    重复丢弃」在此兑现——此前推送处理器直接 append）；
 *  - **hash 冲突即报错**：链 append-only 不可变，同 seq 不同 hash = 流被污染/错位，拒绝静默择一；
 *  - **打开对齐**：响应合并后若投影有空洞或缺尾，从缺口游标续拉到宿主 headSeq，禁静默拼成
 *    假完整链；轮次有界，超限 fail-visible；
 *  - **打开代次**：调用方注入 isStale——被更新一次打开取代的响应只并入该会话缓存（切回去时再
 *    对齐宿主 head），不再驱动后续轮次，更不落地视图。
 *
 * 宿主侧配套：session:open 回包携带 headSeq（宿主链头）。零 React / 零 Electron 依赖。
 */
import type { SessionEventDTO, SessionOpenResult } from '../shared/ipc-contract.ts'

export class ProjectionConflictError extends Error {
  constructor(readonly seq: number) {
    super(`CAR-E-DESKTOP-PROJECTION: 会话投影冲突（seq=${seq} 同 seq 不同 hash——链 append-only 不可变，拒绝静默择一）`)
    this.name = 'ProjectionConflictError'
  }
}

export class ProjectionGapError extends Error {
  constructor(readonly rounds: number, readonly cursor: number | undefined) {
    super(`CAR-E-DESKTOP-PROJECTION: 会话投影缺口补拉超限（${rounds} 轮后仍无法对齐宿主链头，游标 ${String(cursor)}）——禁静默拼成假完整链`)
    this.name = 'ProjectionGapError'
  }
}

const bySeq = (a: SessionEventDTO, b: SessionEventDTO) => a.seq - b.seq

/**
 * 合并一批事件到既有投影：按 seq 去重、保序。同 seq 同 hash（或任一侧 hash 缺席）= 幂等；
 * 同 seq 不同 hash = 冲突（抛 ProjectionConflictError）。无新增时返回原引用（React 状态可据此免重渲）。
 */
export function mergeProjected(existing: readonly SessionEventDTO[] | undefined, incoming: readonly SessionEventDTO[]): SessionEventDTO[] {
  // 冷批与热批走同一条 map 路径：incoming 内部的重复 seq / 同 seq 不同 hash 也不能绕过校验。
  const bySeqMap = new Map<number, SessionEventDTO>()
  for (const e of existing ?? []) bySeqMap.set(e.seq, e)
  let added = false
  for (const e of incoming) {
    const prev = bySeqMap.get(e.seq)
    if (prev) {
      if (prev.hash && e.hash && prev.hash !== e.hash) throw new ProjectionConflictError(e.seq)
      continue // 同一事件（现场推送与响应重合）——重复丢弃
    }
    bySeqMap.set(e.seq, e)
    added = true
  }
  if (!added) return (existing ?? []) as SessionEventDTO[]
  return [...bySeqMap.values()].sort(bySeq)
}

/** 投影内最小的缺失 seq（含首条不是 0 的前缀缺口）；连续 / 空 = null */
export function firstGapOf(events: readonly SessionEventDTO[]): number | null {
  if (events.length > 0 && events[0]!.seq > 0) return 0
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1]!.seq
    const cur = events[i]!.seq
    if (cur > prev + 1) return prev + 1
  }
  return null
}

/**
 * 下一轮续拉游标（afterSeq 语义 = 取 seq > afterSeq）：空洞 → 空洞前一位；缺尾 → 末位；
 * 已对齐 = null；首条不是 0 = undefined（必须整链重拉，不能用 afterSeq 跳过前缀）。
 */
export function nextOpenCursor(events: readonly SessionEventDTO[] | undefined, headSeq: number | null): number | null | undefined {
  if (!events || events.length === 0) return null // 空投影：无可对齐的锚点（由整链重拉分支处理）
  const gap = firstGapOf(events)
  if (gap !== null) return gap === 0 ? undefined : gap - 1
  const last = events[events.length - 1]!.seq
  if (headSeq !== null && headSeq > last) return last
  return null
}

export interface ProjectionStore {
  get(key: string): SessionEventDTO[] | undefined
  has(key: string): boolean
  /** 合并（seq 去重保序 + hash 冲突抛错）；返回该会话当前投影 */
  merge(key: string, incoming: readonly SessionEventDTO[]): SessionEventDTO[]
  /** 整链替换（宿主权威覆盖） */
  replace(key: string, events: readonly SessionEventDTO[]): SessionEventDTO[]
  delete(key: string): void
}

export function createProjectionStore(): ProjectionStore {
  const map = new Map<string, SessionEventDTO[]>()
  return {
    get: (key) => map.get(key),
    has: (key) => map.has(key),
    merge: (key, incoming) => {
      const merged = mergeProjected(map.get(key), incoming)
      map.set(key, merged)
      return merged
    },
    replace: (key, events) => {
      // 权威替换也必须是合法投影：排序、去重、同 seq hash 冲突 fail-visible。
      const next = mergeProjected(undefined, events)
      map.set(key, next)
      return next
    },
    delete: (key) => {
      map.delete(key)
    },
  }
}

export interface AlignDeps {
  /** 当前投影（每轮重读——合并会改变它） */
  current: () => readonly SessionEventDTO[] | undefined
  /** 合并一批事件（投影存储的 merge——seq 去重保序 + hash 冲突抛错） */
  merge: (incoming: readonly SessionEventDTO[]) => readonly SessionEventDTO[]
  /** 整链替换（投影存储的 replace）——仅「全量响应比本地投影短」的宿主权威覆盖分支使用；缺省退化为合并 */
  replace?: (events: readonly SessionEventDTO[]) => readonly SessionEventDTO[]
  /** 宿主打开：afterSeq = 仅取 seq > afterSeq；undefined = 全量 */
  open: (afterSeq: number | undefined) => Promise<SessionOpenResult>
  /** 打开代次失效判定——失效的响应只并入缓存，不再驱动后续轮次与视图 */
  isStale?: () => boolean
  /** 续拉轮次上限（缺省 8——超限抛 ProjectionGapError） */
  maxRounds?: number
}

export interface AlignResult {
  /** 末轮 open 响应（runtime / recovery / model 等视图字段取自此——最新的一次）；失效 = null */
  reply: SessionOpenResult | null
  /** 对齐后的投影 */
  events: readonly SessionEventDTO[]
  /** 被更新一次打开取代（事件已并入缓存，调用方不得落地视图） */
  stale: boolean
}

/**
 * 打开对齐：以当前投影末位为游标增量打开 → 合并 → 有空洞/缺尾则从缺口游标续拉，直到对齐
 * 宿主 headSeq。现场推送在任意时刻到达都只是往同一投影里合并（去重保序），故「推送在响应
 * 前 / 中 / 后到达」结果一致。
 *
 * 「宿主变短」只与**本轮请求前**的投影比较，不能与 await 后的现场缓存比较：后者可能已收到
 * 合法的新推送。确需权威替换时，先把各轮请求期间到达的事件记下，替换完整响应后再并回，
 * 并重新走缺口/链头检查，绝不因 replace 丢掉在途事件。
 */
export async function alignProjection(deps: AlignDeps): Promise<AlignResult> {
  const maxRounds = deps.maxRounds ?? 8
  const cached = deps.current()
  // 只有从 seq=0 开始的完整前缀才能增量打开；冷启动或推送留下的半截缓存一律全量。
  let cursor: number | undefined = cached && cached.length > 0 && cached[0]!.seq === 0 ? cached[cached.length - 1]!.seq : undefined
  let reply: SessionOpenResult | null = null
  let arrivedDuringRequests: SessionEventDTO[] = []
  let authoritativeRefetch = false
  for (let round = 0; ; round++) {
    const before = deps.current()
    const beforeSeqs = new Set((before ?? []).map((e) => e.seq))
    const r = await deps.open(cursor)
    const after = deps.current()
    const arrived = (after ?? []).filter((e) => !beforeSeqs.has(e.seq))
    if (arrived.length) arrivedDuringRequests = mergeProjected(arrivedDuringRequests, arrived)
    const hostShorter = r.eventCount < (before?.length ?? 0)
    if (hostShorter && cursor !== undefined) {
      // 增量响应只有尾段，不能替换前缀；先整链重拉。被取代的打开只做合并，不做权威替换。
      if (deps.isStale?.()) {
        deps.merge(r.events)
        return { reply: null, events: deps.current() ?? [], stale: true }
      }
      if (round >= maxRounds) throw new ProjectionGapError(maxRounds, undefined)
      authoritativeRefetch = true
      cursor = undefined
      continue
    }
    if ((hostShorter || authoritativeRefetch) && cursor === undefined && !deps.isStale?.()) {
      // 全量响应才允许权威覆盖；覆盖后把请求期间到达的现场事件并回（同 seq 不同 hash 仍会抛错）。
      if (deps.replace) deps.replace(r.events)
      else deps.merge(r.events)
      if (arrivedDuringRequests.length) deps.merge(arrivedDuringRequests)
      arrivedDuringRequests = []
      authoritativeRefetch = false
      reply = r
    } else {
      // 普通响应、无 replace 的降级面、以及 stale 响应：只合并，不用旧响应截断现场投影。
      deps.merge(r.events)
      if (deps.isStale?.()) return { reply: null, events: deps.current() ?? [], stale: true }
      reply = r
    }
    const next = nextOpenCursor(deps.current(), r.headSeq ?? (r.eventCount > 0 ? r.eventCount - 1 : null))
    if (next === null) break
    if (round >= maxRounds) throw new ProjectionGapError(maxRounds, next)
    cursor = next
  }
  return { reply, events: deps.current() ?? [], stale: false }
}
