/**
 * CW-2 · 执行上下文条纯逻辑（清单 H3 = Q-CW5 裁「合并只留一处」；《KnowWork工作台借鉴与CAR工作台设计》§4 CW-2）
 *
 * 把「在哪执行、按什么方式、能碰什么」聚合成会话头部一条细 bar。本模块零 electron / 零渲染依赖——
 * 安全规则计数与文案是纯函数，node:test 可测；渲染层 WorkbenchContextBar 只做展示与既有 IPC 接线。
 *
 * 口径：
 *  - 规则计数读自既有 fileSecurity:get / commandSecurity:get（不新增通道、不改判定）；
 *  - 文件规则三档（read/write/delete）逐档计数；命令规则按 rule.tier 计数；a=allow / d=deny / q=ask；
 *  - 任一读取失败 = available:false（fail-visible「规则不可用」，不显示 0）；
 *  - 档位三档原样（default/session/readonly），切档仍走 session:set-policy（本模块不涉判定）。
 */
import type { CommandSecurityState, FileSecurityState, SessionPolicyDTO } from './ipc-contract.ts'

export interface SecurityCounts {
  allow: number
  deny: number
  ask: number
}

export interface WorkbenchSecuritySummary {
  file: SecurityCounts
  command: SecurityCounts
  /** 两面均读取成功 = true；任一失败 = false（渲染层显式「规则不可用」） */
  available: boolean
}

const zero = (): SecurityCounts => ({ allow: 0, deny: 0, ask: 0 })

function tally(counts: SecurityCounts, tier: 'allow' | 'ask' | 'deny'): void {
  if (tier === 'allow') counts.allow++
  else if (tier === 'deny') counts.deny++
  else counts.ask++
}

/** 文件规则：read/write/delete 三档逐档计数 */
export function countFileRules(state: FileSecurityState): SecurityCounts {
  const counts = zero()
  for (const r of state.rules) {
    tally(counts, r.read)
    tally(counts, r.write)
    tally(counts, r.delete)
  }
  return counts
}

/** 命令规则：按 rule.tier 计数 */
export function countCommandRules(state: CommandSecurityState): SecurityCounts {
  const counts = zero()
  for (const r of state.rules) tally(counts, r.tier)
  return counts
}

/** 聚合两面；任一 null（读取失败）= available:false，计数仍如实给出已读到的那面 */
export function summarizeWorkbenchSecurity(file: FileSecurityState | null, command: CommandSecurityState | null): WorkbenchSecuritySummary {
  return {
    file: file ? countFileRules(file) : zero(),
    command: command ? countCommandRules(command) : zero(),
    available: file !== null && command !== null,
  }
}

/** 档位文案（沿用既有三档，不新增模式） */
export function policyLabel(policy: SessionPolicyDTO): string {
  return policy === 'default' ? '默认安全' : policy === 'session' ? '会话内放行' : '只读模式'
}

/** 规则计数文案：`文件 a/d/q · 命令 a/d/q`；不可用 = 「规则不可用」 */
export function securityCountsText(summary: WorkbenchSecuritySummary): string {
  if (!summary.available) return '规则不可用'
  const f = summary.file
  const c = summary.command
  return `文件 ${f.allow}/${f.deny}/${f.ask} · 命令 ${c.allow}/${c.deny}/${c.ask}`
}

/** ⓘ 固定解释文案（不随状态编造） */
export const CONTEXT_BAR_EXPLAIN =
  '本会话在本地工作区内运行；工作区外读写一律硬拒；deny 规则先于档位生效；ask 命中逐条问你；档位切换与每次授权都落链。'
