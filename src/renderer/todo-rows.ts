/**
 * v0.20.0 · 待办面板行派生——链即真值（主链 todo_write toolCall 投影，零新事实源；
 * 同 task-rows.ts / stream-thinking.ts 纪律：纯函数可测、不落链、不持久）。
 *
 * 全量覆写语义：链上最新一条 todo_write toolCall.args.todos 即当前态（无 todo_write = null）。
 * 防御式解析：链是不可变事实（含历史/异形态载荷）——非法条目剔除而非抛错（展示面禁崩，
 * 剔除即「该条不可呈现」的 fail-visible；全非法 = 空清单）。
 */

export interface TodoRow {
  content: string
  status: 'pending' | 'in_progress' | 'done'
}

/** 最新待办态（todos + 落链 seq——面板脚注「更新于 #seq」锚点；无调用 = null） */
export interface TodoState {
  todos: TodoRow[]
  seq: number
  callId: string
}

const STATUS_SET = new Set(['pending', 'in_progress', 'done'])

export function todoRowsFrom(
  events: ReadonlyArray<{ kind: string; seq: number; payload: unknown }>,
): TodoState | null {
  let latest: { todos: TodoRow[]; seq: number; callId: string } | null = null
  for (const e of events) {
    if (e.kind !== 'toolCall') continue
    const p = (e.payload ?? {}) as Record<string, unknown>
    if (p['tool'] !== 'todo_write') continue
    const args = (p['args'] ?? {}) as Record<string, unknown>
    const raw = Array.isArray(args['todos']) ? (args['todos'] as unknown[]) : null
    if (!raw) continue // 异形态 toolCall（无 todos 数组——不可呈现，禁伪造）
    const todos: TodoRow[] = []
    for (const item of raw) {
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Record<string, unknown>
      const content = typeof rec['content'] === 'string' ? rec['content'] : ''
      const status = typeof rec['status'] === 'string' && STATUS_SET.has(rec['status']) ? rec['status'] : null
      if (!content || !status) continue // 非法条目剔除（fail-visible：面板少一行而非假数据）
      todos.push({ content, status: status as TodoRow['status'] })
    }
    latest = { todos, seq: e.seq, callId: String(p['id'] ?? '') }
  }
  return latest
}
