/**
 * FR-1（清单 H20 = A 立项小批，2027-01-02 用户令「开工」）· 能力面链上版本栈与回滚判定（纯函数面）
 *
 * 修的缺陷（FlashRSI §4.2）：能力 edit 覆盖写无历史副本、delete 直接 unlink 无 undelete 入口；链上只记
 * 「发生过编辑 / 删除」（capability/edit = {id,name,status}、capability/delete = {id}），不记「内容是什么」
 * ——service.ts 注释声称「memory CRUD 同款链同源」，与实现不同款（记忆面 payload 带 before/after 全文 = 恢复数据源）。
 *
 * 口径（与内核 MemoryStore「链即版本库」/ LX-3 RepoWiki 页版本栈同构——不借 git、不建 versions 目录）：
 *  - 变更叙事携带全文：capability/write 增 after（初版）；capability/edit 增 before/after；capability/delete 增 before
 *    （被删条目全文，同 memory/delete 携带被删正文先例）；回滚本身落 capability/rollback { op:'rollback', fromSeq,
 *    before, after } 补偿叙事——**不改写已落链事件**（append-only）；
 *  - 对象 payload 恒不被模型看见（deriveMessages 对非字符串 system 事件直接跳过）——正文只占审计链、零上下文占用；
 *  - **链上版本栈重放**（MemoryStore #rebuildStates 同构）：按 seq 序重放该 id 的变更叙事——write / edit → push
 *    present；delete → push absent；**rollback → pop**（单步时间回退的重放同构：调用时回退一步、重放时同样回退一步，
 *    pop 后栈顶即当前有效状态；连续 rollback 逐版本回走）。栈底恒为 write 初始版；
 *  - **版本作用域 = 当前会话链**（Q-LX3「仅当前会话链」裁决同边界）：只扫当前会话链上的变更叙事；跨会话历史不承诺，
 *    超界 fail-visible 明示去编辑所属会话；
 *  - 回滚 = 回退到栈顶的前一状态（present → 原子写回快照；absent → 删文件 = 回退到删除态）；fromSeq 显式指定时须等于
 *    栈顶来源 seq（防 UI 竞态回滚错对象）；栈长 < 2 = 已处初始版本（write 不可回滚——撤销新建走 capability:delete）；
 *  - **回滚安全判据**（LX-3 同款，比 MemoryStore 更强）：当前盘面条目必须等于栈顶状态（规范化 JSON sha256）——否则 =
 *    记录之后又被外部 / 手工 / 其它会话改过 → 默认拒绝（防吞未入链改动）；
 *  - 旧形态记录（FR-1 之前的链：变更叙事无 after 正文）→ 栈顶状态无快照、无法判定盘面一致 → 不可回滚（不猜内容）；
 *  - 快照复用 validateCapabilityEntry 校验：损坏 / spec 超限沿用既有 fail-visible，不新增豁免。
 */
import { createHash } from 'node:crypto'
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import { validateCapabilityEntry, type CapabilityEntry } from './capabilities.ts'

export const CAPABILITY_ROLLBACK_TYPE = 'capability/rollback'
export type CapabilityChangeType = 'capability/write' | 'capability/edit' | 'capability/delete' | typeof CAPABILITY_ROLLBACK_TYPE
const CHANGE_TYPES = new Set<string>(['capability/write', 'capability/edit', 'capability/delete', CAPABILITY_ROLLBACK_TYPE])

/** 版本栈的一个状态：来源事件 seq + present（false = 删除态）+ 该状态的完整快照（旧形态记录 = null） */
export interface CapabilityState {
  seq: number
  present: boolean
  entry: CapabilityEntry | null
}

function snapshotOf(v: unknown): CapabilityEntry | null {
  if (!v || typeof v !== 'object') return null
  try {
    return validateCapabilityEntry(v)
  } catch {
    return null
  }
}

/** 当前会话链上某条目的版本栈（seq 序重放；rollback = pop） */
export function capabilityStatesOf(events: readonly SessionEventDTO[], id: string): CapabilityState[] {
  const stack: CapabilityState[] = []
  for (const e of events) {
    if (e.kind !== 'system') continue
    const p = (e.payload ?? null) as Record<string, unknown> | null
    if (!p || typeof p !== 'object' || typeof p['type'] !== 'string' || !CHANGE_TYPES.has(p['type'])) continue
    if (p['id'] !== id) continue
    const type = p['type'] as CapabilityChangeType
    if (type === CAPABILITY_ROLLBACK_TYPE) {
      stack.pop() // 单步回退重放同构（栈空 pop 为坏链防御——正常链形不发生）
    } else if (type === 'capability/delete') {
      stack.push({ seq: e.seq, present: false, entry: null })
    } else {
      stack.push({ seq: e.seq, present: true, entry: snapshotOf(p['after']) })
    }
  }
  return stack
}

/** 条目规范化指纹（键排序 JSON 的 sha256；null = 不存在）——回滚安全判据用 */
export function capabilityEntrySha(entry: CapabilityEntry | null): string {
  if (!entry) return 'absent'
  const canonical = JSON.stringify(entry, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.keys(v).sort().reduce<Record<string, unknown>>((o, k) => { o[k] = (v as Record<string, unknown>)[k]; return o }, {})
      : v)
  return createHash('sha256').update(canonical).digest('hex')
}

export type CapabilityRollbackPlan =
  | { ok: true; fromSeq: number; before: CapabilityEntry | null; after: CapabilityEntry | null }
  | { ok: false; error: string }

/**
 * 回滚判定：回退到栈顶的前一状态。判据顺序 = 超界 → 初始版本 → 锚定匹配 → 栈顶快照完整 → 盘面一致 → 目标可恢复。
 * 返回 before = 当前盘面（补偿叙事用）、after = 将恢复的状态（null = 回退到删除态）。
 */
export function planCapabilityRollback(
  events: readonly SessionEventDTO[],
  id: string,
  disk: CapabilityEntry | null,
  opts: { toSeq?: number } = {},
): CapabilityRollbackPlan {
  const states = capabilityStatesOf(events, id)
  if (states.length === 0) {
    return { ok: false, error: `条目 ${id} 在当前会话链无变更记录（回滚范围 = 当前会话链，跨会话历史不承诺——请到编辑所属会话回滚）` }
  }
  if (states.length < 2) {
    return { ok: false, error: `条目 ${id} 已处初始版本（write seq=${states[0]!.seq}，无更早状态可回退——撤销新建请用 capability:delete）` }
  }
  const cur = states.at(-1)!
  const target = states.at(-2)!
  if (opts.toSeq !== undefined && opts.toSeq !== cur.seq) {
    return { ok: false, error: `toSeq=${opts.toSeq} 不是当前栈顶变更（栈顶 = seq ${cur.seq}）——只支持单步回退，请先回退后者` }
  }
  if (cur.present && !cur.entry) {
    return { ok: false, error: `seq ${cur.seq} 的变更未记录变更后正文（FR-1 之前的旧形态记录）——无法判定盘面一致性，不可回滚` }
  }
  if (capabilityEntrySha(disk) !== capabilityEntrySha(cur.entry)) {
    return { ok: false, error: `盘面条目与链上最近记录（seq ${cur.seq}）不一致——可能被外部 / 手工改动，默认拒绝（防吞未入链改动）` }
  }
  if (target.present && !target.entry) {
    return { ok: false, error: `目标状态（seq ${target.seq}）未记录正文（FR-1 之前的旧形态记录）——不可回滚，不猜内容` }
  }
  return { ok: true, fromSeq: cur.seq, before: disk, after: target.entry }
}

// ────────────── FR-1b（2027-01-02 用户令「FR-1 渲染层回滚按钮」）：版本面读模型 ──────────────
//
// 宿主 API（capability:rollback）已通到 window.car，但渲染层没有入口——版本栈看不见、删除态条目
// 在列表里消失（capability:list 读盘面）→ undelete 路径从 UI 不可达。本段只加**只读投影**：
//  - 一次读当前会话链上「有过变更的全部 id」（含已删除），逐 id 给版本栈 + 可回滚判据与原因；
//  - 判据不另立口径：canRollback / blockedReason 直接取 planCapabilityRollback（单一事实源），
//    盘面一致性取 capabilityEntrySha 对拍——UI 禁用态与宿主拒绝态同源，不出现「按钮能点但宿主拒」；
//  - 零写盘、零落链、零模型调用（对象 payload 不进投影的既有纪律不变）。

/** 版本行 = 重放后的一个状态（op = 产生该状态的变更类型；rollback 是 pop，不产生新状态） */
export interface CapabilityVersionRow {
  seq: number
  ts: number
  op: 'write' | 'edit' | 'delete'
  present: boolean
  /** 该状态的条目名（删除态取被删正文名；旧形态无正文 = null） */
  name: string | null
  /** 该状态规范正文字符数（无正文 = null） */
  chars: number | null
  /** 正文是否齐备：present 状态 = 有 after 全文（FR-1 之前的旧形态记录 = false）；absent 状态恒 true（回退到删除态不需正文） */
  snapshot: boolean
}

export interface CapabilityHistoryEntry {
  id: string
  /** 最近一个有正文的状态名（删除态取被删正文名；全为旧形态记录 = null） */
  name: string | null
  /** 版本栈深度（< 2 = 已处初始版本，不可回滚） */
  depth: number
  /** 栈顶来源 seq（回滚锚定入参 toSeq；无记录 = null） */
  topSeq: number | null
  topPresent: boolean
  diskPresent: boolean
  /** 盘面 == 栈顶状态（规范化 sha256 对拍）——false = 记录后被外部/手工改过 */
  diskMatchesTop: boolean
  canRollback: boolean
  /** 不可回滚的原因（canRollback = false 时非空；fail-visible，UI 直接显示） */
  blockedReason: string | null
  /** 本会话链上该 id 的回滚次数（rollback 叙事计数——栈已 pop，行里看不到） */
  rollbacks: number
  /** 版本栈（旧 → 新，重放序） */
  rows: CapabilityVersionRow[]
}

/**
 * 当前会话链的能力面版本读模型（纯函数；diskOf 注入盘面读取，零 IO 依赖）。
 * id 次序 = 链上首次出现序（稳定、可回放对拍）。
 */
export function capabilityHistoryOf(
  events: readonly SessionEventDTO[],
  diskOf: (id: string) => CapabilityEntry | null,
): CapabilityHistoryEntry[] {
  const ids: string[] = []
  const meta = new Map<number, { p: Record<string, unknown>; ts: number }>()
  const rollbacks = new Map<string, number>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const p = (e.payload ?? null) as Record<string, unknown> | null
    if (!p || typeof p !== 'object' || typeof p['type'] !== 'string' || !CHANGE_TYPES.has(p['type'])) continue
    const id = p['id']
    if (typeof id !== 'string') continue
    if (!ids.includes(id)) ids.push(id)
    meta.set(e.seq, { p, ts: e.ts })
    if (p['type'] === CAPABILITY_ROLLBACK_TYPE) rollbacks.set(id, (rollbacks.get(id) ?? 0) + 1)
  }
  return ids.map((id) => {
    const states = capabilityStatesOf(events, id)
    const top = states.at(-1) ?? null
    const disk = diskOf(id)
    const plan = planCapabilityRollback(events, id, disk)
    const rows: CapabilityVersionRow[] = states.map((s) => {
      const m = meta.get(s.seq)
      const type = m?.p['type']
      const op: CapabilityVersionRow['op'] = type === 'capability/write' ? 'write' : type === 'capability/edit' ? 'edit' : 'delete'
      // 删除态的展示名/字符数取被删正文（capability/delete.before）；present 态取该状态快照
      const shown = s.present ? s.entry : snapshotOf(m?.p['before'])
      return {
        seq: s.seq,
        ts: m?.ts ?? 0,
        op,
        present: s.present,
        name: shown?.name ?? null,
        chars: shown ? shown.spec.length : null,
        snapshot: s.present ? s.entry !== null : true,
      }
    })
    const named = [...rows].reverse().find((r) => r.name !== null)
    return {
      id,
      name: named?.name ?? null,
      depth: states.length,
      topSeq: top ? top.seq : null,
      topPresent: top ? top.present : false,
      diskPresent: disk !== null,
      diskMatchesTop: capabilityEntrySha(disk) === capabilityEntrySha(top ? top.entry : null),
      canRollback: plan.ok,
      blockedReason: plan.ok ? null : plan.error,
      rollbacks: rollbacks.get(id) ?? 0,
      rows,
    }
  })
}
