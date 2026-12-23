/**
 * 0.34.0 P1-8：轮次 token 用量行——纯派生（链上 turnEnd.meta.usage 为唯一真值，缺失不估算）。
 *
 * 口径：每回合 turnEnd 的 meta.usage（input / output / cacheRead / cacheCreation）汇总到该回合；
 * 一回合可能多轮续跑（多个 turnEnd 同 turnId）→ 累加；无 usage = null（正文不显示用量行）。
 * 展示：`本轮用量 in 12.3k · out 4.5k · 缓存读 1.2k`（fmtTok 与 App 同口径：k/M 缩写）。
 */
export interface TurnUsage {
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  /** 带 usage 的 turnEnd 条数 */
  requests: number
}

export interface UsageEventLike {
  kind: string
  turnId: string
  meta?: Record<string, unknown> | null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

export function turnUsageOf(events: readonly UsageEventLike[]): ReadonlyMap<string, TurnUsage> {
  const out = new Map<string, TurnUsage>()
  for (const e of events) {
    if (e.kind !== 'turnEnd') continue
    const u = e.meta?.['usage'] as Record<string, unknown> | undefined
    if (!u || typeof u !== 'object') continue
    const input = num(u['input'])
    const output = num(u['output'])
    const cacheRead = num(u['cacheRead'])
    const cacheCreation = num(u['cacheCreation'])
    if (input === 0 && output === 0 && cacheRead === 0 && cacheCreation === 0) continue
    const cur = out.get(e.turnId) ?? { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }
    cur.input += input
    cur.output += output
    cur.cacheRead += cacheRead
    cur.cacheCreation += cacheCreation
    cur.requests += 1
    out.set(e.turnId, cur)
  }
  return out
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(Math.round(n))
}

/** 轮次用量行文本；无 usage → '' */
export function turnUsageText(u: TurnUsage | null | undefined): string {
  if (!u) return ''
  const parts = [`in ${formatTokens(u.input)}`, `out ${formatTokens(u.output)}`]
  if (u.cacheRead > 0) parts.push(`缓存读 ${formatTokens(u.cacheRead)}`)
  if (u.cacheCreation > 0) parts.push(`缓存写 ${formatTokens(u.cacheCreation)}`)
  if (u.requests > 1) parts.push(`${u.requests} 请求`)
  return `用量 ${parts.join(' · ')}`
}

export function totalUsageOf(map: ReadonlyMap<string, TurnUsage>): TurnUsage {
  const total: TurnUsage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }
  for (const u of map.values()) {
    total.input += u.input
    total.output += u.output
    total.cacheRead += u.cacheRead
    total.cacheCreation += u.cacheCreation
    total.requests += u.requests
  }
  return total
}