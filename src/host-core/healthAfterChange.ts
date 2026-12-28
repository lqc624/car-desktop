/**
 * 0.38.0（清单 C 组 · Harness² H2-4a）：变更后健康观察窗判据
 *
 * 借 MOSS「health-probe-gated rollback」的**判据半段**——只出快照与红条，**不自动回滚**（动作半段
 * H2-4b 登记不排期）。对象不限于 harness：插件热重载 / 命令·文件安全规则变更 / 记忆进化批准 / 压缩与
 * 续轮配置变更都适用。纯函数、只读链上事实、不落链、不调模型。
 *
 * 红线（沿 doctor「值不打印」口径，S4-S2）：只回计数 / 布尔 / 错误类别 / 断链定位 seq，不回任何内容串。
 * 空态零漂移：`sinceSeq` 之后无事件 = healthy 且窗口计数全零（正常态非错误）。
 * 阈值显式配置，禁估算 / 禁 tokenizer / 禁 LLM 判断。chain 组复用内核 `verifyChain` 单一权威（桌面禁自实现哈希重算）。
 */
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import { turnStepsOf, type RunBudget } from './continuation-run.ts'

/** 链事实源（内核 SessionLog 的结构子集——verifyChain 为内核单一权威，桌面不自实现哈希重算） */
export interface HealthChainSource {
  events: readonly SessionEventDTO[]
  verifyChain(): number | null
}

export interface HealthSnapshot {
  /** 整链完整性（全局，非窗口）：intact / brokenAt 定位 seq */
  chain: { intact: boolean; brokenAt: number | null }
  /** 观察窗内回合数与失败回合数（turnEnd reason ∈ error / blocked / interrupted） */
  turns: { total: number; failed: number }
  /** 拒绝数（DENIED）与超时数（EXPIRED）——1.27.4 S-09 语义分离后两者可分 */
  authz: { denied: number; expired: number }
  /** 步数 / 请求数是否触达预算（复用 turnStepsOf；无 budget 配置 = 均 false） */
  budget: { stepsOver: boolean; requestsOver: boolean }
  /** 压缩失败次数（CAR-E-COMPACT-* 出现即计） */
  compaction: { failures: number }
  /** 先保后变中断次数（备份失败即工具 error，链上可见） */
  backup: { failures: number }
  verdict: 'healthy' | 'watch' | 'degrade'
}

export interface HealthOpts {
  /** 步数 / 请求预算（缺省不判预算） */
  budget?: RunBudget
  /** 失败回合达此数 = degrade（缺省 3） */
  failedTurnDegrade?: number
  /** 失败回合达此数 = watch（缺省 1） */
  failedTurnWatch?: number
  /** 拒绝达此数 = degrade（缺省 5，沿续轮 denyBudget 口径） */
  denyDegrade?: number
  /** 超时达此数 = watch（缺省 3） */
  expiredWatch?: number
  /** 压缩失败达此数 = watch（缺省 1） */
  compactionWatch?: number
}

const FAILED_REASONS: ReadonlySet<string> = new Set(['error', 'blocked', 'interrupted'])
const isRealTurn = (turnId: string): boolean => /^T\d+$/.test(turnId)
const payloadOf = (e: SessionEventDTO): Record<string, unknown> => (e.payload ?? {}) as Record<string, unknown>
const metaOf = (e: SessionEventDTO): Record<string, unknown> => (e.meta ?? {}) as Record<string, unknown>
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** 事件载荷 / meta 是否含某错误 slug 族（只判类别，不回内容） */
function hasSlug(e: SessionEventDTO, re: RegExp): boolean {
  return re.test(JSON.stringify(e.payload ?? null)) || re.test(JSON.stringify(e.meta ?? null))
}

/**
 * 变更后健康观察窗：读 `sinceSeq` 之后的链上事实，产出六组计数 + verdict。
 * 纯函数、零模型调用、不落链。verdict 阈值显式（opts），禁估算。
 */
export function healthAfterChange(log: HealthChainSource, sinceSeq: number, opts: HealthOpts = {}): HealthSnapshot {
  const failedTurnDegrade = opts.failedTurnDegrade ?? 3
  const failedTurnWatch = opts.failedTurnWatch ?? 1
  const denyDegrade = opts.denyDegrade ?? 5
  const expiredWatch = opts.expiredWatch ?? 3
  const compactionWatch = opts.compactionWatch ?? 1

  const brokenAt = log.verifyChain()
  const window = log.events.filter((e) => e.seq > sinceSeq)

  let turnTotal = 0
  let turnFailed = 0
  let denied = 0
  let expired = 0
  let compactionFailures = 0
  let backupFailures = 0
  let stepsOver = false
  let requestsOver = false

  for (const e of window) {
    if (e.kind === 'turnEnd' && isRealTurn(e.turnId)) {
      turnTotal++
      const reason = metaOf(e)['reason']
      if (typeof reason === 'string' && FAILED_REASONS.has(reason)) turnFailed++
      if (opts.budget) {
        if (turnStepsOf(log.events, e.turnId) >= opts.budget.maxSteps) stepsOver = true
        const requests = num((metaOf(e)['usage'] as Record<string, unknown> | undefined)?.['requests'])
        if (requests >= opts.budget.maxRequests) requestsOver = true
      }
    }
    if (e.kind === 'turnEnd' && typeof e.turnId === 'string' && e.turnId.startsWith('authz:')) {
      const decision = payloadOf(e)['decision']
      if (decision === 'DENIED') denied++
      else if (decision === 'EXPIRED') expired++
    }
    if (hasSlug(e, /CAR-E-COMPACT-/)) compactionFailures++
    if (e.kind === 'toolResult' && hasSlug(e, /backup/i)) backupFailures++
  }

  const chain = { intact: brokenAt === null, brokenAt }
  const turns = { total: turnTotal, failed: turnFailed }
  const authz = { denied, expired }
  const budget = { stepsOver, requestsOver }
  const compaction = { failures: compactionFailures }
  const backup = { failures: backupFailures }

  let verdict: HealthSnapshot['verdict'] = 'healthy'
  if (!chain.intact || turnFailed >= failedTurnDegrade || denied >= denyDegrade) {
    verdict = 'degrade'
  } else if (
    turnFailed >= failedTurnWatch ||
    expired >= expiredWatch ||
    compactionFailures >= compactionWatch ||
    backupFailures > 0 ||
    stepsOver ||
    requestsOver
  ) {
    verdict = 'watch'
  }

  return { chain, turns, authz, budget, compaction, backup, verdict }
}