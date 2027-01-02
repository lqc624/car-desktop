/**
 * OR-B3（清单 H16 · Q-OR-7 裁「立项最小」）· git 证据面——只读 `git status` / `git diff HEAD`（基线 HEAD），
 * 补 fs 账本盲区。
 *
 * 修的盲区：链盘对账（reconciliation.ts）只覆盖 fs_write / fs_delete，bash_run / 浏览器写 / 进程外修改不经
 * fs 账本（此前只有自述——LF-2 known gap；D6 实证 = 12-20 演练 97 条 bash_run 全盘枚举）。本面让「工作树 vs HEAD」
 * 的未提交改动可见——含 bash / 外部进程写的那些。稿内称 B3 是「首个 git 只读依赖」不实：RepoWiki LX-2 / LX-4
 * （0.35.0 / 0.36.0）已有只读 git 取数原语，本面复用其 `--no-optional-locks` 封装、porcelain 解析与 `.git` 上溯探测。
 *
 * 口径（设计稿《Orca多Agent开发环境借鉴与CAR立项方案》§5 OR-B3 + §8.1 裁决）：
 *  - **读时纯计算、不落链、不改 manifest、不自动回滚、只陈述不判责**（对账同口径；verdict 仍属 healthAfterChange）；
 *  - **基线 = HEAD**（裁决子问）：`git diff HEAD` = 已暂存 + 未暂存的已跟踪文件改动；未跟踪文件只列清单不出内容
 *    （`--untracked-files=normal`，未跟踪目录折成一行）；
 *  - **非 git 工作区零 git 调用**（空态零漂移）：`.git` 探测走 findGitDir（零子进程，与 LX-4 peekGitHead 同源）；
 *    找不到 = `not-git`——doctor 不出行、面板明示；
 *  - **仓库自身零写入**：① `--no-optional-locks`（LX-2 同款，status 不回写 index）；② **status / diff 一律跑在 index
 *    的临时副本上**（`GIT_INDEX_FILE` → 系统临时目录下的拷贝，用完即删）——实测 git 2.36.1.windows.1 上
 *    `git --no-optional-locks diff HEAD` 仍会回写 `.git/index`（stat 刷新 refresh_index_quietly 不受该旗标管），
 *    只靠旗标不够；③ 禁外部 diff / textconv（`--no-ext-diff --no-textconv`——repo config 可指向任意命令）、关 fsmonitor
 *    （`core.fsmonitor=false`——hook 形态同样是任意命令）、非 TTY 无 pager；
 *  - **filter 驱动在场即拒**：status（stat 脏文件的索引刷新）与 diff（工作树侧取内容）都会执行 clean filter，命令来自
 *    `.git/config` + `.gitattributes`——git 没有关 filter 的旗标，只能先读仓库本地配置键名（`git config --local
 *    --list --name-only`，只取名不取值），定义了 clean / smudge / process 即拒出证（`unavailable` 带原因）。全局 / 系统
 *    配置 = 用户信任域（与 PATH 同级，不设防）；仓库本地配置 = 工作区内可写面（D6），设防；
 *  - **env 净化**：继承 env 剥全部 `GIT_*`（GIT_DIR / GIT_WORK_TREE / GIT_EXTERNAL_DIFF / GIT_CONFIG_* 等环境
 *    改道一律不认），只注入 `GIT_OPTIONAL_LOCKS=0` 与临时 index。注意：**不走 buildChildEnv 的 19 键白名单**——那是
 *    工具侧 MCP 服务进程的凭据门，git 证据面是宿主侧只读取数（git 须能按用户 PATH 解析，与用户终端同一份 git）；
 *  - **范围 = 工作区**：工作区是仓库子目录时 `-- .` pathspec 限本子树；路径 = 仓库根相对 → 剥前缀 → 工作区相对；
 *  - **出站脱敏**：diff 文本必过内核 redact()（M-10 / K-FS-4 同款——bash 可能把密钥写进文件），命中只记 redactedCount；
 *    **封顶**：diff 24000 字（LX-1 24k 先例）、文件清单 2000 条，截断显式标注；
 *  - **fail-visible**：git 失败 / 超时 / 未安装 = `unavailable` 带 git 原话，禁静默空面（RECON_NEEDS_KERNEL 先例）；
 *    HEAD 未生（仓库无提交）= 如实 `unborn`——无基线可比不出 diff，只列未跟踪；
 *  - **子命令白名单**：rev-parse / symbolic-ref / status / diff / config（仅 `--local --list --name-only` 只读形态）——
 *    绝不 checkout / reset / add / commit / push。
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { redact } from '@lqc123qwe/car-runtime'
import type { GitEvidenceDTO, GitEvidenceFileDTO } from '../shared/ipc-contract.ts'
import { GIT_DIFF_MAX_CHARS, GIT_FILES_MAX, sortGitEvidenceFiles } from '../shared/git-evidence.ts'
import { findGitDir, gitReadOnlyArgs, parsePorcelainZ } from './repoWikiChangeMap.ts'

/** 单条 git 子命令的时限（超时 = kill + unavailable；大仓 diff 超时如实告，不挂住 doctor / 面板） */
export const GIT_EVIDENCE_TIMEOUT_MS = 8_000

/** diff 读取的字节闸（≥ 24000 字 × 4 字节 UTF-8——字符封顶内的输出不会被字节闸先截；超闸 = truncated） */
export const GIT_DIFF_READ_MAX_BYTES = 128 * 1024

/** status 输出字节上限（超限 = 清单不可信 → unavailable，禁出半份清单） */
export const GIT_STATUS_MAX_BYTES = 8 * 1024 * 1024

/** rev-parse / symbolic-ref 输出字节上限（正常几十字节） */
export const GIT_SMALL_MAX_BYTES = 64 * 1024

/** 全局加固旗标（在子命令之前）：关 fsmonitor（repo config 可指向任意命令 / 守护进程）、非 ASCII 路径不转义 */
export const GIT_EVIDENCE_GLOBAL_ARGS: readonly string[] = ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false']

/** 仓库前缀 + index 路径（两行：前缀〔根 = 空行〕/ index 路径〔绝对或相对 cwd〕） */
const REV_PARSE_META: readonly string[] = ['rev-parse', '--show-prefix', '--git-path', 'index']
const REV_PARSE_HEAD: readonly string[] = ['rev-parse', '--verify', '--short=12', 'HEAD']
const SYMBOLIC_REF: readonly string[] = ['symbolic-ref', '-q', 'HEAD']
const STATUS_ARGS: readonly string[] = ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--', '.']
/**
 * 输出形态钉死（不受 repo config 的 mnemonicPrefix / context / algorithm / indentHeuristic 影响）；
 * `--relative` = 工作区是仓库子目录时 diff 头路径相对工作区（与 status 条目的工作区相对口径对齐——面板按条目
 * 路径找 diff 段；同时排除子目录外的变更）。
 */
const DIFF_ARGS: readonly string[] = [
  'diff', 'HEAD',
  '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--relative',
  '--src-prefix=a/', '--dst-prefix=b/', '--unified=3', '--indent-heuristic', '--diff-algorithm=myers',
  '--', '.',
]

/**
 * 仓库本地配置的键名清单（只读；只取名不取值——值可能是任意命令行，不进出站面）。
 * 用途：filter 驱动在场检测——status / diff 会执行 clean filter，git 无旗标可关。
 */
const CONFIG_LOCAL_ARGS: readonly string[] = ['config', '--local', '--list', '--name-only', '-z']

/** 拒绝原因（doctor 行 / 面板原话） */
export const GIT_LOCAL_FILTER_REASON =
  '仓库本地 git 配置定义了 filter 驱动（clean / smudge / process 可指向任意命令，status / diff 会执行它）——证据面拒绝出证'

/** 只读子命令白名单（spec 钉：出站的每次调用子命令必在其中；config 仅 CONFIG_LOCAL_ARGS 的只读形态） */
export const GIT_EVIDENCE_SUBCOMMANDS: readonly string[] = ['rev-parse', 'symbolic-ref', 'status', 'diff', 'config']

/**
 * `git config --local --list --name-only -z` 输出（NUL 分隔的键名）→ 是否定义了 filter 驱动命令。
 * 只认 clean / smudge / process 三键（required 等无害键不算）；子节名可含点（`[filter "a.b"]`）故中段 `.+`。
 */
export function hasLocalFilterDriver(configNames: string): boolean {
  return configNames.split('\0').some((k) => /^filter\..+\.(clean|smudge|process)$/i.test(k))
}

/**
 * 最终 argv：`--no-optional-locks`（LX-2 同款，恒最前）→ 加固旗标 → 子命令参数。
 * gitEvidenceArgs([]) = 无子命令 = 调用方 bug，由 spec 钉住不出。
 */
export function gitEvidenceArgs(args: readonly string[]): string[] {
  return gitReadOnlyArgs([...GIT_EVIDENCE_GLOBAL_ARGS, ...args])
}

/** git 子进程 env：继承 env 剥全部 `GIT_*`（环境改道一律不认），再注入受控键 */
export function gitEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(base)) {
    if (!k.startsWith('GIT_') && v !== undefined) env[k] = v
  }
  return { ...env, GIT_OPTIONAL_LOCKS: '0', ...extra }
}

export class GitCommandError extends Error {
  override readonly name = 'GitCommandError'
  readonly args: readonly string[]
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string
  readonly timedOut: boolean
  constructor(args: readonly string[], code: number | null, signal: NodeJS.Signals | null, stderr: string, timedOut = false) {
    const sub = args.find((a) => GIT_EVIDENCE_SUBCOMMANDS.includes(a)) ?? args.join(' ')
    const how = code == null ? `signal ${signal ?? '?'}` : `exit ${code}`
    super(
      timedOut
        ? `git ${sub} 超时（${GIT_EVIDENCE_TIMEOUT_MS}ms）`
        : `git ${sub} 失败（${how}）：${firstLine(stderr)}`,
    )
    this.args = args
    this.code = code
    this.signal = signal
    this.stderr = stderr
    this.timedOut = timedOut
  }
}

function firstLine(s: string): string {
  const line = s.trim().split('\n')[0] ?? ''
  return line.length > 300 ? line.slice(0, 300) + '…' : line
}

export interface GitRunOutcome {
  stdout: Buffer
  /** 输出触字节闸被截（子进程已 kill） */
  truncated: boolean
}

/** git 执行面（测试可注入）：argv 已是最终形态；失败 / 超时 / 无法启动 = 抛 GitCommandError */
export type GitRun = (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, maxBytes: number) => Promise<GitRunOutcome>

export const defaultGitRun: GitRun = (args, cwd, env, maxBytes) =>
  new Promise<GitRunOutcome>((resolveRun, rejectRun) => {
    const child = spawn('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const out: Buffer[] = []
    const errChunks: Buffer[] = []
    let total = 0
    let errTotal = 0
    let truncated = false
    let timedOut = false
    let settled = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, GIT_EVIDENCE_TIMEOUT_MS)
    child.stdout.on('data', (d: Buffer) => {
      if (truncated) return
      if (total + d.length > maxBytes) {
        truncated = true
        out.push(d.subarray(0, Math.max(0, maxBytes - total)))
        child.kill()
        return
      }
      out.push(d)
      total += d.length
    })
    child.stderr.on('data', (d: Buffer) => {
      if (errTotal + d.length > GIT_SMALL_MAX_BYTES) return
      errChunks.push(d)
      errTotal += d.length
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      rejectRun(new GitCommandError(args, null, null, e.message))
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (settled) return
      settled = true
      const stderr = Buffer.concat(errChunks).toString('utf8')
      if (timedOut) return rejectRun(new GitCommandError(args, code, signal, stderr, true))
      if (code !== 0 && !truncated) return rejectRun(new GitCommandError(args, code, signal, stderr))
      resolveRun({ stdout: Buffer.concat(out), truncated })
    })
  })

export function gitFileKind(xy: string): GitEvidenceFileDTO['kind'] {
  const x = xy[0] ?? ' '
  const y = xy[1] ?? ' '
  if (xy === '??') return 'untracked'
  if (x === 'U' || y === 'U' || xy === 'AA' || xy === 'DD') return 'unmerged'
  if (x === 'R' || y === 'R') return 'renamed'
  if (x === 'C' || y === 'C') return 'copied'
  if (x === 'A' || y === 'A') return 'added'
  if (x === 'D' || y === 'D') return 'deleted'
  return 'modified'
}

/** 索引相对 HEAD 有变（已暂存）：X 列不是空格 / `?` / `!` */
export function gitStaged(xy: string): boolean {
  const x = xy[0] ?? ' '
  return x !== ' ' && x !== '?' && x !== '!'
}

/** 仓库根相对 → 工作区相对（剥前缀；前缀外 = pathspec 已限掉，防御性丢弃） */
function toWorkspacePath(repoRel: string, prefix: string): string | null {
  if (prefix && !repoRel.startsWith(prefix)) return null
  return repoRel.slice(prefix.length) || null
}

/** `git status --porcelain=v1 -z` 输出 → 工作区相对的文件条目（排序确定：未跟踪垫底） */
export function gitFilesFromPorcelain(out: string, prefix: string): GitEvidenceFileDTO[] {
  const files: GitEvidenceFileDTO[] = []
  for (const r of parsePorcelainZ(out)) {
    const path = toWorkspacePath(r.path, prefix)
    if (path == null) continue
    const f: GitEvidenceFileDTO = { path, xy: r.xy, kind: gitFileKind(r.xy), staged: gitStaged(r.xy) }
    if (r.orig != null) {
      const orig = toWorkspacePath(r.orig, prefix)
      if (orig != null) f.orig = orig
    }
    files.push(f)
  }
  return sortGitEvidenceFiles(files)
}

export interface GitEvidenceOptions {
  /** false = 只取清单（doctor 行用——省一次 diff 子进程）；缺省 true */
  includeDiff?: boolean
  run?: GitRun
  /** 进程 env 源（测试隔离用；缺省 process.env——内部剥 `GIT_*`） */
  env?: NodeJS.ProcessEnv
}

function reasonOf(err: unknown): string {
  if (err instanceof GitCommandError) return err.message
  return err instanceof Error ? err.message : String(err)
}

/**
 * git 证据面（读时纯计算，不落链）。非 git 工作区 = `not-git`（零 git 调用）；其余失败一律收成 `unavailable`
 * 带 git 原话（fail-visible，禁静默空面）。status / diff 跑在 index 临时副本上——仓库 `.git/` 零写入。
 */
export async function collectGitEvidence(root: string, opts: GitEvidenceOptions = {}): Promise<GitEvidenceDTO> {
  const run = opts.run ?? defaultGitRun
  const includeDiff = opts.includeDiff !== false
  if (!findGitDir(root)) return { state: 'not-git' }
  const cwd = resolve(root)
  let tmpDir: string | null = null
  try {
    const base = gitEnv(opts.env ?? process.env)
    // ① 仓库前缀 + index 路径
    const meta = (await run(gitEvidenceArgs(REV_PARSE_META), cwd, base, GIT_SMALL_MAX_BYTES)).stdout.toString('utf8')
    const nl = meta.indexOf('\n')
    const prefix = nl < 0 ? '' : meta.slice(0, nl)
    const indexPath = resolve(cwd, (nl < 0 ? meta : meta.slice(nl + 1)).trim())
    // ② HEAD（短 sha）；解析失败时 symbolic-ref 成功 = 在分支上 = 未生 HEAD（无提交）→ unborn；否则 = 坏 HEAD → unavailable
    let head: string | null = null
    let unborn = false
    try {
      head = (await run(gitEvidenceArgs(REV_PARSE_HEAD), cwd, base, GIT_SMALL_MAX_BYTES)).stdout.toString('utf8').trim()
      if (!/^[0-9a-f]{7,40}$/.test(head)) {
        throw new GitCommandError(REV_PARSE_HEAD, 0, null, `HEAD 解析结果不是 sha：${head.slice(0, 40)}`)
      }
    } catch (err) {
      let onBranch = false
      try {
        await run(gitEvidenceArgs(SYMBOLIC_REF), cwd, base, GIT_SMALL_MAX_BYTES)
        onBranch = true
      } catch {
        onBranch = false
      }
      if (!onBranch) return { state: 'unavailable', reason: reasonOf(err) }
      unborn = true
    }
    // ③ 仓库本地配置的 filter 驱动检测（在 status 之前——在场即拒，一次会执行命令的调用都不发）；
    //    输出触闸 = 无法确认无 filter 驱动 → 同拒（禁凭半份键名清单放行）
    const cfg = await run(gitEvidenceArgs(CONFIG_LOCAL_ARGS), cwd, base, GIT_SMALL_MAX_BYTES)
    if (cfg.truncated) {
      return { state: 'unavailable', reason: `git config 输出超过上限（${GIT_SMALL_MAX_BYTES} 字节）——无法确认仓库本地配置无 filter 驱动，拒绝出证` }
    }
    if (hasLocalFilterDriver(cfg.stdout.toString('utf8'))) return { state: 'unavailable', reason: GIT_LOCAL_FILTER_REASON }
    // ④ status / diff 跑在 index 临时副本上（真实 index 可能不存在 = 空索引，与 git 自身口径一致）
    tmpDir = mkdtempSync(join(tmpdir(), 'car-git-evidence-'))
    const tmpIndex = join(tmpDir, 'index')
    if (existsSync(indexPath)) copyFileSync(indexPath, tmpIndex)
    const env = { ...base, GIT_INDEX_FILE: tmpIndex }
    const st = await run(gitEvidenceArgs(STATUS_ARGS), cwd, env, GIT_STATUS_MAX_BYTES)
    if (st.truncated) {
      return { state: 'unavailable', reason: `git status 输出超过上限（${GIT_STATUS_MAX_BYTES} 字节）——清单不可信，拒绝出半份` }
    }
    const files = gitFilesFromPorcelain(st.stdout.toString('utf8'), prefix)
    // ⑤ diff（可选；unborn 无基线不出）
    let diff = ''
    let diffTruncated = false
    let redactedCount = 0
    if (includeDiff && !unborn) {
      const d = await run(gitEvidenceArgs(DIFF_ARGS), cwd, env, GIT_DIFF_READ_MAX_BYTES)
      const r = redact(d.stdout.toString('utf8'))
      redactedCount = r.redactedCount
      diffTruncated = d.truncated || r.redacted.length > GIT_DIFF_MAX_CHARS
      diff = diffTruncated ? r.redacted.slice(0, GIT_DIFF_MAX_CHARS) : r.redacted
    }
    return {
      state: 'ok',
      head,
      unborn,
      files: files.slice(0, GIT_FILES_MAX),
      filesTruncated: files.length > GIT_FILES_MAX,
      diff,
      diffTruncated,
      redactedCount,
    }
  } catch (err) {
    return { state: 'unavailable', reason: reasonOf(err) }
  } finally {
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true })
      } catch {
        /* 临时目录清理失败不影响证据面（系统临时目录；ASCII 路径） */
      }
    }
  }
}
