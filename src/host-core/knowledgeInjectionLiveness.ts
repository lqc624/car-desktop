/**
 * LX-0（0.34.1 · LiveX Wiki 借鉴 LXD-1~5）：知识注入的存活判定——「模型此刻看得见的上下文」才是有效注入。
 *
 * 缺陷形态（探针 poc-lx-knowledge-probe P-3 / P-4 坐实）：prepareTurn 的判重一律查「append-only 链上
 * 历史上是否注入过」，而常规压缩会把首个 system 之后、保护段之前的字符串 system 行全部折叠出模型视野
 * （内核缺省摘要器不收 system 行——内容也不进摘要）。记忆索引 / 00 总览回流 / @页引用 / 能力引用 /
 * 附件全文 / persona / 用户画像在一次压缩之后集体静默消失，此后每一轮都不补。
 *
 * 判活真值 = 内核投影：SessionLog.deriveMessages() 里的字符串 system 消息集合（常规压缩 compactedUpTo /
 * 回合内压缩 kept / K-5 前序摘要合并 / 排队输入锚定全由内核自己算）。本模块只读调用其结果，不复制、
 * 不重算任何折叠规则——永不与内核投影漂移。deriveMessages 的 activeTurnId 只参与他回合 user 事件的
 * 过滤，对 system 面零影响，故此处不传。
 *
 * 统一规则：某注入面**最近一条**注入行的正文仍在存活集合里 → 走该面原有判据（一字不改）；不在（已被
 * 折叠，或从未注入）→ 重注当前最新文本。折叠是前缀式的（常规 = 连续区间；回合内 = 上一个 turnEnd 之前
 * 的常驻行），同面更早的注入行不可能比最近一条活得更久——只看最近一条即充分。链上没有 compact 的
 * 一切场景，每条注入行都在存活集合中，恒走原判据（未压缩 = 逐字节零漂移）。
 */
import type { SessionEvent, SessionLog } from '@lqc123qwe/car-runtime'

/** 注入行 meta（kind=system + meta.injection） */
export type InjectionMeta = Record<string, unknown>

const metaOf = (e: SessionEvent): InjectionMeta => e.meta ?? {}

/** 当前模型可见投影中，字符串 system 注入文本的精确集合 */
export function liveSystemTextSet(log: Pick<SessionLog, 'deriveMessages'>): Set<string> {
  const out = new Set<string>()
  for (const m of log.deriveMessages()) {
    if (m.role === 'system' && typeof m.content === 'string') out.add(m.content)
  }
  return out
}

/** 注入面匹配器：meta.injection === key（或多键之一）；给出 op 时再约束 meta.op（add / remove 补偿事件不算注入行） */
export function injectionMatcher(key: string | readonly string[], op?: string): (meta: InjectionMeta) => boolean {
  return (meta) => {
    const inj = meta['injection']
    const hit = typeof inj === 'string' && (typeof key === 'string' ? inj === key : key.includes(inj))
    return hit && (op === undefined || meta['op'] === op)
  }
}

/** 某注入面链序最后一条注入行；无 = undefined */
export function lastInjectionEvent(events: readonly SessionEvent[], match: (meta: InjectionMeta) => boolean): SessionEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind === 'system' && match(metaOf(e))) return e
  }
  return undefined
}

/** 注入面存活：最近一条注入行的正文仍在模型可见投影里；从未注入 = false */
export function injectionAlive(live: ReadonlySet<string>, last: SessionEvent | undefined): boolean {
  return last !== undefined && live.has(String(last.payload ?? ''))
}

/**
 * 某注入面「存活的最近一条注入行」——判重的统一入口：拿到即走该面原判据，undefined 即重注当前最新文本。
 * （等价于 injectionAlive(live, lastInjectionEvent(...)) 的一步形态，供调用方免做非空断言。）
 */
export function lastLiveInjection(
  events: readonly SessionEvent[],
  live: ReadonlySet<string>,
  match: (meta: InjectionMeta) => boolean,
): SessionEvent | undefined {
  const last = lastInjectionEvent(events, match)
  return injectionAlive(live, last) ? last : undefined
}

/** 按键维度的存活集合（附件按 path）：同键任一注入行存活即视为未折叠——未折叠时调用方零额外 IO */
export function liveInjectionKeys(
  events: readonly SessionEvent[],
  live: ReadonlySet<string>,
  match: (meta: InjectionMeta) => boolean,
  keyOf: (meta: InjectionMeta) => string,
): Set<string> {
  const out = new Set<string>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const meta = metaOf(e)
    if (match(meta) && live.has(String(e.payload ?? ''))) out.add(keyOf(meta))
  }
  return out
}
