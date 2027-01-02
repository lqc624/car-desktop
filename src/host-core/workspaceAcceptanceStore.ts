/**
 * VB2 批 · 工作区级独立验收开关（用户令「工作区独立验收开关」，2027-01-02）
 *
 * 口径：
 *  - 契约的**文件类来源**（第 2 级技能随附 `.car/capabilities/<id>.GOALS.md` / 第 3 级工作区默认 `.car/GOALS.md`）
 *    须本工作区显式开启才生效——这些文件是工作区内容，执行者也能写；「全局开关 + 文件存在即生效」等于让仓库里的
 *    一个文件决定要不要跑验收。会话显式条件（第 1 级，用户在面板里写的）只受全局开关管；
 *  - 全局 `continuationSettings.acceptance.enabled` 仍是总闸（缺省关）；本开关是第二道（缺省关）——两道都开，
 *    文件类来源才进验收门；
 *  - 存储 = `<userData>/acceptance-workspaces.json`（workspaceId → true；端侧元数据不落链——Q-ZS4 口径）；
 *    原子写 tmp+rename；损坏 / 版本不符回空表并写回（不 fail-open 到开启态）+ console 留痕。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

interface FileShape { version: 1; updatedAt: number; workspaces: Record<string, true> }

export interface WorkspaceAcceptanceStore {
  isEnabled(workspaceId: string): boolean
  /** 开 = 登记；关 = 删条目（关闭态不落盘痕迹） */
  set(workspaceId: string, enabled: boolean): boolean
  /** 已开启的工作区 id（链序 = 登记序；测试 / 诊断面） */
  list(): string[]
}

export function createWorkspaceAcceptanceStore(userDataDir: string): WorkspaceAcceptanceStore {
  const file = path.join(userDataDir, 'acceptance-workspaces.json')
  function persist(): void {
    mkdirSync(userDataDir, { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), workspaces: state } satisfies FileShape, null, 2), 'utf8')
    renameSync(tmp, file)
  }
  /** 读盘：不存在 / 合法 = 表；损坏 / 版本不符 = null（调用方回空表并写回） */
  function load(): Record<string, true> | null {
    if (!existsSync(file)) return {}
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<FileShape>
      if (raw.version !== 1 || !raw.workspaces || typeof raw.workspaces !== 'object' || Array.isArray(raw.workspaces)) throw new Error('形态不符')
      const out: Record<string, true> = {}
      for (const [k, v] of Object.entries(raw.workspaces)) if (v === true && k) out[k] = true
      return out
    } catch (err) {
      console.error('[host] acceptance-workspaces.json 损坏或版本不符，回退全关：', err instanceof Error ? err.message : err)
      return null
    }
  }
  const loaded = load()
  const state: Record<string, true> = loaded ?? {}
  if (loaded === null) persist()
  return {
    isEnabled: (workspaceId) => state[workspaceId] === true,
    set: (workspaceId, enabled) => {
      if (!/^[a-z0-9-]+$/i.test(workspaceId) || workspaceId.length > 128) throw new Error(`CAR-E-DESKTOP: 工作区 id 非法（${workspaceId.slice(0, 32)}）`)
      if (enabled) state[workspaceId] = true
      else delete state[workspaceId]
      persist()
      return enabled
    },
    list: () => Object.keys(state),
  }
}
