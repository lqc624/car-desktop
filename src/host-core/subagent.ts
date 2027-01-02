/**
 * K2（1.16 子 Agent 最小闭环）：编排管理器 + 子 Agent 执行体（宿主侧组合，内核零加法）
 *
 * 口径（《1.16-K2-迭代规划》T-K2-1~4 / 《K1-评估报告》零加法结论）：
 *  - **编排三工具 = 宿主定义工具**挂父会话工具注册表（capability/attachment 宿主通道先例），
 *    EventKind 零新增——编排事件 = 父链 `system` + `payload.type='subagent/spawn|join|kill'`
 *    （session/recover 同款先例；system kind 恒进模型投影——模型对编排动作可见）；
 *  - **子链 = 平铺独立会话链**（Q-A1）：SessionLog + SessionFileStore 落同 sessionsDir，
 *    session-start 载荷带 parentSessionId/parentTurnId；`subagent_spawn` 对子面工具清单
 *    不可见（构造性主强子弱——首版禁再派生，白名单 = 只读 fs_read）；
 *  - **授权门归属父**：子 runTurn 的 authorize 代理回父授权编排（规则面/父会话策略/子
 *    grant 面/人审门同序），决策审计落**子链**（子 AuthzService 绑子链——先落日志后放行
 *    不回退）；人审弹窗在父（pending/resolved 推送携父 sessionId，requestId 内嵌子 id 路由）；
 *  - **护栏 fail-visible**：并发 ≤3 / 单父累计 ≤10（累计沿父链 spawn 事件计数——跨重启
 *    收敛）；超限 = spawn 工具结构化错误交回模型 + 父链 toolCall/toolResult 成对落痕，禁静默排队；
 *    K3（D-K2-2，内核 1.16.0）：上限可经 `car.config llm.subagent.maxConcurrent/maxCumulative`
 *    配置——缺省回落 Q-A3 常量（无键 = 行为与 K2 逐字节一致）；模型锚点
 *    `llm.subagent.model` 覆盖继承（池/端点覆盖激活时被压过——service 层裁决，与 llm.model 同口径）；
 *  - **停止级联**：杀父（abortTurn/close）= 全部活跃子链 abort（内核 runTurn 以 aborted
 *    收口——运行期取消，与 interrupted 恢复补记不混用）；在途人审即时取消；
 *  - **孤儿/恢复形态**（K1 POC 实证）：spawn 事件先落父链再建子链——崩溃于两者之间 =
 *    孤儿（父链恢复完整，宿主按子链缺失处理）；父 open 恢复时按载荷扫描枚举子链逐一
 *    recoverInterrupted（幂等由链内收敛保证）；断链子链 = 只读跳过，不影响父链恢复。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  AuthzService,
  SessionFileStore,
  SessionLog,
  bindReplToTool,
  createPtcRepl,
  loadSessionLog,
  recoverInterrupted,
  runTurn,
  type AuthzRequest,
  type PtcReplHandle,
  type SubagentConfig,
} from '@lqc123qwe/car-runtime'
import { parseEventLine } from './model.ts'
import { ASK_WHY, AUTHZ_RECHECK_TAIL, askWhyFileRule } from '../shared/authzCardRules.ts'
import { fileActionOf, fsReadTool } from './tools.ts'
import { shotReadTool } from './evidence.ts'
import { verifyLogReadTool } from './verify-runner.ts'
import { parseVisualVerdict, type VisualVerdict } from './visual-verdict.ts'
import { assertSafeId } from './sessions.ts'
import { resolveSubagentType } from './subagentTypes.ts'
import { usageOver } from './session-handle.ts'
import type { HostModelFn, HostToolDef } from './types.ts'
import type { FileSecurityEngine } from './fileSecurity.ts'
import type { SessionPolicy } from './securitySettingsStore.ts'
import type { AuthzPendingPush, AuthzResolvedPush, SessionEventDTO } from '../shared/ipc-contract.ts'

/** Q-A3 定案护栏参数 */
export const SUBAGENT_MAX_CONCURRENT = 3
export const SUBAGENT_MAX_CUMULATIVE = 10
/**
 * join 摘要回父上限（字符）。2026-12-20 长任务实战缺口二：4000 → 12000——旧值取**头部** 4000 字符，
 * 子 Agent 的结论在末尾，正文被整段截掉；内核对 toolResult 无另行上限（K-3 修剪只在压缩时发生）。
 * 超限 = 尾优先保留（见 assembleSummary）+ 显性标注，全文可经 subagent_read 分页读取。
 */
export const SUBAGENT_SUMMARY_MAX_CHARS = 12_000
/** subagent_read 单次读取上限（缺省 / 上限，字符）与 filesRead 列表上限 */
export const SUBAGENT_READ_CHARS = 12_000
export const SUBAGENT_READ_MAX_CHARS = 20_000
const SUBAGENT_FILES_READ_MAX = 100

/** 首版子面白名单 = 只读类（编排/凭据/写类一律不进子面——CI 反证断言见 test/k2-subagent.spec.ts） */
export const SUBAGENT_TOOL_WHITELIST: readonly string[] = ['fs_read']

export interface ChildModelFnOpts {
  log: SessionLog
  signal: { aborted: boolean }
  currentTurnId: () => string
  currentModel: () => string
  toolDefs: HostToolDef[]
  /** 1.19.0：子链会话 id（流式增量推送归组用——缺省 = 不推增量） */
  sessionId?: string
}

export interface SubagentManagerDeps {
  parentSessionId: string
  workspaceId: string
  workspaceRoot: string
  sessionsDir: string
  /** B-3（D-VB3-1）：userData 目录（shot_read 受管证据读面——visual 判定档子面装配前提） */
  userDataDir: string
  authzTimeoutMs: number
  parentLog: SessionLog
  parentPolicy: () => SessionPolicy
  parentCurrentTurnId: () => string
  parentModel: () => string | null
  /** WB-2P：纪律面继承（spawn 注入子链首轮——指令 + 长期记忆 enabled 条目；称呼/人格/风格
   *  不继承——子代理不直接面对用户。service 注入即时渲染闭包（实时跟随同源）；缺省 = 零注入） */
  discipline?: () => string
  /** K3（D-K2-2 / 内核 1.16.0）：car.config `llm.subagent` 三键——model 覆盖（池/端点压过由 service 裁决后传 undefined）/ 护栏上限（缺省 = Q-A3 常量） */
  subagent?: SubagentConfig
  fileSecurity: FileSecurityEngine | null
  emitEvent: (sessionId: string, event: SessionEventDTO) => void
  /** 0.31.0 批 F（ZS-17）：子链落盘后回调（列表侧车写路径同步维护；缺省 = 无侧车，最小测试形态）。
   *  序 = store.append(fsync) 之后——此刻 stat 即盘面真相 */
  onAppended?: (sessionId: string, file: string, line: string, event: SessionEventDTO) => void
  emitAuthzPending: (p: AuthzPendingPush) => void
  emitAuthzResolved: (p: AuthzResolvedPush) => void
  /** 0.12.0（D-V12-3）：附注随决策返回（对象形态——内核 1.25.1 落链）；0.23.0（S-02）：+'timeout' = 注册表镜像超时终结 */
  waitAuthzDecision: (sessionId: string, requestId: string) => Promise<{ response: 'once' | 'session' | 'deny' | 'cancelled' | 'timeout'; note?: string }>
  /** 0.23.0（S-02）：人审取消竞速胜出后的注册表终结（kill/abortAll/closeAll → 条目移除，迟到响应 alreadySettled）；缺省 = 无终结通道（最小测试形态） */
  cancelAuthzWaiter?: (requestId: string) => void
  makeChildModelFn: (o: ChildModelFnOpts) => HostModelFn
  /** 子会话索引登记（spawn 时落 title——列表面徽标/parent 列数据源） */
  registerChildSession: (sessionId: string, title: string) => void
  /** LX-5（随批 B · Q-LX5 声明档）：knowledge_read 子面定义工厂（service 注入——实时读开关，开 = def / 关 = null；
   *  缺省 = 未接线：knowledge 档 spawn fail-visible） */
  knowledgeTool?: () => HostToolDef | null
  /** LX-5：知识工具开关实时读（childAuthorize ⓪⁼ 直判——关 = DENIED fail-closed） */
  knowledgeToolEnabled?: () => boolean
}

/** 子 Agent 用量（子链 usage 汇总——计量事实本体在子链 subagent/usage；此处只是汇合面上的快照） */
export interface SubagentUsage {
  requests: number
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
}

/**
 * 汇合结果（2026-12-20 长任务实战缺口二）：**如实两态**——ok=true 仅限子 Agent 正常收口且有输出文本；
 * 非正常收口（max-tokens / aborted / blocked / error）或正常收口但零输出 = ok=false + note（以值返回，
 * 不抛错——抛错会被内核计为工具失败并触发重复失败熔断，而「子任务没完成」是结论不是工具故障）。
 */
export type SubagentJoinResult =
  | {
      ok: true
      subagentId: string
      reason: string
      steps: number
      summary: string
      summaryTruncated?: boolean
      usage: SubagentUsage
      /** B-3（D-VB3-1 / §4.8）：visual 判定档——verdict 即视觉门结果（主面禁复判）；判定 fail ≠ 工具执行 fail */
      verdict?: VisualVerdict
      /** visual 型末条 assistant 未按契约解析（fail-visible 呈现——叙事 warn + 本键标注，禁静默吞） */
      verdictUnparsed?: true
    }
  | {
      ok: false
      subagentId: string
      reason: string
      steps: number
      /** 已有输出的尾部（可能为空串） */
      summary: string
      summaryTruncated?: boolean
      usage: SubagentUsage
      /** 给父模型的处置提示（成因 + 下一步） */
      note: string
      /** 正常收口但零输出（常见于响应被 max-tokens 截断） */
      emptySummary?: true
      verdict?: VisualVerdict
      verdictUnparsed?: true
    }

export interface SummaryAssembly {
  summary: string
  truncated: boolean
  /** 全部输出文本的字符总量（不含拼接分隔符） */
  totalChars: number
  /** 被省略的头部输出条数 */
  droppedMessages: number
}

/** 省略标注的预算预留（标注文本长度上界——保证截断态的 summary 总长不超上限） */
const SUMMARY_MARKER_RESERVE = 120

/**
 * 汇合摘要的组装：**尾优先**——末条输出（结论所在）必留，其前的过程输出自尾向前尽量保留；装不下的头部
 * 输出显性省略（标注条数与字符量，全文可经 subagent_read 分页读）；末条单条超限 = 只留尾部并标注。
 * 旧实现取头部 N 字符——子 Agent 的结论在末尾，正文被整段截掉（长任务实战缺口二的直接成因）。
 */
export function assembleSummary(messages: readonly string[], maxChars = SUBAGENT_SUMMARY_MAX_CHARS): SummaryAssembly {
  const keptFrom = (budget: number): string[] => {
    const kept: string[] = []
    let used = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!
      if (kept.length > 0 && used + m.length > budget) break
      kept.unshift(m)
      used += m.length
    }
    return kept
  }
  const total = sumLen(messages)
  if (total + 2 * Math.max(0, messages.length - 1) <= maxChars) {
    return { summary: messages.join('\n\n'), truncated: false, totalChars: total, droppedMessages: 0 }
  }
  const kept = keptFrom(Math.max(1, maxChars - SUMMARY_MARKER_RESERVE))
  const dropped = messages.length - kept.length
  const marker = dropped > 0 ? `…（前 ${dropped} 条过程输出已省略，共 ${sumLen(messages.slice(0, dropped))} 字符——全文可用 subagent_read 分页读取）\n\n` : ''
  let body = kept.join('\n\n')
  const room = Math.max(1, maxChars - marker.length)
  if (body.length > room) {
    // 末条单条超限（或保留条数的拼接恰超上限）= 只留尾部
    const tailMarker = '…（前面的内容已省略，仅保留尾部——全文可用 subagent_read 分页读取）\n\n'
    body = tailMarker + body.slice(-Math.max(0, room - tailMarker.length))
  }
  return { summary: marker + body, truncated: true, totalChars: total, droppedMessages: dropped }
}

const sumLen = (xs: readonly string[]): number => xs.reduce((n, s) => n + s.length, 0)

/** subagent_read 的返回面 */
export interface SubagentReadResult {
  ok: true
  subagentId: string
  running: boolean
  /** 跨运行回读时子链断链（只读回放——内容可能不完整） */
  broken: boolean
  totalChars: number
  offsetChars: number
  /** 下一页起始偏移（null = 已到末尾） */
  nextOffset: number | null
  text: string
  /** 子 Agent 读过的文件路径（去重，链序；上限 SUBAGENT_FILES_READ_MAX） */
  filesRead: string[]
  note: string
}

/** 链事件的最小结构面（内核 SessionEvent 与 DTO 皆可满足——本文件只读 kind / payload / meta） */
interface ChainEvent {
  kind: string
  payload: unknown
  meta?: unknown
}

/** 子链全部 assistant 文本（链序；非字符串 payload 不计） */
function childTexts(events: readonly ChainEvent[]): string[] {
  return events.filter((e) => e.kind === 'assistant' && typeof e.payload === 'string').map((e) => e.payload as string)
}

/** 子链末次 turnEnd 的 detail（如 max-steps；无 = null）——汇合失败提示的成因面 */
function lastTurnEndDetail(events: readonly ChainEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind !== 'turnEnd') continue
    const meta = e.meta && typeof e.meta === 'object' ? (e.meta as Record<string, unknown>) : {}
    return typeof meta['detail'] === 'string' ? meta['detail'] : null
  }
  return null
}

/** 汇合失败提示（给父模型：成因 + 下一步） */
function joinFailureNote(reason: string, empty: boolean, detail: string | null): string {
  const suffix = detail ? `（${detail}）` : ''
  const cause = reason === 'max-tokens'
    ? '的回合因输出达到 max-tokens 上限而中断'
    : reason === 'aborted'
      ? '的回合被终止'
      : reason === 'blocked'
        ? '的回合被熔断（授权被拒或重复失败）'
        : reason === 'error'
          ? `的回合异常收口${suffix}`
          : `的回合以 ${reason}${suffix} 收口`
  const next = empty
    ? '没有可用结论——可缩小任务范围重新派生，或用 subagent_read 读取其子链已有的过程输出'
    : '以上仅为已有输出的尾部，结论可能不完整——可缩小任务范围重新派生，或用 subagent_read 读取其子链全文'
  return `子 Agent${cause}${empty ? '，且没有任何输出文本' : ''}。${next}。`
}

interface ChildEntry {
  sessionId: string
  task: string
  model: string
  parentTurnId: string
  log: SessionLog
  store: SessionFileStore
  abort: { aborted: boolean }
  authz: AuthzService
  grants: Set<string>
  done: Promise<{ reason: string; steps: number }>
  settled: { reason: string; steps: number } | null
  joined: boolean
  usageSummarized: boolean
  /** store 关闭幂等标记（join 落完 usage / 句柄 close 级联——两路单点收敛） */
  closed: boolean
  /** 在途人审的取消出口（kill/级联 abort 时即时 cancelled——不放任等超时） */
  cancelAuthz: (() => void) | null
  /** 0.14.0（Z-3 / D-QD1-2）：ptc 型专属——持久 REPL（release = join/kill/abort 三路 + closeAll 兜底） */
  repl: PtcReplHandle | null
  /** 类型声明档 id（spawn 叙事/行面呈现——缺省 readonly） */
  type: string
}

export class SubagentManager {
  private readonly children = new Map<string, ChildEntry>()
  private readonly whitelistDefs: HostToolDef[]
  private readonly deps: SubagentManagerDeps

  /** 护栏生效上限（K3：config 覆盖 > Q-A3 常量缺省——无键 = 行为与 K2 逐字节一致） */
  private get maxConcurrent(): number {
    return this.deps.subagent?.maxConcurrent ?? SUBAGENT_MAX_CONCURRENT
  }

  private get maxCumulative(): number {
    return this.deps.subagent?.maxCumulative ?? SUBAGENT_MAX_CUMULATIVE
  }

  constructor(deps: SubagentManagerDeps) {
    this.deps = deps
    this.whitelistDefs = SUBAGENT_TOOL_WHITELIST.flatMap((name) => {
      if (name !== 'fs_read') {
        throw new Error(`CAR-E-SUBAGENT-WHITELIST: 白名单条目未接线（${name}）——子面工具定义缺失`)
      }
      return [fsReadTool(deps.workspaceRoot, deps.fileSecurity ?? undefined)]
    })
  }

  /** 编排工具（挂父会话工具注册表——主面模型可见；子面构造性不可见）。subagent_read = 2026-12-20 长任务实战缺口二 */
  tools(): HostToolDef[] {
    return [this.spawnTool(), this.joinTool(), this.killTool(), this.readTool()]
  }

  // ── T-K2-3：护栏（fail-visible——结构化错误交回模型，父链成对落痕） ──

  /**
   * 本会话累计派生数（父链 spawn 事件计数——append-only 链即真值，跨重启收敛）。
   * VB 批（Q-VB-5 用户裁决案 A）：宿主派生的验收器（subagentType='verifier'）**不占**模型扇出的累计名额——
   * 验收是 Run 收口必经门，不该因执行者前期扇出多而永久卡死。
   */
  cumulativeSpawns(): number {
    let n = 0
    for (const e of this.deps.parentLog.events) {
      if (e.kind !== 'system') continue
      const p = (e.payload ?? {}) as Record<string, unknown>
      if (p['type'] === 'subagent/spawn' && p['subagentType'] !== 'verifier') n++
    }
    return n
  }

  activeCount(): number {
    let n = 0
    for (const c of this.children.values()) if (!c.settled) n++
    return n
  }

  /** F-P6：孤儿收割（attach 时调用）——父链 subagent/spawn 无 join/kill/exit = 前宿主死任务，
   *  补 exit stopped 收口（bash reapOrphans 同口径；存量僵尸行重启后自愈）。 */
  reapOrphans(): number {
    const started = new Map<string, boolean>()
    for (const e of this.deps.parentLog.events) {
      if (e.kind !== 'system') continue
      const p = (e.payload ?? {}) as Record<string, unknown>
      if (typeof p['subagentId'] !== 'string') continue
      const type = String(p['type'] ?? '')
      if (type === 'subagent/spawn') started.set(String(p['subagentId']), true)
      else if (type === 'subagent/join' || type === 'subagent/kill' || type === 'subagent/exit') started.delete(String(p['subagentId']))
    }
    let n = 0
    for (const subagentId of started.keys()) {
      this.deps.parentLog.append('runtime', 'system', 'session', {
        type: 'subagent/exit',
        subagentId,
        outcome: 'aborted',
        stopped: true,
        note: '宿主重启收割（subagent/spawn 无收口——K2 补记先例）',
      })
      n++
    }
    return n
  }

  // ── T-K2-1：编排动作（父链编排事件 + 子链生命周期） ──

  spawn(task: string, id?: string, type?: string, opts: { exemptCumulative?: boolean; verifyEvidenceDir?: string | null } = {}): { ok: true; subagentId: string; state: 'running'; note: string } {
    // 0.14.0（Z-3 / D-QD1-1）：类型声明档——缺省 readonly（现行为零变化）；未知 id fail-visible
    const spec = resolveSubagentType(type)
    // LX-5（0.36.0 · Q-LX5 声明档）：knowledge 档依赖工作区 knowledgeToolEnabled 实时开关——工厂缺席 / 开关关
    // 在「落任何链 / 建任何文件」之前 fail-visible（零副作用拒绝；禁静默降级成无知识工具子面，禁留孤儿声明）
    if (spec.toolface.includes('knowledge_read') && !(this.deps.knowledgeTool?.() ?? null)) {
      throw new Error('CAR-E-SUBAGENT-WHITELIST: 白名单条目未接线（knowledge_read）——子面工具定义缺失（或工作区知识工具开关未开）')
    }
    const active = this.activeCount()
    if (active >= this.maxConcurrent) {
      throw new Error(`CAR-E-SUBAGENT-CONC: 并发子 Agent 超上限（${active} ≥ ${this.maxConcurrent}）——护栏 fail-visible，禁静默排队`)
    }
    const cumulative = this.cumulativeSpawns()
    // VB 批（Q-VB-5）：exemptCumulative = 宿主验收派生不占累计名额（并发上限仍计）
    if (!opts.exemptCumulative && cumulative >= this.maxCumulative) {
      throw new Error(`CAR-E-SUBAGENT-CUM: 本会话累计派生子 Agent 超上限（${cumulative} ≥ ${this.maxCumulative}）——护栏 fail-visible，禁静默排队`)
    }
    // K3（D-K2-2）：config 覆盖锚点 > 继承父现值（Q-A2）——service 层已在池/端点覆盖激活时置 undefined
    const model = this.deps.subagent?.model ?? this.deps.parentModel()
    if (!model) {
      throw new Error('CAR-E-SUBAGENT-MODEL: 父会话模型锚点缺失——子 Agent 继承父锚点（Q-A2），无法派生')
    }
    const subagentId = id ?? 'SA-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex')
    assertSafeId('会话', subagentId)
    if (this.children.has(subagentId)) {
      throw new Error(`CAR-E-SUBAGENT-DUP: 子 Agent id 已存在（${subagentId}）`)
    }
    // R-K2-2：磁盘存在性守卫——children map 仅本进程本会话；跨会话/跨运行复用同 id 会对既有
    // JSONL 以重启 seq 追加（哈希链破坏——审计红线）。链文件已存在 = fail-visible 拒绝，禁覆盖。
    if (existsSync(join(this.deps.sessionsDir, subagentId + '.jsonl'))) {
      throw new Error(`CAR-E-SUBAGENT-DUP: 子链文件已存在（${subagentId}.jsonl）——id 与历史子链冲突，换 id 重试（追加会破坏既有哈希链）`)
    }
    const turnId = this.deps.parentCurrentTurnId()
    // 父链编排事件先落（K1 孤儿形态口径：spawn 声明先于子链创建——崩溃于两者之间 = 孤儿可恢复）
    this.deps.parentLog.append('runtime', 'system', turnId, {
      type: 'subagent/spawn',
      subagentId,
      parentTurnId: turnId,
      task,
      model,
      ...(spec.id !== 'readonly' ? { subagentType: spec.id } : {}),
      guards: { maxConcurrent: this.maxConcurrent, maxCumulative: this.maxCumulative, active: active + 1, cumulative: cumulative + 1 },
      whitelist: [...spec.toolface],
    })
    const log = new SessionLog(subagentId)
    const store = new SessionFileStore(join(this.deps.sessionsDir, subagentId + '.jsonl'))
    log.attachSink((line) => {
      store.append(line)
      const event = parseEventLine(line)
      this.deps.emitEvent(subagentId, event)
      this.deps.onAppended?.(subagentId, store.path, line, event)
    })
    log.append('runtime', 'system', 'session', {
      type: 'session-start',
      workspaceId: this.deps.workspaceId,
      parentSessionId: this.deps.parentSessionId,
      parentTurnId: turnId,
      task,
      model,
      ...(spec.id !== 'readonly' ? { subagentType: spec.id } : {}),
      whitelist: [...spec.toolface],
    })
    log.append('user', 'user', 'T1', task)
    // WB-2P（用户裁决 2026-11-22）：纪律面继承——指令 + 长期记忆（enabled 条目）以 system 事件
    // 落子链（注入必落链纪律；紧邻任务上下文）。双源皆空 = 零注入零落链。
    const discipline = this.deps.discipline?.() ?? ''
    if (discipline) {
      log.append('user', 'system', 'T1', discipline, { injection: 'discipline', chars: discipline.length })
    }
    // 0.14.0（Z-3 / D-QD1-1）：类型声明档装配——spec.toolface → 子面 defs（fs_read 直挂；run_code =
    // bindReplToTool(REPL 实例)）。装配序：child 先建（authz/log 真值）→ ptc 型挂 REPL → runTurn。
    const specDefs: HostToolDef[] = []
    for (const name of spec.toolface) {
      if (name === 'fs_read') {
        specDefs.push(fsReadTool(this.deps.workspaceRoot, this.deps.fileSecurity ?? undefined))
      } else if (name === 'run_code') {
        // run_code 定义延后（child 建好后绑 REPL 实例——见下）
      } else if (name === 'shot_read') {
        // B-3（D-VB3-1）：visual 判定档——受管证据读面（userData/browser-shots；父面不注册，
        // 禁自看图复判的 toolface 级 enforcement）
        specDefs.push(shotReadTool(this.deps.userDataDir))
      } else if (name === 'knowledge_read') {
        // LX-5（0.36.0 · Q-LX5 声明档）：knowledge 档——knowledge_read 受管知识只读面由 service 工厂按父会话
        // workspaceId + 开关实时提供；工厂缺席 / 开关关（返回 null）= spawn fail-visible（禁静默降级成无工具子面）
        const kt = this.deps.knowledgeTool?.() ?? null
        if (!kt) {
          throw new Error('CAR-E-SUBAGENT-WHITELIST: 白名单条目未接线（knowledge_read）——子面工具定义缺失（或工作区知识工具开关未开）')
        }
        specDefs.push(kt)
      } else if (name === 'verify_read') {
        // VB2 批二：verifier 档——影子副本验证证据的受管读面（userData/acceptance-evidence；按文件名、无路径轴）。
        // 本次验收没有证据目录（契约无 verify.commands / 执行器未装配）= 工具照挂、调用即报错（不静默返回空）
        specDefs.push(verifyLogReadTool(opts.verifyEvidenceDir ?? null))
      } else {
        throw new Error(`CAR-E-SUBAGENT-WHITELIST: 白名单条目未接线（${name}）——子面工具定义缺失`)
      }
    }
    const child: ChildEntry = {
      sessionId: subagentId,
      task,
      model,
      parentTurnId: turnId,
      log,
      store,
      abort: { aborted: false },
      authz: new AuthzService({ log, timeoutMs: this.deps.authzTimeoutMs }),
      grants: new Set(),
      done: Promise.resolve({ reason: '', steps: 0 }),
      settled: null,
      joined: false,
      usageSummarized: false,
      closed: false,
      cancelAuthz: null,
      repl: null,
      type: spec.id,
    }
    if (spec.id === 'ptc') {
      // 0.14.0（D-QD1-2）：ptc 型专属持久 REPL——生命周期 = spawn 创建 → join/kill/abort 三路 release
      // + closeAll 兜底（D-QD1-8）；REPL 程序内子调用逐次过门（D-QD1-5：bridge 重入 childAuthorize
      // 全编排链——规则面/人审门弹卡父会话与 bash 同形态，审计落子链）
      const repl = createPtcRepl({
        tools: new Map(
          specDefs.map((d) => [d.name, { run: async (args: unknown) => {
            const ok = await this.childAuthorize(child)({ id: 'br-' + Math.random().toString(36).slice(2), tool: d.name, args: (args ?? {}) as Record<string, unknown> })
            if (!ok) throw new Error('authorization-denied (ptc bridge)——程序内子调用授权拒绝落审计')
            return d.run((args ?? {}) as Record<string, unknown>)
          } }]),
        ),
        audit: (d) => log.append('runtime', 'system', 'T1', { type: 'ptc/' + d['kind'], ...d }),
      })
      child.repl = repl
      specDefs.push({
        name: 'run_code',
        declaredSideEffect: 'write',
        description: '执行一段 erasable TS 程序（持久 REPL——跨调用绑定续写；inspect-only 输出契约：用打印显式输出，末表达式丢弃）。参数：code + description 双必填。',
        run: bindReplToTool(repl).run,
      })
    }
    const childModelFn = this.deps.makeChildModelFn({
      log,
      signal: child.abort,
      currentTurnId: () => 'T1',
      currentModel: () => child.model,
      toolDefs: specDefs,
      sessionId: subagentId,
    })
    const tools = new Map(specDefs.map((t) => [t.name, t]))
    child.done = runTurn({
      log,
      turnId: 'T1',
      model: childModelFn,
      tools,
      preset: { mode: 'confirm', authorizeAll: true, authorize: this.childAuthorize(child) },
      signal: child.abort,
    }).then(
      (r) => {
        child.settled = { reason: r.reason, steps: r.steps }
        // F-P6（0.21.1 批内追加，2026-11-30 真实使用实锤）：子代理收口落父链——subagent/exit
        // 对齐 bash/exit 先例（system kind + payload.type，EventKind 零新增）。此前收口事实
        // 只在子链 settlement（子链文件），父链仅有 join/kill——主 turn 死亡无 join 时任务行
        // 永挂「运行中」（三子代理秒级收口而 UI 运行中 33m16s 的僵尸行根因）。
        // join 后到覆盖语义维持（closed 表后到优先——join 结论态不被 exit 冲掉）。
        this.deps.parentLog.append('runtime', 'system', child.parentTurnId, {
          type: 'subagent/exit',
          subagentId,
          outcome: r.reason,
          steps: r.steps,
        })
        return child.settled
      },
      (err) => {
        child.settled = { reason: 'error', steps: 0 }
        this.deps.parentLog.append('runtime', 'system', child.parentTurnId, {
          type: 'subagent/exit',
          subagentId,
          outcome: 'error',
          note: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        })
        console.error(`[host] 子 Agent ${subagentId} 异常（内核已收口或落盘失败）：`, err instanceof Error ? err.message : err)
        return child.settled
      },
    )
    this.children.set(subagentId, child)
    this.deps.registerChildSession(subagentId, `子 Agent · ${task.slice(0, 24)}`)
    return { ok: true, subagentId, state: 'running', note: '子 Agent 并发运行中——用 subagent_join 汇合取结论（阻塞至收口）' }
  }

  async join(subagentId: string): Promise<SubagentJoinResult> {
    const child = this.children.get(subagentId)
    if (!child) throw new Error(`CAR-E-SUBAGENT-UNKNOWN: 子 Agent 不存在（${subagentId}）——本进程未派生或已跨运行`)
    if (child.joined) throw new Error(`CAR-E-SUBAGENT-JOINED: 子 Agent 已汇合（${subagentId}）——结论已在上下文，禁重复汇合`)
    const r = await child.done
    // 2026-12-20 长任务实战缺口二：尾优先有界摘要（末条结论必留；头部过程输出装不下才省略并标注）
    const asm = assembleSummary(childTexts(child.log.events as unknown as readonly ChainEvent[]))
    const summary = asm.summary
    // B-3（D-VB3-1 / §4.8 判据化协议）：visual 判定档——末条 assistant 按 verdict 契约解析。
    // 解析失败 = verdictUnparsed（fail-visible：叙事 warn + toolResult 标注，禁静默吞）；
    // 判定 fail ≠ 工具执行 fail（两态分立——toolResult 仍 ok:true，行面 warn 呈现）。
    let verdict: VisualVerdict | null = null
    let verdictUnparsed = false
    if (child.type === 'visual') {
      const lastAssistant = [...child.log.events].reverse().find((e) => e.kind === 'assistant' && typeof e.payload === 'string')
      verdict = parseVisualVerdict(typeof lastAssistant?.payload === 'string' ? lastAssistant.payload : undefined)
      verdictUnparsed = verdict === null
    }
    // 子链 usage 汇总事件随 join 落子链（system kind + type 标识——usage kind 会致 usageOver 双计，
    // 计量红线禁重复事实；parentTurnId 归因面）
    const u = usageOver(child.log.events as unknown as readonly SessionEventDTO[])
    const usage: SubagentUsage = { requests: u.requests, input: u.input, output: u.output, cacheRead: u.cacheRead, cacheCreation: u.cacheCreation }
    if (!child.usageSummarized) {
      child.log.append('runtime', 'system', 'T1', {
        type: 'subagent/usage',
        parentSessionId: this.deps.parentSessionId,
        parentTurnId: child.parentTurnId,
        input: u.input,
        output: u.output,
        cacheRead: u.cacheRead,
        cacheCreation: u.cacheCreation,
        requests: u.requests,
      })
      child.usageSummarized = true
    }
    // 如实两态（2026-12-20 长任务实战缺口二）：此前无论子 Agent 以何成因收口、有无输出，join 一律
    // ok:true 回父——max-tokens 空返回被父当成「子任务已完成」。非正常收口 / 零输出 = ok:false + 处置提示。
    const emptySummary = summary.trim().length === 0
    const ok = r.reason === 'completed' && !emptySummary
    const note = ok ? '' : joinFailureNote(r.reason, emptySummary, lastTurnEndDetail(child.log.events as unknown as readonly ChainEvent[]))
    // usage 落子链后单点关 store（join 后子链不再有写面——closed 标记幂等）
    this.closeChildStore(child)
    this.deps.parentLog.append('runtime', 'system', this.deps.parentCurrentTurnId(), {
      type: 'subagent/join',
      subagentId,
      reason: r.reason,
      steps: r.steps,
      summaryChars: summary.length,
      ...(ok ? {} : { ok: false }),
      ...(emptySummary ? { emptySummary: true } : {}),
      ...(asm.truncated ? { summaryTruncated: true } : {}),
      // 子 Agent 用量随汇合落父链（续轮驱动器据此计入 Run 的请求预算与收口汇总——此前父链无此事实，
      // 子 Agent 的消耗在预算与汇总里是盲区）。计量事实本体仍在子链 subagent/usage；本键是归因快照
      usage,
    })
    // B-3：visual 判定档 verdict 随父链叙事落链（§4.8「verdict 落链」——payload.type 先例，
    // EventKind 零新增；subagent/join 形态字节兼容不动，verdict 走独立 browser/verdict 事件）
    if (child.type === 'visual') {
      const passCount = verdict ? verdict.pages.filter((p) => p.verdict === 'pass').length : 0
      const failCount = verdict ? verdict.pages.length - passCount : 0
      this.deps.parentLog.append('runtime', 'system', this.deps.parentCurrentTurnId(), {
        type: 'browser/verdict',
        subagentId,
        ...(verdict
          ? {
              passCount,
              failCount,
              pages: verdict.pages.map((p) => ({ shotId: p.shotId, verdict: p.verdict, issues: p.issues ?? [] })),
              ...(verdict.summary ? { summary: verdict.summary } : {}),
            }
          : {}),
        ...(verdictUnparsed ? { verdictUnparsed: true } : {}),
      })
    }
    child.joined = true
    const base = {
      subagentId,
      reason: r.reason,
      steps: r.steps,
      summary,
      usage,
      ...(asm.truncated ? { summaryTruncated: true as const } : {}),
      ...(verdict ? { verdict } : {}),
      ...(verdictUnparsed ? { verdictUnparsed: true as const } : {}),
    }
    return ok ? { ok: true as const, ...base } : { ok: false as const, ...base, note, ...(emptySummary ? { emptySummary: true as const } : {}) }
  }

  /**
   * subagent_read（2026-12-20 长任务实战缺口二）：父模型分页读取子链全文——join 摘要尾优先有界，被省略的
   * 头部过程输出在此可读。跨运行（重启后 children 表无此 id）按 id 从 sessionsDir 回读子链文件，归属校验
   * （session-start.parentSessionId 必须是本父会话——别人的子链不可读）。只读：不改子链、不改父链。
   */
  read(subagentId: string, offsetArg?: number, maxArg?: number): SubagentReadResult {
    assertSafeId('会话', subagentId)
    const child = this.children.get(subagentId)
    let events: readonly ChainEvent[]
    let running: boolean
    let broken = false
    if (child) {
      events = child.log.events as unknown as readonly ChainEvent[]
      running = child.settled === null
    } else {
      const file = join(this.deps.sessionsDir, subagentId + '.jsonl')
      let loaded: ReturnType<typeof loadSessionLog> | null = null
      try {
        loaded = existsSync(file) ? loadSessionLog(file) : null
      } catch {
        loaded = null // 解析失败 = 当作不可读（fail-visible：下方 UNKNOWN）
      }
      if (!loaded || parentOfEvents(loaded.log.events as unknown as readonly ChainEvent[]) !== this.deps.parentSessionId) {
        throw new Error(`CAR-E-SUBAGENT-UNKNOWN: 子 Agent 不存在（${subagentId}）——本进程未派生，子链文件亦不属于本会话`)
      }
      events = loaded.log.events as unknown as readonly ChainEvent[]
      broken = loaded.brokenAt !== null
      running = false
    }
    const full = childTexts(events).join('\n\n')
    const offset = typeof offsetArg === 'number' && Number.isFinite(offsetArg) ? Math.max(0, Math.min(full.length, Math.floor(offsetArg))) : 0
    const maxChars = typeof maxArg === 'number' && Number.isFinite(maxArg) ? Math.max(1, Math.min(SUBAGENT_READ_MAX_CHARS, Math.floor(maxArg))) : SUBAGENT_READ_CHARS
    const text = full.slice(offset, offset + maxChars)
    const nextOffset = offset + text.length < full.length ? offset + text.length : null
    const filesRead = [...new Set(events.filter((e) => e.kind === 'toolCall' && (e.payload as { tool?: string } | null)?.tool === 'fs_read').map((e) => ((e.payload as { args?: { path?: unknown } } | null)?.args ?? {}).path).filter((p): p is string => typeof p === 'string'))].slice(0, SUBAGENT_FILES_READ_MAX)
    return {
      ok: true,
      subagentId,
      running,
      broken,
      totalChars: full.length,
      offsetChars: offset,
      nextOffset,
      text,
      filesRead,
      note: nextOffset !== null ? `还有后续文本——以 offsetChars=${nextOffset} 续读` : offset > 0 ? '已读到末尾' : '以上为全文',
    }
  }

  /**
   * 0.32.0 翻案⑧：活子链只读出口——子链仍在运行（或本次进程内已建）时供 `session:open` 直接回放链上已知事件。
   * 背景：子链句柄不在主 `handles` 表；`session:open` 找不到活句柄就落「打开即恢复」路径，会把在途子链回合当成
   * 中断回合补记 turnEnd=interrupted 并重启（实测：实时视图一打开就把子代理打断）。有活子链 = 不建新句柄、
   * 不触发恢复（种子里缺口由渲染层补拉合并）。
   */
  liveChildEvents(subagentId: string): readonly SessionEventDTO[] | null {
    const child = this.children.get(subagentId)
    if (!child) return null
    return child.log.events as readonly SessionEventDTO[]
  }

  /**
   * VB 批：验收器子链的只读取证面——末条带文字的 assistant（verdict JSON 所在）与 fs_read 实际读过的路径。
   * 供宿主验收门解析 verdict 并校验证据锚点（file: 锚点认验收器真正读过的文件）。
   */
  childEvidence(subagentId: string): { lastAssistantText: string | null; readFiles: string[] } | null {
    const child = this.children.get(subagentId)
    if (!child) return null
    let last: string | null = null
    const files: string[] = []
    for (const e of child.log.events as unknown as readonly ChainEvent[]) {
      if (e.kind === 'assistant' && typeof e.payload === 'string' && e.payload.trim()) last = e.payload
      if (e.kind === 'toolCall' && (e.payload as { tool?: string } | null)?.tool === 'fs_read') {
        const p = ((e.payload as { args?: { path?: unknown } } | null)?.args ?? {}).path
        if (typeof p === 'string') files.push(p)
      }
    }
    return { lastAssistantText: last, readFiles: files }
  }

  kill(subagentId: string): { ok: true; subagentId: string; note: string } {
    const child = this.children.get(subagentId)
    if (!child) throw new Error(`CAR-E-SUBAGENT-UNKNOWN: 子 Agent 不存在（${subagentId}）`)
    if (child.settled) {
      throw new Error(`CAR-E-SUBAGENT-KILL-STATE: 子 Agent 已收口（${subagentId} reason=${child.settled.reason}）——无需终止`)
    }
    child.abort.aborted = true
    child.cancelAuthz?.()
    child.repl?.release() // 0.14.0（D-QD1-8）：kill 即时 release（不等收口——REPL 状态随终止销毁）
    this.deps.parentLog.append('runtime', 'system', this.deps.parentCurrentTurnId(), {
      type: 'subagent/kill',
      subagentId,
      reason: 'user/model requested kill',
    })
    return { ok: true, subagentId, note: '已发终止信号——子链以 aborted 收口（运行期取消，与 interrupted 补记不混用）' }
  }

  /** T-K2-4：杀父级联——全部活跃子链 abort + 在途人审即时取消 */
  abortAll(): void {
    for (const c of this.children.values()) {
      if (c.settled) continue
      c.abort.aborted = true
      c.cancelAuthz?.()
      c.repl?.release() // 0.14.0（D-QD1-8）：级联 abort 释放 ptc REPL
    }
  }

  /** T-K2-4：句柄 close 级联收口——abort 全部活跃子链 + 子链 store 关闭（与父 close 同口径） */
  closeAll(): void {
    for (const c of this.children.values()) {
      c.abort.aborted = true
      c.cancelAuthz?.()
      this.closeChildStore(c)
    }
  }

  private closeChildStore(child: ChildEntry): void {
    if (child.closed) return
    child.closed = true
    child.store.close()
    // 0.14.0（D-QD1-8）：ptc 型 REPL release（join/级联 close 路径单点收敛）
    child.repl?.release()
  }

  // ── T-K2-2：子链授权门（代理父授权编排；决策审计落子链） ──

  private childAuthorize(child: ChildEntry): (call: { id: string; tool: string; args: Record<string, unknown> }) => Promise<boolean> {
    return async (call) => {
      // ⓪⁼（0.16.0 / B-3 / D-VB3-1）：shot_read——受管证据读面直判（visual 判定档专属工具；
      // userData/browser-shots 不经 fileSecurity 规则——出厂 deny 面针对模型 fs 通用面，
      // 证据读面为受管交接形态〔fileviewer_get_view 同款〕；redact 在工具 run 内承担）
      if (call.tool === 'shot_read') {
        child.authz.decideByRule(
          { authorizationId: `${child.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'browser-shots（userData/browser-shots 受管证据）' },
          { decision: 'APPROVED', reason: 'ro-toolface auto-approve（shot_read——visual 判定档受管证据读面）' },
        )
        return true
      }
      // ⓪⁼（VB2 批二）：verify_read——影子副本验证证据受管读面直判（verifier 档专属；按文件名读 userData/
      // acceptance-evidence 下的 *.log，无路径轴、不碰规则面；redact 在工具 run 内承担）。审计落子链
      if (call.tool === 'verify_read') {
        child.authz.decideByRule(
          { authorizationId: `${child.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'acceptance-evidence（userData/acceptance-evidence 受管证据）' },
          { decision: 'APPROVED', reason: 'ro-toolface auto-approve（verify_read——verifier 档受管证据读面）' },
        )
        return true
      }
      // ⓪⁼（LX-5 · 0.36.0 · Q-LX5 声明档）：knowledge_read——受管知识按需只读面（同主会话口径：实时读开关，
      // 关 = DENIED fail-closed / 开 = APPROVED；无 path 轴不碰规则面；redact 在 run 内承担）。审计落子链。
      if (call.tool === 'knowledge_read') {
        if (!(this.deps.knowledgeToolEnabled?.() ?? false)) {
          child.authz.decideByRule(
            { authorizationId: `${child.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'knowledge_read（知识工具开关未开）' },
            { decision: 'DENIED', reason: 'knowledge-tool:disabled（开关未开——fail-closed）' },
          )
          return false
        }
        child.authz.decideByRule(
          { authorizationId: `${child.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'knowledge_read（受管知识按需读：仅当前工作区 wiki/manifest 在册页与 memory 条目，非文件路径面）' },
          { decision: 'APPROVED', reason: 'readonly toolface auto-approve（knowledge_read——子代理声明档；用户已开启知识工具开关，id 白名单读取，redact 在 run 内承担）' },
        )
        return true
      }
      // 0.36.1（清单 C12）：规则面只管文件——「有 path 参数」或「文件类工具」（fileActionOf 判定，fs_read 等）
      // 才过 fileSecurity 读轴。无 path 且非文件类的调用（ptc 档 run_code = code + description，无 path 语义）
      // 此前被规则面以「缺 path」判拒、到不了人审门（PTC 型子代理实际不可用）——现跳过规则面，落到
      // 父策略 / grant / 人审门（弹卡在父、决策落子链——D-QD1-5「走宿主门」自此成立）。
      const action = fileActionOf(call.tool)
      const hasPath = typeof call.args['path'] === 'string'
      // capability 按工具分派（父 authorize 同口径——K-FS-3 / T-22：未知工具按最高约束 fs-write；run_code 是
      // write 侧效应的 REPL 执行面，不再沿用读取面的 fs-read 标签——确认卡与子链留痕如实反映约束档）
      const capability: AuthzRequest['capability'] = action === 'read' ? 'fs-read' : action === 'delete' ? 'fs-delete' : 'fs-write'
      const resource = hasPath ? String(call.args['path']) : JSON.stringify(call.args).slice(0, 120)
      // 0.37.0（清单 F2 d）：确认卡「因何问我」——沿编排记下落到人审门的成因（只给规则 id 与注记，不带资源原文）
      let askWhy: string = ASK_WHY.noRule
      // ①″ 父会话策略「只读」：非读取类调用（run_code 等）一律拒（父 ⓪ 同口径——只读拦写 / 未知类，不拦读取）
      if (this.deps.parentPolicy() === 'readonly' && action !== 'read') {
        child.authz.decideByRule(
          { authorizationId: `${child.sessionId}:policy-ro:${call.tool}:${call.id}`, actor: 'user', capability, resource },
          { decision: 'DENIED', reason: `session-policy:readonly deny ${call.tool}` },
        )
        return false
      }
      // ① 规则面（读轴——与父 fs_read 同口径；deny/fallback-outside 直判落子链；仅文件类调用进入）
      if (this.deps.fileSecurity && (action !== null || hasPath)) {
        const d = this.deps.fileSecurity.decide('read', call.args['path'], this.deps.workspaceRoot)
        const ruleReq = {
          authorizationId: `${child.sessionId}:rule:${call.tool}:${call.id}`,
          actor: 'user' as const,
          capability,
          resource: d.target,
        }
        if (d.tier === 'allow') {
          child.authz.decideByRule(ruleReq, { decision: 'APPROVED', reason: `file-rule:${d.rule!.id} allow read` })
          return true
        }
        if (d.tier === 'deny') {
          child.authz.decideByRule(ruleReq, {
            decision: 'DENIED',
            reason: d.rule ? `file-rule:${d.rule.id} deny read` : `file-arg:missing-path deny read`,
          })
          return false
        }
        if (d.tier === 'fallback-outside') {
          child.authz.decideByRule(ruleReq, {
            decision: 'DENIED',
            reason: 'file-fallback:outside-workspace deny read (现行沙盒语义——未命中规则不放宽)',
          })
          return false
        }
        if (d.tier === 'ask') askWhy = d.rule ? askWhyFileRule(d.rule.id) : ASK_WHY.noRule
        else if (d.tier === 'fallback-inside') askWhy = ASK_WHY.fileFallbackInside
        // 'ask' | 'fallback-inside' → 落入父策略/子 grant 面/人审门
      }
      // ①′ 父会话策略「会话内放行」（后置于规则面——拒绝红线先决）；只读策略不拦读取（父 ⓪ 同口径）
      if (this.deps.parentPolicy() === 'session') {
        child.authz.decideBySessionPolicy({
          authorizationId: `${child.sessionId}:policy-session:${call.tool}:${call.id}`,
          actor: 'user',
          capability,
          resource,
        })
        return true
      }
      // ② 子会话 grant 面（三档 session 批准写 grant——子会话内幂等）
      if (child.grants.has(call.tool)) {
        child.authz.decideBySessionPolicy({
          authorizationId: `${child.sessionId}:policy:${call.tool}:${call.id}`,
          actor: 'user',
          capability,
          resource,
        })
        return true
      }
      // ③ 人审门：弹窗在父（pending 携父 sessionId）、决策审计落子链（子 authz #commit 绑子链）
      // 0.12.0（D-V12-3）：waitAuthzDecision 对象形态 { response, note? }——附注随子链决策落链（内核 1.25.1）；
      // holder 形态（闭包 let 变量的 CFA 窄化在 decideByUser await 边界会把外层读点判成 never——属性读不受影响）
      const authorizationId = `${child.sessionId}:T1:${call.tool}:${call.id}`
      const answered: { v: { response: 'once' | 'session' | 'deny' | 'cancelled' | 'timeout'; note?: string } | null } = { v: null }
      const decision = await child.authz.decideByUser(
        { authorizationId, actor: 'user', capability, resource },
        async () => {
          this.deps.emitAuthzPending({
            kind: 'pending',
            workspaceId: this.deps.workspaceId,
            sessionId: this.deps.parentSessionId,
            requestId: authorizationId,
            tool: call.tool,
            callId: call.id, // 0.25.0（ZS-5）：子链调用 id（父面卡互锚数据源——父链无对应工具卡时不出回链）
            capability,
            resource,
            reason: askWhy, // 0.37.0（清单 F2 d）：因何问我（规则 id 与注记，不带资源原文）
            timeoutMs: this.deps.authzTimeoutMs,
            ts: Date.now(),
          })
          answered.v = await Promise.race([
            this.deps.waitAuthzDecision(child.sessionId, authorizationId),
            new Promise<{ response: 'cancelled' }>((resolve) => {
              child.cancelAuthz = () => resolve({ response: 'cancelled' })
            }),
          ])
          child.cancelAuthz = null
          // 0.23.0（S-02）：取消竞速胜出 → 注册表条目同步终结（否则条目悬挂至镜像超时，期间迟到
          // 响应仍被接受形似生效——副作用虽无，但违反「原 waiter 至多结算一次」）
          if (answered.v?.response === 'cancelled') this.deps.cancelAuthzWaiter?.(authorizationId)
          // 1.27.4（S-09）：timeout / cancelled 不走「用户实答 false」形态——reject 短路内核竞速
          //（同主链 humanGate——链上 EXPIRED/timeout 字节不变）；用户显式拒绝 = {approve:false}
          // → 内核 DENIED/user。answered.v 已定格，下方 resolved push 口径不变。
          if (answered.v?.response === 'timeout' || answered.v?.response === 'cancelled') {
            throw new Error(`CAR-E-DESKTOP-AUTHZ-SHORTCIRCUIT: ${answered.v?.response}（default-deny 通道——非用户实答）`)
          }
          // 0.23.0（S-02）：grant 写出移出回调（下方 decideByUser 返回后）——回调内写 = 迟到
          // session 实答绕过超时判决留下子会话放行（与主链 humanGate 同纪律同窗口闭合）
          return {
            approve: answered.v?.response === 'once' || answered.v?.response === 'session',
            ...(typeof answered.v?.note === 'string' && answered.v.note.trim() ? { note: answered.v.note.trim().slice(0, 500) } : {}),
          }
        },
      )
      // 0.36.1（清单 C14②）：批准返回后复查父会话策略与读轴规则（父 humanGate 同口径）——等待期间
      // 父切成 readonly / 规则改 deny = 不派发并补记（子链 APPROVED 之后追加 DENIED 复查叙事）；不写 grant
      const veto = decision.decision === 'APPROVED' ? this.childRecheckAfterHumanWait(call, action, hasPath) : null
      if (veto) {
        child.authz.decideByRule(
          { authorizationId: `${child.sessionId}:recheck:${call.tool}:${call.id}`, actor: 'user', capability, resource },
          { decision: 'DENIED', reason: veto },
        )
      }
      // 0.23.0（S-02）：grant 与链上 APPROVED 单向绑定（镜像超时 settle 'timeout' / cancel 竞速
      // 'cancelled' 实答必非 session，或 decision 非 APPROVED——双保险）
      if (!veto && decision.decision === 'APPROVED' && answered.v?.response === 'session') child.grants.add(call.tool)
      const outcome: AuthzResolvedPush['outcome'] =
        answered.v?.response === 'once' || answered.v?.response === 'session'
          ? 'approved'
          : answered.v?.response === 'deny'
            ? 'denied'
            : answered.v?.response === 'cancelled'
              ? 'cancelled'
              : 'timeout'
      this.deps.emitAuthzResolved({
        kind: 'resolved',
        workspaceId: this.deps.workspaceId,
        sessionId: this.deps.parentSessionId,
        requestId: authorizationId,
        outcome,
        decidedBy: outcome === 'approved' ? 'user' : outcome === 'cancelled' ? 'host' : 'timeout',
        ...(veto ? { veto } : {}),
      })
      return decision.decision === 'APPROVED' && !veto
    }
  }

  /**
   * 0.36.1（清单 C14②）：子链人审等待后复查——父 humanGate.recheckAfterHumanWait 同口径的子链面
   *（父会话策略 readonly / 读轴规则 deny 与工作区外；子链无命令与网络轴）。返回否决原因（null = 通过）。
   */
  private childRecheckAfterHumanWait(call: { tool: string; args: Record<string, unknown> }, action: ReturnType<typeof fileActionOf>, hasPath: boolean): string | null {
    if (this.deps.parentPolicy() === 'readonly' && action !== 'read') {
      return `session-policy:readonly deny ${call.tool}${AUTHZ_RECHECK_TAIL}`
    }
    if (this.deps.fileSecurity && (action !== null || hasPath)) {
      const d = this.deps.fileSecurity.decide('read', call.args['path'], this.deps.workspaceRoot)
      if (d.tier === 'deny') {
        return `${d.rule ? `file-rule:${d.rule.id} deny read` : 'file-arg:missing-path deny read'}${AUTHZ_RECHECK_TAIL}`
      }
      if (d.tier === 'fallback-outside') return `file-fallback:outside-workspace deny read${AUTHZ_RECHECK_TAIL}`
    }
    return null
  }

  // ── 编排三工具定义（HostToolDef；declaredSideEffect='readonly'——编排动作自身不改
  //    工作区文件；父面 authorizeAll=true 使其仍过授权门，审计「凭什么派生」可回答） ──

  private spawnTool(): HostToolDef {
    return {
      name: 'subagent_spawn',
      declaredSideEffect: 'readonly',
      description:
        '派生子 Agent 并发执行只读调研任务（工具面仅 fs_read；护栏：并发 ≤3、单会话累计 ≤10）。' +
        '参数：task（任务描述）、id?（可选引用 id，缺省自动生成）。派生后立即返回不阻塞——用 subagent_join 汇合取结论。',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '子 Agent 要完成的任务（自包含——子链独立上下文，看不到本会话历史）' },
          id: { type: 'string', description: '可选引用 id（join/kill 时定位；缺省自动生成）' },
          type: { type: 'string', description: '可选类型声明档（0.14.0：readonly=只读扇出缺省档 / ptc=程序化工具调用持久 REPL；0.16.0：visual=视觉验收判定面〔shot_read 证据读面——判据写在 task、末条输出逐页 JSON verdict〕；0.36.0：knowledge=只读调研 + 按需知识读取档〔knowledge_read——依赖工作区知识工具开关，关时 fail-visible〕。未知类型 fail-visible）' },
        },
        required: ['task'],
      },
      run: async (args) => {
        const task = args['task']
        if (typeof task !== 'string' || task.length === 0) {
          throw new Error('CAR-E-SUBAGENT-ARGS: subagent_spawn 缺少 task（string）')
        }
        const id = typeof args['id'] === 'string' && args['id'].length ? String(args['id']) : undefined
        const type = typeof args['type'] === 'string' && args['type'].length ? String(args['type']) : undefined
        return this.spawn(task, id, type)
      },
    }
  }

  private joinTool(): HostToolDef {
    return {
      name: 'subagent_join',
      declaredSideEffect: 'readonly',
      description: '汇合指定子 Agent：等待其收口并返回结论摘要（阻塞至收口；摘要保留末条结论，超长时省略头部过程输出并标注——全文用 subagent_read 分页读）。' +
        'ok=false 表示子 Agent 未正常收口或没有任何输出（reason / note 写明成因）——不要当成已完成。参数：id（spawn 返回的引用 id）。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '子 Agent 引用 id' } },
        required: ['id'],
      },
      run: async (args) => {
        const id = args['id']
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error('CAR-E-SUBAGENT-ARGS: subagent_join 缺少 id（string）')
        }
        return this.join(id)
      },
    }
  }

  private killTool(): HostToolDef {
    return {
      name: 'subagent_kill',
      declaredSideEffect: 'readonly',
      description: '终止指定子 Agent（子链以 aborted 收口）。参数：id（spawn 返回的引用 id）。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '子 Agent 引用 id' } },
        required: ['id'],
      },
      run: async (args) => {
        const id = args['id']
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error('CAR-E-SUBAGENT-ARGS: subagent_kill 缺少 id（string）')
        }
        return this.kill(id)
      },
    }
  }

  private readTool(): HostToolDef {
    return {
      name: 'subagent_read',
      declaredSideEffect: 'readonly',
      description:
        '分页读取指定子 Agent 的完整输出文本（子链全部 assistant 消息按序拼接——join 摘要里被省略的部分在此）。' +
        '跨运行可读（应用重启后仍可按 id 回读子链）。参数：id（子 Agent 引用 id）、offsetChars?（起始字符偏移，缺省 0；用返回值的 nextOffset 续读）、' +
        'maxChars?（本次读取上限，缺省 12000、上限 20000）。返回 running / totalChars / nextOffset / text / filesRead（子 Agent 读过的文件路径）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '子 Agent 引用 id' },
          offsetChars: { type: 'integer', description: '可选：起始字符偏移（缺省 0；用上一页返回的 nextOffset 续读）' },
          maxChars: { type: 'integer', description: '可选：本次读取的字符上限（缺省 12000，上限 20000）' },
        },
        required: ['id'],
      },
      run: async (args) => {
        const id = args['id']
        if (typeof id !== 'string' || id.length === 0) {
          throw new Error('CAR-E-SUBAGENT-ARGS: subagent_read 缺少 id（string）')
        }
        const num = (v: unknown): number | undefined => {
          const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
          return Number.isFinite(n) ? n : undefined
        }
        return this.read(id, num(args['offsetChars']), num(args['maxChars']))
      },
    }
  }
}

// ── T-K2-4：子链枚举/恢复/删除级联（宿主索引职责——K1 §1② 零内核扩展结论） ──

function sessionStartParentOf(file: string): string | null {
  return parentOfEvents(loadSessionLog(file).log.events as unknown as readonly ChainEvent[])
}

/** 首条 system 事件的 session-start.parentSessionId（无 = null）——子链归属判定的唯一口径 */
function parentOfEvents(events: readonly ChainEvent[]): string | null {
  for (const e of events) {
    if (e.kind !== 'system') continue
    const p = (e.payload ?? {}) as Record<string, unknown>
    if (p['type'] === 'session-start' && typeof p['parentSessionId'] === 'string') return p['parentSessionId']
    return null
  }
  return null
}

/** 枚举指定父会话的全部子链 id（按 session-start 载荷扫描——链即真值，无旁路索引） */
export function childSessionIds(sessionsDir: string, parentSessionId: string): string[] {
  if (!existsSync(sessionsDir)) return []
  const out: string[] = []
  for (const f of readdirSync(sessionsDir)) {
    if (!f.endsWith('.jsonl')) continue
    const file = join(sessionsDir, f)
    try {
      if (sessionStartParentOf(file) === parentSessionId) out.push(f.slice(0, -'.jsonl'.length))
    } catch {
      // 单链解析失败不阻塞枚举（断链/损坏子链另行只读处理）
    }
  }
  return out
}

export interface ChildRecoveryReport {
  /** 补记 interrupted 的子链数 */
  recovered: number
  /** 断链跳过（只读回放）的子链数 */
  broken: number
}

/**
 * 父会话 open 恢复：子链逐一 recoverInterrupted（K1 POC 形态转正式实现）。
 * 幂等由链内收敛保证（turnEnd 已落即 closed）；补记经临时 store 落盘（子链重启后只读
 * 回放形态——不建常驻句柄）；断链子链只读跳过，不影响父链恢复。
 */
export function recoverChildSessions(sessionsDir: string, parentSessionId: string): ChildRecoveryReport {
  const report: ChildRecoveryReport = { recovered: 0, broken: 0 }
  if (!existsSync(sessionsDir)) return report
  for (const f of readdirSync(sessionsDir)) {
    if (!f.endsWith('.jsonl')) continue
    const file = join(sessionsDir, f)
    let parent: string | null
    try {
      parent = sessionStartParentOf(file)
    } catch {
      continue
    }
    if (parent !== parentSessionId) continue
    const loaded = loadSessionLog(file)
    if (loaded.brokenAt !== null) {
      report.broken++
      console.error(`[host] 子链断链（${f} brokenAt seq=${loaded.brokenAt}）——只读回放，不恢复`)
      continue
    }
    const store = new SessionFileStore(file)
    loaded.log.attachSink((line) => store.append(line))
    const rec = recoverInterrupted(loaded.log)
    store.close()
    if (rec.turnsClosed > 0 || rec.pairedCalls > 0) {
      report.recovered++
      console.error(`[host] 子链恢复补记（${f}）：interrupted turn ×${rec.turnsClosed}、合成 toolResult ×${rec.pairedCalls}`)
    }
  }
  return report
}
