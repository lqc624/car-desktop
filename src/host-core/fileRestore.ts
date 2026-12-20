/**
 * 0.30.0 批 E（ZS-16）：文件变更审查——宿主侧纯函数核（IO 经注入，node 可测）。
 *
 * 证据面（零新事实源）：链上 `fs_write.args.content`（写后全文）+ 工具结果 `backup.path`（写前原件，
 * S3-S3 先保后变）+ 回执 `sha256` / `deletedSha256`（after 指纹）。
 *
 * 安全还原口径（设计 §8.3）：
 *  - 只还原文件，不回滚会话链（链是审计事实，永不倒带）；
 *  - 当前盘面必须恰为该次变更的 after（sha256 相等；删除 = 文件不存在）——否则 = 其后被外部 / 后续修改，
 *    默认拒，须逐项显式强制（`forced === true`，其它取值一律按非强制处理）；
 *  - 还原本身先保后变：对当前内容再备份一次（备份开关关闭而当前内容存在 → 拒：无处先保）；
 *  - 原件不可得 → 不可还原（新建写无写前备份 / 备份被 LRU 淘汰或移除 / 目录整树删除不在范围）；
 *  - bash / 外部进程产生的改动不在覆盖范围——它们的修改只会体现为「当前 ≠ after」的不安全判定，
 *    不对其做任何还原承诺。
 */
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { FileChangeKind, FileDiffResultDTO, FileRestoreAssessment, FileRestoreResultDTO, SessionEventDTO } from '../shared/ipc-contract.ts'

export interface ChainFileChange {
  /** toolResult 链 seq（还原 / diff 的入参锚） */
  seq: number
  turnId: string
  tool: 'fs_write' | 'fs_delete'
  /** 模型给出的路径原样 */
  path: string
  /** 写后全文（fs_write；删除 = null） */
  content: string | null
  /** 目录整树删除 */
  recursive: boolean
  /** 写前备份件位置（无 = 新建写或备份开关当时关闭） */
  backupPath: string | null
  backupBytes: number | null
  /** after 指纹（回执 sha256 / deletedSha256；老链缺席时由 content 现算） */
  afterSha256: string | null
  kind: FileChangeKind
}

export const ERR_NO_CHANGE = (seq: number): string => `CAR-E-DESKTOP: 链上无此文件变更（seq ${seq} 不是 fs_write / fs_delete 的成功结果）`
export const ERR_READONLY = 'CAR-E-DESKTOP: 会话为只读回放——还原须在可续写会话中进行（file/restore 叙事须落链）'
export const ERR_BUSY = 'CAR-E-DESKTOP: turn 进行中——先停止再还原文件'
export const ERR_CREATE = 'CAR-E-DESKTOP: 原件不可得，不可还原（该写入为新建，无写前备份）'
export const ERR_EVICTED = 'CAR-E-DESKTOP: 原件不可得，不可还原（备份已被淘汰或移除）'
export const ERR_DIRECTORY = 'CAR-E-DESKTOP: 目录删除不在还原范围（只还原文件，不回滚会话链）'
export const ERR_BACKUP_OFF = 'CAR-E-DESKTOP: 自动备份已关闭——还原须先保后变（请在安全中心开启自动备份后再试）'
export const ERR_UNSAFE = 'CAR-E-DESKTOP: 文件已被外部/后续修改——默认不覆盖（当前 sha256 与链上 after 不一致；须逐项强制确认后可还原）'
export const REASON_READONLY = '会话为只读回放——还原须在可续写会话中进行（file/restore 叙事须落链）'
export const REASON_UNSAFE = '文件在此变更之后被修改过（当前 sha256 与链上 after 不一致）——默认不覆盖，须逐项强制确认'

export const sha256Of = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex')

/** 链上 seq → 文件变更（非 fs_write / fs_delete 的成功结果 → null，不猜） */
export function fileChangeAt(events: readonly SessionEventDTO[], seq: number): ChainFileChange | null {
  const result = events.find((e) => e.kind === 'toolResult' && e.seq === seq)
  if (!result) return null
  const rp = (result.payload ?? {}) as Record<string, unknown>
  if (rp['error'] != null) return null
  const r = rp['result']
  if (r == null || typeof r !== 'object' || (r as { ok?: unknown }).ok !== true) return null
  const id = String(rp['id'] ?? '')
  if (!id) return null
  const call = events.find((e) => e.kind === 'toolCall' && String(((e.payload ?? {}) as Record<string, unknown>)['id'] ?? '') === id)
  if (!call) return null
  const cp = (call.payload ?? {}) as Record<string, unknown>
  const tool = String(cp['tool'] ?? '')
  if (tool !== 'fs_write' && tool !== 'fs_delete') return null
  const args = cp['args']
  const argPath = args != null && typeof args === 'object' ? (args as Record<string, unknown>)['path'] : undefined
  const rr = r as { path?: unknown; sha256?: unknown; deletedSha256?: unknown; recursive?: unknown; backup?: unknown }
  const rawPath = typeof argPath === 'string' && argPath ? argPath : typeof rr.path === 'string' && rr.path ? rr.path : ''
  if (!rawPath) return null
  const content = tool === 'fs_write' && args != null && typeof args === 'object' && typeof (args as Record<string, unknown>)['content'] === 'string'
    ? ((args as Record<string, unknown>)['content'] as string)
    : null
  const backup = rr.backup != null && typeof rr.backup === 'object' ? (rr.backup as { path?: unknown; bytes?: unknown }) : null
  const backupPath = typeof backup?.path === 'string' && backup.path ? backup.path : null
  const kind: FileChangeKind = tool === 'fs_delete' ? 'delete' : backupPath ? 'modify' : 'create'
  const afterSha256 = typeof rr.sha256 === 'string'
    ? rr.sha256
    : typeof rr.deletedSha256 === 'string'
      ? rr.deletedSha256
      : content !== null
        ? sha256Of(content)
        : null
  return {
    seq,
    turnId: call.turnId,
    tool,
    path: rawPath,
    content,
    recursive: rr.recursive === true,
    backupPath,
    backupBytes: typeof backup?.bytes === 'number' ? backup.bytes : null,
    afterSha256,
    kind,
  }
}

/** 工作区内词法判定（与 fs_write / fs_delete 执行面同口径） */
export function resolveInsideWorkspace(rawPath: string, root: string): string | null {
  const target = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath)
  const rel = relative(resolve(root), target)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
  return target
}

/** 备份区内的词法判定（链上记录的备份路径须落在备份根内——越界不读） */
export function resolveInsideBackup(rawBackupPath: string, backupRoot: string): string | null {
  const abs = resolve(rawBackupPath)
  const root = resolve(backupRoot)
  return abs === root ? null : abs.startsWith(root + sep) ? abs : null
}

/** 还原安全评估（只读） */
export function assessRestore(
  ch: ChainFileChange,
  current: { exists: boolean; sha256: string | null },
  opts: { alive: boolean; beforeState: FileDiffResultDTO['beforeState']; targetInside: boolean },
): FileRestoreAssessment {
  const base = { currentExists: current.exists, currentSha256: current.exists ? current.sha256 : null }
  if (!opts.targetInside) return { state: 'unavailable', reason: '目标不在工作区内——不在还原范围', ...base }
  if (!opts.alive) return { state: 'readonly', reason: REASON_READONLY, ...base }
  if (ch.kind === 'create') return { state: 'unavailable', reason: ERR_CREATE.slice('CAR-E-DESKTOP: '.length), ...base }
  if (ch.tool === 'fs_delete' && ch.recursive) return { state: 'unavailable', reason: ERR_DIRECTORY.slice('CAR-E-DESKTOP: '.length), ...base }
  if (opts.beforeState !== 'available') {
    const why = opts.beforeState === 'missing' ? '备份已被淘汰或移除' : opts.beforeState === 'directory' ? '目录删除不在还原范围' : opts.beforeState === 'binary' ? '原件疑似二进制——文本面不可还原' : '原件不可读取'
    return { state: 'unavailable', reason: `原件不可得，不可还原（${why}）`, ...base }
  }
  if (ch.afterSha256 === null && ch.tool === 'fs_write') return { state: 'unavailable', reason: '链上无 after 指纹——无法校验当前文件', ...base }
  const safe = ch.tool === 'fs_delete' ? !current.exists : current.exists && current.sha256 !== null && current.sha256 === ch.afterSha256
  return safe ? { state: 'safe', ...base } : { state: 'unsafe', reason: REASON_UNSAFE, ...base }
}

export interface RestoreDeps {
  workspaceRoot: string
  backupRoot: string
  /** 自动备份开关（关闭而当前内容存在 → 拒：还原无处先保后变） */
  backupEnabled: () => boolean
  /** 先保后变（对当前内容再备份一次）；null = 目标不存在 */
  backupBefore: (target: string) => { path: string; bytes: number } | null
  exists: (p: string) => boolean
  readBytes: (p: string) => Buffer
  write: (target: string, bytes: Buffer) => void
}

export interface RestoreOutcome {
  ok: true
  path: string
  fromSeq: number
  forced: boolean
  /** 还原前对当前内容的先保后变备份（目标不存在 = 无可保留内容 → null） */
  backup: { path: string; bytes: number } | null
  /** 还原落盘后校验的 sha256（== 原件） */
  restoredSha256: string
  /** 写回的原件字节数 */
  restoredBytes: number
}

/**
 * 安全还原（宿主执行面）：全部校验先于写盘，任一不满足 = throw（fail-visible，文件不动）。
 */
export function applyRestore(ch: ChainFileChange, forced: unknown, deps: RestoreDeps): RestoreOutcome {
  if (ch.kind === 'create') throw new Error(ERR_CREATE)
  if (ch.tool === 'fs_delete' && ch.recursive) throw new Error(ERR_DIRECTORY)
  const target = resolveInsideWorkspace(ch.path, deps.workspaceRoot)
  if (target === null) throw new Error('CAR-E-DESKTOP: 还原目标越界——仅允许工作区内路径')
  const backupAbs = ch.backupPath !== null ? resolveInsideBackup(ch.backupPath, deps.backupRoot) : null
  if (backupAbs === null || !deps.exists(backupAbs)) throw new Error(ERR_EVICTED)
  const original = deps.readBytes(backupAbs)
  const exists = deps.exists(target)
  const mismatch = ch.tool === 'fs_delete'
    ? exists
    : !exists || (ch.afterSha256 !== null && sha256Of(deps.readBytes(target)) !== ch.afterSha256)
  if (mismatch && forced !== true) throw new Error(ERR_UNSAFE)
  if (exists && !deps.backupEnabled()) throw new Error(ERR_BACKUP_OFF)
  const rec = exists ? deps.backupBefore(target) : null
  deps.write(target, original)
  const restoredSha256 = sha256Of(original)
  if (sha256Of(deps.readBytes(target)) !== restoredSha256) throw new Error('CAR-E-DESKTOP: 还原后校验失败（落盘内容与原件指纹不一致）')
  return {
    ok: true,
    path: ch.path,
    fromSeq: ch.seq,
    forced: forced === true,
    backup: rec ? { path: rec.path, bytes: rec.bytes } : null,
    restoredSha256,
    restoredBytes: original.length,
  }
}
