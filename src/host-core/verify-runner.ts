/**
 * VB2 批二（设计 §5.2 批二 / §6.3-3 / §9）· 影子副本测试执行器 verify-runner（宿主受控、非模型工具）
 *
 * 目的：拿到「独立于执行者自报」的工具实证——按冻结契约的 verify.commands 在工作区的**临时影子副本**里重跑声明
 * 命令；验收器（L2，只读）读这些证据判 pass / fail。任何模型进程都不因此拿到工作区 shell（手脑分离不变）。
 *
 * 口径：
 *  - 影子副本 = 纯文件拷贝（不依赖 git、不动用户仓库元数据；git worktree 路线不取——它只含已提交态，执行者的
 *    未提交改动要另行覆盖，且会在用户仓库 .git/worktrees 留登记）。缺省排除 `.git` / `node_modules` / `.car`（任意深度），
 *    工作区**根**的 node_modules 以目录联接（junction）共享——否则 JS / TS 项目的测试在副本里装不了依赖；
 *    联接的代价 = 测试若往 node_modules 写缓存会落到真实目录（与在真实工作区跑测试同义，登记）。
 *    源目录里的符号链接 / 联接一律不跟随、不拷贝；
 *  - 护栏 fail-closed：文件数 / 字节数 / 拷贝时限三帽，超限 = 副本失败（不是「少拷一点」——半份副本上的测试结果
 *    不可信）；命令条数 ≤ VERIFY_COMMANDS_MAX、单条 ≤ BASH_COMMAND_MAX_CHARS、单条时限 ≤ VERIFY_TIMEOUT_MAX_MS；
 *  - 快照哈希 = 拷贝集（相对路径 | 大小 | mtime）清单的 sha256（验收启动时刻的文件快照——§6.3-3）；命令跑完再
 *    采集一次工作区指纹，不一致 = workspaceUnchanged:false（执行前后 diff 校验：证明验证没动工作区、快照未过期）；
 *  - 执行基底与 BashTaskManager 同款：系统默认 shell（win32 ComSpec /d/s/c；posix /bin/sh -c）+ 白名单 env
 *    （buildChildEnv——端点 Key 不出进程边界）+ posix 进程组 / win32 树杀；追加 CI=1（非交互一次性运行）；
 *  - 输出落盘 `<evidenceRoot>/<n>-<id>.log`（尾部语义 ≤ VERIFY_LOG_MAX_BYTES——测试失败摘要在末尾）+ manifest.json；
 *    **输出内容不进链**（可能含密钥 / 超量——bash/exit 同口径），调用方只把脱敏尾部放进证据包；
 *  - 清理 = 自写 lstat 遍历器（符号链接 / 联接先解除、再删真实文件）——不用 rmSync(recursive)：一是副本里的联接
 *    可指向真实目录，二是本机 Node 23 rmSync 递归删非 ASCII 目录有原生崩溃前科；
 *  - verify_read = 受管证据读面（id 白名单——只认 evidenceRoot 下的 *.log 文件名，无路径轴；shot_read / knowledge_read
 *    同款 carve-out：userData 证据不经模型 fs 通用面）；redact 在工具 run 内承担。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, rename, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { redact } from '@lqc123qwe/car-runtime'
import { buildChildEnv } from './childEnv.ts'
import { ConsoleDecoder, BASH_COMMAND_MAX_CHARS } from './bashTasks.ts'
import type { HostToolDef } from './types.ts'

// ────────────── 护栏常量 ──────────────

export const VERIFY_COMMANDS_MAX = 8
export const VERIFY_TIMEOUT_DEFAULT_MS = 5 * 60_000
export const VERIFY_TIMEOUT_MAX_MS = 10 * 60_000
export const VERIFY_LOG_MAX_BYTES = 512 * 1024
export const VERIFY_PACK_TAIL_CHARS = 4096
/** 拷贝三帽（超限 = 副本失败，fail-closed） */
export const SHADOW_MAX_FILES = 60_000
export const SHADOW_MAX_BYTES = 1024 * 1024 * 1024
export const SHADOW_COPY_DEADLINE_MS = 2 * 60_000
/** 缺省排除（任意深度，按目录名）与根层联接目录。`.car` = 宿主自身状态目录（会话链 / 记忆 / 能力库就地落盘）——验证期间的授权叙事
 *  会写会话链，副本与指纹都须不受宿主自身写入影响，否则 workspaceUnchanged 恒 false */
export const SHADOW_EXCLUDE_DIRS: readonly string[] = ['.git', 'node_modules', '.car']
export const SHADOW_LINK_DIRS: readonly string[] = ['node_modules']

export type VerifyCommandOutcome = 'passed' | 'failed' | 'timed-out' | 'aborted' | 'denied' | 'error'
/** 整轮结果：passed（全部真跑且 exit 0）/ failed / timed-out / aborted / partial（跑了一部分）/ error（一条没跑）/ copy-failed（副本失败，零执行） */
export type VerifyRunOutcomeKind = 'passed' | 'failed' | 'timed-out' | 'aborted' | 'partial' | 'error' | 'copy-failed'

export interface VerifyPlanItem { id: string; command: string; timeoutMs: number }

/** 计划护栏（契约 verify.commands → 可执行计划；违规 fail-visible 抛错——不静默截断） */
export function planVerifyCommands(commands: readonly { id: string; run: string; timeoutMs?: number }[]): VerifyPlanItem[] {
  if (commands.length > VERIFY_COMMANDS_MAX) throw new Error(`CAR-E-VERIFY-PLAN: verify.commands 条数超上限（${commands.length} > ${VERIFY_COMMANDS_MAX}）`)
  const seen = new Set<string>()
  return commands.map((c) => {
    if (!c.id || !/^[A-Za-z0-9][\w./-]*$/.test(c.id)) throw new Error(`CAR-E-VERIFY-PLAN: verify.commands 条目 id 非法（${c.id.slice(0, 32)}）`)
    if (seen.has(c.id)) throw new Error(`CAR-E-VERIFY-PLAN: verify.commands 条目 id 重复（${c.id}）`)
    seen.add(c.id)
    if (!c.run.trim()) throw new Error(`CAR-E-VERIFY-PLAN: verify.commands 条目 ${c.id} 的 run 为空`)
    if (c.run.length > BASH_COMMAND_MAX_CHARS) throw new Error(`CAR-E-VERIFY-PLAN: verify.commands 条目 ${c.id} 的命令超长（${c.run.length} > ${BASH_COMMAND_MAX_CHARS}）`)
    const timeoutMs = c.timeoutMs === undefined ? VERIFY_TIMEOUT_DEFAULT_MS : c.timeoutMs
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`CAR-E-VERIFY-PLAN: verify.commands 条目 ${c.id} 的 timeoutMs 须为正整数`)
    return { id: c.id, command: c.run, timeoutMs: Math.min(timeoutMs, VERIFY_TIMEOUT_MAX_MS) }
  })
}

/** 路径段消毒（runId / 命令 id 进文件路径——只留安全字符） */
export function safeSegment(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || '_'
}

// ────────────── 拷贝集枚举 / 指纹 ──────────────

export interface FingerprintEntry { rel: string; size: number; mtimeMs: number }
export interface TreeFingerprint { hash: string; files: number; bytes: number; entries: Map<string, FingerprintEntry> }

export interface ShadowWalkOptions {
  excludeDirs?: readonly string[]
  maxFiles?: number
  maxBytes?: number
  deadlineMs?: number
}

/** 拷贝集清单（与拷贝同一口径：排除目录不进、符号链接不跟随）；三帽超限抛错 */
export async function walkCopySet(root: string, opts: ShadowWalkOptions = {}): Promise<FingerprintEntry[]> {
  const exclude = new Set(opts.excludeDirs ?? SHADOW_EXCLUDE_DIRS)
  const maxFiles = opts.maxFiles ?? SHADOW_MAX_FILES
  const maxBytes = opts.maxBytes ?? SHADOW_MAX_BYTES
  const deadline = Date.now() + (opts.deadlineMs ?? SHADOW_COPY_DEADLINE_MS)
  const out: FingerprintEntry[] = []
  let bytes = 0
  async function walk(dir: string, rel: string): Promise<void> {
    const dirents = await readdir(dir, { withFileTypes: true })
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const d of dirents) {
      if (exclude.has(d.name)) continue
      const abs = path.join(dir, d.name)
      const r = rel ? `${rel}/${d.name}` : d.name
      if (d.isSymbolicLink()) continue // 不跟随、不拷贝
      if (d.isDirectory()) { await walk(abs, r); continue }
      const st = await stat(abs)
      if (!st.isFile()) continue
      out.push({ rel: r, size: st.size, mtimeMs: st.mtimeMs })
      bytes += st.size
      if (out.length > maxFiles) throw new Error(`CAR-E-SHADOW-CAP: 工作区文件数超上限（${out.length} > ${maxFiles}）——影子副本失败`)
      if (bytes > maxBytes) throw new Error(`CAR-E-SHADOW-CAP: 工作区体量超上限（${bytes} > ${maxBytes} 字节）——影子副本失败`)
      if (Date.now() > deadline) throw new Error(`CAR-E-SHADOW-CAP: 枚举超时（${opts.deadlineMs ?? SHADOW_COPY_DEADLINE_MS}ms）——影子副本失败`)
    }
  }
  await walk(root, '')
  return out
}

export function fingerprintOf(entries: readonly FingerprintEntry[]): TreeFingerprint {
  const h = createHash('sha256')
  const sorted = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const map = new Map<string, FingerprintEntry>()
  let bytes = 0
  for (const e of sorted) {
    h.update(`${e.rel}\0${e.size}\0${Math.floor(e.mtimeMs)}\n`, 'utf8')
    map.set(e.rel, e)
    bytes += e.size
  }
  return { hash: h.digest('hex'), files: sorted.length, bytes, entries: map }
}

/** 两份指纹的差异路径（新增 / 删除 / 大小或 mtime 变动；≤ limit 条） */
export function changedPathsBetween(before: TreeFingerprint, after: TreeFingerprint, limit = 20): string[] {
  const out: string[] = []
  for (const [rel, a] of before.entries) {
    const b = after.entries.get(rel)
    if (!b || b.size !== a.size || Math.floor(b.mtimeMs) !== Math.floor(a.mtimeMs)) out.push(rel)
  }
  for (const rel of after.entries.keys()) if (!before.entries.has(rel)) out.push(rel)
  return out.slice(0, limit)
}

// ────────────── 影子副本 ──────────────

export interface ShadowResult {
  ok: true
  dest: string
  files: number
  bytes: number
  linked: string[]
  snapshotHash: string
  fingerprint: TreeFingerprint
  copyMs: number
}
export interface ShadowFailure { ok: false; error: string }

export async function createShadowCopy(workspaceRoot: string, dest: string, opts: ShadowWalkOptions & { linkDirs?: readonly string[] } = {}): Promise<ShadowResult | ShadowFailure> {
  const started = Date.now()
  const deadlineMs = opts.deadlineMs ?? SHADOW_COPY_DEADLINE_MS
  try {
    const entries = await walkCopySet(workspaceRoot, opts)
    await mkdir(dest, { recursive: true })
    // 有界并发拷贝（16 路——大仓库不卡宿主事件循环，又不慢到离谱）；拷贝期同样受时限帽
    const queue = [...entries]
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (cursor < queue.length) {
        if (Date.now() - started > deadlineMs * 2) throw new Error(`CAR-E-SHADOW-CAP: 拷贝超时（${deadlineMs * 2}ms）——影子副本失败`)
        const e = queue[cursor++]!
        const target = path.join(dest, ...e.rel.split('/'))
        await mkdir(path.dirname(target), { recursive: true })
        try {
          await copyFile(path.join(workspaceRoot, ...e.rel.split('/')), target, fsConstants.COPYFILE_FICLONE)
        } catch (err) {
          // 拷贝期间源文件消失（临时文件 / 并发删除）= 跳过；其余错误 = 副本失败
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(16, queue.length) }, worker))
    const linked: string[] = []
    for (const name of opts.linkDirs ?? SHADOW_LINK_DIRS) {
      const src = path.join(workspaceRoot, name)
      const st = await stat(src).catch(() => null)
      if (!st || !st.isDirectory()) continue
      await symlink(src, path.join(dest, name), process.platform === 'win32' ? 'junction' : 'dir')
      linked.push(name)
    }
    const fp = fingerprintOf(entries)
    return { ok: true, dest, files: entries.length, bytes: fp.bytes, linked, snapshotHash: fp.hash, fingerprint: fp, copyMs: Date.now() - started }
  } catch (err) {
    await removeTree(dest).catch(() => undefined)
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * 清理（lstat 遍历器）：符号链接 / 联接先解除（unlink 只删链接本身），再递归删真实文件、最后 rmdir。
 * 副本里任何位置出现指向真实目录的联接（命令自己建的），也不会删到链接目标。
 * 先 readdir 取定名单再逐项删——不在目录句柄枚举中途改目录（Windows 枚举语义不稳）。
 */
export async function removeTree(target: string): Promise<void> {
  const st = await lstat(target).catch((err: NodeJS.ErrnoException) => { if (err.code === 'ENOENT') return null; throw err })
  if (!st) return
  if (st.isSymbolicLink()) { await unlink(target); return }
  if (!st.isDirectory()) { await unlink(target); return }
  for (const name of await readdir(target)) await removeTree(path.join(target, name))
  await rmdir(target)
}

/** 启动清扫：残留影子副本（上次进程退出时验证在途）——早于 olderThanMs 的整个移除；返回清扫数 */
export async function sweepShadowRoot(shadowRoot: string, olderThanMs: number): Promise<number> {
  const dirents = await readdir(shadowRoot, { withFileTypes: true }).catch(() => [])
  let n = 0
  const cutoff = Date.now() - olderThanMs
  for (const d of dirents) {
    const p = path.join(shadowRoot, d.name)
    const st = await stat(p).catch(() => null)
    if (!st || st.mtimeMs > cutoff) continue
    await removeTree(p)
    n++
  }
  return n
}

// ────────────── 命令执行 ──────────────

export interface VerifyAbort { aborted: boolean; onAbort(fn: () => void): () => void }

export function verifyAbortController(): { signal: VerifyAbort; abort: () => void } {
  const fns = new Set<() => void>()
  const signal: VerifyAbort = {
    aborted: false,
    onAbort(fn) { if (signal.aborted) fn(); else fns.add(fn); return () => fns.delete(fn) },
  }
  return { signal, abort: () => { if (signal.aborted) return; signal.aborted = true; for (const fn of fns) { try { fn() } catch { /* 终止竞态容错 */ } } fns.clear() } }
}

export interface VerifyCommandResult {
  id: string
  command: string
  outcome: VerifyCommandOutcome
  exitCode: number | null
  durationMs: number
  outputBytes: number
  truncated: boolean
  /** 证据日志文件名（evidenceDir 下）；denied / 未起跑 = null */
  logFile: string | null
  /** 输出尾部原文（未脱敏——进证据包前由调用方 redact；落盘日志同为原文） */
  tail: string
}

function killTree(child: ChildProcess): void {
  if (process.platform === 'win32') {
    if (child.pid) spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, env: buildChildEnv() })
    return
  }
  try { process.kill(-child.pid!, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* 已退 */ } }
}

/** 单条命令：在 cwd 起系统 shell，stdout+stderr 合流进尾部环形缓冲并落盘日志；超时 / 中止 = 树杀 */
async function execVerifyCommand(item: VerifyPlanItem, cwd: string, evidenceDir: string, index: number, signal: VerifyAbort): Promise<VerifyCommandResult> {
  const logFile = `${String(index + 1).padStart(2, '0')}-${safeSegment(item.id)}.log`
  const base = { id: item.id, command: item.command, outputBytes: 0, truncated: false, logFile }
  const started = Date.now()
  const decoder = new ConsoleDecoder()
  const chunks: string[] = []
  let bytes = 0
  let outputBytes = 0
  let droppedBytes = 0
  const onChunk = (d: Buffer): void => {
    outputBytes += d.length
    const piece = decoder.write(d)
    if (piece) chunks.push(piece)
    bytes += d.length
    while (bytes > VERIFY_LOG_MAX_BYTES && chunks.length > 1) {
      const drop = chunks.shift()!
      const n = Buffer.byteLength(drop, 'utf8')
      bytes -= n
      droppedBytes += n
    }
  }
  const finish = async (outcome: VerifyCommandOutcome, exitCode: number | null, note: string): Promise<VerifyCommandResult> => {
    const tail = chunks.join('') + decoder.end()
    const truncated = droppedBytes > 0
    const header = `# verify-runner · id=${item.id} · outcome=${outcome} · exitCode=${exitCode ?? 'null'} · durationMs=${Date.now() - started}${note ? ` · ${note}` : ''}\n# command: ${item.command}\n`
    await mkdir(evidenceDir, { recursive: true })
    await writeFile(path.join(evidenceDir, logFile), header + (truncated ? `…（前文约 ${droppedBytes} 字节超出尾部上限已省略）\n` : '') + tail, 'utf8')
    return { ...base, outcome, exitCode, durationMs: Date.now() - started, outputBytes, truncated, tail }
  }
  let child: ChildProcess
  try {
    const isWin = process.platform === 'win32'
    child = spawn(item.command, {
      cwd,
      windowsHide: true,
      env: { ...buildChildEnv(), CI: '1' },
      shell: isWin ? (process.env['ComSpec'] ?? 'cmd.exe') : '/bin/sh',
      ...(isWin ? {} : { detached: true }),
    })
  } catch (err) {
    return finish('error', null, `spawn 失败：${err instanceof Error ? err.message : String(err)}`)
  }
  child.stdout?.on('data', onChunk)
  child.stderr?.on('data', onChunk)
  return await new Promise<VerifyCommandResult>((resolve) => {
    let settled = false
    let timedOut = false
    let aborted = false
    const timer = setTimeout(() => { timedOut = true; killTree(child) }, item.timeoutMs)
    const offAbort = signal.onAbort(() => { aborted = true; killTree(child) })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      offAbort()
      void finish('error', null, `进程错误：${err.message}`).then(resolve)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      offAbort()
      const exitCode = typeof code === 'number' ? code : null
      const outcome: VerifyCommandOutcome = aborted ? 'aborted' : timedOut ? 'timed-out' : exitCode === 0 ? 'passed' : 'failed'
      void finish(outcome, exitCode, aborted ? '用户停止 / 会话收口' : timedOut ? `超时（${item.timeoutMs}ms）` : '').then(resolve)
    })
  })
}

export interface VerifyRunResult {
  outcome: VerifyRunOutcomeKind
  shadow: { files: number; bytes: number; linked: string[]; snapshotHash: string; copyMs: number } | null
  commands: VerifyCommandResult[]
  workspaceUnchanged: boolean
  changedPaths: string[]
  startedAt: number
  finishedAt: number
  note: string | null
}

export interface VerifyRunOptions {
  workspaceRoot: string
  shadowDir: string
  evidenceDir: string
  /** authorize 返回 'allow'（放行）/ 'deny'（规则硬拒或人审拒绝 / 超时）；抛错 = 该条 error */
  authorize: (item: VerifyPlanItem, index: number) => Promise<'allow' | 'deny' | 'skip'>
  signal: VerifyAbort
}

/**
 * 执行器主体：副本 → 逐条授权 + 串行执行 → 工作区指纹复核 → 清理副本。任一副本失败 = copy-failed（零命令执行）。
 * 返回值自带全部落盘事实；链上叙事与证据包由调用方组装（输出原文不进链）。
 */
export async function runVerifyCommands(plan: readonly VerifyPlanItem[], opts: VerifyRunOptions): Promise<VerifyRunResult> {
  const startedAt = Date.now()
  const note = (outcome: VerifyRunOutcomeKind, shadow: VerifyRunResult['shadow'], commands: VerifyCommandResult[], ws: boolean, changed: string[], n: string | null): VerifyRunResult =>
    ({ outcome, shadow, commands, workspaceUnchanged: ws, changedPaths: changed, startedAt, finishedAt: Date.now(), note: n })
  if (opts.signal.aborted) return note('aborted', null, [], true, [], '开始前已被中止')
  const shadow = await createShadowCopy(opts.workspaceRoot, opts.shadowDir)
  if (!shadow.ok) return note('copy-failed', null, [], true, [], shadow.error)
  const commands: VerifyCommandResult[] = []
  try {
    for (let i = 0; i < plan.length; i++) {
      const item = plan[i]!
      if (opts.signal.aborted) break
      let auth: 'allow' | 'deny' | 'skip'
      try {
        auth = await opts.authorize(item, i)
      } catch (err) {
        auth = 'deny'
        commands.push({ id: item.id, command: item.command, outcome: 'error', exitCode: null, durationMs: 0, outputBytes: 0, truncated: false, logFile: null, tail: `授权环节异常：${err instanceof Error ? err.message : String(err)}` })
        continue
      }
      if (auth === 'skip') {
        commands.push({ id: item.id, command: item.command, outcome: 'denied', exitCode: null, durationMs: 0, outputBytes: 0, truncated: false, logFile: null, tail: '会话策略「只读」——不执行验证命令' })
        continue
      }
      if (auth === 'deny') {
        commands.push({ id: item.id, command: item.command, outcome: 'denied', exitCode: null, durationMs: 0, outputBytes: 0, truncated: false, logFile: null, tail: '命令被安全规则或人审拒绝' })
        continue
      }
      commands.push(await execVerifyCommand(item, shadow.dest, opts.evidenceDir, i, opts.signal))
    }
  } finally {
    await removeTree(shadow.dest).catch(() => undefined)
  }
  // 执行前后 diff 校验（§5.2）：指纹复核自身失败（工作区在验证期间膨胀超帽 / 读错误）= 不能证明没动 → 如实标 false
  const after = await walkCopySet(opts.workspaceRoot).catch(() => null)
  const afterFp = after ? fingerprintOf(after) : null
  const changed = afterFp ? changedPathsBetween(shadow.fingerprint, afterFp) : ['（工作区指纹复核失败——无法证明验证未改动工作区）']
  const aborted = opts.signal.aborted || commands.some((c) => c.outcome === 'aborted')
  const timedOut = commands.some((c) => c.outcome === 'timed-out')
  const executed = commands.filter((c) => c.outcome === 'passed' || c.outcome === 'failed')
  // passed 须全部命令真跑且都 exit 0；有失败 = failed；跑了一部分（其余被拒 / 出错）= partial；一条没跑 = error
  const outcome: VerifyRunOutcomeKind = aborted ? 'aborted'
    : timedOut ? 'timed-out'
      : executed.some((c) => c.outcome === 'failed') ? 'failed'
        : executed.length > 0 && executed.length === commands.length ? 'passed'
          : executed.length > 0 ? 'partial'
            : 'error'
  const partial = commands.filter((c) => c.outcome === 'denied' || c.outcome === 'error').map((c) => c.id)
  return note(outcome, { files: shadow.files, bytes: shadow.bytes, linked: shadow.linked, snapshotHash: shadow.snapshotHash, copyMs: shadow.copyMs }, commands, afterFp !== null && changed.length === 0, changed,
    partial.length ? `未执行：${partial.join('、')}（${commands.find((c) => partial.includes(c.id))?.tail ?? ''}）` : null)
}

// ────────────── 受管读面：verify_read ──────────────

export const VERIFY_READ_CHARS = 8000
export const VERIFY_READ_MAX_CHARS = 20_000

/**
 * verify_read（verifier 声明档专属）：按文件名读证据日志（evidenceDir = 本次验收的证据目录；缺席 = 本次验收没有
 * 影子副本验证证据，调用即报错——不静默返回空）。只认 *.log 文件名、无路径轴；分页 offsetChars / maxChars。
 */
export function verifyLogReadTool(evidenceDir: string | null): HostToolDef {
  return {
    name: 'verify_read',
    declaredSideEffect: 'readonly',
    description:
      '分页读取宿主影子副本验证的证据日志（证据包 verify.commands[].logFile 给出文件名）。参数：file（必填，logFile 值）、' +
      `offsetChars?（缺省 0）、maxChars?（缺省 ${VERIFY_READ_CHARS}、上限 ${VERIFY_READ_MAX_CHARS}）。输出已脱敏。`,
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '证据日志文件名（证据包里 verify.commands[].logFile）' },
        offsetChars: { type: 'integer', description: '起始字符偏移（缺省 0）' },
        maxChars: { type: 'integer', description: '本次读取的字符数上限' },
      },
      required: ['file'],
    },
    run: async (args) => {
      const a = (args ?? {}) as Record<string, unknown>
      const file = typeof a['file'] === 'string' ? a['file'] : ''
      if (!evidenceDir) throw new Error('CAR-E-VERIFY-READ: 本次验收没有影子副本验证证据（契约未声明 verify.commands 或执行器未装配）')
      if (!/^[A-Za-z0-9][\w.-]*\.log$/.test(file) || file.includes('..')) throw new Error(`CAR-E-VERIFY-READ: 非法的证据文件名（${file.slice(0, 64)}）——只认证据包给出的 logFile`)
      const pick = (v: unknown, fallback: number, max: number): number => {
        const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
        return Number.isFinite(n) ? Math.min(max, Math.max(0, Math.floor(n))) : fallback
      }
      const offset = pick(a['offsetChars'], 0, Number.MAX_SAFE_INTEGER)
      const maxChars = Math.max(1, pick(a['maxChars'], VERIFY_READ_CHARS, VERIFY_READ_MAX_CHARS))
      const target = path.join(evidenceDir, file)
      const st = await stat(target).catch(() => null)
      if (!st || !st.isFile()) throw new Error(`CAR-E-VERIFY-READ: 证据日志不存在（${file}）`)
      const text = await readFile(target, 'utf8')
      const r = redact(text.slice(offset, offset + maxChars))
      return {
        file,
        offsetChars: offset,
        nextOffset: offset + maxChars < text.length ? offset + maxChars : null,
        totalChars: text.length,
        content: r.redacted,
        redactedCount: r.redactedCount,
      }
    },
  }
}

/** 证据清单落盘（manifest.json——原子写 tmp+rename） */
export async function writeVerifyManifest(evidenceDir: string, manifest: unknown): Promise<void> {
  await mkdir(evidenceDir, { recursive: true })
  const tmp = path.join(evidenceDir, 'manifest.json.tmp')
  await writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8')
  await rename(tmp, path.join(evidenceDir, 'manifest.json'))
}

/** 证据目录按龄清扫（evidenceRoot/<runId>/<specHash>/ 的 mtime 早于 olderThanMs = 整个移除） */
export async function sweepEvidenceRoot(evidenceRoot: string, olderThanMs: number): Promise<number> {
  const cutoff = Date.now() - olderThanMs
  let n = 0
  for (const d of await readdir(evidenceRoot, { withFileTypes: true }).catch(() => [])) {
    const runDir = path.join(evidenceRoot, d.name)
    for (const s of await readdir(runDir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(runDir, s.name)
      const st = await stat(p).catch(() => null)
      if (!st || st.mtimeMs > cutoff) continue
      await removeTree(p)
      n++
    }
    if ((await readdir(runDir).catch(() => [1])).length === 0) await rmdir(runDir).catch(() => undefined)
  }
  return n
}
