/**
 * 0.34.0 P1-7：工作区文件 / 目录候选列举（@ 引用文件 / 目录）。
 *
 * 口径：只读、只返回工作区内相对路径（POSIX 分隔符）、限深 4 层、最多 120 条；
 * 跳过 .car / .git / node_modules 等噪声目录；查询 = 路径子串（大小写不敏感）。
 * 不读文件内容、不越界（拼接后必须仍在 root 内；symlink / junction 不跟进——其目标可能在 root 外）。
 */
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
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