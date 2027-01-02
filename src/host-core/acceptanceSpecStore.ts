/**
 * VB 批（Q-VB-6）· 会话级显式验收契约持久化——契约来源第 1 级（《桌面端独立验收器与续轮边界守卫-详细设计》§5.1）
 *
 * 口径：
 *  - 用户在会话里写明的验收条件（端侧元数据，不落链——Q-ZS4 口径；进验收门时才以 acceptance/spec 冻结落链）；
 *  - 优先级高于工作区默认 `.car/GOALS.md`；清空 = 回落到工作区默认（或无契约）；
 *  - 存储 = `<userData>/acceptance-specs.json`（sessionId → 原文）；原子写 tmp+rename；损坏回空表并写回（不 fail-open）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 单会话契约原文上限（字符）——验收提示词要带全文，过长本身就是坏契约 */
export const ACCEPTANCE_SPEC_MAX_CHARS = 20_000

interface FileShape { version: 1; updatedAt: number; specs: Record<string, string> }

export interface AcceptanceSpecStore {
  get(sessionId: string): string | null
  /** text = null / 空白 = 清除 */
  set(sessionId: string, text: string | null): string | null
}

export function createAcceptanceSpecStore(userDataDir: string): AcceptanceSpecStore {
  const file = path.join(userDataDir, 'acceptance-specs.json')
  let state = load()
  function persist(): void {
    mkdirSync(userDataDir, { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: Date.now(), specs: state } satisfies FileShape, null, 2), 'utf8')
    renameSync(tmp, file)
  }
  function load(): Record<string, string> {
    if (!existsSync(file)) return {}
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<FileShape>
      const specs = raw.specs
      if (!specs || typeof specs !== 'object' || Array.isArray(specs)) return {}
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(specs)) if (typeof v === 'string' && v.trim()) out[k] = v.slice(0, ACCEPTANCE_SPEC_MAX_CHARS)
      return out
    } catch {
      state = {}
      persist()
      return state
    }
  }
  return {
    get: (sessionId) => state[sessionId] ?? null,
    set: (sessionId, text) => {
      const t = text?.trim() ?? ''
      if (t) state[sessionId] = text!.slice(0, ACCEPTANCE_SPEC_MAX_CHARS)
      else delete state[sessionId]
      persist()
      return state[sessionId] ?? null
    },
  }
}
