/**
 * OR-B3（清单 H16 · Q-OR-7 裁「立项最小」）· git 证据面的共享纯函数面——宿主（封顶）与渲染（拆分 / 标签）
 * 同一份常量与解析，禁两侧各写一套。
 *
 *  - 封顶：diff 正文 `GIT_DIFF_MAX_CHARS` 字（LX-1 24k 先例）、文件清单 `GIT_FILES_MAX` 条——截断显式标注；
 *  - `splitUnifiedDiff`：把 `git diff HEAD` 的统一 diff 按文件拆段（面板点文件看该文件的段）；段边界 =
 *    `diff --git a/<path> b/<path>` 头（宿主钉死 `--src-prefix=a/ --dst-prefix=b/`，不受 mnemonicPrefix 类
 *    repo config 影响）。路径被 C 引号包裹（含引号 / 反斜杠 / 控制字符的路径）时按原样作键——不猜解码。
 *  - 零 IPC、零 IO、不落链。
 */
import type { GitEvidenceFileDTO } from './ipc-contract.ts'

/** diff 正文封顶（字符；LX-1 24k 先例——超出截断，`diffTruncated` 显式标注） */
export const GIT_DIFF_MAX_CHARS = 24_000

/** 文件清单封顶（条；超出截断，`filesTruncated` 显式标注） */
export const GIT_FILES_MAX = 2000

export const GIT_EVIDENCE_KIND_LABEL: Record<GitEvidenceFileDTO['kind'], string> = {
  modified: '修改',
  added: '新增',
  deleted: '删除',
  renamed: '改名',
  copied: '复制',
  untracked: '未跟踪',
  unmerged: '冲突',
}

const DIFF_HEAD = /^diff --git (?:"(.*)"|(\S+)) (?:"(.*)"|(\S+))$/

/**
 * 统一 diff 按文件拆段：键 = `b/` 侧路径去掉 `b/` 前缀后的仓库根相对路径；返回段按出现顺序。
 * 头之前的文本（正常为空）丢弃；`--no-renames` 下 a/b 同路径。
 */
export function splitUnifiedDiff(diff: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  let cur: { path: string; text: string } | null = null
  const lines = diff.split('\n')
  const flush = (): void => {
    if (cur) out.push(cur)
    cur = null
  }
  for (const line of lines) {
    const m = DIFF_HEAD.exec(line)
    if (m) {
      flush()
      const b = m[3] ?? m[4] ?? ''
      cur = { path: b.startsWith('b/') ? b.slice(2) : b, text: line }
      continue
    }
    if (cur) cur.text += '\n' + line
  }
  flush()
  return out
}

/** 清单条目 → 展示序：未跟踪垫底，其余按路径排序（确定性） */
export function sortGitEvidenceFiles<T extends { path: string; kind: GitEvidenceFileDTO['kind'] }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => {
    const ua = a.kind === 'untracked' ? 1 : 0
    const ub = b.kind === 'untracked' ? 1 : 0
    if (ua !== ub) return ua - ub
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  })
}
