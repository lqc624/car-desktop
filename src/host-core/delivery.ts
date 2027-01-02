/**
 * DL-3 / DL-4 / DL-5 · at-most-once 补发 + 失效语义 + SurfaceAdapter——《桌面端交付层与超时结果补发-详细设计-2026-12-28》§3
 *
 *  - 只补**终态文字**（DL-2 对账的 settled 文字）：不重放问题 / 审批 / 文件工具调用；
 *  - 判重键 = (surfaceId, chatKey, runId)：delivered 之后同键二次补发零副作用（不调适配器、不落叙事）；
 *  - 明确发送失败重试 ≤ DELIVERY_MAX_ATTEMPTS；结果不确定（unknown）= gave-up 留痕、停止自动重试——宁可漏发不可重发；
 *  - 补发动作本身落链（宿主叙事 payload.type='delivery'，EventKind 零新增——repo-wiki/context 先例）：挂**收口层**
 *    （DL §7②：补发是收口后果；由调用方提供 narrate 回调，本模块不持有 SessionLog）；
 *  - 失效（DL-4）：/stop（retractQueuedTurn）→ 该 runId 条目 expired；会话解绑 / surface 注销 → 条目失效；
 *  - TTL：缺省 7 天滚动清理（沿群记录 14 天的滚动语义，不抄其数值）。
 *
 * SendResult 的 'unknown' 是本批最重要的契约：接口层把「结果不确定」显式化，补发层据此停试。
 */
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import type { DeliveryEntry, DeliveryStore } from './deliveryStore.ts'
import { reconcileDelivery, type ReconcileResult } from './deliveryReconcile.ts'

export type SendResult = 'sent' | 'failed' | 'unknown'

export interface SurfaceAdapter {
  id: string
  /** 只投终态文字；meta 供面内归并（同会话 / 同 Run 的多次通知可由适配器自行聚合） */
  deliver(text: string, meta: { sessionId: string; workspaceId?: string; runId: string; outcome: string }): Promise<SendResult> | SendResult
}

export const DELIVERY_MAX_ATTEMPTS = 3
/** TTL 缺省 7 天 */
export const DELIVERY_TTL_MS = 7 * 24 * 60 * 60_000
export const DELIVERY_ID_PREFIX = 'DL'
/** 本批唯一在册投递面：桌面系统通知（经渲染层既有 notify:show 链，点击回到会话） */
export const DESKTOP_NOTIFY_SURFACE = 'desktop-notify'
/** 通知正文上限——沿既有 notify:show 通道的 main 侧截断值（全文在会话链里，通知只带结论尾部） */
export const DELIVERY_NOTIFY_BODY_MAX_CHARS = 200

export type DeliveryOutcome = 'delivered' | 'failed' | 'gave-up' | 'unknown' | 'not-on-chain' | 'expired'

/** 补发叙事（payload.type='delivery'）——不含终态文字全文（文字在会话链里；这里只记「补了什么、结果如何」） */
export interface DeliveryNarrative {
  type: 'delivery'
  deliveryId: string
  sessionId: string
  workspaceId?: string
  surfaceId: string
  runId: string
  attempts: number
  outcome: DeliveryOutcome
  textChars?: number
  note?: string
}

export interface DeliveryDeps {
  store: DeliveryStore
  /** 按 surfaceId 取适配器；null = 该面未注册（A 期 = 渠道未接入）→ 条目 expired（面已不在，不补发） */
  adapterFor: (surfaceId: string) => SurfaceAdapter | null
  /** 补发动作落链（收口层挂点；调用方决定挂哪条链 / 哪个 turnId） */
  narrate: (n: DeliveryNarrative) => void
  /** 时钟注入（spec 手法） */
  now?: () => number
}

let seq = 0
export function newDeliveryId(now: () => number): string {
  return DELIVERY_ID_PREFIX + now().toString(36) + '-' + (++seq).toString(36)
}

export interface DeliveryRegisterInput {
  surfaceId: string
  chatKey: string
  sessionId: string
  workspaceId?: string
  runId: string
  turnId?: string
}

export interface DeliveryService {
  /** 显式登记（幂等：同键已有条目 = 返回既有，不重复登记） */
  register(input: DeliveryRegisterInput): DeliveryEntry
  /** 逐条对账 + 补发（只处理 pending 条目；其余原样返回）。eventsOf = null（会话未打开）= 本轮跳过 */
  reconcile(entries: readonly DeliveryEntry[], eventsOf: (sessionId: string) => readonly SessionEventDTO[] | null): Promise<DeliveryEntry[]>
  /** 全量 pending 对账 */
  reconcileAll(eventsOf: (sessionId: string) => readonly SessionEventDTO[] | null): Promise<DeliveryEntry[]>
  /** 失效：谓词命中的 pending 条目置 expired（/stop 按 runId、解绑按 surfaceId/chatKey） */
  expireWhere(pred: (e: DeliveryEntry) => boolean, note: string): number
  /** TTL 滚动清理：删除终态且已过期的条目；返回删除数 */
  cleanup(ttlMs?: number): number
}

export function createDelivery(deps: DeliveryDeps): DeliveryService {
  const now = deps.now ?? (() => Date.now())
  const settleEntry = (e: DeliveryEntry, state: DeliveryEntry['state'], extra: Partial<DeliveryEntry> = {}): DeliveryEntry => {
    const next: DeliveryEntry = { ...e, state, settledAt: now(), ...extra }
    deps.store.upsert(next)
    return next
  }
  const narrate = (e: DeliveryEntry, outcome: DeliveryOutcome, extra: Partial<DeliveryNarrative> = {}): void => {
    deps.narrate({ type: 'delivery', deliveryId: e.deliveryId, sessionId: e.sessionId, ...(e.workspaceId ? { workspaceId: e.workspaceId } : {}), surfaceId: e.surfaceId, runId: e.runId, attempts: e.attempts, outcome, ...extra })
  }

  async function reconcileOne(e: DeliveryEntry, eventsOf: (sessionId: string) => readonly SessionEventDTO[] | null): Promise<DeliveryEntry> {
    if (e.state !== 'pending') return e
    const events = eventsOf(e.sessionId)
    if (!events) return e
    const r: ReconcileResult = reconcileDelivery(events, { sessionId: e.sessionId, runId: e.runId, ...(e.turnId ? { turnId: e.turnId } : {}) })
    if (r.state === 'not-on-chain') {
      narrate(e, 'not-on-chain', { note: r.note })
      return settleEntry(e, 'gave-up', { lastResult: 'unknown', note: `提交结果未知：${r.note ?? '链上无此提交'}——请核对后重发` })
    }
    if (r.state === 'running') return e
    // settled
    if (r.outcome === 'withdrawn' || r.text === null) {
      // 让位（human-first）= 用户的下一条指令接管，原 Run 的半程结论不外发
      narrate(e, 'expired', { note: 'Run 已让位（human-first），不补发' })
      return settleEntry(e, 'expired', { note: 'Run 已让位（human-first），不补发' })
    }
    const adapter = deps.adapterFor(e.surfaceId)
    if (!adapter) {
      narrate(e, 'expired', { note: '投递面未注册' })
      return settleEntry(e, 'expired', { note: '投递面未注册（surface 注销或渠道未接入）' })
    }
    let result: SendResult
    try {
      result = await adapter.deliver(r.text, { sessionId: e.sessionId, ...(e.workspaceId ? { workspaceId: e.workspaceId } : {}), runId: e.runId, outcome: r.outcome ?? 'finished' })
    } catch {
      result = 'failed'
    }
    // 叙事里的 attempts = 含本次在内的发送次数（与落表的 attempts 同值——审计读数一致）
    const attempts = e.attempts + 1
    const tried = { ...e, attempts }
    if (result === 'sent') {
      narrate(tried, 'delivered', { textChars: r.text.length })
      return settleEntry(e, 'delivered', { attempts, lastResult: 'sent' })
    }
    if (result === 'unknown') {
      narrate(tried, 'unknown', { textChars: r.text.length })
      return settleEntry(e, 'gave-up', { attempts, lastResult: 'unknown', note: '发送结果不确定——停止自动重试（宁可漏发不可重发）' })
    }
    if (attempts >= DELIVERY_MAX_ATTEMPTS) {
      narrate(tried, 'gave-up', { textChars: r.text.length })
      return settleEntry(e, 'gave-up', { attempts, lastResult: 'failed', note: `明确发送失败 ${attempts} 次——停止自动重试` })
    }
    narrate(tried, 'failed', { textChars: r.text.length })
    return settleEntry(e, 'pending', { attempts, lastResult: 'failed' })
  }

  return {
    register(input) {
      const existing = deps.store.findByKey(input.surfaceId, input.chatKey, input.runId)
      if (existing) return existing
      const entry: DeliveryEntry = {
        deliveryId: newDeliveryId(now),
        surfaceId: input.surfaceId,
        chatKey: input.chatKey,
        sessionId: input.sessionId,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        runId: input.runId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        createdAt: now(),
        state: 'pending',
        attempts: 0,
      }
      deps.store.upsert(entry)
      return { ...entry }
    },
    async reconcile(entries, eventsOf) {
      const out: DeliveryEntry[] = []
      for (const e of entries) out.push(await reconcileOne(e, eventsOf))
      return out
    },
    reconcileAll(eventsOf) {
      return this.reconcile(deps.store.list().filter((e) => e.state === 'pending'), eventsOf)
    },
    expireWhere(pred, note) {
      let n = 0
      for (const e of deps.store.list()) {
        if (e.state !== 'pending' || !pred(e)) continue
        narrate(e, 'expired', { note })
        settleEntry(e, 'expired', { note })
        n++
      }
      return n
    },
    cleanup(ttlMs = DELIVERY_TTL_MS) {
      const cutoff = now() - ttlMs
      let n = 0
      for (const e of deps.store.list()) {
        if (e.state === 'pending') continue
        if ((e.settledAt ?? e.createdAt) < cutoff) { deps.store.remove(e.deliveryId); n++ }
      }
      return n
    },
  }
}
