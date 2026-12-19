/**
 * 0.26.0 批 C（C3 / C4）：会话内查找与问题地图——纯派生（链上 items 即真值，零新存储、零 IPC）。
 *
 * 查找域（方案 §4 ZS-10）：**全量事件**（不只渲染窗口）——user / assistant 文本 + 工具参数与结果；
 * 叙事行 / 思考块不在域内（口径原样）。跨会话全文检索另案（需索引）。
 * 问题地图 = 各 user 消息摘要；已撤回的排队消息从未执行，不算「问」。
 */
import type { ChatItem } from './chat-items.ts'

// ────────────── 会话内查找 ──────────────

export interface SearchHit {
  seq: number
  kind: 'user' | 'agent' | 'tool'
  /** user = 我 / agent = CR / tool = 工具名 */
  label: string
  snippet: string
}

/** 命中前后各保留的上下文字符数 */
const SNIPPET_SIDE = 40

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? ''
  } catch {
    return ''
  }
}

function snippetOf(text: string, at: number, len: number): string {
  const from = Math.max(0, at - SNIPPET_SIDE)
  const to = Math.min(text.length, at + len + SNIPPET_SIDE)
  return (from > 0 ? '…' : '') + text.slice(from, to).replace(/\s+/g, ' ') + (to < text.length ? '…' : '')
}

/** 命中列表（按链序；每行至多一条——参数与结果同时命中不重复） */
export function searchChatItems(items: readonly ChatItem[], query: string): SearchHit[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  const hits: SearchHit[] = []
  for (const it of items) {
    if (it.kind === 'msg') {
      const at = it.text.toLowerCase().indexOf(q)
      if (at < 0) continue
      const user = it.role === 'user'
      hits.push({ seq: it.seq, kind: user ? 'user' : 'agent', label: user ? '我' : 'CR', snippet: snippetOf(it.text, at, q.length) })
    } else if (it.kind === 'tool') {
      const argsText = it.card.args === null ? '' : safeJson(it.card.args)
      const argAt = argsText.toLowerCase().indexOf(q)
      if (argAt >= 0) {
        hits.push({ seq: it.seq, kind: 'tool', label: it.card.tool, snippet: snippetOf(argsText, argAt, q.length) })
        continue
      }
      const resultText = it.card.result ?? ''
      const resAt = resultText.toLowerCase().indexOf(q)
      if (resAt >= 0) hits.push({ seq: it.seq, kind: 'tool', label: it.card.tool, snippet: snippetOf(resultText, resAt, q.length) })
    }
  }
  return hits
}

// ────────────── 问题地图 ──────────────

/** 摘要上限（首条消息前 ~24 字——与批 D 自动标题同口径） */
export const QUESTION_SUMMARY_CHARS = 24

export interface QuestionEntry {
  seq: number
  /** 第几问（1 起） */
  index: number
  summary: string
  /** 原文（定位 / 悬停提示用） */
  text: string
}

function summarize(text: string): string {
  const firstLine = text.split('\n').find((l) => l.trim() !== '') ?? ''
  const flat = firstLine.trim().replace(/\s+/g, ' ')
  if (flat.length <= QUESTION_SUMMARY_CHARS) return flat
  return flat.slice(0, QUESTION_SUMMARY_CHARS) + '…'
}

/**
 * 问题地图 = 各 user 消息摘要；已撤回的排队消息从未执行，不算「问」；续轮消息（CR-2，meta.source =
 * continuation——驱动器自动排入的提示词）不是人问的，不进导航（设计 §6.11 R2 / T17）。
 */
export function questionMapOf(items: readonly ChatItem[]): QuestionEntry[] {
  const out: QuestionEntry[] = []
  for (const it of items) {
    if (it.kind !== 'msg' || it.cont || it.role !== 'user' || it.retracted === true) continue
    out.push({ seq: it.seq, index: out.length + 1, summary: summarize(it.text), text: it.text })
  }
  return out
}
