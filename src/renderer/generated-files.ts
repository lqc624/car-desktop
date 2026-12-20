/**
 * 会话生成文件（纯投影——0.28「会话生成的文件要显示出来，并且能点击在右边显示」）。
 *
 * 事实源 = 链上 fs_write 的成功结果（toolCall fs_write → 同 id 的 toolResult 且 result.ok === true：
 * 字节数 / sha256 随结果落链，写失败或被拒的不算）；之后被 fs_delete 成功删除的不列入。
 * 只读链、不碰文件系统——与待办面板同一口径（面板是展示投影，隐藏不影响链上事实）。
 * 面外：bash_run 写出的文件（工具结果里没有文件事实）、子 Agent 子链（子面白名单只有 fs_read）。
 */
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import { isDraftPath } from '../shared/draft-path.ts'

export interface GeneratedFile {
  /** 模型给出的路径原样（相对工作区或绝对）——打开时由 resolveViewerPath 按工作区根词法解析 */
  path: string
  bytes: number | null
  sha256: string | null
  /** 首次 / 最近一次成功写出的 toolResult seq */
  firstSeq: number
  lastSeq: number
  /** 最近一次成功写出的回合 */
  turnId: string
  /** 成功写出次数（覆写累计） */
  writes: number
  /** 草稿类路径（.tmp* / tmp.* / ~ 结尾等——与无进展判据同一词法表） */
  draft: boolean
}

/** 路径归一键（分隔符 / 前导 ./——同一文件的不同写法并成一条；不改大小写） */
export function pathKey(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
}

export function generatedFilesOf(events: readonly SessionEventDTO[]): GeneratedFile[] {
  interface Call { tool: string; path: string; turnId: string }
  const calls = new Map<string, Call>()
  const files = new Map<string, GeneratedFile>()
  const record = (p: Record<string, unknown>): void => {
    const id = String(p['id'] ?? '')
    if (!id) return
    const result = p['result']
    const ok = p['error'] == null && result != null && typeof result === 'object' && (result as { ok?: unknown }).ok === true
    if (!ok) return
    const call = calls.get(id)
    if (!call) return
    const r = result as { path?: unknown; bytes?: unknown; sha256?: unknown }
    const rawPath = typeof r.path === 'string' && r.path ? r.path : call.path
    const key = pathKey(rawPath)
    const seq = p['seq'] as number
    if (call.tool === 'fs_delete') {
      files.delete(key)
      return
    }
    const prev = files.get(key)
    if (prev) {
      files.set(key, {
        ...prev,
        path: rawPath,
        bytes: typeof r.bytes === 'number' ? r.bytes : prev.bytes,
        sha256: typeof r.sha256 === 'string' ? r.sha256 : prev.sha256,
        lastSeq: seq,
        turnId: call.turnId,
        writes: prev.writes + 1,
      })
      return
    }
    files.set(key, {
      path: rawPath,
      bytes: typeof r.bytes === 'number' ? r.bytes : null,
      sha256: typeof r.sha256 === 'string' ? r.sha256 : null,
      firstSeq: seq,
      lastSeq: seq,
      turnId: call.turnId,
      writes: 1,
      draft: isDraftPath(rawPath),
    })
  }
  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, unknown>
    if (e.kind === 'toolCall') {
      const tool = String(p['tool'] ?? '')
      if (tool !== 'fs_write' && tool !== 'fs_delete') continue
      const args = p['args']
      const raw = args != null && typeof args === 'object' ? (args as { path?: unknown }).path : undefined
      if (typeof raw !== 'string' || !raw) continue
      calls.set(String(p['id'] ?? ''), { tool, path: raw, turnId: e.turnId })
    } else if (e.kind === 'toolResult') {
      record({ ...p, seq: e.seq })
    }
  }
  return [...files.values()].sort((a, b) => a.firstSeq - b.firstSeq)
}

/** 展示序：正式产出在前、草稿在后（各自保持首次写出的先后） */
export function sortForDisplay(files: readonly GeneratedFile[]): GeneratedFile[] {
  return [...files].sort((a, b) => Number(a.draft) - Number(b.draft) || a.firstSeq - b.firstSeq)
}
