/**
 * 0.34.0 P1-9：Plan 模式 + 右栏计划审阅——纯函数面 / 端侧持久化。
 *
 * 口径：
 *  - Plan 模式是端侧会话级偏好（`car-desktop.planMode.v1::ws::sid`）：开启后下一条消息在正文前加计划指令
 *    （只输出计划、不执行修改；模型可见 → 用户消息气泡也可见，透明可审计）；
 *  - 计划审阅文档存 `car-desktop.plan.v1::ws::sid`：{text,status:'draft'|'approved'|'dismissed',updatedAt}；
 *  - 审阅动作：批准（回一条「按计划执行」新回合）/ 修改意见（发修改要求，重新出计划）/ 放弃。
 */
import type { KV } from './kv.ts'

export type PlanStatus = 'draft' | 'approved' | 'dismissed'

export interface PlanDoc {
  text: string
  status: PlanStatus
  updatedAt: number
}

export const PLAN_MODE_KEY_PREFIX = 'car-desktop.planMode.v1'
export const PLAN_DOC_KEY_PREFIX = 'car-desktop.plan.v1'
export const PLAN_PROMPT_PREFIX = '【计划模式】请先只输出可执行计划（分步骤、涉及文件、风险与验收），不要直接修改文件或执行有副作用的操作；等我确认后再实施。\n\n'
export const PLAN_APPROVE_TEXT = '计划已确认，请按该计划开始执行。'

export function planModeKey(wsId: string, sessionId: string): string {
  return `${PLAN_MODE_KEY_PREFIX}::${wsId}::${sessionId}`
}
export function planDocKey(wsId: string, sessionId: string): string {
  return `${PLAN_DOC_KEY_PREFIX}::${wsId}::${sessionId}`
}

/** 计划模式前缀拼装；关闭 / 空文本 / 已是计划指令 = 原样返回 */
export function applyPlanMode(text: string, on: boolean): string {
  const body = text.trim()
  if (!on || body.length === 0 || body.startsWith('【计划模式】')) return body
  return PLAN_PROMPT_PREFIX + body
}

export function normalizePlanDoc(raw: unknown): PlanDoc | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r['text'] !== 'string' || r['text'].trim().length === 0) return null
  const status = r['status'] === 'approved' || r['status'] === 'dismissed' ? r['status'] : 'draft'
  const updatedAt = typeof r['updatedAt'] === 'number' && Number.isFinite(r['updatedAt']) ? r['updatedAt'] : 0
  return { text: r['text'], status, updatedAt }
}

export function readPlanMode(store: KV | null, wsId: string, sessionId: string): boolean {
  if (!store) return false
  try {
    return store.getItem(planModeKey(wsId, sessionId)) === '1'
  } catch {
    return false
  }
}

export function writePlanMode(store: KV | null, wsId: string, sessionId: string, on: boolean): void {
  if (!store) return
  try {
    if (on) store.setItem(planModeKey(wsId, sessionId), '1')
    else store.removeItem(planModeKey(wsId, sessionId))
  } catch {
    /* 端侧偏好降级 */
  }
}

export function readPlanDoc(store: KV | null, wsId: string, sessionId: string): PlanDoc | null {
  if (!store) return null
  try {
    const raw = store.getItem(planDocKey(wsId, sessionId))
    if (!raw) return null
    return normalizePlanDoc(JSON.parse(raw))
  } catch {
    return null
  }
}

export function writePlanDoc(store: KV | null, wsId: string, sessionId: string, doc: PlanDoc | null): boolean {
  if (!store) return false
  const key = planDocKey(wsId, sessionId)
  try {
    if (doc === null) store.removeItem(key)
    else store.setItem(key, JSON.stringify(doc))
    return true
  } catch {
    return false
  }
}

/** 计划状态文案 */
export function planStatusLabel(status: PlanStatus): string {
  return status === 'approved' ? '已批准' : status === 'dismissed' ? '已放弃' : '待审阅'
}