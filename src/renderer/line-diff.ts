/**
 * 0.30.0 批 E（ZS-16）：行级 diff 纯函数（自实现——零新依赖；node 可测）。
 *
 *  - 上限 fail-visible：任一侧 > 2000 行或 > 200KB 不逐行计算，只回统计（ok:false · reason:'limit'）并明示
 *    两侧行数 / 字节数——不静默截断、不猜；
 *  - 归一：CRLF / CR / LF 不构成行差异；行内容不带换行符；尾换行后的空串不算一行；空文本 = 0 行；
 *  - 算法：公共前后缀裁剪后对中段做 LCS（Int32Array DP，上限内 n·m ≤ 4M）；替换呈现为先删后加。
 */
import type { FileChangeKind } from '../shared/ipc-contract.ts'

export const DIFF_MAX_LINES = 2000
export const DIFF_MAX_BYTES = 200 * 1024

export interface DiffRow {
  type: 'same' | 'add' | 'del'
  /** before 行号（same / del）；add = null */
  a: number | null
  /** after 行号（same / add）；del = null */
  b: number | null
  text: string
}

export interface LineDiffOk {
  ok: true
  rows: DiffRow[]
  added: number
  removed: number
  same: number
  aLines: number
  bLines: number
  aBytes: number
  bBytes: number
  /** 「+a −d」统计文案 */
  diffStatsText: string
}

export interface LineDiffLimited {
  ok: false
  reason: 'limit'
  aLines: number
  bLines: number
  aBytes: number
  bBytes: number
  limitLines: number
  limitBytes: number
}

export type LineDiff = LineDiffOk | LineDiffLimited

const encoder = new TextEncoder()
export const byteLengthOf = (text: string): number => encoder.encode(text).length

/** 按行切分（换行符不进内容；尾换行产生的空串不算一行；空文本 = 0 行） */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const parts = text.split(/\r\n|\r|\n/)
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
  return parts
}

const row = (type: DiffRow['type'], a: number | null, b: number | null, text: string): DiffRow => ({ type, a, b, text })

export function diffStatsText(added: number, removed: number): string {
  return `+${added} −${removed}`
}

export function lineDiff(before: string, after: string): LineDiff {
  const a = splitLines(before)
  const b = splitLines(after)
  const aBytes = byteLengthOf(before)
  const bBytes = byteLengthOf(after)
  if (a.length > DIFF_MAX_LINES || b.length > DIFF_MAX_LINES || aBytes > DIFF_MAX_BYTES || bBytes > DIFF_MAX_BYTES) {
    return { ok: false, reason: 'limit', aLines: a.length, bLines: b.length, aBytes, bBytes, limitLines: DIFF_MAX_LINES, limitBytes: DIFF_MAX_BYTES }
  }
  // 公共前后缀裁剪
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const am = a.slice(p, a.length - s)
  const bm = b.slice(p, b.length - s)
  const n = am.length
  const m = bm.length
  // LCS 长度表（(n+1)×(m+1)，末行末列为 0）
  const w = m + 1
  const lcs = new Int32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    }
  }
  const rows: DiffRow[] = []
  for (let i = 0; i < p; i++) rows.push(row('same', i + 1, i + 1, a[i]!))
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (am[i] === bm[j]) {
      rows.push(row('same', p + i + 1, p + j + 1, am[i]!))
      i++
      j++
    } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) {
      rows.push(row('del', p + i + 1, null, am[i]!))
      i++
    } else {
      rows.push(row('add', null, p + j + 1, bm[j]!))
      j++
    }
  }
  while (i < n) rows.push(row('del', p + i + 1, null, am[i++]!))
  while (j < m) rows.push(row('add', null, p + j + 1, bm[j++]!))
  for (let k = s; k > 0; k--) rows.push(row('same', a.length - k + 1, b.length - k + 1, a[a.length - k]!))
  let added = 0
  let removed = 0
  let same = 0
  for (const r of rows) {
    if (r.type === 'add') added++
    else if (r.type === 'del') removed++
    else same++
  }
  return { ok: true, rows, added, removed, same, aLines: a.length, bLines: b.length, aBytes, bBytes, diffStatsText: diffStatsText(added, removed) }
}

/** 折叠后的展示项：行 / 省略段（N 行未改） */
export type DiffViewItem = DiffRow | { type: 'gap'; count: number }

/**
 * 展示折叠：变化行上下各保留 context 行未改行，其余未改段折叠为 gap（首尾未改段超过 context 也折叠）。
 * 只有未改行（无变化）= 整体折叠为一个 gap。
 */
export function collapseDiff(rows: readonly DiffRow[], context = 3): DiffViewItem[] {
  const items: DiffViewItem[] = []
  let run: DiffRow[] = []
  const flush = (): void => {
    if (run.length === 0) return
    const head = run.slice(0, context)
    const tail = run.length > context * 2 ? run.slice(run.length - context) : run.slice(context)
    const gap = run.length - head.length - tail.length
    for (const r of head) items.push(r)
    if (gap > 0) items.push({ type: 'gap', count: gap })
    for (const r of tail) items.push(r)
    run = []
  }
  for (const r of rows) {
    if (r.type === 'same') run.push(r)
    else {
      flush()
      items.push(r)
    }
  }
  flush()
  return items
}

/** 变更种类中文标签 */
export const CHANGE_KIND_LABEL: Record<FileChangeKind, string> = { create: '新建', modify: '覆盖', delete: '删除' }
