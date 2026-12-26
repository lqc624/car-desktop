/**
 * T-RW RepoWiki 宿主核纯函数：工作区扫描清单 / 大纲提示词与解析 / 页面提示词 / fence 清理。
 * 编排（fire-and-forget + 进度推送 + 落链）在 service.ts；共享 DTO 在 ipc-contract。
 *
 * 口径：
 *  - **确定性预算**（禁全仓无界读）：文件数 ≤200、语料字符 ≤60,000（fs_read 同管线——
 *    redact 脱敏 / 256KB 截断 / 二进制拒读白得）；排除目录出厂剪枝（.git/node_modules/.car/…）；
 *  - 大纲 ≤6 页；页 id 走 assertSafeId 同规（防 LLM 产出 slug 拼路径穿越）；
 *  - 解析容错三段式照抄 memoryEvolve（原文 → fence → 首 `[` 末 `]` 截取）。
 */
import { createHash } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import type { WikiPageSourceRefDTO } from '../shared/ipc-contract.ts'

export const REPO_WIKI_MAX_FILES = 200
export const REPO_WIKI_CHAR_BUDGET = 60_000
export const REPO_WIKI_MAX_PAGES = 6

/** 出厂排除目录（剪枝——.git 占仓库样本大头；.car = 拒绝×3 预设面；构建产物面） */
const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.car', 'dist', 'build', 'out', 'coverage'])

/**
 * LX-2：相对路径是否落在出厂排除目录内（任一路径段命中 EXCLUDED_DIRS 即排除——与 scanWorkspace 剪枝同一规则）。
 * git 变更候选在进入页级映射前先过此判（dist/、node_modules/ 下的变更不是 wiki 的语料面）。
 */
export function isExcludedRelPath(rel: string): boolean {
  return rel.split('/').some((seg) => EXCLUDED_DIRS.has(seg))
}

export interface WikiOutlinePage {
  id: string
  title: string
  /** 本页聚焦的工作区相对路径（编排按清单过滤语料） */
  files: string[]
  focus: string
}

/** 页 id 安全面（防 LLM 产出 slug 拼路径穿越——C2 导出名单校验复用） */
export const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export interface WorkspaceScan {
  /** 相对路径清单（排序——确定性，测试可断言） */
  files: string[]
  /** 被剪枝的目录（相对路径——排除面审计事实：.git/node_modules/.car/…） */
  prunedDirs: string[]
}

/** 递归清单（排除目录剪枝——禁全仓无界；排序确定性） */
export function scanWorkspace(root: string): WorkspaceScan {
  const files: string[] = []
  const prunedDirs: string[] = []
  const cap = REPO_WIKI_MAX_FILES * 4
  const walk = (dir: string, rel: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (EXCLUDED_DIRS.has(e.name)) {
          prunedDirs.push(childRel)
        } else {
          walk(join(dir, e.name), childRel)
        }
      } else {
        files.push(childRel)
      }
      if (files.length >= cap) return
    }
  }
  walk(root, '')
  return { files: files.slice(0, REPO_WIKI_MAX_FILES), prunedDirs }
}

export function buildOutlinePrompt(inventory: ReadonlyArray<{ path: string; chars?: number }>): string {
  const items = inventory.map((f) => `${f.path}（${f.chars} 字符）`).join('\n')
  return [
    '你是仓库文档助手。以下 JSON 是工作区文本文件清单（相对路径 + 语料字符数；.git/node_modules/拒绝路径已排除；内容已脱敏）。',
    '请为这个仓库设计 RepoWiki 页面大纲：2-6 页（00 总览页必有，其余按模块/配置/运维划分）。',
    '只输出一个 JSON 数组，每项形如 {"id":"00","title":"项目总览","files":["src/a.ts"],"focus":"本页要点一句话"}；id 用两位序号；files 从清单里选本页要引用的文件（每页 ≤20 个）。不要输出数组以外的任何文字。',
    '文件清单：',
    JSON.stringify(inventory.map((f) => f.path), null, 0),
    items.length > 0 ? `语料规模：共 ${inventory.length} 文件 / ${inventory.reduce((n, f) => n + (f.chars ?? 0), 0)} 字符。` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** 三段式 JSON 提取（原文 → fence → 首 `[` 末 `]` 截取——memoryEvolve 同款） */
function extractJsonArray(text: string): string | null {
  const raw = text.trim()
  if (raw.startsWith('[')) {
    const end = raw.lastIndexOf(']')
    if (end > 0) return raw.slice(0, end + 1)
  }
  const fence = /```(?:json)?\s*([\s\S]*?)```/.exec(raw)
  if (fence?.[1]) {
    const inner = fence[1].trim()
    if (inner.startsWith('[')) {
      const end = inner.lastIndexOf(']')
      if (end > 0) return inner.slice(0, end + 1)
    }
  }
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start >= 0 && end > start) return raw.slice(start, end + 1)
  return null
}

export function parseOutlineResponse(text: string, knownFiles: ReadonlySet<string>): WikiOutlinePage[] {
  const json = extractJsonArray(text)
  if (!json) throw new Error('CAR-E-DESKTOP: RepoWiki 大纲响应不含 JSON 数组（模型输出不合规）')
  let arr: unknown
  try {
    arr = JSON.parse(json)
  } catch {
    throw new Error('CAR-E-DESKTOP: RepoWiki 大纲 JSON 解析失败（模型输出不合规）')
  }
  if (!Array.isArray(arr)) throw new Error('CAR-E-DESKTOP: RepoWiki 大纲不是数组（模型输出不合规）')
  const pages: WikiOutlinePage[] = []
  for (const item of arr.slice(0, REPO_WIKI_MAX_PAGES)) {
    const o = item as Record<string, unknown>
    const id = typeof o?.['id'] === 'string' ? o['id'].trim() : ''
    const title = typeof o?.['title'] === 'string' ? o['title'].trim().slice(0, 60) : ''
    const focus = typeof o?.['focus'] === 'string' ? o['focus'].trim().slice(0, 200) : ''
    const files = Array.isArray(o?.['files'])
      ? (o['files'] as unknown[]).filter((f): f is string => typeof f === 'string' && knownFiles.has(f)).slice(0, 20)
      : []
    if (!SAFE_ID_RE.test(id) || !title) continue
    if (pages.some((p) => p.id === id)) continue
    pages.push({ id, title, files, focus })
  }
  if (pages.length === 0) throw new Error('CAR-E-DESKTOP: RepoWiki 大纲解析为空（模型输出不合规）')
  return pages.slice(0, REPO_WIKI_MAX_PAGES)
}

export interface WikiCorpusFile {
  path: string
  content: string
}

// ── LX-1（随批 A）：页级来源血缘（借 OKF sources 稳定键——键与文件绑定，重排不错位） ──

/** 生成时语料指纹表（路径 → 完整语料〔脱敏后〕sha256；整册算一次，各页复用） */
export function corpusSha256(corpus: ReadonlyArray<WikiCorpusFile>): ReadonlyMap<string, string> {
  const out = new Map<string, string>()
  for (const f of corpus) {
    if (!out.has(f.path)) out.set(f.path, createHash('sha256').update(f.content, 'utf8').digest('hex'))
  }
  return out
}

/**
 * 页来源清单：对该页 files 按路径排序赋稳定键 s1, s2, …（宿主程序赋号——非 LLM 产出，无编造/跳号；
 * 同一组输入连续构建两次结果逐字节相等）。同一文件重复出现只出一条；不在指纹表内的路径（不应发生——
 * files 已按 knownFiles 过滤）不落来源条目。sha256 口径 = 生成时该文件经 fs_read 同管线返回的完整语料
 * （脱敏后）——只对脱敏后文本负责：被 redact 掉的片段变化不改变指纹（宁可漏报脱敏内容变化，不报假变更）。
 */
export function buildPageSources(files: ReadonlyArray<string>, sha256Of: ReadonlyMap<string, string>): WikiPageSourceRefDTO[] {
  const unique = [...new Set(files)].sort()
  const out: WikiPageSourceRefDTO[] = []
  for (const path of unique) {
    const sha256 = sha256Of.get(path)
    if (!sha256) continue
    out.push({ id: `s${out.length + 1}`, path, sha256 })
  }
  return out
}

// ── C1（RW-5 · Q-R1）：滞后检测基线（生成落盘时随 manifest 记；repoWikiGet 读取时现算对比） ──

/** 生成基线（语料 stats 快照 + gitHead 快捷判锚；非 git = estimated 估算口径） */
export interface WikiBaseline {
  /** git 仓生成时 HEAD（非 git / git 不可用 = 不带键） */
  gitHead?: string
  /** true = 非 git 工作区（size+mtime 摘要为「估算」口径） */
  estimated: boolean
  /** 语料文件 stats 快照（相对路径 → size/mtimeMs） */
  files: Record<string, { size: number; mtimeMs: number }>
  /**
   * LX-2（随批 A）：生成时扫描见面但未入语料的文件（预算跳过 / 规则拒绝 / 二进制 / 读失败）——
   * 滞后对拍的「新增文件」口径视为生成时已存在（否则一生成就满屏假新增）。无此类文件 = 键缺席。
   */
  skipped?: string[]
}

export interface WikiStale {
  /** 变更文件相对路径清单（本函数口径：size/mtime 不符或盘上缺失；gitHead 前移 = 全语料列变更。repoWikiGet 对外口径见 RepoWikiStaleDTO） */
  files: string[]
  estimated: boolean
}

/** git HEAD 读取（非 git / git 不可用 = null——禁抛；生成与对比两侧同源） */
export function readGitHead(root: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] })
    const s = out.toString().trim()
    return s.length > 0 ? s : null
  } catch {
    return null
  }
}

/** 语料基线快照（生成落盘时构建——stats 现读；生成瞬间已消失的语料文件不入基线；skipped = 扫描见面未入语料清单） */
export function buildBaseline(root: string, corpusPaths: ReadonlyArray<string>, skipped: ReadonlyArray<string> = []): WikiBaseline {
  const files: WikiBaseline['files'] = {}
  for (const rel of corpusPaths) {
    try {
      const st = statSync(join(root, rel))
      files[rel] = { size: st.size, mtimeMs: st.mtimeMs }
    } catch {
      /* 生成瞬间已消失——不入基线（对比面不含幻影文件） */
    }
  }
  const gitHead = readGitHead(root)
  return { ...(gitHead ? { gitHead } : {}), estimated: gitHead == null, files, ...(skipped.length > 0 ? { skipped: [...skipped].sort() } : {}) }
}

/**
 * 滞后对比（读取时确定性计算——零 LLM 零副作用不落链；RW-5 口径）：
 *  - gitHead 前移 = 仓库状态已变（提交面滞后事实）→ 全语料列变更；
 *  - HEAD 未变（或非 git）→ 逐文件 size+mtime 对比（抓未提交编辑；删除也是滞后事实）；
 *  - 基线只覆盖生成语料面——生成后新增文件不在本函数视野。
 *
 * LX-2（随批 A · Q-LX2「改成真实变更集」）起本函数降为 **stats 回退原语**：repoWikiGet 的 `stale` /
 * `staleDetail` 改由 repoWikiChangeMap.ts 的 computeWikiStale 产出（git 提交间 diff + 未提交修改 + 新增文件
 * + sha256 两阶段对拍）；本函数「gitHead 前移 = 全列」的旧口径只在该模块的纯函数单测里保留为对照。
 */
export function staleBaseline(baseline: WikiBaseline, currentGitHead: string | null, root: string): WikiStale {
  if (baseline.gitHead != null && currentGitHead != null && currentGitHead !== baseline.gitHead) {
    return { files: [...Object.keys(baseline.files)], estimated: baseline.estimated }
  }
  const files: string[] = []
  for (const [rel, snap] of Object.entries(baseline.files)) {
    let cur: { size: number; mtimeMs: number } | null = null
    try {
      const st = statSync(join(root, rel))
      cur = { size: st.size, mtimeMs: st.mtimeMs }
    } catch {
      cur = null
    }
    if (!cur || cur.size !== snap.size || cur.mtimeMs !== snap.mtimeMs) files.push(rel)
  }
  return { files, estimated: baseline.estimated }
}

/** 页面提示词：本页 files 语料拼装（单页语料 ≤ 24k 字符——超页预算截断标注） */
export function buildPagePrompt(page: WikiOutlinePage, corpus: ReadonlyArray<WikiCorpusFile>): string {
  const perPageBudget = 24_000
  const picked: WikiCorpusFile[] = []
  let used = 0
  for (const rel of page.files) {
    const f = corpus.find((c) => c.path === rel)
    if (!f) continue
    if (used + f.content.length > perPageBudget) {
      const room = perPageBudget - used
      if (room < 500) break
      picked.push({ path: f.path, content: f.content.slice(0, room) + `\n…（超页预算已截断）` })
      used = perPageBudget
      break
    }
    picked.push(f)
    used += f.content.length
  }
  const corpusText = picked.map((f) => `----- ${f.path} -----\n${f.content}`).join('\n\n')
  return [
    `你是仓库文档助手。请为 RepoWiki 写页面「${page.id} ${page.title}」。`,
    page.focus ? `本页要点：${page.focus}` : '',
    '只依据下列工作区文件语料（已脱敏）；不确定处写「（待补充）」禁编造。输出 markdown 正文（以 `# ` 标题开头），不要输出正文以外的任何文字。',
    corpusText ? `\n语料：\n\n${corpusText}` : '\n（本页无指定语料——按总述常识写概览骨架，标注待补充）',
  ]
    .filter(Boolean)
    .join('\n')
}

/** 页面正文清理：剥 code fence 包裹（模型偶发把整页包进 ```markdown） */
export function stripFences(text: string): string {
  const raw = text.trim()
  const fence = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/.exec(raw)
  return (fence?.[1] ?? raw).trim()
}
