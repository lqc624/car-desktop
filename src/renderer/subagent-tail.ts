/**
 * 0.32.0 子代理后台输出流（翻案⑧ · S3）：任务面板子代理行的尾部输出——纯函数面（node 可测）。
 *
 * 口径（《子代理后台输出流-设计注记-2026-12-20》§3.2）：
 *  - 数据 = 子链落链 `assistant` 文本事件（宿主以子链 id 推送；事实源唯一——流式增量不进行尾行，
 *    收口前最后一条落链文本即尾部）；非字符串 / 空串 payload 不计；
 *  - 每个活跃子代理只缓存 **计数 + 最后一条文本的末段**（SUBAGENT_TAIL_MAX_CHARS）——内存 O(活跃子代理数)，
 *    不缓存整条子链；seq 去重（种子回放 / 现场推送重合不重复计数；小 seq 后到不覆盖）；
 *  - 尾部行 = 最后一条文本的最后非空行，超过 SUBAGENT_TAIL_LINE_MAX 字截断加省略号；
 *  - 「最近 1 行 / 共 M 条输出」= M 条 assistant 消息里取最近 1 行。
 */

export const SUBAGENT_TAIL_MAX_CHARS = 2000
export const SUBAGENT_TAIL_LINE_MAX = 120

export interface SubagentTail {
  /** 子链 assistant 文本消息条数（空串不计） */
  count: number
  /** 最后一条文本的末段（≤ SUBAGENT_TAIL_MAX_CHARS） */
  tail: string
  /** 最后一条文本超过缓存上限（只留末段） */
  truncated: boolean
  /** 最后计入事件的 ts（无 = null） */
  updatedAt: number | null
  /** 已见最大 seq（去重水位——≤ 此值的事件忽略） */
  lastSeq: number
}

export function emptySubagentTail(): SubagentTail {
  return { count: 0, tail: '', truncated: false, updatedAt: null, lastSeq: -1 }
}

type TailEventLike = { seq: number; ts?: number; kind: string; payload: unknown }

/**
 * 归并一批子链事件：只认 kind==='assistant' 且 payload 为非空字符串；按 seq 水位去重（种子与现场推送重合、
 * 乱序后到的小 seq 均不重复计数 / 不覆盖）。无新增 = 返回原引用。
 */
export function reduceSubagentTail(prev: SubagentTail | undefined, events: readonly TailEventLike[]): SubagentTail {
  let next = prev ?? emptySubagentTail()
  for (const e of events) {
    if (e.seq <= next.lastSeq) continue
    const isText = e.kind === 'assistant' && typeof e.payload === 'string' && (e.payload as string).length > 0
    next = {
      ...next,
      lastSeq: e.seq,
      ...(isText
        ? {
            count: next.count + 1,
            tail: (e.payload as string).length > SUBAGENT_TAIL_MAX_CHARS ? (e.payload as string).slice(-SUBAGENT_TAIL_MAX_CHARS) : (e.payload as string),
            truncated: (e.payload as string).length > SUBAGENT_TAIL_MAX_CHARS,
            updatedAt: typeof e.ts === 'number' ? e.ts : next.updatedAt,
          }
        : {}),
    }
  }
  return next
}

/** 尾部行：最后一条文本的最后非空行（首尾空白修剪）；超过上限截断加省略号；无输出 = null */
export function tailLineOf(t: SubagentTail | undefined): string | null {
  if (!t || t.tail.length === 0) return null
  const lines = t.tail.split(/\r\n|\r|\n/).map((l) => l.trim())
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    if (line.length === 0) continue
    const chars = Array.from(line)
    return chars.length > SUBAGENT_TAIL_LINE_MAX ? chars.slice(0, SUBAGENT_TAIL_LINE_MAX).join('') + '…' : line
  }
  return null
}

/** 计数文案：「最近 1 行 / 共 M 条输出」；无输出 = 「共 0 条输出」 */
export function tailCountText(t: SubagentTail | undefined): string {
  const n = t?.count ?? 0
  return n > 0 ? `最近 1 行 / 共 ${n} 条输出` : '共 0 条输出'
}
