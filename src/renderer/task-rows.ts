/**
 * T-FV-2 任务进程条行派生——链即真值（主链 subagent/* + bash/* 叙事，零新事实源；
 * 取代 v0.4 T-30 subagent-rows——子代理行并入统一任务行，类型徽标 bash / 子代理）。
 * 纯函数可测；秒表/收口时长数据源 = 事件 ts（epoch ms——内核 SessionLog.append 盖 Date.now()）。
 */
export interface TaskRow {
  kind: 'subagent' | 'bash'
  id: string
  /** 子代理 = 任务描述；bash = 命令行 */
  title: string
  state: 'active' | 'joined' | 'killed' | 'done' | 'stopped'
  /** 启动时刻（subagent/spawn / bash/start 事件 ts——秒表起点） */
  startedTs: number
  /** 收口时长（收口事件 ts − 启动 ts；未收口 = null——运行中以 now−startedTs 实时计） */
  durationMs: number | null
  /** bash 退出码（done 态；信号终止/收割 = null） */
  exitCode: number | null
  joinReason: string | null
  /** C7（AD-2）：收口后是否已有 user 事件（消费机会已给出——徽标「结果待取回」消隐判据） */
  consumed: boolean
}

/**
 * 子代理活跃数——与任务行同口径（0.32.0 翻案⑧ S0）：spawn 之后没有 join / kill / **exit** 收口 = 活跃。
 * 此前状态面板「活跃 N」只把 join / kill 算作收口，漏了 subagent/exit（0.21.1 起子代理自然收口也落父链），
 * 子代理跑完后计数不回落。
 */
export function subagentActiveOf(events: ReadonlyArray<{ kind: string; ts: number; payload: unknown }>): number {
  return taskRowsFrom(events).filter((r) => r.kind === 'subagent' && r.state === 'active').length
}

/** 秒表格式（原型 ts-dur 同款：6s / 1m05s） */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

/** 收口事件表（后到覆盖——kill 后 join 返回 aborted 的链序天然成立） */
export function taskRowsFrom(events: ReadonlyArray<{ kind: string; ts: number; payload: unknown }>): TaskRow[] {
  const closed = new Map<string, { state: 'joined' | 'killed' | 'done' | 'stopped'; ts: number; reason: string | null; exitCode: number | null }>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const p = e.payload as Record<string, unknown> | null
    if (!p) continue
    const id = p['subagentId'] ?? p['taskId']
    if (typeof id !== 'string') continue
    const type = String(p['type'] ?? '')
    if (type === 'subagent/join') closed.set(id, { state: 'joined', ts: e.ts, reason: String(p['reason'] ?? '?'), exitCode: null })
    else if (type === 'subagent/kill') closed.set(id, { state: 'killed', ts: e.ts, reason: String(p['reason'] ?? '?'), exitCode: null })
    // F-P6（0.21.1）：子代理收口事实落父链（subagent/exit——主 turn 死亡无 join 时僵尸行收口）。
    // 链序覆盖语义：正常流 exit 先于 join（join 后到覆盖 = 结论态）；kill 流 exit 后到覆盖 = stopped。
    else if (type === 'subagent/exit')
      closed.set(id, {
        state: p['stopped'] === true || p['outcome'] === 'aborted' ? 'stopped' : 'done',
        ts: e.ts,
        reason: typeof p['note'] === 'string' ? p['note'] : String(p['outcome'] ?? '?'),
        exitCode: null,
      })
    else if (type === 'bash/exit')
      closed.set(id, {
        state: p['stopped'] === true ? 'stopped' : 'done',
        ts: e.ts,
        reason: typeof p['note'] === 'string' ? p['note'] : null,
        exitCode: typeof p['exitCode'] === 'number' ? p['exitCode'] : null,
      })
    else if (type === 'bash/kill') closed.set(id, { state: 'stopped', ts: e.ts, reason: String(p['reason'] ?? '?'), exitCode: null })
  }
  const rows: TaskRow[] = []
  // C7（AD-2）：收口后消费机会判据 = 链上存在 user 事件 ts ≥ 收口 ts（任一回合启动即给过取回机会）
  const firstUserAfter = (ts: number): boolean => events.some((x) => x.kind === 'user' && x.ts >= ts)
  for (const e of events) {
    if (e.kind !== 'system') continue
    const p = e.payload as Record<string, unknown> | null
    if (!p) continue
    if (p['type'] === 'subagent/spawn' && typeof p['subagentId'] === 'string') {
      const id = p['subagentId']
      const c = closed.get(id)
      // 0.14.0（Z-3）：类型徽标（payload.subagentType——readonly 缺省不落键；判别符 p['type'] 不可占）
      const subagentType = typeof p['subagentType'] === 'string' ? p['subagentType'] : null
      rows.push({
        kind: 'subagent',
        id,
        title: String(p['task'] ?? '') + (subagentType ? `〔${subagentType}〕` : ''),
        state: c?.state ?? 'active',
        startedTs: e.ts,
        durationMs: c ? c.ts - e.ts : null,
        exitCode: null,
        joinReason: c?.state === 'joined' ? c.reason : null,
        consumed: c != null && firstUserAfter(c.ts),
      })
    } else if (p['type'] === 'bash/start' && typeof p['taskId'] === 'string') {
      const id = p['taskId']
      const c = closed.get(id)
      rows.push({
        kind: 'bash',
        id,
        title: String(p['command'] ?? ''),
        state: c?.state ?? 'active',
        startedTs: e.ts,
        durationMs: c ? c.ts - e.ts : null,
        exitCode: c?.exitCode ?? null,
        joinReason: null,
        consumed: c != null && firstUserAfter(c.ts),
      })
    }
  }
  return rows
}
