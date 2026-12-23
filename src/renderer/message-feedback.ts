/**
 * 0.34.0 P1-8：消息反馈（赞 / 踩 + 原因）——端侧元数据，不进模型上下文、不落链。
 *
 * 存储：`car-desktop.messageFeedback.v1::ws::sid::seq` → JSON `{vote, note?, ts}`。
 * 口径：只对 assistant 正文消息（msg.agent）开放；同键再次点击同票 = 取消；踩可附原因（≤300 字符）。
 * 读路径坏 JSON / 无存储均降级为 null，不阻塞渲染。
 */
import type { KV } from './kv.ts'

export type FeedbackVote = 'up' | 'down'

export interface MessageFeedback {
  vote: FeedbackVote
  note?: string
  ts: number
}

export const FEEDBACK_KEY_PREFIX = 'car-desktop.messageFeedback.v1'
export const FEEDBACK_NOTE_MAX = 300

export function feedbackKey(wsId: string, sessionId: string, seq: number): string {
  return `${FEEDBACK_KEY_PREFIX}::${wsId}::${sessionId}::${seq}`
}

export function normalizeFeedback(raw: unknown): MessageFeedback | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r['vote'] !== 'up' && r['vote'] !== 'down') return null
  const ts = typeof r['ts'] === 'number' && Number.isFinite(r['ts']) ? r['ts'] : 0
  const out: MessageFeedback = { vote: r['vote'], ts }
  if (typeof r['note'] === 'string' && r['note'].trim().length > 0) out.note = r['note'].trim().slice(0, FEEDBACK_NOTE_MAX)
  return out
}

export function readFeedback(store: KV | null, wsId: string, sessionId: string, seq: number): MessageFeedback | null {
  if (!store) return null
  try {
    const raw = store.getItem(feedbackKey(wsId, sessionId, seq))
    if (!raw) return null
    return normalizeFeedback(JSON.parse(raw))
  } catch {
    return null
  }
}

/** 写入反馈；vote = null 或与现票相同且无 note 更新 = 取消（删除键） */
export function writeFeedback(
  store: KV | null,
  wsId: string,
  sessionId: string,
  seq: number,
  vote: FeedbackVote | null,
  note?: string,
  now: number = Date.now(),
): MessageFeedback | null {
  if (!store) return null
  const key = feedbackKey(wsId, sessionId, seq)
  try {
    if (vote === null) {
      store.removeItem(key)
      return null
    }
    const rec: MessageFeedback = { vote, ts: now }
    if (typeof note === 'string' && note.trim().length > 0) rec.note = note.trim().slice(0, FEEDBACK_NOTE_MAX)
    store.setItem(key, JSON.stringify(rec))
    return rec
  } catch {
    return null
  }
}

/** 点击同票 = 取消；异票 = 换票（reason 可空）。返回下一次应写入的状态（null = 取消） */
export function toggleVote(cur: MessageFeedback | null, vote: FeedbackVote, note?: string): MessageFeedback | null {
  if (cur && cur.vote === vote && (note === undefined || (cur.note ?? '') === note.trim())) return null
  const out: MessageFeedback = { vote, ts: 0 }
  if (typeof note === 'string' && note.trim().length > 0) out.note = note.trim().slice(0, FEEDBACK_NOTE_MAX)
  return out
}