/**
 * 0.30.0 批 E（ZS-16）：会话文件变更摘要——纯投影（零新事实源）。
 *
 * 事实源 = 链上 fs_write / fs_delete 的成功结果（toolCall → 同 id 的 toolResult 且 result.ok === true）：
 *  - 写前有备份（result.backup.path）= 覆盖；无备份 = 新建；fs_delete = 删除；
 *  - 每次成功变更各记一条（同文件多次写 = 多条，各带自己的 seq 作为 diff / 还原锚）；
 *  - 回合级（turnId）与会话级共用本派生；B3 工具组「修改 N 个文件」也按它计数（去重文件数）。
 * 面外：bash_run 写出的文件（结果里没有文件事实）、子 Agent 子链。
 * 输入既可是链事件（SessionEventDTO），也可是工具卡投影出的调用 / 结果记录（ChatStream 分组用）。
 */
import type { FileChangeKind, SessionEventDTO } from '../shared/ipc-contract.ts'
import type { ToolCard } from './chat-items.ts'
import { pathKey } from './generated-files.ts'

export type { FileChangeKind }

export interface FileChange {
  /** 路径归一键（分隔符 / 前导 ./ 归一；同一文件的不同写法并成一条） */
  key: string
  /** 模型给出的路径原样 */
  path: string
  kind: FileChangeKind
  tool: 'fs_write' | 'fs_delete'
  turnId: string
  callId: string
  /** toolCall 链 seq */
  callSeq: number
  /** toolResult 链 seq（diff / 还原入参锚） */
  seq: number
  /** after 字节数（写入回执 bytes / 删除前 deletedBytes；缺席 = null） */
  bytes: number | null
  /** after 指纹（写入 sha256 / 删除前 deletedSha256；老链缺席 = null） */
  sha256: string | null
  /** 写前备份件位置（新建 = null） */
  backupPath: string | null
  backupBytes: number | null
}

/** 调用 / 结果记录（链事件或工具卡投影皆可归一为此形） */
export interface ChangeSource {
  kind: 'toolCall' | 'toolResult'
  seq: number
  turnId?: string
  id: string
  tool?: string
  args?: unknown
  result?: unknown
  error?: unknown
}

const isEvent = (x: SessionEventDTO | ChangeSource): x is SessionEventDTO => (x as SessionEventDTO).payload !== undefined && typeof (x as SessionEventDTO).kind === 'string'

/** 链事件 → 调用 / 结果记录（只留 fs_write / fs_delete 的调用与全部结果） */
export function changeSourceOfEvent(e: SessionEventDTO): ChangeSource | null {
  if (e.kind !== 'toolCall' && e.kind !== 'toolResult') return null
  const p = (e.payload ?? {}) as Record<string, unknown>
  const id = String(p['id'] ?? '')
  if (!id) return null
  const tool = p['tool']
  return {
    kind: e.kind,
    seq: e.seq,
    turnId: e.turnId,
    id,
    ...(typeof tool === 'string' ? { tool } : {}),
    ...(p['args'] !== undefined ? { args: p['args'] } : {}),
    ...(p['result'] !== undefined ? { result: p['result'] } : {}),
    ...(p['error'] !== undefined ? { error: p['error'] } : {}),
  }
}

/** 工具卡 → 调用 / 结果记录（结果字符串为链上 JSON；无结果 = 仅调用） */
export function changeSourceOfCard(card: ToolCard): ChangeSource[] {
  const out: ChangeSource[] = [{ kind: 'toolCall', seq: card.seq, turnId: card.turnId, id: card.callId, tool: card.tool, args: card.args }]
  if (card.result !== null || card.error !== null) {
    let result: unknown
    if (card.result !== null) {
      try {
        result = JSON.parse(card.result)
      } catch {
        result = undefined
      }
    }
    out.push({
      kind: 'toolResult',
      seq: card.seq,
      turnId: card.turnId,
      id: card.callId,
      tool: card.tool,
      ...(result !== undefined ? { result } : {}),
      ...(card.error !== null ? { error: card.error } : {}),
    })
  }
  return out
}

const normalize = (input: readonly (SessionEventDTO | ChangeSource)[]): ChangeSource[] => {
  const out: ChangeSource[] = []
  for (const x of input) {
    if (isEvent(x)) {
      const s = changeSourceOfEvent(x)
      if (s) out.push(s)
    } else out.push(x)
  }
  return out
}

/** 成功变更清单（链序） */
export function fileChangesOf(input: readonly (SessionEventDTO | ChangeSource)[]): FileChange[] {
  const calls = new Map<string, { tool: 'fs_write' | 'fs_delete'; path: string; turnId: string; seq: number }>()
  const changes: FileChange[] = []
  for (const s of normalize(input)) {
    if (s.kind === 'toolCall') {
      if (s.tool !== 'fs_write' && s.tool !== 'fs_delete') continue
      const tool = s.tool
      const args = s.args != null && typeof s.args === 'object' ? (s.args as Record<string, unknown>) : null
      const raw = args?.['path']
      if (typeof raw !== 'string' || !raw) continue
      calls.set(s.id, { tool, path: raw, turnId: s.turnId ?? '', seq: s.seq })
      continue
    }
    const call = calls.get(s.id)
    if (!call) continue
    const result = s.result
    if (s.error != null || result == null || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true) continue
    const r = result as { path?: unknown; bytes?: unknown; deletedBytes?: unknown; sha256?: unknown; deletedSha256?: unknown; backup?: unknown }
    const rawPath = typeof r.path === 'string' && r.path ? r.path : call.path
    const backup = r.backup != null && typeof r.backup === 'object' ? (r.backup as { path?: unknown; bytes?: unknown }) : null
    const backupPath = typeof backup?.path === 'string' && backup.path ? backup.path : null
    const kind: FileChangeKind = call.tool === 'fs_delete' ? 'delete' : backupPath ? 'modify' : 'create'
    changes.push({
      key: pathKey(rawPath),
      path: rawPath,
      kind,
      tool: call.tool,
      turnId: call.turnId,
      callId: s.id,
      callSeq: call.seq,
      seq: s.seq,
      // after 字节数：写入回执 bytes / 删除前 deletedBytes
      bytes: typeof r.bytes === 'number' ? r.bytes : typeof r.deletedBytes === 'number' ? r.deletedBytes : null,
      sha256: typeof r.sha256 === 'string' ? r.sha256 : typeof r.deletedSha256 === 'string' ? r.deletedSha256 : null,
      backupPath,
      backupBytes: typeof backup?.bytes === 'number' ? backup.bytes : null,
    })
  }
  return changes
}

export interface ChangeStats {
  /** 去重文件数 */
  files: number
  created: number
  modified: number
  deleted: number
}

export function changeStatsOf(changes: readonly FileChange[]): ChangeStats {
  const keys = new Set<string>()
  let created = 0
  let modified = 0
  let deleted = 0
  for (const c of changes) {
    keys.add(c.key)
    if (c.kind === 'create') created++
    else if (c.kind === 'modify') modified++
    else deleted++
  }
  return { files: keys.size, created, modified, deleted }
}

export function changeStatsText(s: ChangeStats): string {
  if (s.files === 0) return '无文件变更'
  const parts = [`变更 ${s.files} 个文件`]
  if (s.created > 0) parts.push(`新建 ${s.created}`)
  if (s.modified > 0) parts.push(`覆盖 ${s.modified}`)
  if (s.deleted > 0) parts.push(`删除 ${s.deleted}`)
  return parts.join(' · ')
}

/** 回合 → 该回合的成功变更（链序；无变更的回合不进表） */
export function changesByTurn(changes: readonly FileChange[]): Map<string, FileChange[]> {
  const out = new Map<string, FileChange[]>()
  for (const c of changes) {
    const list = out.get(c.turnId)
    if (list) list.push(c)
    else out.set(c.turnId, [c])
  }
  return out
}
