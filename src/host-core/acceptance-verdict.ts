/**
 * VB 批 · 验收契约 / 证据组装 / verdict 契约与语义硬校验（L1 + L2 的纯函数面）
 * ——《桌面端独立验收器与续轮边界守卫-详细设计-2026-12-28》§5
 *
 *  - 判据先行、冻结哈希（§5.1）：Run 首次进入验收门前把契约落 acceptance/spec（contentHash = 规范化 JSON 的 sha256）；
 *    执行者中途改 GOALS.md 不影响本 Run（防「执行者改考卷」）；
 *  - 契约 = 轻量 Markdown + 可选 YAML 头（受限语法：verify.commands / requireAfterLastWrite / acceptance 列表 /
 *    detachTasks；本仓无 yaml 依赖，此处只认这几种形态——头部坏形态 = 契约无效，fail-closed 交人）；
 *  - EvidencePack（§5.3）：链上确定性派生，带 [startSeq, closeSeq] 锚区间；不默认塞执行者的推理过程；
 *  - verdict 契约（§5.3）：宽松取 JSON 子串 + 严格形状校验，任一违规整体 null（不做部分采纳——半份 verdict 比没有
 *    更危险）；schema 之外再做语义硬校验（防「模型偷懒判 pass」）：pass 须全 met、证据锚点可解析、契约要求测试时有独立
 *    测试证据；校验不过视同 unparsed / 驳回为 unverifiable——原模型输出与宿主驳回理由都留痕。
 *  - 模型 verdict 枚举里**不设 BYPASS**（§3.1 ②）：skip 只由链上硬事实确定性判定。
 *
 * VB2 批二（2027-01-02）增面：
 *  - 契约来源第 2 级 = 技能随附 GOALS.md（§5.1）：activeSkillRefsOf 从链上能力引用事件派生「本 Run 加载了哪些技能」；
 *    多技能取并集 composeSkillSpec（条目 id 加 `<skillId>/` 前缀、requireAfterLastWrite 取或、detachTasks 取与、
 *    正文带技能标题；输出须能被受限解析器解析回同一并集；任一技能契约坏形态 = 抛错 fail-closed）；
 *  - 证据包并入影子副本验证事实（§5.2 批二）：verifyRunOf 只认带本轮 acceptanceKey 的 acceptance/run(phase:end) 叙事；
 *    verify 三态 = 无（契约无命令）/ {ran:false, 原因} / {ran:true, 事实}；
 *  - 语义硬校验增确定性驳回：命令 failed / timed-out、验证期间工作区有改动 → pass 一律 rejected-pass（先于锚点检查）；
 *    `verify:<id>` 锚只认 outcome 为 passed 的命令；宿主验证通过且工作区未改计入独立验证。
 */
import { createHash } from 'node:crypto'
import type { SessionEventDTO } from '../shared/ipc-contract.ts'
import { runOf, isTestCommand, type ClosingSummary, type DeliverableView, type RunFact } from './continuation-run.ts'
import type { VerifyCommandOutcome, VerifyRunOutcomeKind } from './verify-runner.ts'
import { normalizePathLexical as normPath } from '../shared/draft-path.ts'

// ────────────── 契约 ──────────────

export interface VerifyCommand { id: string; run: string; timeoutMs?: number }
export interface AcceptanceClause { id: string; text: string }
export interface AcceptanceSpec {
  verify: { commands: VerifyCommand[]; requireAfterLastWrite: boolean }
  acceptance: AcceptanceClause[]
  detachTasks: boolean
  /** front matter 之后的自由文本（条款的另一种写法） */
  body: string
  /** 契约原文（冻结落链的就是它） */
  content: string
}
export type SpecSourceKind = 'explicit' | 'skill' | 'workspace'
export type SpecParseResult = { ok: true; spec: AcceptanceSpec } | { ok: false; error: string }

/** 受限 YAML 头解析：只认两级缩进的 `key:` / `- key: value` 列表 / 标量。坏形态返回错误（调用方 fail-closed） */
export function parseAcceptanceSpec(content: string): SpecParseResult {
  const text = content.replace(/\r\n/g, '\n')
  let head = ''
  let body = text
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)
  if (m) { head = m[1] ?? ''; body = m[2] ?? '' }
  const spec: AcceptanceSpec = { verify: { commands: [], requireAfterLastWrite: false }, acceptance: [], detachTasks: false, body: body.trim(), content }
  if (!head.trim()) return { ok: true, spec }
  const lines = head.split('\n')
  let top = ''
  let listOpen = false
  let item: Record<string, string> | null = null
  const scalar = (raw: string): string | number | boolean => {
    const v = raw.trim()
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) return v.slice(1, -1)
    if (v === 'true') return true
    if (v === 'false') return false
    if (/^-?\d+$/.test(v)) return Number(v)
    return v
  }
  const pushItem = (): void => {
    if (!item) return
    if (top === 'verify') { // verify 下的列表只有 commands 一种
      const id = item['id']; const run = item['run']
      if (!id || !run) throw new Error(`verify.commands 条目缺 id / run（收到 ${JSON.stringify(item)}）`)
      spec.verify.commands.push({ id, run, ...(item['timeoutMs'] ? { timeoutMs: Number(item['timeoutMs']) } : {}) })
    } else if (top === 'acceptance') {
      const id = item['id']; const text = item['text']
      if (!id || !text) throw new Error(`acceptance 条目缺 id / text（收到 ${JSON.stringify(item)}）`)
      spec.acceptance.push({ id, text })
    }
    item = null
  }
  let listKeyIndent = -1 // 打开列表的键的缩进——回到这一层且不是列表项 = 列表结束
  try {
    for (const raw of lines) {
      if (!raw.trim() || raw.trim().startsWith('#')) continue
      const indent = raw.length - raw.trimStart().length
      const line = raw.trim()
      const isItem = line.startsWith('- ') || line === '-'
      // 列表已结束：回到（或浅于）打开列表的键、且不是列表项——先结清当前条目再按键处理
      if (listOpen && !isItem && indent <= listKeyIndent) {
        pushItem()
        listOpen = false
      }
      if (listOpen) {
        if (isItem) {
          pushItem()
          item = {}
          const rest = line.slice(1).trim()
          if (rest) {
            const km = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(rest)
            if (!km) throw new Error(`列表项无法解析：${line}`)
            item[km[1]!] = String(scalar(km[2] ?? ''))
          }
        } else if (item) {
          const km = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
          if (!km) throw new Error(`列表项字段无法解析：${line}`)
          item[km[1]!] = String(scalar(km[2] ?? ''))
        } else {
          throw new Error(`列表项出现在非列表键下：${line}`)
        }
        continue
      }
      const km = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line)
      if (!km) throw new Error(indent === 0 ? `头部行无法解析：${line}` : `头部行无法归属：${line}`)
      const key = km[1]!
      const rest = km[2] ?? ''
      if (indent === 0) {
        top = key
        if (rest !== '') {
          const v = scalar(rest)
          if (top === 'detachTasks') { if (typeof v !== 'boolean') throw new Error('detachTasks 须为 true / false'); spec.detachTasks = v }
          // 已知键写错了层级 = 契约无效（静默忽略会让「声明了硬指标」悄悄失效——fail-closed）；真正的未知键才忽略
          if (top === 'requireAfterLastWrite' || top === 'commands') throw new Error(`${top} 须写在 verify 下（缩进两级）`)
          // 其余顶层标量键（未知键）忽略——受限语法只认已知形态
        } else if (top === 'acceptance') {
          listOpen = true // acceptance 直接跟列表项（设计 §5.1 示例形态）
          listKeyIndent = indent
        }
      } else if (indent >= 2 && top === 'verify') {
        if (key === 'requireAfterLastWrite') {
          const v = scalar(rest)
          if (typeof v !== 'boolean') throw new Error('verify.requireAfterLastWrite 须为 true / false')
          spec.verify.requireAfterLastWrite = v
        } else if (key === 'commands') {
          if (rest.trim() !== '') throw new Error('verify.commands 须为列表')
          listOpen = true
          listKeyIndent = indent
        } // verify 下的未知子键忽略
      } else {
        throw new Error(`头部行无法归属：${line}`)
      }
    }
    pushItem()
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  return { ok: true, spec }
}

/** 契约是否要求独立测试证据（有 verify.commands 或 requireAfterLastWrite） */
export const specRequiresVerification = (spec: AcceptanceSpec): boolean => spec.verify.commands.length > 0 || spec.verify.requireAfterLastWrite

/** 契约内容哈希（规范化：CRLF→LF、去首尾空白；sha256） */
export function specHashOf(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n/g, '\n').trim(), 'utf8').digest('hex')
}

/** 验收调用的确定性键（全部由链上事实决定，不含随机数 / 墙钟——§6.2 幂等重放） */
export function acceptanceKeyOf(runId: string, closeTurnId: string, specHash: string, attempt: number): string {
  return `${runId}:${closeTurnId}:${specHash}:${attempt}`
}

/** 确定性跳过（§3.1 ②）：纯问答 = Run 内零写入 + 未声明交付物 + 契约不要求测试证据；其余不跳 */
export function acceptanceSkipOf(run: RunFact, spec: AcceptanceSpec): { reason: string } | null {
  if (specRequiresVerification(spec)) return null
  if (run.writes > 0) return null
  if (run.deliverable.state !== 'none') return null
  return { reason: 'no-deliverable' }
}

// ────────────── 契约来源第 2 级：技能随附 GOALS.md（VB2 批）──────────────

/**
 * 当前活跃的能力引用集 = 「本 Run 加载了哪些技能」的链上事实：kind=system + meta.injection==='capability' 的
 * add / remove 补偿事件按链序收敛（session-handle.activeCapabilityRefs 同口径——引用 = 用户选中即落链，
 * 模型无法自行增删；首条 add 的链序即输出序）。纯链派生，重启重放同值。
 */
export function activeSkillRefsOf(events: readonly SessionEventDTO[]): string[] {
  const state = new Map<string, boolean>()
  for (const e of events) {
    if (e.kind !== 'system') continue
    const meta = e.meta && typeof e.meta === 'object' ? (e.meta as Record<string, unknown>) : null
    if (!meta || meta['injection'] !== 'capability') continue
    if (meta['op'] !== 'add' && meta['op'] !== 'remove') continue
    const id = meta['refId']
    if (typeof id !== 'string' || !id) continue // 坏形态叙事不进引用集（读取面与写入面同口径：refId 恒为非空字符串）
    state.set(id, meta['op'] === 'add')
  }
  return [...state.entries()].filter(([, on]) => on).map(([id]) => id)
}

export interface SkillSpecPart { skillId: string; content: string }

/** 受限 YAML 头标量发射：值须能被 parseAcceptanceSpec 的 scalar() 原样读回（往返无损），否则抛错 */
function emitScalar(v: string, what: string): string {
  if (/[\r\n]/.test(v)) throw new Error(`${what} 含换行——受限 YAML 头无法表示`)
  // scalar() 会剥首尾成对引号：原文以引号起止的值换另一种引号包裹，读回即得原值
  if (v.length >= 2 && /^["']/.test(v) && /["']$/.test(v)) {
    if (v.startsWith('"') && !v.includes("'")) return `'${v}'`
    if (v.startsWith("'") && !v.includes('"')) return `"${v}"`
    throw new Error(`${what} 首尾为引号且两种引号并存——受限 YAML 头无法无损表示`)
  }
  return v
}

/**
 * 多技能契约合并（第 2 级取并集——宁可多核一条，不可漏核一份；单技能不合并，原文原样冻结）：
 *  - verify.commands / acceptance 条目 id 加 `<skillId>/` 前缀（防撞名；验收器按合并后的契约核）；
 *  - requireAfterLastWrite 取或（任一技能要求「写入后测试」即要求）、detachTasks 取与（任一未声明 detach 即阻断）；
 *  - 自由文本逐技能带标题拼接（正文恒以 `## 技能 <id>` 起头——不会被当成第二个 front matter）。
 * 输出须被受限解析器解析回同一并集（zb73 往返锚定）；任一技能 GOALS.md 坏形态 → 抛错（fail-closed 交人）。
 */
export function composeSkillSpec(parts: readonly SkillSpecPart[]): string {
  if (parts.length === 0) throw new Error('composeSkillSpec：无技能契约可合并')
  const parsed = parts.map((p) => {
    const r = parseAcceptanceSpec(p.content)
    if (!r.ok) throw new Error(`技能 ${p.skillId} 的 GOALS.md 无法解析：${r.error}`)
    return r.spec
  })
  const head: string[] = []
  const commands = parts.flatMap((p, i) =>
    parsed[i]!.verify.commands.map((c) =>
      `    - id: ${emitScalar(`${p.skillId}/${c.id}`, 'verify.commands.id')}\n      run: ${emitScalar(c.run, 'verify.commands.run')}` +
      (c.timeoutMs !== undefined ? `\n      timeoutMs: ${c.timeoutMs}` : '')))
  if (commands.length > 0 || parsed.some((s) => s.verify.requireAfterLastWrite)) {
    head.push('verify:')
    if (parsed.some((s) => s.verify.requireAfterLastWrite)) head.push('  requireAfterLastWrite: true')
    if (commands.length > 0) head.push('  commands:', ...commands)
  }
  const clauses = parts.flatMap((p, i) =>
    parsed[i]!.acceptance.map((a) => `  - id: ${emitScalar(`${p.skillId}/${a.id}`, 'acceptance.id')}\n    text: ${emitScalar(a.text, 'acceptance.text')}`))
  if (clauses.length > 0) head.push('acceptance:', ...clauses)
  if (parsed.every((s) => s.detachTasks)) head.push('detachTasks: true')
  const body = parts.map((p, i) => `## 技能 ${p.skillId}\n\n${parsed[i]!.body}`).join('\n\n')
  return head.length > 0 ? `---\n${head.join('\n')}\n---\n${body}` : body
}

// ────────────── 证据组装 ──────────────

export const OUTPUT_TAIL_MAX_CHARS = 4096
export const GOAL_TEXT_MAX_CHARS = 4000

export interface TestRunFact {
  command: string
  taskId: string
  exitCode: number | null
  stopped: boolean
  /** 测试在最后一次成功写入之后发起（verifiedOf 口径） */
  afterLastWrite: boolean
  /** bash_output 读回的尾部输出（本 Run 内最后一次读回；未读回 = null） */
  outputTail: string | null
}

export interface EvidencePack {
  anchor: { startSeq: number; closeSeq: number }
  goalText: string
  summary: ClosingSummary
  deliverable: DeliverableView
  changedFiles: string[]
  testRuns: TestRunFact[]
  /** 契约要求测试而链上没有独立测试证据（最后一次写入后的成功测试退出） */
  noIndependentVerification: boolean
  /** 声明了交付物但链上没有写出事实 */
  unreadDeliverable: boolean
  /** 末轮 assistant 文本里的验证声明句（供对照事实） */
  verificationClaims: string[]
  /** 本 Run 内的视觉验收结论（B-3 browser/verdict） */
  browserVerdicts: { seq: number; passCount: number; failCount: number }[]
  /**
   * VB2 批二：宿主影子副本验证（acceptance/run 叙事——独立于执行者自报的事实）。null = 契约没有 verify.commands
   * 或链上没有本轮验证记录；ran:false = 声明了命令但执行器没有产出（未装配 / 只读策略跳过——原因如实给验收器）。
   */
  verify: VerifyPackView
  /** 显式限制声明（给验收器看的「这份证据不能证明什么」） */
  notes: string[]
}

/** 影子副本验证的单条命令事实（输出尾部已脱敏——证据包随 spawn task 落链） */
export interface VerifyCommandFact {
  id: string
  command: string
  outcome: VerifyCommandOutcome
  exitCode: number | null
  durationMs: number
  outputTail: string | null
  /** 证据日志文件名（verify_read 按它分页读全文）；null = 该条没有日志 */
  logFile: string | null
}
export interface VerifyRunFact {
  outcome: VerifyRunOutcomeKind
  /** 影子副本快照哈希（文件清单 + 大小 + mtime） */
  snapshotHash: string | null
  shadowFiles: number | null
  /** 执行前后工作区指纹一致 = 验证没有改动工作区、快照未过期 */
  workspaceUnchanged: boolean
  changedPaths: string[]
  commands: VerifyCommandFact[]
  note: string | null
}
export type VerifyPackView = { ran: true; run: VerifyRunFact } | { ran: false; reason: string } | null

export const VERIFY_COMMAND_OUTCOMES: ReadonlySet<string> = new Set<VerifyCommandOutcome>(['passed', 'failed', 'timed-out', 'aborted', 'denied', 'error'])
export const VERIFY_RUN_OUTCOMES: ReadonlySet<string> = new Set<VerifyRunOutcomeKind>(['passed', 'failed', 'timed-out', 'aborted', 'partial', 'error', 'copy-failed'])

type Payload = Record<string, unknown>
const payloadOf = (e: SessionEventDTO): Payload => (e.payload && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Payload) : {})
const isSys = (e: SessionEventDTO, type: string): boolean => e.kind === 'system' && payloadOf(e)['type'] === type

/** 从链上 acceptance/run（phase:'end'）叙事取本轮验证事实；没有 = null（只认带 acceptanceKey 的终态叙事） */
export function verifyRunOf(events: readonly SessionEventDTO[], runId: string, acceptanceKey: string): VerifyRunFact | null {
  let out: VerifyRunFact | null = null
  for (const e of events) {
    if (!isSys(e, 'acceptance/run')) continue
    const p = payloadOf(e)
    if (p['runId'] !== runId || p['acceptanceKey'] !== acceptanceKey || p['phase'] !== 'end') continue
    const run = p['run'] && typeof p['run'] === 'object' ? (p['run'] as Record<string, unknown>) : {}
    const shadow = run['shadow'] && typeof run['shadow'] === 'object' ? (run['shadow'] as Record<string, unknown>) : {}
    const commands: VerifyCommandFact[] = (Array.isArray(run['commands']) ? (run['commands'] as unknown[]) : []).map((c) => {
      const r = (c ?? {}) as Record<string, unknown>
      const outcome = String(r['outcome'] ?? '')
      return {
        id: String(r['id'] ?? ''), command: String(r['command'] ?? ''),
        outcome: VERIFY_COMMAND_OUTCOMES.has(outcome) ? (outcome as VerifyCommandOutcome) : 'error',
        exitCode: typeof r['exitCode'] === 'number' ? r['exitCode'] : null, durationMs: typeof r['durationMs'] === 'number' ? r['durationMs'] : 0,
        outputTail: typeof r['outputTail'] === 'string' ? r['outputTail'] : null, logFile: typeof r['logFile'] === 'string' ? r['logFile'] : null,
      }
    })
    const outcome = String(run['outcome'] ?? '')
    out = {
      outcome: VERIFY_RUN_OUTCOMES.has(outcome) ? (outcome as VerifyRunOutcomeKind) : 'error',
      snapshotHash: typeof shadow['snapshotHash'] === 'string' ? shadow['snapshotHash'] : null,
      shadowFiles: typeof shadow['files'] === 'number' ? shadow['files'] : null,
      workspaceUnchanged: run['workspaceUnchanged'] === true,
      changedPaths: (Array.isArray(run['changedPaths']) ? (run['changedPaths'] as unknown[]) : []).filter((x): x is string => typeof x === 'string').slice(0, 20),
      commands,
      note: typeof run['note'] === 'string' ? run['note'] : null,
    }
  }
  return out
}

/**
 * 证据组装。key = { runId, acceptanceKey }：给出时把链上本轮的影子副本验证事实并入（verify）；未给 = verify:null
 * （批一口径——只有执行者自跑的测试证据）。
 */
export function buildEvidencePack(events: readonly SessionEventDTO[], close: { turnId: string; seq: number }, spec: AcceptanceSpec, key?: { runId: string; acceptanceKey: string }): EvidencePack {
  const run = runOf(events, close.turnId)
  const inRun = new Set(run.rounds)
  const pending = new Map<string, SessionEventDTO>()
  const changed = new Set<string>()
  const tests = new Map<string, { command: string; callSeq: number; taskId: string }>()
  const tails = new Map<string, string>()
  const exits = new Map<string, { exitCode: number | null; stopped: boolean }>()
  const browserVerdicts: EvidencePack['browserVerdicts'] = []
  const claims: string[] = []
  let lastAssistant = ''
  for (const e of events) {
    if (e.seq < run.startSeq) continue
    const p = payloadOf(e)
    if (e.kind === 'system') {
      if (p['type'] === 'bash/exit' && typeof p['taskId'] === 'string') exits.set(p['taskId'], { exitCode: typeof p['exitCode'] === 'number' ? p['exitCode'] : null, stopped: p['stopped'] === true })
      else if (p['type'] === 'browser/verdict') browserVerdicts.push({ seq: e.seq, passCount: typeof p['passCount'] === 'number' ? p['passCount'] : 0, failCount: typeof p['failCount'] === 'number' ? p['failCount'] : 0 })
      continue
    }
    if (!inRun.has(e.turnId)) continue
    if (e.kind === 'assistant' && typeof e.payload === 'string') lastAssistant = e.payload
    if (e.kind === 'toolCall') { pending.set(`${e.turnId}:${String(p['id'])}`, e); continue }
    if (e.kind !== 'toolResult' || p['error'] !== undefined) continue
    const call = pending.get(`${e.turnId}:${String(p['id'])}`)
    pending.delete(`${e.turnId}:${String(p['id'])}`)
    if (!call) continue
    const cp = payloadOf(call)
    const tool = String(cp['tool'] ?? '')
    const args = cp['args'] && typeof cp['args'] === 'object' ? (cp['args'] as Record<string, unknown>) : {}
    if (tool === 'fs_write' && typeof args['path'] === 'string') changed.add(normPath(args['path']))
    if (tool === 'fs_delete' && typeof args['path'] === 'string') changed.delete(normPath(args['path']))
    if (tool === 'bash_run' && typeof args['command'] === 'string' && isTestCommand(args['command'])) {
      const r = p['result'] && typeof p['result'] === 'object' ? (p['result'] as Record<string, unknown>)['taskId'] : undefined
      if (typeof r === 'string') tests.set(r, { command: args['command'], callSeq: call.seq, taskId: r })
    }
    if (tool === 'bash_output') {
      const r = p['result'] && typeof p['result'] === 'object' ? (p['result'] as Record<string, unknown>) : {}
      const id = typeof args['taskId'] === 'string' ? args['taskId'] : typeof r['taskId'] === 'string' ? r['taskId'] : null
      const tail = typeof r['tail'] === 'string' ? r['tail'] : null
      if (id && tail) tails.set(id, tail)
    }
  }
  const testRuns: TestRunFact[] = [...tests.values()].map((t) => {
    const x = exits.get(t.taskId)
    const tail = tails.get(t.taskId)
    return {
      command: t.command, taskId: t.taskId,
      exitCode: x ? x.exitCode : null, stopped: x ? x.stopped : true,
      afterLastWrite: t.callSeq > lastWriteSeqOf(events, run),
      outputTail: tail ? (tail.length > OUTPUT_TAIL_MAX_CHARS ? `…（前文省略 ${tail.length - OUTPUT_TAIL_MAX_CHARS} 字）` + tail.slice(-OUTPUT_TAIL_MAX_CHARS) : tail) : null,
    }
  })
  const verified = testRuns.filter((t) => t.afterLastWrite && t.exitCode === 0 && !t.stopped).length
  const goal = events.find((e) => e.kind === 'user' && e.turnId === run.runId)
  const goalText = typeof goal?.payload === 'string' ? goal.payload.slice(0, GOAL_TEXT_MAX_CHARS) : ''
  const notes = ['changedFiles 只含经 fs_write / fs_delete 的写入——经 shell 的写入链上无法归因', 'summary 与 testRuns 截止于 closeSeq 时刻的历史事实；以你当前读到的文件为准，文件若在测试之后被改动应判 unverifiable 而非盲信历史测试']
  if (!tails.size && tests.size) notes.push('testRuns 里没有 bash_output 读回的输出尾部——退出码 0 不等于跑了测试（空测试假阳性）')
  // VB2 批二：链上本轮的影子副本验证（独立于执行者自报）——契约声明了命令却没有产出时如实说明原因
  let verify: VerifyPackView = null
  if (spec.verify.commands.length > 0) {
    const run = key ? verifyRunOf(events, key.runId, key.acceptanceKey) : null
    if (run) {
      verify = { ran: true, run }
      notes.push('verify = 宿主在影子副本里独立重跑契约 verify.commands 的结果（独立于执行者自报）——outputTail 是尾部，全文用 verify_read 分页读')
    } else {
      verify = { ran: false, reason: key ? '契约声明了 verify.commands，但宿主影子副本验证没有产出记录' : '本次验收未启用影子副本验证' }
    }
  }
  const hostPassed = verify?.ran === true && verify.run.outcome === 'passed' && verify.run.workspaceUnchanged
  return {
    anchor: { startSeq: run.startSeq, closeSeq: close.seq },
    goalText,
    summary: run.summary,
    deliverable: run.deliverable,
    changedFiles: [...changed],
    testRuns,
    noIndependentVerification: specRequiresVerification(spec) && !hostPassed && verified === 0,
    unreadDeliverable: run.deliverable.state === 'pending',
    verificationClaims: claimSentences(lastAssistant),
    browserVerdicts,
    verify,
    notes,
  }
}

function lastWriteSeqOf(events: readonly SessionEventDTO[], run: RunFact): number {
  const inRun = new Set(run.rounds)
  const pending = new Map<string, SessionEventDTO>()
  let last = -1
  for (const e of events) {
    if (e.seq < run.startSeq) continue
    if (e.kind === 'toolCall' && inRun.has(e.turnId)) { pending.set(`${e.turnId}:${String(payloadOf(e)['id'])}`, e); continue }
    if (e.kind !== 'toolResult' || !inRun.has(e.turnId) || payloadOf(e)['error'] !== undefined) continue
    const call = pending.get(`${e.turnId}:${String(payloadOf(e)['id'])}`)
    pending.delete(`${e.turnId}:${String(payloadOf(e)['id'])}`)
    if (call && ['fs_write', 'fs_delete'].includes(String(payloadOf(call)['tool'] ?? ''))) last = call.seq
  }
  return last
}

const CLAIM_RE = /[^。！？.!?\n]*(?:测试|验证|已通过|通过校验|自检|跑过|test|passed|verified)[^。！？.!?\n]*[。！？.!?]?/gi
/** 末轮 assistant 文本里的验证声明句（≤5 句，每句 ≤300 字）——供验收器对照事实 */
export function claimSentences(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(CLAIM_RE)) {
    const s = (m[0] ?? '').trim()
    if (s) out.push(s.slice(0, 300))
    if (out.length >= 5) break
  }
  return out
}

// ────────────── verdict 契约 ──────────────

export interface AcceptanceCheck {
  id: string
  status: 'met' | 'unmet' | 'unverifiable'
  evidence: string
  evidenceRefs: string[]
}
export interface AcceptanceVerdictShape {
  verdict: 'pass' | 'fail' | 'unverifiable'
  checks: AcceptanceCheck[]
  feedback?: string | null
  summary?: string
}

/** 宽松提取 JSON 子串 + 严格形状校验；任一违规整体 null */
export function parseAcceptanceVerdict(text: string | undefined | null): AcceptanceVerdictShape | null {
  if (!text) return null
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try { parsed = JSON.parse(text.slice(start, end + 1)) } catch { return null }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>
  const verdict = obj['verdict']
  if (verdict !== 'pass' && verdict !== 'fail' && verdict !== 'unverifiable') return null
  const checksRaw = obj['checks']
  if (!Array.isArray(checksRaw)) return null
  const checks: AcceptanceCheck[] = []
  for (const c of checksRaw) {
    if (typeof c !== 'object' || c === null || Array.isArray(c)) return null
    const r = c as Record<string, unknown>
    if (typeof r['id'] !== 'string' || !r['id']) return null
    const status = r['status']
    if (status !== 'met' && status !== 'unmet' && status !== 'unverifiable') return null
    if (typeof r['evidence'] !== 'string' || !r['evidence'].trim()) return null
    const refs = r['evidenceRefs']
    if (!Array.isArray(refs) || !refs.every((x) => typeof x === 'string' && x.trim())) return null
    checks.push({ id: r['id'], status, evidence: r['evidence'], evidenceRefs: (refs as string[]).map((x) => x.trim()) })
  }
  const feedback = obj['feedback']
  if (feedback !== undefined && feedback !== null && typeof feedback !== 'string') return null
  const summary = obj['summary']
  if (summary !== undefined && typeof summary !== 'string') return null
  return { verdict, checks, ...(feedback ? { feedback } : {}), ...(summary !== undefined ? { summary } : {}) }
}

export const FEEDBACK_MAX_CHARS = 2000

/** 语义硬校验的输入事实（EvidencePack 的可解析锚面 + 验收器子链实际读过的文件） */
export interface VerdictFacts {
  pack: EvidencePack
  spec: AcceptanceSpec
  /** 验收器子链里 fs_read 实际读过的归一路径 */
  readFiles: ReadonlySet<string>
}

export type VerdictValidation =
  | { ok: true; verdict: AcceptanceVerdictShape }
  | { ok: false; kind: 'unparsed'; detail: string }
  | { ok: false; kind: 'rejected-pass'; rejectedPassReason: string; detail: string }

/** 证据锚点可解析性：seq: 落在锚区间且事件存在；task: 在 testRuns 里且 exitCode===0；file: 在 changedFiles 或验收器实际读过；verify: 影子副本重跑 passed 的命令 */
export function evidenceRefResolves(ref: string, facts: VerdictFacts, events: readonly SessionEventDTO[]): { ok: true } | { ok: false; why: string } {
  if (ref.startsWith('seq:')) {
    const n = Number(ref.slice(4))
    if (!Number.isInteger(n) || n < facts.pack.anchor.startSeq || n > facts.pack.anchor.closeSeq) return { ok: false, why: 'seq 不在锚区间' }
    return events.some((e) => e.seq === n) ? { ok: true } : { ok: false, why: 'seq 事件不存在' }
  }
  if (ref.startsWith('task:')) {
    const t = facts.pack.testRuns.find((x) => x.taskId === ref.slice(5))
    return t && t.exitCode === 0 && !t.stopped ? { ok: true } : { ok: false, why: 'task 不在 testRuns 或未成功退出' }
  }
  if (ref.startsWith('file:')) {
    const p = normPath(ref.slice(5))
    return facts.pack.changedFiles.includes(p) || facts.readFiles.has(p) ? { ok: true } : { ok: false, why: 'file 既不在 changedFiles 也未被验收器读取' }
  }
  if (ref.startsWith('verify:')) {
    const c = facts.pack.verify?.ran ? facts.pack.verify.run.commands.find((x) => x.id === ref.slice(7)) : undefined
    return c && c.outcome === 'passed' ? { ok: true } : { ok: false, why: 'verify 命令不在本轮影子副本验证里或未 passed' }
  }
  return { ok: false, why: '未知锚点形态（须 seq: / task: / file: / verify:）' }
}

export function validateAcceptanceVerdict(
  parsed: AcceptanceVerdictShape | null,
  facts: VerdictFacts,
  events: readonly SessionEventDTO[],
): VerdictValidation {
  if (!parsed) return { ok: false, kind: 'unparsed', detail: 'verdict JSON 未能解析' }
  if (parsed.verdict === 'pass') {
    if (parsed.checks.length === 0) return { ok: false, kind: 'unparsed', detail: 'pass 带空 checks' }
    if (parsed.checks.some((c) => c.status !== 'met')) return { ok: false, kind: 'unparsed', detail: 'pass 但存在非 met 的 check' }
    const empty = parsed.checks.filter((c) => c.evidenceRefs.length === 0)
    if (empty.length) return { ok: false, kind: 'unparsed', detail: `pass 但 ${empty.map((c) => c.id).join(',')} 的 evidenceRefs 为空` }
    if (facts.spec.acceptance.length > 0) {
      const ids = new Set(parsed.checks.map((c) => c.id))
      const missing = facts.spec.acceptance.map((a) => a.id).filter((id) => !ids.has(id))
      if (missing.length) return { ok: false, kind: 'unparsed', detail: `pass 但未覆盖契约条款 ${missing.join(',')}` }
    }
    // VB2 批二：宿主影子副本重跑的确定性事实先于模型意见与锚点可解析性——命令失败 / 超时 / 验证期间工作区有改动，pass 一律驳回
    // （先于锚点检查：模型引用 verify:<失败命令> 时给出的事实码是「命令失败」而非「锚点不可解析」）
    const v = facts.pack.verify
    if (v?.ran) {
      if (!v.run.workspaceUnchanged) return { ok: false, kind: 'rejected-pass', rejectedPassReason: 'workspace-changed-during-verify', detail: '影子副本验证期间工作区有改动——快照证据不可信' }
      const bad = v.run.commands.filter((c) => c.outcome === 'failed').map((c) => c.id)
      if (v.run.outcome === 'failed' || bad.length > 0) return { ok: false, kind: 'rejected-pass', rejectedPassReason: 'verify-command-failed', detail: `契约验证命令在影子副本重跑失败：${bad.join(',')}` }
      if (v.run.outcome === 'timed-out') return { ok: false, kind: 'rejected-pass', rejectedPassReason: 'verify-command-timeout', detail: `契约验证命令在影子副本重跑超时：${v.run.commands.filter((c) => c.outcome === 'timed-out').map((c) => c.id).join(',')}` }
    }
    for (const c of parsed.checks) {
      for (const ref of c.evidenceRefs) {
        const r = evidenceRefResolves(ref, facts, events)
        if (!r.ok) return { ok: false, kind: 'unparsed', detail: `check ${c.id} 的证据锚点 ${ref} 不可解析：${r.why}` }
      }
    }
    if (facts.pack.noIndependentVerification) {
      return { ok: false, kind: 'rejected-pass', rejectedPassReason: 'no-independent-verification', detail: '契约要求测试证据，但链上没有最后一次写入之后的成功测试退出，宿主影子副本验证也没有通过' }
    }
    return { ok: true, verdict: parsed }
  }
  if (parsed.verdict === 'fail') {
    if (!parsed.checks.some((c) => c.status === 'unmet')) return { ok: false, kind: 'unparsed', detail: 'fail 但没有 unmet 的 check' }
    if (!parsed.feedback || !parsed.feedback.trim()) return { ok: false, kind: 'unparsed', detail: 'fail 但 feedback 为空' }
    return { ok: true, verdict: { ...parsed, feedback: parsed.feedback.slice(0, FEEDBACK_MAX_CHARS) } }
  }
  return { ok: true, verdict: parsed }
}

// ────────────── 提示词 ──────────────

/** 验收器任务文本（判据与 specHash 写进 spawn task——链序 spec → spawn(判据+specHash) → 子链取证 → verdict） */
export function verifierPrompt(spec: AcceptanceSpec, specId: string, specHash: string, pack: EvidencePack): string {
  return [
    '你是独立验收器（只读）。任务：对照冻结的验收契约，核验执行者是否真的完成；不要替执行者修补，不要相信执行者的自述。',
    `契约 specId=${specId} specHash=${specHash}（验收以这份契约为准，不读工作区里可能已被改动的 GOALS.md）：`,
    '<<<CONTRACT',
    spec.content,
    'CONTRACT>>>',
    '证据包（链上确定性派生；锚区间 seq 见 anchor）：',
    '<<<EVIDENCE',
    JSON.stringify(pack, null, 1),
    'EVIDENCE>>>',
    '规则：',
    '1. 用 fs_read 直接读交付物与相关源码核对；可用工具只有只读的 fs_read / shot_read / verify_read。',
    '2. 每条 check 必须带具体事实（evidence 非空话）与可解析的证据锚点（evidenceRefs）：seq:<链事件 seq>（须在锚区间内）/ task:<testRuns 的 taskId 且 exitCode 为 0> / file:<你实际读过的或 changedFiles 里的路径> / verify:<证据包 verify.commands 里 outcome 为 passed 的命令 id>。',
    '3. testRuns 是执行者自跑的历史测试，截止于 closeSeq 时刻——你读到的文件若在测试之后有改动，应判 unverifiable 而非盲信历史测试；exit 0 不等于跑了测试，看 outputTail。',
    '4. 若证据包含 verify（宿主在影子副本里独立重跑契约 verify.commands 的结果）：它独立于执行者自报，以它为准——任一命令 outcome 不是 passed，或 workspaceUnchanged 为 false，不得判 pass（命令 failed 判 fail，feedback 写清失败的命令与输出尾部要点；denied / 未执行 / 环境原因判 unverifiable）。outputTail 只是尾部，全文用 verify_read（file = commands[].logFile）分页读。',
    '5. 证据不足或环境受限无法核实时判 unverifiable，不要猜；只有每一条契约条款都被证据支撑才判 pass。',
    '6. 判 fail 时 feedback 必填：给执行者的可执行修复指引（逐项差距），≤2000 字。',
    '7. 只输出一个 JSON 对象，不要代码围栏，不要额外说明：',
    '{"verdict":"pass|fail|unverifiable","checks":[{"id":"<契约条款 id；契约无 id 时用 1,2,3…>","status":"met|unmet|unverifiable","evidence":"<具体事实>","evidenceRefs":["seq:…","task:…","file:…"]}],"feedback":"<fail 时必填>","summary":"<可选>"}',
  ].join('\n')
}

/** 验收反馈续轮提示词（§5.4）：前缀 [验收未通过 · 第 k/N 次]；要求逐项修复并重新自测，不修改验收契约文件 */
export function acceptanceRetryPrompt(feedback: string, failedChecks: string[], specHash: string, attempt: number, max: number): string {
  const lines = failedChecks.map((c) => `- ${c}`).join('\n')
  return `[验收未通过 · 第 ${attempt}/${max} 次] 独立验收器判未通过（契约 specHash=${specHash.slice(0, 12)}）。未达标项：\n${lines}\n验收意见：${feedback}\n请逐项修复并重新自测（改动后要重新跑测试）；不要修改验收契约文件（.car/GOALS.md）——本任务的契约已冻结，改它不会生效；修完后正常收尾，验收器会再次核验。`
}
