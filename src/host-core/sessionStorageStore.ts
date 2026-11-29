/**
 * v0.20 批三 · 会话/日志存储全局数据根设置（缺省 null = 各工作区就地 .car/sessions/）
 *
 * 口径（2026-11-28 用户裁决：全局数据根 + 冻结原地）：
 *  - 存储 = `<userData>/session-storage.json`（browser-settings.json 独立设置事实先例）；
 *    原子写 tmp+rename；损坏回退出厂值并写回（不 fail-open）；
 *  - **get 每次读盘**——main 与 host-core（utilityProcess）双进程共读本文件，宿主无推送链，
 *    读盘 = 跨进程新鲜度唯一保障（browserStore 缓存态先例不适用：改道要求新会话即时生效）；
 *    文件 <1KB、读频 = 会话创建/列表/对账频度，代价可忽略；
 *  - dataRoot 变更时旧值入 dataRootHistory（**冻结原地语义**——历史根只读扫描在册，
 *    已有会话文件原地续写链不断，审计红线「JSONL 保留不销毁」零触碰）；
 *  - 恢复默认 = dataRoot: null（历史根保留在册——冻结会话仍需可达）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

export interface SessionStorageSettings {
  version: 1
  updatedAt: number
  /** 全局数据根（绝对路径；null = 缺省档：各工作区就地 .car/sessions/） */
  dataRoot: string | null
  /** 历史数据根（冻结原地——只读扫描在册；变更时旧值入册，去重保序，上限 50） */
  dataRootHistory: string[]
}

/** 历史根在册上限（用户动作频度天然有界——防御性封顶禁无界增长） */
const HISTORY_CAP = 50

export function factorySessionStorageSettings(): SessionStorageSettings {
  return { version: 1, updatedAt: Date.now(), dataRoot: null, dataRootHistory: [] }
}

export interface SessionStorageStore {
  get(): SessionStorageSettings
  set(patch: Partial<Pick<SessionStorageSettings, 'dataRoot'>>): SessionStorageSettings
}

export function createSessionStorageStore(userDataDir: string): SessionStorageStore {
  const file = resolve(userDataDir, 'session-storage.json')
  function load(): SessionStorageSettings {
    if (!existsSync(file)) return factorySessionStorageSettings()
    try {
      return sanitize(JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionStorageSettings>)
    } catch {
      const factory = factorySessionStorageSettings()
      persist(factory)
      return factory
    }
  }
  function normalizeRoot(raw: unknown): string | null {
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    if (!trimmed) return null
    if (!isAbsolute(trimmed)) return null
    return resolve(trimmed)
  }
  /** set 路径校验（fail-visible——相对路径显式拒绝，禁静默降级 null） */
  function normalizeRootStrict(raw: unknown): string | null {
    if (raw === null || raw === undefined) return null
    if (typeof raw !== 'string' || !raw.trim()) return null
    if (!isAbsolute(raw.trim())) {
      throw new Error(`CAR-E-DESKTOP: 数据根必须是绝对路径（收到：${raw.slice(0, 120)}）`)
    }
    return resolve(raw.trim())
  }
  function sanitize(raw: Partial<SessionStorageSettings>): SessionStorageSettings {
    const dataRoot = normalizeRoot(raw.dataRoot)
    const seen = new Set<string>()
    const history: string[] = []
    const list = Array.isArray(raw.dataRootHistory) ? raw.dataRootHistory : []
    for (const item of list) {
      const root = normalizeRoot(item)
      if (root === null || seen.has(root)) continue
      seen.add(root)
      history.push(root)
      if (history.length >= HISTORY_CAP) break
    }
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
      dataRoot,
      dataRootHistory: history,
    }
  }
  function persist(next: SessionStorageSettings): void {
    mkdirSync(userDataDir, { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file)
  }
  return {
    // 读盘直读（无缓存）——双进程共读下跨进程新鲜度唯一保障（口径见文件头）
    get: () => load(),
    set(patch) {
      const current = load()
      const nextRoot = 'dataRoot' in patch ? normalizeRootStrict(patch.dataRoot) : current.dataRoot
      // 活动根出册（旧根入册 + 新根从历史剔除——历史 = 「曾用且非当前」）
      const history = current.dataRootHistory.filter((h) => h !== nextRoot)
      // 变更时旧值入册（冻结原地——旧根下已有会话文件须保持可达）；置顶保序
      if (nextRoot !== current.dataRoot && current.dataRoot !== null && current.dataRoot !== nextRoot) {
        const idx = history.indexOf(current.dataRoot)
        if (idx >= 0) history.splice(idx, 1)
        history.unshift(current.dataRoot)
      }
      const state = sanitize({
        version: 1,
        updatedAt: Date.now(),
        dataRoot: nextRoot,
        dataRootHistory: history.slice(0, HISTORY_CAP),
      })
      persist(state)
      return state
    },
  }
}
