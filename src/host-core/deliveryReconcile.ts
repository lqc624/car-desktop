/**
 * DL-2 · 提交回执对账（纯函数）——《桌面端交付层与超时结果补发-详细设计-2026-12-28》§3 DL-2 / DL-4，
 * 以及《桌面端独立验收器与续轮边界守卫-详细设计-2026-12-28》§7.2 对 DL 的契约修订（验收闭合前不得补发）。
 *
 * 输入 = 登记锚点（runId / turnId）+ 会话链事件；输出三态：
 *  - not-on-chain：链上无对应 user 事件（或该输入已被撤回）——「提交结果未知」，不自动重发；
 *  - running：user 事件在、Run 未收口——保持 pending 等；
 *  - settled：Run 已收口——交给 DL-3 补发，附终态文字。
 *
 * 终态判定挂 **Run 收口**（DL-4）：末轮 turnEnd 已落 + 其后无未闭合预约叙事（scheduled / wrapup）。
 * 验收门引入后（VB §7.2）「末轮 turnEnd + 无预约」不再等于 Run 终态——以下一律视为 running、不补发：
 *  - 晚于末轮 turnEnd 的未解除 turn/boundary-hold；
 *  - 有 acceptance/spec 而其后没有闭合叙事（verdict pass / skip / overridden / stopped）；
 *  - 验收 fail 后反馈续轮尚未入队 / 在跑。
 * 验收被挂起（stopped code='acceptance-paused' 等）= Run 已收口，但对外文字必须带「验收未通过/未完成」状态提示。
 *
 * 终态文字来源优先序：显式止损 / 验收状态（turn/continuation stopped + acceptance 叙事）→ 末轮 assistant 响应文本
 * → 失败细类（meta.kind 中文标签复用 shared/failure-kinds，不重造文案）。只读链，不改链。
 */
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import { failureKindLabel, ABORTED_AT_LABEL } from '../shared/failure-kinds.ts'
import { runOf } from './continuation-run.ts'

export interface DeliveryKey {
  sessionId: string
  runId: string
  turnId?: string
}

export type ReconcileState = 'not-on-chain' | 'running' | 'settled'

export type SettledOutcome = 'finished' | 'stopped' | 'acceptance-paused' | 'acceptance-retry-exhausted' | 'boundary-hold-timeout' | 'failed' | 'withdrawn'

export interface ReconcileResult {
  state: ReconcileState
  /** settled 时的终态文字（withdrawn = null：让位不外发） */
  text: string | null
  outcome?: SettledOutcome
  /** 验收状态（VB 衔接）：none = 本 Run 未走验收路径 */
  acceptance?: 'passed' | 'skipped' | 'overridden' | 'paused' | 'none'
  /** 审计附注（not-on-chain 的原因 / running 的在途形态） */
  note?: string
}

type Payload = Record<string, unknown>
const payloadOf = (e: SessionEventDTO): Payload => (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Payload) : {})
const isSys = (e: SessionEventDTO, type: string): boolean => e.kind === 'system' && payloadOf(e)['type'] === type

/** 文字上限（通知面 / IM 均按尾部取——末条结论必留） */
export const DELIVERY_TEXT_MAX_CHARS = 4000
const ACCEPTANCE_PAUSED_PREFIX = '【验收未通过/未完成，已暂停待人工处理】'

function tailText(text: string): string {
  return text.length > DELIVERY_TEXT_MAX_CHARS ? `…（前文省略 ${text.length - DELIVERY_TEXT_MAX_CHARS} 字）` + text.slice(-DELIVERY_TEXT_MAX_CHARS) : text
}

/** 末轮最后一条带文字的 assistant 响应（无 = null） */
function lastAssistantText(events: readonly SessionEventDTO[], turnId: string): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind !== 'assistant' || e.turnId !== turnId || typeof e.payload !== 'string') continue
    const t = (e.payload as string).trim()
    return t ? tailText(t) : null
    }
  return null
}

export function reconcileDelivery(events: readonly SessionEventDTO[], key: DeliveryKey): ReconcileResult {
  const anchor = key.turnId ?? key.runId
  // ① 锚点 user 事件在不在链上；被撤回的输入（turn/retract 叙事指向它）= 从未执行 = 结果未知
  const userAt = events.find((e) => e.kind === 'user' && e.turnId === anchor)
  if (!userAt) return { state: 'not-on-chain', text: null, note: `链上无 turnId=${anchor} 的 user 事件` }
  for (const e of events) {
    if (isSys(e, 'turn/retract') && payloadOf(e)['turnId'] === anchor) return { state: 'not-on-chain', text: null, note: '该输入已被撤回（turn/retract）——从未执行' }
  }
  // ② Run 归属：沿预约叙事回到首轮；锚点若不是首轮（runId 给了首轮 turnId 时即首轮）
  const run = runOf(events, anchor)
  if (key.turnId !== undefined && key.runId !== run.runId) {
    return { state: 'not-on-chain', text: null, note: `turnId=${anchor} 不属于 runId=${key.runId}（实际 Run=${run.runId}）` }
  }
  // 末轮 = 链上属于本 Run 的最后一个已收口回合。Run 的轮次向前经预约叙事延伸（continuationTurnId），而 runOf 从
  // 锚点只回溯——故按 runId 正向找最后一条 turnEnd；其后的 Run 级叙事（预约 / hold / 验收）决定是否真的收口
  let lastEnd: SessionEventDTO | null = null
  let closedRounds = 0
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind !== 'turnEnd' || e.turnId.startsWith('authz:')) continue
    if (runOf(events, e.turnId).runId !== run.runId) continue
    closedRounds++
    if (!lastEnd) lastEnd = e
  }
  if (!lastEnd) return { state: 'running', text: null, note: `Run ${run.runId} 的回合尚未收口` }
  const lastRound = lastEnd.turnId
  // ③ 末轮 turnEnd 之后的 Run 级叙事（按链序）——决定 Run 是否收口、验收是否闭合
  const after = events.filter((e) => e.seq > lastEnd!.seq && e.kind === 'system')
  const inRun = new Set(run.rounds)
  let openReservation = false
  let holdOpen = false
  let specSeen = false
  let acceptanceClosed: 'passed' | 'skipped' | 'overridden' | 'paused' | null = null
  let terminal: { outcome: SettledOutcome; text: string | null } | null = null
  for (const e of after) {
    const p = payloadOf(e)
    const type = p['type']
    const sourceTurnId = typeof p['sourceTurnId'] === 'string' ? p['sourceTurnId'] : ''
    const runId = typeof p['runId'] === 'string' ? p['runId'] : ''
    if (runId !== run.runId && !inRun.has(sourceTurnId)) continue
    if (type === 'turn/continuation') {
      const outcome = p['outcome']
      if (outcome === 'scheduled' || outcome === 'wrapup') { openReservation = true; holdOpen = false; acceptanceClosed = null; terminal = null }
      else if (outcome === 'withdrawn') { openReservation = false; terminal = { outcome: 'withdrawn', text: null } }
      else if (outcome === 'finished') { openReservation = false; holdOpen = false; terminal = { outcome: 'finished', text: null } }
      else if (outcome === 'stopped') {
        openReservation = false; holdOpen = false
        // Run 已止损 = 验收闭合（无论结论如何：挂起 / 重试用尽 / 用户停止 / hold 超时）——其后迟到的
        // superseded verdict 不得把已收口的 Run 拉回「验收未闭合」
        if (specSeen) acceptanceClosed = 'paused'
        const code = typeof p['code'] === 'string' ? p['code'] : ''
        const message = typeof p['message'] === 'string' ? p['message'] : ''
        const cause = typeof p['cause'] === 'string' ? p['cause'] : ''
        if (code === 'acceptance-paused') { acceptanceClosed = 'paused'; terminal = { outcome: 'acceptance-paused', text: `${ACCEPTANCE_PAUSED_PREFIX}${message || cause || '验收器未能给出通过结论'}` } }
        else if (code === 'acceptance-retry-exhausted') { acceptanceClosed = 'paused'; terminal = { outcome: 'acceptance-retry-exhausted', text: `${ACCEPTANCE_PAUSED_PREFIX}${message || cause || '验收重试已用完'}` } }
        else if (code === 'boundary-hold-timeout') terminal = { outcome: 'boundary-hold-timeout', text: message || cause || '等待边界解除超时，已停止' }
        else terminal = { outcome: 'stopped', text: message || cause || '已停止' }
      }
    } else if (type === 'turn/boundary-hold') {
      holdOpen = true
      terminal = null
    } else if (type === 'turn/boundary-release') {
      holdOpen = false
    } else if (type === 'acceptance/spec') {
      specSeen = true
      acceptanceClosed = null
    } else if (type === 'acceptance/skip') {
      acceptanceClosed = 'skipped'
    } else if (type === 'acceptance/overridden') {
      acceptanceClosed = 'overridden'
    } else if (type === 'acceptance/verdict') {
      const outcome = p['outcome']
      const superseded = p['superseded'] === true
      // pass 且未被取代 = 闭合；fail = 等反馈续轮；unverifiable / unparsed / error / interrupted / 被取代 = 等 stopped 叙事闭合
      acceptanceClosed = outcome === 'pass' && !superseded ? 'passed' : null
    }
  }
  if (openReservation) return { state: 'running', text: null, note: '存在未闭合的预约叙事（续轮 / 收尾轮未执行）' }
  if (holdOpen) return { state: 'running', text: null, note: '存在未解除的 turn/boundary-hold' }
  // 验收未闭合只在没有终态叙事时成立（fail 等 feedback 续轮 / 在途 / 被取代）——stopped / finished 已是终态
  if (specSeen && acceptanceClosed === null && terminal === null) return { state: 'running', text: null, note: '验收未闭合（有 acceptance/spec 而无终态 verdict）' }
  if (!terminal) {
    // 单轮 Run 没有收口叙事：末轮 turnEnd 即终态（多轮 Run 的 finished / stopped 叙事与 turnEnd 同拍落链）
    if (closedRounds > 1) return { state: 'running', text: null, note: '多轮 Run 缺收口叙事' }
    const meta = (lastEnd.meta ?? {}) as Record<string, unknown>
    const reason = String(meta['reason'] ?? '')
    if (reason === 'completed') terminal = { outcome: 'finished', text: null }
    else if (reason === 'aborted') {
      const at = typeof meta['abortedAt'] === 'string' ? meta['abortedAt'] : ''
      terminal = { outcome: 'stopped', text: `已取消（${(at && ABORTED_AT_LABEL[at]) || '用户停止'}）` }
    } else terminal = { outcome: 'failed', text: failureText(reason, meta) }
  }
  const text = terminal.text ?? lastAssistantText(events, lastRound) ?? (terminal.outcome === 'finished' ? '（本回合没有文字回复——请查看会话内的工具结果）' : '')
  return {
    state: 'settled',
    text,
    outcome: terminal.outcome,
    acceptance: acceptanceClosed ?? 'none',
  }
}

function failureText(reason: string, meta: Record<string, unknown>): string {
  const label = failureKindLabel(typeof meta['kind'] === 'string' ? meta['kind'] : null)
  const detail = typeof meta['detail'] === 'string' ? meta['detail'] : ''
  return `【执行失败】${label || `回合以 ${reason || '未知原因'} 收口`}${detail ? `：${detail.slice(0, 300)}` : ''}`
}
