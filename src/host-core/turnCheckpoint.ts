/**
 * 0.26.0 CR-5c / Q-CR9（《桌面端连续执行与可读进度-详细设计-2026-12-18》§13.9；§12 默认建议「是，仅回合内
 * 压缩启用」——未推翻，按默认建议执行）：回合内压缩的**模型生成检查点摘要**。
 *
 * 通道（U13 的落地形态）：旁路直调——一次性内存 SessionLog + createChatModelFn（与记忆进化 / RepoWiki 同形态）。
 * 摘要请求不进会话主链：不在主链留下进入投影的消息，用量也不计入压力事实（T25）。
 *
 * 红线：
 *  - 只在回合内压缩启用；回合开始前的压缩维持确定性摘要；
 *  - **失败退回**：摘要请求失败 / 返回空 / 超时 → 退回内核的确定性摘要，回合不中断；
 *  - 摘要输入 = 折叠区间去掉保留为原文的事件（内核 planCompaction 的 inTurn.keptSeqs）——本回合用户原话、
 *    常驻注入、排队输入已是活消息，不重复；前序摘要各自顺延保留、不合并（「合并为一份」需要投影层的取代
 *    规则，不在本批——设计回填登记）；
 *  - **输入有界**：逐事件截断 + 总量封顶（保留开头与结尾，中间按整行省略）；输出封顶。
 */
import type { SessionEvent } from '@lqc123qwe/car-runtime'

/** DSH 检查点的固定八节（节名与顺序不得改动） */
export const CHECKPOINT_SECTIONS = [
  '主要请求与意图', '关键技术概念', '文件与代码', '错误与修复',
  '待办事项', '当前工作', '下一步', '关键背景',
] as const

/** 检查点摘要请求的时限（毫秒）——超时退回确定性摘要（缺省值；deps.checkpointTimeoutMs 可覆盖） */
export const CHECKPOINT_TIMEOUT_MS = 60_000
/** 摘要输入总量封顶（字符）：过线时上下文已接近窗口，折叠区间可能很大——超出部分从中间省略 */
export const CHECKPOINT_TRANSCRIPT_CHARS = 48_000
/** 超封顶时开头保留量（字符）——最初的用户请求在开头 */
export const CHECKPOINT_HEAD_KEEP_CHARS = 4_000
/** 模型产出的摘要封顶（字符） */
export const CHECKPOINT_MAX_CHARS = 4_000
/** 省略标记的预留量（字符） */
const OMISSION_RESERVE_CHARS = 200

export interface CheckpointUsage { input: number; output: number; cacheRead?: number; cacheCreation?: number }

/** 旁路请求的结果：text = 模型产出的摘要（无效内容由调用方按空处理）；reason = 未成的原因类别 */
export interface CheckpointOutcome {
  text: string | null
  usage?: CheckpointUsage
  reason?: 'timeout' | 'failed' | 'empty'
  detail?: string
}

export type CheckpointRequest = (prompt: string, signal: { aborted: boolean }) => Promise<CheckpointOutcome | null>

/** 摘要输入的事件面（内核 SessionEvent 的结构子集——折叠区间的事件引用直接可传） */
export type CheckpointEvent = Pick<SessionEvent, 'seq' | 'kind'> & { turnId?: string; payload?: unknown; meta?: unknown }

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…（截断，原长 ${s.length} 字符）` : s)
const textOf = (v: unknown): string => {
  if (typeof v === 'string') return v
  try { return JSON.stringify(v) ?? '' } catch { return String(v) }
}

/**
 * 单条事件渲染为检查点记录行；不进记录的事件（usage / system 叙事 / thinking / 前序摘要等）= null。
 * pruned = 该结果已被修剪（链上有 tool/prune 指向它）——原文很长，保留首尾两段。
 */
export function renderCheckpointLine(e: CheckpointEvent, pruned = false): string | null {
  const p = (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? e.payload : {}) as Record<string, unknown>
  const t = e.turnId ?? ''
  switch (e.kind) {
    case 'user':
      return `【用户·${t}】${clip(textOf(e.payload), 3000)}`
    case 'assistant':
      return typeof e.payload === 'string' && e.payload.trim() ? `【助手·${t}】${clip(e.payload, 2000)}` : null
    case 'toolCall':
      return `【工具调用·${t}】${String(p['tool'] ?? '?')} ${clip(textOf(p['args'] ?? null), 1200)}`
    case 'toolResult': {
      if (p['error'] !== undefined) return `【工具结果·${t}】错误：${clip(textOf(p['error']), 1200)}`
      const r = textOf(p['result'])
      return pruned && r.length > 1400
        ? `【工具结果·${t}】${r.slice(0, 700)}…（中段已省略，原长 ${r.length} 字符）…${r.slice(-600)}`
        : `【工具结果·${t}】${clip(r, 1200)}`
    }
    case 'turnEnd': {
      const meta = (e.meta && typeof e.meta === 'object' ? e.meta : {}) as Record<string, unknown>
      const detail = typeof meta['detail'] === 'string' ? `：${clip(meta['detail'], 200)}` : ''
      return `【回合收口·${t}】${String(meta['reason'] ?? '?')}${detail}`
    }
    default:
      return null
  }
}

/**
 * 折叠区间 → 摘要输入的执行记录（纯函数）。总量不超封顶 = 全量；超封顶 = 开头（最初的用户请求）+ 结尾
 * （最近的工作），中间按整行省略并写明省略量。无任何可进记录的事件 = 空串（调用方不做摘要请求）。
 */
export function renderCheckpointTranscript(
  events: readonly CheckpointEvent[],
  budget = CHECKPOINT_TRANSCRIPT_CHARS,
  headKeep = CHECKPOINT_HEAD_KEEP_CHARS,
): string {
  const pruned = new Set<number>()
  for (const e of events) {
    const p = (e.payload ?? null) as { type?: unknown; targets?: Array<{ seq?: unknown }> } | null
    if (e.kind === 'system' && p?.type === 'tool/prune') for (const t of p.targets ?? []) if (typeof t?.seq === 'number') pruned.add(t.seq)
  }
  const lines: string[] = []
  for (const e of events) {
    const line = renderCheckpointLine(e, pruned.has(e.seq))
    if (line !== null) lines.push(line)
  }
  if (lines.length === 0) return ''
  const full = lines.join('\n')
  if (full.length <= budget) return full
  const tailBudget = budget - headKeep - OMISSION_RESERVE_CHARS
  let head = ''
  let i = 0
  while (i < lines.length && head.length + lines[i]!.length + 1 <= headKeep) { head += (head ? '\n' : '') + lines[i]!; i++ }
  let tail = ''
  let j = lines.length - 1
  while (j >= i && tail.length + lines[j]!.length + 1 <= tailBudget) { tail = lines[j]! + (tail ? '\n' : '') + tail; j-- }
  const omitted = j - i + 1
  return `${head}\n…（中间省略 ${omitted} 条记录，约 ${full.length - head.length - tail.length} 字符）…\n${tail}`
}

/** 检查点摘要的提示词（固定八节 + DSH 压缩指令的三条规则；执行记录包在定界符内） */
export function buildCheckpointPrompt(transcript: string, meta: { turnId: string; foldedSteps: number; foldedEvents: number }): string {
  return [
    '你在为一次长任务执行生成「检查点摘要」。下面的执行记录即将从上下文中折叠掉，之后执行者只能看到你的摘要、看不到原始记录。请写一份让执行者能接着干下去的摘要。',
    '',
    '要求：',
    '1. 严格按固定八节输出，每节以「## 节名」起头，节名与顺序不得改动；没有内容的节写「（无）」。',
    '2. 保留确切的路径、命令、错误串、标识符与数值——照原样写，不要改写或概括掉。',
    '3. 如实记录用户的纠正与要求；记录里没有依据的不要推测，拿不准的写「未确认」。',
    '4. 不要逐字照搬大段原文，不要输出记录之外的内容、前言或结尾说明。',
    '5. 「当前工作」与「下一步」写清楚停在哪里、接着该做什么。',
    '',
    `八节：${CHECKPOINT_SECTIONS.join('、')}`,
    '',
    `本次折叠：回合 ${meta.turnId} 的前 ${meta.foldedSteps} 步，共 ${meta.foldedEvents} 条记录。`,
    '',
    '<执行记录>',
    transcript,
    '</执行记录>',
  ].join('\n')
}

/** 模型产出的归一化：非字符串 / 空 / 全空白 = null（调用方退回确定性摘要）；超长截顶并注明 */
export function checkpointTextOf(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const t = text.trim()
  if (!t) return null
  return t.length > CHECKPOINT_MAX_CHARS ? `${t.slice(0, CHECKPOINT_MAX_CHARS)}\n…（检查点摘要超长，已截断）` : t
}

/** 未采用模型摘要的原因（上屏用） */
export function describeCheckpointFailure(outcome: CheckpointOutcome | null, timeoutMs = CHECKPOINT_TIMEOUT_MS): string {
  if (!outcome || outcome.reason === 'timeout') return `摘要请求超时（${Math.round(timeoutMs / 1000)} 秒）`
  if (outcome.reason === 'failed') return `摘要请求失败${outcome.detail ? `：${outcome.detail.slice(0, 200)}` : ''}`
  return '模型未返回有效内容' // reason 'empty'，或请求返回了文本但归一化后为空（全空白）
}
