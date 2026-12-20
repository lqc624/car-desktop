/**
 * 0.29.0 批 D（ZS-12）：系统通知裁决——纯函数面（渲染层持有会话上下文与窗口焦点态；main 只负责创建
 * Electron Notification 与点击回传）。
 *
 * 口径：
 *  - 仅「窗口失焦」或「非当前会话」才发（用户正看着的那张卡不打扰）；
 *  - 回合完成不发系统通知——只打未读徽标（降噪：后台跑完是常态，等待 / 失败才需要人）；
 *  - 去重：同一张卡（requestId / turnId）在 TTL 内只发一次；限频：同一会话同类通知 ≥ 30s、
 *    全局任意两条 ≥ 1.5s；
 *  - 整体开关缺省开（端侧偏好，不落链）。
 */
import type { KV } from './kv.ts'

export type NotifyKind = 'authz' | 'question' | 'fail'

export const NOTIFY_ENABLED_KEY = 'car-desktop.notify'

export const NOTIFY_CARD_TTL_MS = 10 * 60_000
export const NOTIFY_SAME_KIND_GAP_MS = 30_000
export const NOTIFY_GLOBAL_GAP_MS = 1_500

export interface NotifyMemory {
  /** 已发过的卡键（cardKey → 发出时刻） */
  cards: Map<string, number>
  /** 同会话同类上次发出时刻（`${sessionKey}::${kind}` → ts） */
  lastByKind: Map<string, number>
  /** 全局上一条发出时刻（-∞ = 从未发） */
  lastAnyAt: number
}

export function createNotifyMemory(): NotifyMemory {
  return { cards: new Map(), lastByKind: new Map(), lastAnyAt: Number.NEGATIVE_INFINITY }
}

/** 开关缺省开：无记录 = 开；仅显式 '0' 为关；存储不可用 = 开 */
export function readNotifyEnabled(store: KV | null): boolean {
  if (!store) return true
  try {
    return store.getItem(NOTIFY_ENABLED_KEY) !== '0'
  } catch {
    return true
  }
}

export function writeNotifyEnabled(store: KV | null, on: boolean): void {
  if (!store) return
  try {
    store.setItem(NOTIFY_ENABLED_KEY, on ? '1' : '0')
  } catch { /* 端侧偏好降级 */ }
}

export interface NotifyInput {
  kind: NotifyKind
  /** `wsId::sid` */
  sessionKey: string
  /** 卡锚点（授权 / 提问 = requestId；失败 = turnId） */
  cardKey: string
  now: number
  /** document.hasFocus() */
  windowFocused: boolean
  /** 事件所属会话是否为当前打开会话 */
  isCurrent: boolean
}

/** 过期清理（每次裁决顺带做——Map 不无限增长） */
function sweep(mem: NotifyMemory, now: number): void {
  for (const [k, ts] of mem.cards) if (now - ts > NOTIFY_CARD_TTL_MS) mem.cards.delete(k)
  for (const [k, ts] of mem.lastByKind) if (now - ts > NOTIFY_SAME_KIND_GAP_MS) mem.lastByKind.delete(k)
}

/**
 * 裁决 + 记账：返回 true 即应当发出（并已记入去重 / 限频表）；false = 不发且不记账。
 */
export function shouldNotify(mem: NotifyMemory, input: NotifyInput, enabled: boolean = true): boolean {
  if (!enabled) return false
  if (input.windowFocused && input.isCurrent) return false
  const now = input.now
  sweep(mem, now)
  const cardKey = `${input.sessionKey}::${input.kind}::${input.cardKey}`
  const sentAt = mem.cards.get(cardKey)
  if (sentAt !== undefined && now - sentAt < NOTIFY_CARD_TTL_MS) return false
  const kindKey = `${input.sessionKey}::${input.kind}`
  const lastKind = mem.lastByKind.get(kindKey)
  if (lastKind !== undefined && now - lastKind < NOTIFY_SAME_KIND_GAP_MS) return false
  if (now - mem.lastAnyAt < NOTIFY_GLOBAL_GAP_MS) return false
  mem.cards.set(cardKey, now)
  mem.lastByKind.set(kindKey, now)
  mem.lastAnyAt = now
  return true
}

export const NOTIFY_TITLE: Record<NotifyKind, string> = {
  authz: '等待授权',
  question: '等待作答',
  fail: '回合失败',
}

/**
 * 通知文案：标题 = `会话标题 · 等待授权`；正文只给工具名 / 问题数 / 失败码，不打印路径与命令内容
 * （通知是系统级面，内容最小化）。
 */
export function notifyTextOf(kind: NotifyKind, sessionTitle: string, detail: { tool?: string; questions?: number; code?: string } = {}): { title: string; body: string } {
  const name = sessionTitle.trim() || '未命名会话'
  const head = `${name.slice(0, 24)} · ${NOTIFY_TITLE[kind]}`
  let body = ''
  if (kind === 'authz') body = detail.tool ? `工具 ${detail.tool} 请求批准——回到会话处理` : '有工具请求批准——回到会话处理'
  else if (kind === 'question') body = detail.questions ? `模型提出 ${detail.questions} 个问题——回到会话作答` : '模型在等你的回答——回到会话作答'
  else body = detail.code ? `回合以 ${detail.code} 收口——回到会话查看成因` : '回合失败收口——回到会话查看成因'
  return { title: head, body }
}
