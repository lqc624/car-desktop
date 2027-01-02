/**
 * DL 批（DL-1 / DL-3 / DL-4）· 交付登记表持久化——《桌面端交付层与超时结果补发-详细设计-2026-12-28》§3
 *
 * 口径：
 *  - **登记 = 显式**（回合提交方 / 未来 IM 宿主登记「这个意图的终态文字该送去哪」）；无登记 = 现状行为不变；
 *  - 条目状态机：pending → delivered（恰好一次）| gave-up（明确失败 ×3 / 结果不确定 / 链上无此提交）| expired（/stop、解绑、surface 注销）；
 *    delivered / gave-up / expired 均为终态，不再自动重试（宁可漏发不可重发）；
 *  - 持久化 = `<userData>/delivery/registry.json`（JSON store 血统，同 wakeupStore / continuationStore）；原子写
 *    tmp+rename；损坏回退出厂值（不 fail-open）。坏条目（字段缺失 / 非法状态）加载时丢弃——坏条目不得被补发；
 *  - 判重键 = (surfaceId, chatKey, runId)：由 delivery.ts 的补发逻辑保证同键至多 delivered 一次；本文件只存。
 *  - 纯函数判定与存储分离（spec 手法沿 opts.now 时钟注入先例）；版本化以便后续迁移。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export type DeliveryState = 'pending' | 'delivered' | 'gave-up' | 'expired'

export interface DeliveryEntry {
  deliveryId: string
  /** 投递面 id（SurfaceAdapter.id；本批唯一在册实现 = desktop-notify） */
  surfaceId: string
  /** 面内外键（IM = 聊天 / 线程键；桌面通知面 = 会话键）——与 surfaceId、runId 组成判重键 */
  chatKey: string
  sessionId: string
  /** 会话所属工作区（登记时已知则带——会话未打开时从盘上回读链定位文件用） */
  workspaceId?: string
  /** Run id（= 首个回合的 turnId）——终态判定挂 Run 收口（DL-4） */
  runId: string
  /** 可选的提交锚点回合（登记时已知；缺省用 runId 作锚） */
  turnId?: string
  createdAt: number
  state: DeliveryState
  attempts: number
  /** 最后一次发送结果（审计面；unknown = 结果不确定——停试依据） */
  lastResult?: 'sent' | 'failed' | 'unknown'
  /** 终态落定时刻（delivered / gave-up / expired） */
  settledAt?: number
  /** 终态附注（停试原因 / 失效原因——审计面，不外发） */
  note?: string
}

export interface DeliveryStore {
  list(): DeliveryEntry[]
  get(deliveryId: string): DeliveryEntry | null
  /** 按 id 查同键（surfaceId, chatKey, runId）条目——登记幂等用 */
  findByKey(surfaceId: string, chatKey: string, runId: string): DeliveryEntry | null
  upsert(entry: DeliveryEntry): void
  remove(deliveryId: string): void
}

export const deliveryKeyOf = (e: { surfaceId: string; chatKey: string; runId: string }): string =>
  JSON.stringify([e.surfaceId, e.chatKey, e.runId])

const STATES: ReadonlySet<string> = new Set<DeliveryState>(['pending', 'delivered', 'gave-up', 'expired'])

/** 单条目形状校验：坏条目丢弃（禁把字段残缺的条目拿去补发） */
function sanitizeEntry(v: unknown): DeliveryEntry | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const r = v as Record<string, unknown>
  for (const k of ['deliveryId', 'surfaceId', 'chatKey', 'sessionId', 'runId'] as const) {
    if (typeof r[k] !== 'string' || !(r[k] as string)) return null
  }
  if (typeof r['createdAt'] !== 'number' || !Number.isFinite(r['createdAt'])) return null
  if (typeof r['state'] !== 'string' || !STATES.has(r['state'])) return null
  if (typeof r['attempts'] !== 'number' || !Number.isInteger(r['attempts']) || r['attempts'] < 0) return null
  const out: DeliveryEntry = {
    deliveryId: r['deliveryId'] as string,
    surfaceId: r['surfaceId'] as string,
    chatKey: r['chatKey'] as string,
    sessionId: r['sessionId'] as string,
    runId: r['runId'] as string,
    ...(typeof r['workspaceId'] === 'string' && r['workspaceId'] ? { workspaceId: r['workspaceId'] } : {}),
    ...(typeof r['turnId'] === 'string' && r['turnId'] ? { turnId: r['turnId'] } : {}),
    createdAt: r['createdAt'],
    state: r['state'] as DeliveryState,
    attempts: r['attempts'],
  }
  const lr = r['lastResult']
  if (lr === 'sent' || lr === 'failed' || lr === 'unknown') out.lastResult = lr
  if (typeof r['settledAt'] === 'number' && Number.isFinite(r['settledAt'])) out.settledAt = r['settledAt']
  if (typeof r['note'] === 'string' && r['note']) out.note = r['note'].slice(0, 500)
  return out
}

interface FileShape { version: 1; updatedAt: number; entries: DeliveryEntry[] }

export function createDeliveryStore(userDataDir: string): DeliveryStore {
  const dir = path.join(userDataDir, 'delivery')
  const file = path.join(dir, 'registry.json')
  let entries = new Map<string, DeliveryEntry>()
  let loaded = false

  function persist(): void {
    mkdirSync(dir, { recursive: true })
    const shape: FileShape = { version: 1, updatedAt: Date.now(), entries: [...entries.values()] }
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(shape, null, 2), 'utf8')
    renameSync(tmp, file)
  }
  function load(): void {
    if (loaded) return
    loaded = true
    entries = new Map()
    if (!existsSync(file)) return
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      persist() // 损坏 → 回空表并写回（不 fail-open：残缺登记不得被补发）
      return
    }
    const list = raw && typeof raw === 'object' && Array.isArray((raw as FileShape).entries) ? (raw as FileShape).entries : []
    const seen = new Set<string>()
    for (const item of list) {
      const e = sanitizeEntry(item)
      if (!e || seen.has(e.deliveryId)) continue
      seen.add(e.deliveryId)
      entries.set(e.deliveryId, e)
    }
  }

  return {
    list: () => {
      load()
      return [...entries.values()].map((e) => ({ ...e }))
    },
    get: (deliveryId) => {
      load()
      const e = entries.get(deliveryId)
      return e ? { ...e } : null
    },
    findByKey: (surfaceId, chatKey, runId) => {
      load()
      const k = deliveryKeyOf({ surfaceId, chatKey, runId })
      for (const e of entries.values()) if (deliveryKeyOf(e) === k) return { ...e }
      return null
    },
    upsert: (entry) => {
      load()
      entries.set(entry.deliveryId, { ...entry })
      persist()
    },
    remove: (deliveryId) => {
      load()
      if (entries.delete(deliveryId)) persist()
    },
  }
}
