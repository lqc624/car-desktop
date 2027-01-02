/**
 * LX-2（随批 A · Q-LX2「改成真实变更集」）· RepoWiki 真实变更映射与地图外覆盖缺口报告
 *
 * 修的缺陷（LXD-6）：RW-5 的滞后对比在 gitHead 前移时把**全部语料**报成变更（改 1 个文件报 N 个），
 * 且「生成后新增文件永不报」（新模块 / 未建模依赖的覆盖缺口永远沉默），未提交修改只看 size+mtime（touch 误报）。
 *
 * 口径：
 *  - **候选集 = 语料面对拍 ∪ git 只读取数（只增不减）**：语料面（基线 stats + 新增文件 scan）恒做——git 对被 .gitignore
 *    忽略的工作区 / 稀疏检出有盲区，而语料面才是「生成时看到了什么」的权威；git 取数（git 基线在位才做）补提交间精度。
 *    新增文件口径 = scan 清单 − 基线键 − 生成时未入语料清单（baseline.skipped——预算跳过的不是「新增」）；
 *  - **只读 git 取数**：仅 `rev-parse` / `diff --name-status` / `status --porcelain` 三类只读子命令，
 *    参数白名单固定（无用户拼接 flag）、`--no-optional-locks`（status 不回写 index）、逐命令超时，
 *    失败一律回退 stats 口径并显式标注——绝不执行 checkout / reset / add / commit / push；
 *  - **路径口径实测**（git 2.36.1）：`git diff --name-status -z` 与 `git status --porcelain=v1 -z` 在子目录下
 *    输出的都是**仓库根相对路径**且含子目录外的变更；`rev-parse --show-prefix` 给出工作区前缀。
 *    统一「根相对 → 剥前缀 → 前缀外丢弃」；全部 `-z` 解析（非 -z 输出会把中文路径转成八进制转义）；
 *  - **sha256 两阶段对拍消误报**：候选来源若在页 `sources` 里有生成时指纹，经 fs_read 同管线重读比对——
 *    相同 = 仅时间戳抖动 / 仅脱敏段变化，从变更集剔除；不同 = 坐实内容变更；超预算 / 读不了 = 保留候选
 *    判定（fail-safe 保守报变，不保守漏报）；
 *  - **三栏正交**：affectedPages[].changedSources ⊆ changedTracked；unmappedFiles 与所有 changedSources 无交集；
 *    `unmappedFiles` 只报告事实（某文件变了、不属于任何页），**不推断它无影响**；
 *  - **只产出视图数据**：零 LLM、零文件写入、不落链、不改 manifest（RW-1 增量重生成编排不在本批）。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type {
  RepoWikiChangeSource,
  RepoWikiPageDTO,
  RepoWikiPageStaleDTO,
  RepoWikiStaleDetailDTO,
  RepoWikiStaleDTO,
} from '../shared/ipc-contract.ts'
import { isExcludedRelPath, REPO_WIKI_CHAR_BUDGET, REPO_WIKI_MAX_FILES, scanWorkspace, staleBaseline, type WikiBaseline } from './repoWiki.ts'
import { FS_READ_MAX_BYTES } from './tools.ts'

/** 单条 git 只读命令的时限（超时 = 抛 → 回退 stat-fallback；首条失败即短路，不再试后续命令） */
export const GIT_TIMEOUT_MS = 5_000

/** 未跟踪目录展开为文件清单的上限（触及上限 = untrackedTruncated，fail-visible） */
export const UNTRACKED_EXPAND_CAP = 500

/** 内容确认读取的总字符预算（沿用生成语料预算——超预算的候选保留变更判定不做澄清） */
export const CONFIRM_BUDGET_CHARS = REPO_WIKI_CHAR_BUDGET

/** git 只读执行面（测试可注入——抛错即回退口径） */
export type GitExec = (args: readonly string[], cwd: string) => string

/** git 只读命令的最终参数：全局 `--no-optional-locks` 恒在最前（status 不回写 index——桌面零 git 写操作） */
export function gitReadOnlyArgs(args: readonly string[]): string[] {
  return ['--no-optional-locks', ...args]
}

const defaultGitExec: GitExec = (args, cwd) =>
  execFileSync('git', gitReadOnlyArgs(args), {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  })

/** 工作区相对路径安全面：拒绝绝对路径与 `..` / `.` / 空段（防 git 路径异常拼盘；后续读盘只走 sources 内路径） */
export function isSafeRelPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(rel)) return false
  return rel.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

/** 仓库根相对路径 → 工作区相对路径（工作区是仓库子目录时剥前缀；前缀外 / 不安全 / 排除目录 = null） */
export function toWorkspaceRel(repoRel: string, prefix: string): string | null {
  let rel = repoRel
  if (prefix) {
    if (!rel.startsWith(prefix)) return null
    rel = rel.slice(prefix.length)
  }
  if (!isSafeRelPath(rel) || isExcludedRelPath(rel)) return null
  return rel
}

/** `git diff --name-status -z --no-renames` 输出解析：`STATUS\0PATH\0` 交替（末尾空 token 跳过） */
export function parseNameStatusZ(out: string): Array<{ status: string; path: string }> {
  const tok = out.split('\0')
  const rows: Array<{ status: string; path: string }> = []
  for (let i = 0; i + 1 < tok.length; i += 2) {
    const status = tok[i]!
    const path = tok[i + 1]!
    if (!status || !path) continue
    rows.push({ status, path })
  }
  return rows
}

/** `git status --porcelain=v1 -z` 输出解析：`XY PATH\0`；XY 含 R / C 时其后跟一个原路径 token */
export function parsePorcelainZ(out: string): Array<{ xy: string; path: string; orig?: string }> {
  const tok = out.split('\0')
  const rows: Array<{ xy: string; path: string; orig?: string }> = []
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i]!
    if (t.length < 4) continue // 空 token 或畸形（最短 = "XY p"）
    const xy = t.slice(0, 2)
    const path = t.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const orig = tok[i + 1]
      if (orig != null && orig.length > 0) {
        rows.push({ xy, path, orig })
        i++
        continue
      }
    }
    rows.push({ xy, path })
  }
  return rows
}

type ChangeKind = 'changed' | 'added' | 'deleted'

function classifyDiffStatus(status: string): ChangeKind {
  if (status === 'A') return 'added'
  if (status === 'D') return 'deleted'
  return 'changed' // M / T / U 及未知状态——保守按变更
}

function classifyPorcelain(xy: string): ChangeKind {
  if (xy === '??') return 'added' // 未跟踪
  if (xy[0] === 'A') return 'added' // 已暂存新增
  if (xy[0] === 'D' || xy[1] === 'D') return 'deleted'
  return 'changed' // M / T / U / MM 等
}

/** 未跟踪目录（`?? dir/`）展开为文件清单：排除目录剪枝 + 排序确定性 + 上限（超限 truncated） */
function expandUntrackedDir(root: string, relDir: string): { files: string[]; truncated: boolean } {
  const files: string[] = []
  let truncated = false
  const walk = (abs: string, rel: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(abs, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (files.length >= UNTRACKED_EXPAND_CAP) {
        truncated = true
        return
      }
      const childRel = `${rel}/${e.name}`
      if (e.isDirectory()) {
        if (!isExcludedRelPath(childRel)) walk(join(abs, e.name), childRel)
      } else {
        files.push(childRel)
      }
    }
  }
  walk(join(root, relDir), relDir)
  return { files, truncated }
}

export interface GitChangeCandidates {
  changed: string[]
  added: string[]
  deleted: string[]
  untrackedTruncated: boolean
}

/**
 * git 只读取数（候选集——尚未做内容确认）：提交间变更（基线提交 ≠ 当前 HEAD 时 `diff --name-status`）
 * 叠加未提交修改与未跟踪文件（`status --porcelain`）。返回 null = git 不可用 / 超时 / 基线提交不可达 → 调用方回退。
 */
export function readGitChangeCandidates(
  root: string,
  baseCommit: string | null,
  currentHead: string | null,
  exec: GitExec = defaultGitExec,
): GitChangeCandidates | null {
  try {
    const prefix = exec(['rev-parse', '--show-prefix'], root).trimEnd()
    const changed = new Set<string>()
    const added = new Set<string>()
    const deleted = new Set<string>()
    let untrackedTruncated = false
    const put = (kind: ChangeKind, repoRel: string): void => {
      const rel = toWorkspaceRel(repoRel, prefix)
      if (rel == null) return
      ;(kind === 'changed' ? changed : kind === 'added' ? added : deleted).add(rel)
    }
    if (baseCommit && currentHead && baseCommit !== currentHead) {
      for (const r of parseNameStatusZ(exec(['diff', '--name-status', '-z', '--no-renames', baseCommit, currentHead], root))) {
        put(classifyDiffStatus(r.status), r.path)
      }
    }
    for (const r of parsePorcelainZ(exec(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], root))) {
      const kind = classifyPorcelain(r.xy)
      if (r.orig != null) put('deleted', r.orig) // 改名：旧路径按删除、新路径按其状态（不在基线 = 新增）
      if (kind === 'added' && r.xy === '??' && r.path.endsWith('/')) {
        const dirRel = toWorkspaceRel(r.path.slice(0, -1), prefix)
        if (dirRel == null) continue
        const ex = expandUntrackedDir(root, dirRel)
        if (ex.truncated) untrackedTruncated = true
        for (const f of ex.files) added.add(f)
        continue
      }
      put(kind, r.path)
    }
    return { changed: [...changed].sort(), added: [...added].sort(), deleted: [...deleted].sort(), untrackedTruncated }
  } catch {
    return null
  }
}

export interface PageForMap {
  id: string
  title: string
  /** 页来源清单（LX-1 起落盘；存量 manifest 无此键 = 页级来源缺失） */
  files?: readonly string[]
}

export interface PageChangeMap {
  /** 仅列出来源命中的页（按传入页序）；无来源清单的页不参与 */
  affectedPages: RepoWikiPageStaleDTO[]
  /** 未归入任何页的变更 / 新增 / 删除文件（missingPageSources 时不出） */
  unmappedFiles: string[]
  /** 至少一页无来源清单 → true（页级映射不完整：这些页不参与映射，unmappedFiles 不出） */
  missingPageSources: boolean
  missingPageSourceCount: number
}

/** 页级映射（纯函数 O(n)，无 IO）：变更集 ∩ 各页 files；正交性由「claimed 并集」保证 */
export function mapChangesToPages(
  pages: ReadonlyArray<PageForMap>,
  cs: { changedTracked: readonly string[]; addedFiles: readonly string[]; deletedFiles: readonly string[] },
  confirmed?: ReadonlySet<string>,
): PageChangeMap {
  const changed = new Set(cs.changedTracked)
  const added = new Set(cs.addedFiles)
  const deleted = new Set(cs.deletedFiles)
  const claimed = new Set<string>()
  let missingPageSourceCount = 0
  const affectedPages: RepoWikiPageStaleDTO[] = []
  for (const p of pages) {
    if (!Array.isArray(p.files)) {
      missingPageSourceCount++
      continue
    }
    const files = new Set(p.files)
    for (const f of files) claimed.add(f)
    const changedSources = [...files].filter((f) => changed.has(f) || added.has(f)).sort()
    const deletedSources = [...files].filter((f) => deleted.has(f)).sort()
    if (changedSources.length === 0 && deletedSources.length === 0) continue
    affectedPages.push({
      id: p.id,
      title: p.title,
      changedSources,
      deletedSources,
      contentConfirmed: changedSources.length > 0 && changedSources.every((f) => confirmed?.has(f) === true),
    })
  }
  const missingPageSources = missingPageSourceCount > 0
  const all = [...new Set([...changed, ...added, ...deleted])].sort()
  return {
    affectedPages,
    unmappedFiles: missingPageSources ? [] : all.filter((f) => !claimed.has(f)),
    missingPageSources,
    missingPageSourceCount,
  }
}

export interface StaleComputeInput {
  root: string
  manifest: { baseline: WikiBaseline; pages: ReadonlyArray<RepoWikiPageDTO> }
  currentGitHead: string | null
  /** fs_read 同管线读取（脱敏 / 截断 / 拒绝）——内容确认用；null = 读不了（保留变更判定） */
  readContent: (rel: string) => Promise<string | null>
  exec?: GitExec
}

export interface StaleComputeResult {
  stale: RepoWikiStaleDTO
  detail: RepoWikiStaleDetailDTO
}

function fileExists(root: string, rel: string): boolean {
  try {
    return statSync(join(root, rel)).isFile()
  } catch {
    return false
  }
}

/**
 * 滞后报告（repoWikiGet 读取时调用——确定性、零 LLM、零写盘、不落链）。
 * `stale.files` = 生成语料面内真实变更 / 删除的文件（Q-LX2 裁决）；`detail` 给出完整分组。
 */
export async function computeWikiStale(input: StaleComputeInput): Promise<StaleComputeResult> {
  const { root, manifest, currentGitHead, readContent } = input
  const exec = input.exec ?? defaultGitExec
  const baseline = manifest.baseline
  const baselineFiles = new Set(Object.keys(baseline.files))

  // ① 语料面对拍（恒做——完整性）：stats（size/mtime 不符 / 盘上缺失）+ 新增文件（scan 剪枝口径 − 基线键 − 生成时未入语料清单）。
  //    git 对被忽略文件 / 稀疏检出有盲区——语料面才是「生成时看到了什么」的权威；stats 的 touch 误报交给 ③ sha256 澄清
  const skipped = new Set(baseline.skipped ?? [])
  const known = (f: string): boolean => baselineFiles.has(f) || skipped.has(f)
  const changedSet = new Set<string>()
  const deletedSet = new Set<string>()
  for (const rel of staleBaseline({ ...baseline, gitHead: undefined }, null, root).files) {
    ;(fileExists(root, rel) ? changedSet : deletedSet).add(rel)
  }
  const scan = scanWorkspace(root)
  const addedSet = new Set(scan.files.filter((f) => !known(f)))
  // scanWorkspace 返回清单至多 REPO_WIKI_MAX_FILES 条（排序后前 N）——触顶 = 新增面可能不完整（fail-visible）
  const scanTruncated = scan.files.length >= REPO_WIKI_MAX_FILES

  // ② git 只读取数（git 基线在位才做）：成功 = git-diff 口径（提交间 diff + 未提交修改 / 未跟踪文件——与语料面并集，
  //    只增不减；盘上是否存在决定 deleted / changed 归类）；失败 = 回退口径如实标注。HEAD 已前移而 diff 不可得时
  //    原语判「全语料列候选」（不漏报提交面变更），未改动的由 ③ 澄清
  let source: RepoWikiChangeSource = 'stat-fallback'
  let fallback = false
  let untrackedTruncated = scanTruncated
  const fromGit = baseline.gitHead != null && currentGitHead != null ? readGitChangeCandidates(root, baseline.gitHead, currentGitHead, exec) : null
  if (fromGit) {
    source = 'git-diff'
    for (const f of fromGit.changed) (fileExists(root, f) ? changedSet : deletedSet).add(f)
    for (const f of fromGit.deleted) (fileExists(root, f) ? changedSet : deletedSet).add(f)
    for (const f of fromGit.added) if (!known(f)) addedSet.add(f)
    untrackedTruncated = untrackedTruncated || fromGit.untrackedTruncated
  } else {
    fallback = baseline.gitHead != null
    for (const rel of staleBaseline(baseline, currentGitHead, root).files) {
      ;(fileExists(root, rel) ? changedSet : deletedSet).add(rel)
    }
  }
  let changed = [...changedSet].sort()
  let added = [...addedSet].sort()
  const deleted = [...deletedSet].sort()

  // ③ sha256 两阶段对拍：候选来源有生成时指纹的才读盘澄清（零指纹 = 保留候选判定）
  const generated = new Map<string, string>()
  for (const p of manifest.pages) for (const s of p.sources ?? []) if (!generated.has(s.path)) generated.set(s.path, s.sha256)
  const cleared = new Set<string>()
  const confirmed = new Set<string>()
  let usedChars = 0
  let clearedCount = 0
  for (const rel of [...new Set([...changed, ...added])].sort()) {
    const gen = generated.get(rel)
    if (gen == null) continue
    let size: number
    try {
      size = statSync(join(root, rel)).size
    } catch {
      continue
    }
    if (size > FS_READ_MAX_BYTES || usedChars + size > CONFIRM_BUDGET_CHARS) continue // 超预算：不做澄清，保留候选判定
    const content = await readContent(rel)
    if (content == null) continue
    usedChars += content.length
    if (createHash('sha256').update(content, 'utf8').digest('hex') === gen) {
      cleared.add(rel)
      clearedCount++
    } else {
      confirmed.add(rel)
    }
  }
  changed = changed.filter((f) => !cleared.has(f))
  added = added.filter((f) => !cleared.has(f))

  // ③ 汇总：stale.files = 语料面内真实变更 / 删除（新增文件属覆盖缺口，不计入滞后数）
  const staleFiles = [...new Set([...changed, ...deleted])].filter((f) => baselineFiles.has(f)).sort()
  const map = mapChangesToPages(
    manifest.pages.map((p) => ({ id: p.id, title: p.title, ...(p.files ? { files: p.files } : {}) })),
    { changedTracked: changed, addedFiles: added, deletedFiles: deleted },
    confirmed,
  )
  const detail: RepoWikiStaleDetailDTO = {
    source,
    ...(fallback ? { fallback: true as const } : {}),
    changedTracked: changed,
    addedFiles: added,
    deletedFiles: deleted,
    affectedPages: map.affectedPages,
    unmappedFiles: map.unmappedFiles,
    missingPageSources: map.missingPageSources,
    missingPageSourceCount: map.missingPageSourceCount,
    clearedCount,
    ...(untrackedTruncated ? { untrackedTruncated: true as const } : {}),
  }
  return { stale: { files: staleFiles, estimated: baseline.estimated || fallback }, detail }
}

/**
 * 沿父目录找 `.git`（目录或 `gitdir:` 文件）→ git 目录绝对路径；找不到 / 任何失败 = null。
 * 零子进程、零写、零副作用。peekGitHead 与 OR-B3 git 证据面（gitEvidence.ts 的「非 git 工作区零 git 调用」
 * 判据）同源——两处禁各自上溯。
 */
export function findGitDir(root: string): string | null {
  try {
    let dir = resolve(root)
    for (let i = 0; i < 64; i++) {
      const dot = join(dir, '.git')
      if (existsSync(dot)) {
        const st = statSync(dot)
        if (st.isDirectory()) {
          return dot
        }
        if (st.isFile()) {
          // worktree / submodule：.git 是 `gitdir: <path>` 文本文件
          const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))
          if (!m) return null
          const p = m[1]!.trim()
          return isAbsolute(p) ? p : resolve(dir, p)
        }
      }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
    return null
  } catch {
    return null
  }
}

/**
 * LX-4（随批 B）：git HEAD 廉价只读窥探——零子进程（沿父目录找 `.git`〔目录或 `gitdir:` 文件〕→ 读 `HEAD`
 * 〔裸 sha 或 `ref: refs/...` → loose ref → packed-refs〕），任何失败返 null。
 * 用途：状态头缓存指纹每轮要读 HEAD（`prepareTurn` 之前 sync 消费点）——子进程 git 太重；null 时调用方回退
 * `readGitHead(root)`（真 git 命令，口径与生成 / LX-2 同源）。只读文件、零写、零副作用。
 */
export function peekGitHead(root: string): string | null {
  try {
    const gitDir = findGitDir(root)
    if (!gitDir) return null
    const headRaw = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw.toLowerCase()
    const rm = /^ref:\s*(.+)$/.exec(headRaw)
    if (!rm) return null
    const ref = rm[1]!.trim()
    const loose = join(gitDir, ...ref.split('/'))
    if (existsSync(loose)) {
      const v = readFileSync(loose, 'utf8').trim()
      return /^[0-9a-f]{40}$/i.test(v) ? v.toLowerCase() : null
    }
    const packed = join(gitDir, 'packed-refs')
    if (existsSync(packed)) {
      for (const line of readFileSync(packed, 'utf8').split('\n')) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue
        const [sha, name] = line.trim().split(/\s+/)
        if (name === ref && sha && /^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase()
      }
    }
    return null
  } catch {
    return null
  }
}
