/**
 * 0.34.0 P1-7：工作区文件 / 目录候选列举（@ 引用文件 / 目录）。
 *
 * 口径：只读、只返回工作区内相对路径（POSIX 分隔符）、限深 4 层、最多 120 条；
 * 跳过 .car / .git / node_modules 等噪声目录；查询 = 路径子串（大小写不敏感）。
 * 不读文件内容、不越界（拼接后必须仍在 root 内；symlink / junction 不跟进——其目标可能在 root 外）。
 */
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { WorkspaceFileEntry } from '../shared/ipc-contract.ts'

const SKIP_DIRS = new Set(['.car', '.git', 'node_modules', '.next', 'dist', 'build', '.venv', '__pycache__', '.idea', '.vscode'])
const MAX_DEPTH = 4
const MAX_ENTRIES = 120
const MAX_SCAN = 4000

function inside(root: string, p: string): boolean {
  const r = resolve(root)
  const x = resolve(p)
  return x === r || x.startsWith(r + sep)
}

export function listWorkspaceEntries(root: string, query = ''): WorkspaceFileEntry[] {
  const q = String(query ?? '').trim().toLowerCase()
  const out: WorkspaceFileEntry[] = []
  let scanned = 0
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH || out.length >= MAX_ENTRIES || scanned >= MAX_SCAN) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    names.sort((a, b) => a.localeCompare(b))
    for (const name of names) {
      if (out.length >= MAX_ENTRIES || scanned >= MAX_SCAN) return
      const abs = join(dir, name)
      if (!existsSync(abs) || !inside(root, abs)) continue
      let st: ReturnType<typeof statSync>
      let linked = false
      try {
        linked = lstatSync(abs).isSymbolicLink()
        st = statSync(abs)
      } catch {
        continue
      }
      // 不跟进链接：inside() 是词法判断，拦不住「root 内的 junction / symlink 指向 root 外」
      if (linked) continue
      const rel = relative(root, abs).split(sep).join('/')
      if (st.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        scanned++
        if (rel.toLowerCase().includes(q)) out.push({ path: rel, kind: 'dir' })
        walk(abs, depth + 1)
      } else if (st.isFile()) {
        scanned++
        if (rel.toLowerCase().includes(q)) {
          // 目录已命中时文件候选仍可列（供 @ 文件选择）；限制总条数
          out.push({ path: rel, kind: 'file' })
        }
      }
    }
  }
  walk(root, 0)
  // 排序：命中短路径优先（用户输入前缀更可能命中），目录与文件穿插保持路径序
  return out.slice(0, MAX_ENTRIES)
}

// ── CW-1（清单 H2/H4/H5 = Q-CW1/3/4）：工作区文件停靠页——单层懒加载列举 + 路径子串搜索 + 有限内容搜索 ──
// 与上方 @ 候选（listWorkspaceEntries）完全独立：旧通道与 120 条联想一字不动（Q-CW4 零漂移）。

export const FS_LIST_DEFAULT_LIMIT = 100
export const FS_LIST_MAX_LIMIT = 200
export const SEARCH_MAX_SCAN = 5000
export const SEARCH_MAX_RETURN = 200
export const CONTENT_MAX_FILE_BYTES = 64 * 1024
export const CONTENT_MAX_TOTAL_BYTES = 32 * 1024 * 1024
export const CONTENT_MAX_MS = 2000

export interface FsListEntry {
  name: string
  /** 工作区相对 POSIX 路径 */
  path: string
  kind: 'file' | 'dir'
  size?: number
  mtimeMs?: number
}
export interface FsListResult {
  entries: FsListEntry[]
  nextCursor: string | null
  truncated: boolean
}
export interface SearchEntry {
  path: string
  kind: 'file' | 'dir'
  /** 内容模式命中行号（1 起）；路径模式不带 */
  lines?: number[]
}
export interface SearchResult {
  entries: SearchEntry[]
  truncated: boolean
}

/** 目录入参守卫：相对 POSIX（''=根）；拒绝对路径 / `..` 段 / 盘符；resolve 后必须在 root 内 */
function guardDirPath(root: string, dirPath: string): string {
  const d = String(dirPath ?? '')
  if (d !== '' && (isAbsolute(d) || d.split('/').includes('..') || /^[a-zA-Z]:/.test(d))) {
    throw new Error(`CAR-E-DESKTOP: 非法目录路径（${d}）——仅工作区相对 POSIX 路径`)
  }
  const abs = resolve(root, d.split('/').join(sep))
  if (!inside(root, abs)) throw new Error(`CAR-E-DESKTOP: 目录越界（${d}）`)
  return abs
}

/** 单层目录列举（懒加载树）：目录在前、名称序；lstat 只读元数据；链接/junction 不列；SKIP_DIRS 跳过；cursor 分页 */
export function listDirLevel(root: string, dirPath: string, opts: { cursor?: string; limit?: number } = {}): FsListResult {
  const abs = guardDirPath(root, dirPath)
  const st = lstatSync(abs) // 不存在 = fail-visible（ENOENT）
  if (st.isSymbolicLink()) throw new Error(`CAR-E-DESKTOP: 目录是链接（${dirPath}）——不跟进`)
  if (!st.isDirectory()) throw new Error(`CAR-E-DESKTOP: 目标不是目录（${dirPath}）`)
  const limit = Math.min(Math.max(1, opts.limit ?? FS_LIST_DEFAULT_LIMIT), FS_LIST_MAX_LIMIT)
  const all: FsListEntry[] = []
  for (const name of readdirSync(abs)) {
    const child = join(abs, name)
    if (!inside(root, child)) continue
    let lst: ReturnType<typeof lstatSync>
    try {
      lst = lstatSync(child)
    } catch {
      continue
    }
    if (lst.isSymbolicLink()) continue // 链接 / junction 一律不列（目标可能在 root 外）
    const rel = relative(root, child).split(sep).join('/')
    if (lst.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue
      all.push({ name, path: rel, kind: 'dir' })
    } else if (lst.isFile()) {
      all.push({ name, path: rel, kind: 'file', size: lst.size, mtimeMs: lst.mtimeMs })
    }
  }
  all.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1))
  let start = 0
  if (opts.cursor) {
    const i = all.findIndex((e) => e.path === opts.cursor)
    start = i >= 0 ? i + 1 : 0
  }
  const page = all.slice(start, start + limit)
  const nextCursor = start + limit < all.length ? (page[page.length - 1]?.path ?? null) : null
  return { entries: page, nextCursor, truncated: nextCursor !== null }
}

/** 遍历工作区文件/目录（限扫描量；链接不跟进、SKIP_DIRS 跳过）——路径搜索与内容搜索共用 */
function walkEntries(root: string, maxScan: number, visit: (rel: string, abs: string, isDir: boolean) => boolean | void): { scanned: number; capped: boolean } {
  let scanned = 0
  let capped = false
  const walk = (dir: string): void => {
    if (capped) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    names.sort((a, b) => a.localeCompare(b))
    for (const name of names) {
      if (scanned >= maxScan) {
        capped = true
        return
      }
      const abs = join(dir, name)
      if (!inside(root, abs)) continue
      let lst: ReturnType<typeof lstatSync>
      try {
        lst = lstatSync(abs)
      } catch {
        continue
      }
      if (lst.isSymbolicLink()) continue
      const rel = relative(root, abs).split(sep).join('/')
      if (lst.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue
        scanned++
        if (visit(rel, abs, true) === false) {
          capped = true
          return
        }
        walk(abs)
      } else if (lst.isFile()) {
        scanned++
        if (visit(rel, abs, false) === false) {
          capped = true
          return
        }
      }
    }
  }
  walk(root)
  return { scanned, capped }
}

/** 路径子串搜索（大小写不敏感）：扫描 ≤5000 / 返回 ≤200；不读内容（缺省档，与稿内逐字节一致） */
export function searchWorkspacePaths(root: string, query: string, limit = SEARCH_MAX_RETURN): SearchResult {
  const q = String(query ?? '').trim().toLowerCase()
  const cap = Math.min(Math.max(1, limit), SEARCH_MAX_RETURN)
  const entries: SearchEntry[] = []
  let overflow = false
  const { capped } = walkEntries(root, SEARCH_MAX_SCAN, (rel, _abs, isDir) => {
    if (q === '' || rel.toLowerCase().includes(q)) {
      if (entries.length >= cap) {
        overflow = true
        return false
      }
      entries.push({ path: rel, kind: isDir ? 'dir' : 'file' })
    }
    return undefined
  })
  return { entries, truncated: overflow || capped }
}

export interface ContentSearchDeps {
  /** 与 fs_read / file:preview 同口径的硬拒门（deny / 工作区外 / .car）；返回非空 = 拒（不读不报） */
  hardReject(rel: string): string | null
  now(): number
  maxScan?: number
  maxReturn?: number
  maxFileBytes?: number
  maxTotalBytes?: number
  maxMs?: number
}

/** 有限内容搜索（Q-CW3 裁决）：判定门拒的不读不报；单文件 ≤64KB、NUL 跳二进制；总读取/时间预算封顶；只出路径+行号不出内容 */
export function searchWorkspaceContent(root: string, query: string, deps: ContentSearchDeps): SearchResult {
  const q = String(query ?? '').trim().toLowerCase()
  const maxScan = deps.maxScan ?? SEARCH_MAX_SCAN
  const cap = Math.min(Math.max(1, deps.maxReturn ?? SEARCH_MAX_RETURN), SEARCH_MAX_RETURN)
  const maxFileBytes = deps.maxFileBytes ?? CONTENT_MAX_FILE_BYTES
  const maxTotalBytes = deps.maxTotalBytes ?? CONTENT_MAX_TOTAL_BYTES
  const maxMs = deps.maxMs ?? CONTENT_MAX_MS
  const entries: SearchEntry[] = []
  let totalBytes = 0
  let overflow = false
  let budgetHit = false
  const start = deps.now()
  if (q === '') return { entries, truncated: false }
  const { capped } = walkEntries(root, maxScan, (rel, abs, isDir) => {
    if (isDir) return undefined
    if (entries.length >= cap) {
      overflow = true
      return false
    }
    if (deps.now() - start > maxMs || totalBytes >= maxTotalBytes) {
      budgetHit = true
      return false
    }
    if (deps.hardReject(rel)) return undefined // 拒的不读不报（不新开第五扇文件门）
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(abs)
    } catch {
      return undefined
    }
    if (!st.isFile() || st.size > maxFileBytes) return undefined
    let buf: Buffer
    try {
      buf = readFileSync(abs)
    } catch {
      return undefined
    }
    totalBytes += buf.length
    if (buf.includes(0)) return undefined // NUL 字节 = 二进制，跳过
    const text = buf.toString('utf8')
    const lines: number[] = []
    const rows = text.split('\n')
    for (let i = 0; i < rows.length; i++) {
      if (rows[i]!.toLowerCase().includes(q)) lines.push(i + 1)
    }
    if (lines.length > 0) entries.push({ path: rel, kind: 'file', lines })
    return undefined
  })
  return { entries, truncated: overflow || capped || budgetHit }
}