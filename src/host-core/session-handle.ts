/**
 * 常驻会话句柄（S2-S1 核心；零 Electron import）
 *
 * 口径：
 *  - **resumable 语义（D-S2-6）**：内核 SessionLog 无恢复面（构造器仅 sessionId，
 *    #tail 私有——跨进程重建必致 seq/prevHash 链分叉）。故：本进程 session:create
 *    的会话 = resumable 句柄（可续写 turn）；先前运行的会话 = **只读回放**（服务层
 *    无句柄、无追加），新 turn fail-visible 拒绝——续写能力登记内核 SessionLog 恢复面
 *    加法候选，桌面禁私补。
 *  - 授权门（D-S2-5）：120s 超时默认拒绝真值在内核 decideByUser；三档映射 =
 *    once（approve=true）/ session（写 grant 缓存[按工具，平台 sessionGrants 同口径]
 *    后续同类操作走 decideBySessionPolicy 幂等落链）/ deny（approve=false）；
 *  - 授权门重排（S3-S2，桌面端文件安全设计 §6.2）：规则面（fileSecurity 引擎）> 会话 grant 面 > 人审门——
 *    allow/deny/fallback-outside 由 decideByRule policy 直判落链（reason 带 ruleId），ask 落入现行三档流程；
 *  - 推送（D-S2-1）：sink 序 = store.append(fsync) 先、emit 后——推送失败不破坏落链
 *    （emit 永不 throw；内核 sink throw = fail-fast 语义仅留给盘面失败）；
 *  - 授权审计事件形态 = 内核 #commit：kind:'turnEnd' + turnId:'authz:*'（渲染层按
 *    turnId 前缀区分，不当真 turn 收口渲染）；
 *  - 人审等待后复查（0.36.1 · 清单 C14②）：批准返回后重读一次会话策略与 deny 类规则——等待期间
 *    策略 / 规则已变 = 不派发并补记（链上 APPROVED 之后追加 DENIED 复查叙事、resolved 推送带 veto、不写 grant）；
 *  - 工具面留痕（0.37.0 · 清单 F7）：`session/policy` 载荷带 hidden（只读裁掉的工具名）；运行时摘挂（子代理 /
 *    bash / 浏览器 / 知识工具开关）各落一条对象形态 `toolface/change` 叙事（face / hidden 全量快照；只落链不上屏）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import {
  runTurn,
  SessionFileStore,
  SessionLog,
  AuthzService,
  shouldCompact,
  recoverInterrupted,
  buildMemoryIndex,
  recallMemories,
  pendingSteerTurns,
  redact,
  type AuthzRequest,
  type CompactionConfig,
  type MemoryStore,
} from '@lqc123qwe/car-runtime'
import type { AskQuestion, AuthzPendingPush, AuthzResolvedPush, QuestionPendingPush, QuestionResolvedPush, QuestionAnswerInput, RunProgressState, SessionEventDTO, SessionRuntimeState, SessionUsageResult } from '../shared/ipc-contract.ts'
import { parseEventLine } from './model.ts'
import type { ReasoningLimitsSource } from '../shared/reasoning-limits.ts'
import { ASK_WHY, AUTHZ_RECHECK_TAIL, askWhyCommandRules, askWhyFileRule } from '../shared/authzCardRules.ts'
import { askUserTool, builtinTools, fileActionOf } from './tools.ts'
import { mergeToolSources, type PluginState } from './toolSources.ts'
import { deriveToolfaceCacheObsRow, promptCacheObservationOff, usageBaselineRef, usageCacheRef, type ToolfaceCacheObsSink, type ToolfaceCachePending } from './toolfaceCacheObs.ts'
import type { CapabilityEntry } from './capabilities.ts'
import type { FileSecurityEngine } from './fileSecurity.ts'
import type { CommandSecurityEngine } from './commandSecurity.ts'
import type { BackupStore } from './backupStore.ts'
import type { SecuritySettings, SessionPolicy } from './securitySettingsStore.ts'
import type { HostModelFn, HostToolDef } from './types.ts'
import type { SubagentManager } from './subagent.ts'
import type { BashTaskManager, BashOutputResult } from './bashTasks.ts'
import type { BrowserHitlPayload, BrowserNetGateResult, BrowserTasks } from './browserTasks.ts'
import { classifyActRisk, describeActTarget } from './browserTasks.ts'
import { domainOfUrl, type BrowserGrantsStore } from './browserGrants.ts'
import { buildPersonaText, type PersonalizationState } from '../shared/personalization.ts'
import { buildUserProfileText, type UserProfileState } from '../shared/userProfile.ts'
import { assembleWikiPageRefText, trustTierOf, type KnowledgeTrustInput, type RepoWikiBackflowState, type WikiPageContent } from '../shared/repoWikiBackflow.ts'
import { kernelRetractQueuedTurn, RETRACT_NEEDS_KERNEL } from './turnRetract.ts'
import { defaultCompactionThreshold } from '../shared/compaction-policy.ts'
import { injectionMatcher, lastLiveInjection, liveInjectionKeys, liveSystemTextSet } from './knowledgeInjectionLiveness.ts'
import { closeFactOf, type ContinuationReason, type TurnCloseFact } from './continuation.ts'
import {
  acceptanceRetriesOf,
  acceptanceRetryVerdict,
  checkpointDecide,
  factoryContinuationSettings,
  hostStopVerdict,
  runClosing,
  runOf,
  USER_STOPPED_MESSAGE,
  wrapupPrompt,
  type ClosingSummary,
  type ContinueVerdict,
  type ContinuationSettings,
  type RunFact,
  type StopVerdict,
  type Verdict,
} from './continuation-run.ts'
import { boundaryGate, C7_NOTICE_PREFIX, HOLD_LABELS, holdDeadlineMs, runBackgroundFacts, BOUNDARY_HOLD_MAX_MS, type BoundaryGateDecision, type BoundaryHoldCode, type BoundaryMode, type BoundaryProbes, type QueuedTurnFact } from './boundary-gate.ts'
import {
  acceptanceKeyOf,
  acceptanceRetryPrompt,
  acceptanceSkipOf,
  activeSkillRefsOf,
  buildEvidencePack,
  composeSkillSpec,
  parseAcceptanceSpec,
  parseAcceptanceVerdict,
  specHashOf,
  validateAcceptanceVerdict,
  verifierPrompt,
  OUTPUT_TAIL_MAX_CHARS,
  type AcceptanceCheck,
  type AcceptanceSpec,
  type EvidencePack,
  type SkillSpecPart,
  type SpecSourceKind,
} from './acceptance-verdict.ts'
import { planVerifyCommands, runVerifyCommands, safeSegment, verifyAbortController, writeVerifyManifest, type VerifyPlanItem, type VerifyRunResult } from './verify-runner.ts'
import path from 'node:path'
import { normalizePathLexical } from '../shared/draft-path.ts'
import { runProgressOf } from './runProgress.ts'
import { applyInTurnCompaction, applyRegularCompaction, inTurnPressureSeq, IN_TURN_PROTECT_STEPS, kernelLiveSummaries, kernelPlanCompaction, kernelPruneToolResults, mergedCountOf, type InTurnPlan } from './turnCompact.ts'
import {
  buildCheckpointPrompt,
  CHECKPOINT_TIMEOUT_MS,
  checkpointTextOf,
  describeCheckpointFailure,
  renderCheckpointTranscript,
  type CheckpointOutcome,
  type CheckpointRequest,
  type CheckpointUsage,
} from './turnCheckpoint.ts'

/**
 * 等待卡终结取值（宿主内部等待器解析面——渲染层作答仅 once/session/deny）。
 * 0.23.0（S-02 / 2026-12-04 交互复核）：+'timeout'——宿主注册表镜像超时（与内核
 * decideByUser 同源 timeoutMs）原子终结等待器的解析取值；'cancelled' = 停止/会话收口。
 */
export type AuthzResponse = 'once' | 'session' | 'deny' | 'cancelled' | 'timeout'

/**
 * 工具面留痕（清单 F7，0.37.0）的变更来源——**运行时**摘挂点（活句柄上真正会变的工具面）。
 * 现仅知识工具开关一处；子代理 / bash / 浏览器 / 插件 MCP 面全是建会话与打开时的装配（见
 * SessionHandle.armFaceTrace），不在此列。后续热插拔点在此登记。
 */
export type ToolFaceSource = 'knowledge-tool'

/** 工具面留痕：未签名 warn 放行的插件（C14①，0.36.1）——只出 id 与 manifest 名，不出路径与指纹 */
export interface UnsignedPluginNote {
  id: string
  name: string
}

// ── T-25（PRD C-3）：附件双形态分类（文本全文 ≤200KB / 路径登记） ──

export const ATTACHMENT_FULLTEXT_MAX = 200 * 1024

/**
 * 0.24.0（ZS-3）：可重发为新回合的来源收口态——interrupted（恢复报告重发面，S-10 既有）/ error
 * （含 max-steps）/ max-tokens（截断）。completed / aborted / blocked 不在表：成功回合无重发语义，
 * 用户主动停止不是失败。
 */
const RETRYABLE_CLOSE_REASONS: readonly string[] = ['interrupted', 'error', 'max-tokens']

const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.yml', '.yaml', '.xml', '.html', '.htm', '.css',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.h', '.cpp', '.hpp',
  '.sh', '.bat', '.ps1', '.sql', '.ini', '.cfg', '.conf', '.toml', '.log', '.env.example',
])

export interface AttachmentRow {
  path: string
  mode: 'fulltext' | 'path-ref'
  size: number
  mime: string
}

function extOf(p: string): string {
  const i = p.lastIndexOf('.')
  return i >= 0 ? p.slice(i).toLowerCase() : ''
}

function mimeOf(p: string): string {
  const ext = extOf(p)
  const map: Record<string, string> = {
    '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.json': 'application/json',
    '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.yml': 'text/yaml', '.yaml': 'text/yaml',
    '.xml': 'text/xml', '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
    '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript', '.ts': 'text/typescript',
    '.tsx': 'text/typescript', '.jsx': 'text/javascript', '.py': 'text/x-python', '.go': 'text/x-go',
    '.rs': 'text/x-rust', '.java': 'text/x-java', '.sql': 'text/x-sql', '.sh': 'text/x-sh',
    '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.gif': 'image/gif', '.webp': 'image/webp', '.zip': 'application/zip',
  }
  return map[ext] ?? (TEXT_EXTS.has(ext) ? 'text/plain' : 'application/octet-stream')
}

export interface SessionHandleDeps {
  workspaceId: string
  /** 与内核 AuthzService timeoutMs 同源注入（默认 120_000；测试注入短超时） */
  authzTimeoutMs: number
  /** 会话目录（service 侧由工作区根推导注入） */
  sessionsDir: string
  emitEvent: (sessionId: string, event: SessionEventDTO) => void
  /** 0.31.0 批 F（ZS-17）：链落盘后回调（列表侧车写路径同步维护；缺省 = 无侧车，最小测试形态）。
   *  序 = store.append(fsync) 之后——此刻 stat 即盘面真相 */
  onAppended?: (workspaceRoot: string, sessionId: string, file: string, line: string, event: SessionEventDTO) => void
  emitAuthzPending: (p: AuthzPendingPush) => void
  emitAuthzResolved: (p: AuthzResolvedPush) => void
  /** v0.20.0 提问窗口推送（ask_user 挂起即推——渲染层内联卡数据源；缺省 = 提问通道未装配，调用 fail-visible） */
  emitQuestionPending?: (p: QuestionPendingPush) => void
  /** B-2（D-B2-4）：HITL 接管推送（service emit → push:browser-hitl → 渲染层接管卡）；缺省 = 无推送（测试形态） */
  emitBrowserHitl?: (p: BrowserHitlPayload) => void
  /** B-2（D-B2-6）：受控窗口重建触发（service emit → push:browser-need-window → main 中继重建）；缺省 = 不触发 */
  emitBrowserNeedWindow?: () => void
  /** B-2（§4.7 consent 硬化）：浏览器网络授权 grants 持久化（派发前重查 + 按会话×域名分片）；缺省 = 仅内存 grants */
  browserGrants?: BrowserGrantsStore
  /** 授权决策来源（生产 = 渲染层 authz:respond 等待；测试 = 脚本直答）；0.12.0（D-V12-3）：附注随决策返回 */
  waitAuthzDecision: (sessionId: string, requestId: string) => Promise<{ response: AuthzResponse; note?: string }>
  /** 0.23.0（S-01）：回合级授权等待终结（abortTurn 锚定当前回合——迟到批准不得写 grant）；缺省 = 无终结通道（最小测试形态） */
  cancelTurnAuthz?: (sessionId: string, turnId: string) => void
  /**
   * 批 B（0.23.0 / S-03）：运行时快照变更通知——service 实现 = 修订号递增 + push:session-runtime。
   * 挂点 = 回合开始/收口、引导入队、提问/授权等待卡登记与收口、回合故障；缺省 = 无推送（最小测试形态）。
   */
  onRuntimeChange?: () => void
  /**
   * CR-2（设计 §6.10）：**进度变更**通知——回合执行期间每有链事件落链 / 模型请求起止就推一次（同一同步段
   * 内按微任务合并）。与 onRuntimeChange 分列：既有变更点序列（回合开始 / 入队 / 收口 / 等待卡）是
   * 0.23 / 0.24 用例钉住的面，不因逐事件推送而变；service 实现同为「修订号递增 + push:session-runtime」。
   * 缺省 = 不推（最小测试形态）。
   */
  onProgressChange?: () => void
  /** 批 B（S-03）：本会话在途授权卡（service 注册表权威——子链卡携父会话 id 归入父快照） */
  pendingAuthzFor?: (sessionId: string) => AuthzPendingPush[]
  /** 批 B（S-04）：宿主代次（main 拉起时经 env 注入；缺省 0 = 未注入） */
  hostEpoch?: number
  /** 批 B（S-03）：提问卡收口显式推送（answered / unanswered）；缺省 = 不推 */
  emitQuestionResolved?: (p: QuestionResolvedPush) => void
  /** Z-7（D-V12-2）：userData 目录（viewer-state.json 文件交接面——main 写入、fileviewer_get_view 读）；缺省 = 工具不注册 */
  userDataDir?: string
  /** 文件安全引擎（S3-S2；service 装配单例——规则面 > grant 面 > 人审门 编排入口） */
  fileSecurity?: FileSecurityEngine
  /** 命令安全引擎（WB-5 v0.19 C2；service 装配单例——authorize ⓪⁴ bash_run 命令内容面） */
  commandSecurity?: CommandSecurityEngine
  /** 安全设置读取（S3-S3：新建会话默认策略 + 备份开关/上限即时读） */
  securitySettings?: () => SecuritySettings
  /** 自动备份存储（S3-S3：先保后变；开关与配额经 securitySettings 即时生效） */
  backup?: BackupStore
  /** S4：插件/MCP 工具源桥（builtin 之外并入 toolsMap——跨源同名在 mergeToolSources 显式报错） */
  extraTools?: HostToolDef[]
  /** S4：MCP 工具名 → 远程 server url（网络轴判定数据源；stdio 工具不在册） */
  mcpToolUrl?: Map<string, string>
  /** S4-S2：装配时解析的上下文窗口（元数据表/端点声明；null = 不显示百分比） */
  contextWindow: number | null
  /** S5（D-S5-2）：压缩策略（car.config llm.compaction——会话创建时读取注入；缺省 undefined = 关） */
  compactionCfg?: CompactionConfig
  /**
   * CR-1（0.26.0）：连续执行设置读取面（service 注入 store.get 闭包——每次检查点现读，设置变更对下一个
   * 检查点即生效；缺省 = 出厂档：自动续轮 / 16 轮 / 512 步 / 30 分钟 / 256 请求）
   */
  continuationSettings?: () => ContinuationSettings
  /**
   * CR-1（0.26.0）：可续失败白名单（§6.2.1）。缺省 = 驱动器的 RETRYABLE_ERROR_CODES（错误码映射确认前
   * 为空——任何 error 都不自动续）；映射登记后由 service 注入。宿主测试借此走到退避 / 让位 / 停止路径。
   */
  retryableErrorCodes?: readonly string[]
  /**
   * CR-5c / Q-CR9：回合内压缩的检查点摘要请求通道（service 注入——旁路直调会话模型，不进会话链）。
   * 缺席 = 回合内压缩只用内核的确定性摘要（宿主测试 / 模型未装配）。
   */
  checkpointRequest?: CheckpointRequest
  /** 检查点摘要请求时限（毫秒；缺省 60 秒）——到点退回确定性摘要 */
  checkpointTimeoutMs?: number
  /** S6（D-S6-2）：工作区记忆存储（service 按工作区懒创建注入；缺省 = 记忆面不可用） */
  memoryStore?: MemoryStore
  /** S6（D-S6-2）：记忆注入字符预算（缺省 8000——字符近似门控，超限 fail-visible） */
  memoryBudgetChars?: number
  /** T-24（PRD C-1）：能力库读取面（service 注入 workspaceRoot 闭包；缺省 = 引用面不可用） */
  loadCapabilities?: () => CapabilityEntry[]
  /** T-ME：回合收口回调（runTurn 正常收口后触发——auto 进化的空闲点检查；缺省 = 无操作） */
  onTurnClosed?: () => void
  /**
   * VB 批（Q-VB-6）：会话级显式验收条件原文（用户在面板里写明——契约来源第 1 级；null = 无）。
   * 缺省 = 无：验收器缺省关，且无契约的 Run 不进验收路径。
   */
  acceptanceSpecText?: () => string | null
  /** VB 批：工作区默认契约 `<workspace>/.car/GOALS.md` 原文（第 3 级；null = 无） */
  workspaceGoals?: () => string | null
  /**
   * VB2 批：工作区级独立验收开关（service 注入 store 闭包；缺省 = 关）——契约的**文件类来源**（第 2 级技能随附 /
   * 第 3 级工作区默认）须本工作区显式开启才生效；会话显式条件（第 1 级）只受全局开关管。
   */
  workspaceAcceptanceEnabled?: () => boolean
  /** VB2 批：技能随附契约 `<workspace>/.car/capabilities/<id>.GOALS.md` 原文（第 2 级；null = 该技能无随附契约；读错误上抛 → fail-closed） */
  skillGoals?: (capabilityId: string) => string | null
  /**
   * AT-1（清单 H26）：工具面前缀稳定性观测行的旁车落点（service 注入；缺省 = 不观测——最小测试形态零残留）。
   * 触发源 = F7 的 toolface/change（链上）；行本身不进链、不进投影（toolfaceCacheObs.ts 头注口径）。
   */
  toolfaceCacheObs?: ToolfaceCacheObsSink
  /**
   * VB2 批二：影子副本验证执行器装配（service 注入；缺省 = 不执行——批一口径：只认链上执行者自跑的测试证据）。
   * evidenceRoot = 证据落盘根（<userData>/acceptance-evidence）；shadowRoot = 影子副本父目录（<userData>/acceptance-shadow）。
   */
  verifyRunner?: { evidenceRoot: string; shadowRoot: string }
  /**
   * DL 批（DL §7②）：Run 终态回调——收口层挂点。finished / stopped 叙事落链之后同步触发（单轮 Run 无收口
   * 叙事时在检查点 finish 处触发），交付层据此对账补发——是否真的收口由对账纯函数读链判定，本回调只是
   * 「可能有 Run 收口了」的信号。缺省 = 无操作（无登记 = 现状行为逐字节不变）。
   */
  onRunTerminal?: (runId: string, turnId: string, outcome: 'finished' | 'stopped') => void
  /**
   * VB 批（§4.2 探针 pendingWakeCount）：C7 完成引导缓冲里尚未 flush 的条数（service 注入 pendingWakes 闭包；
   * 缺省 = 0——最小测试形态无缓冲）。
   */
  pendingWakeCount?: () => number
  /**
   * PG-2（《桌面端独立验收器与续轮边界守卫-详细设计-2026-12-28》§4.5）：检查点裁决**之前**的
   * C7 完成引导 flush（service 注入 flushBashWakeup 闭包；缺省 = 无操作）。
   * 起因：引导原只在 afterTurnClosed（裁决之后）flush，FIFO 下续轮 user 事件排在完成通知前面——
   * 模型先续跑、后读结果；且 pendingBefore 数不到这条引导，CR-3 收尾轮会插在它前面。
   * 提前到裁决前：引导 seq < 续轮 seq，pendingBefore 如实计数。无缓冲时 flush 为 no-op（链形态零漂移）。
   * 回调异常不破坏收口（与 onTurnClosed 同纪律）。
   */
  flushWakesBeforeDecision?: () => void
  /** T-MP：个性化设置面（service 注入 store.state 闭包——创建时快照；缺省 = 无指令） */
  personalization?: () => PersonalizationState
  /** WB-2：用户级画像面（service 注入 store.state 闭包——创建时快照；显式开关出厂关 = 零注入） */
  userProfile?: () => UserProfileState
  /** RW-2（v0.19 C1）：RepoWiki 知识回流面（service 注入闭包——开关缺省关 = null 零注入；
   *  开启 = 00 总览页定长注入态，页缺失 = null） */
  repoWikiBackflow?: () => RepoWikiBackflowState | null
  /** RW-2：RepoWiki 页面读取面（@页面引用 add 校验 + 每轮 inject 装配数据源；页缺失 = null） */
  loadWikiPage?: (pageId: string) => WikiPageContent | null
  /** LX-5（随批 B）：知识工具开关实时读（service 注入 store 闭包——关 = knowledge_read 授权门拒绝 fail-closed） */
  knowledgeToolEnabled?: () => boolean
}

interface HandleInit {
  sessionId: string
  workspaceId: string
  workspaceRoot: string
  /** config llm.model 锚点（model/set 会话覆盖前的初值） */
  configModel: string | null
  /** 模型装配失败原因（S2 修补：建会话当场 fail-visible，禁吞 console） */
  modelError: string | null
  deps: SessionHandleDeps
}

/** v0.20.0 提问等待器决议（answered = 用户整卡提交；unanswered = 停止回合/会话关闭——fail-visible） */
type QuestionResolution = { kind: 'answered'; answers: QuestionAnswerInput[] } | { kind: 'unanswered'; aborted: boolean }

/** CR-2：回合内压缩的旁路摘要请求期间，进度面的当前活动标签 */
const SIDE_WORK_COMPACTION = '压缩上下文'

/** VB 批 §4.4：活动边界 hold 的宿主态（链上对应 turn/boundary-hold 叙事） */
interface BoundaryHoldState {
  code: BoundaryHoldCode
  mode: BoundaryMode
  runId: string
  /** 触发 hold 的收口回合（resume 以它为锚） */
  close: TurnCloseFact
  timer: ReturnType<typeof setTimeout> | null
  waitingOn: string[]
  /** 解除后继续的动作（续轮 = 重算检查点再过守卫；验收 = 重新进入验收门——以最新现场重算） */
  resume: () => void
}

/**
 * VB 批 §6.3：在途验收（verifier 子代理在跑、verdict 尚未落链）。token = 起跑时的验收代次——结算时代次不符
 * = superseded（留痕不驱动动作）。VB2 批二：验收在途多一个前置阶段——影子副本验证（verifyAbort 非空 = 该阶段在跑）。
 */
interface AcceptanceInFlight {
  token: number
  runId: string
  close: TurnCloseFact
  specId: string
  specHash: string
  spec: AcceptanceSpec
  attempt: number
  acceptanceKey: string
  subagentId: string
  /** spawn 叙事的 seq——「验收期间有人类新消息」的判定锚 */
  spawnSeq: number
  /** 契约冻结叙事的 seq（Run 内只冻结一次——重试验收时沿旧 seq，不作人类接管锚） */
  specSeq: number
  /** acceptance/run(start) 叙事的 seq——影子副本验证期间「有人类新消息」的判定锚；-1 = 未进过该阶段 */
  verifySeq: number
  pack: EvidencePack
  /** fail 后的反馈续轮输入（hold 解除后重算用） */
  failInput: { feedback: string; failed: string[] } | null
  /** VB2 批二：影子副本验证阶段的中止句柄（用户停止 / 人工收口 / 句柄收口时树杀并清副本）；null = 该阶段未在跑 */
  verifyAbort: (() => void) | null
}

/** 在途验收被外部变更取代的原因（acceptance/verdict.supersedeReason；§6.3） */
type AcceptanceSupersede = 'human-first' | 'user-stopped' | 'stopped-final' | 'retry' | 'override' | 'closed' | 'token-stale'

/** 人工三键适用的 Run 终态原因码（验收挂起 / 重试用尽 / 验收前 hold 超时） */
const ACCEPTANCE_PAUSED_CODES: ReadonlySet<string> = new Set(['acceptance-paused', 'acceptance-retry-exhausted', 'boundary-hold-timeout'])

const isPayloadType = (e: SessionEventDTO, type: string): boolean =>
  e.kind === 'system' && e.payload !== null && typeof e.payload === 'object' && !Array.isArray(e.payload) && (e.payload as { type?: unknown }).type === type
const payloadOfEvent = (e: SessionEventDTO): Record<string, unknown> =>
  e.payload !== null && typeof e.payload === 'object' && !Array.isArray(e.payload) ? (e.payload as Record<string, unknown>) : {}
const userSourceOf = (e: SessionEventDTO | undefined): string | undefined => {
  const s = (e?.meta ?? {})['source']
  return typeof s === 'string' ? s : undefined
}
const isC7NoticeText = (text: unknown): boolean => typeof text === 'string' && text.startsWith(C7_NOTICE_PREFIX)

export class SessionHandle {
  readonly sessionId: string
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly resumable = true
  readonly log: SessionLog
  sessionModel: string | null
  readonly modelError: string | null
  title = '未命名会话'
  busy = false
  readonly abort = { aborted: false }
  /** 会话策略（S3-S3）：新建 = securitySettings 默认值；会话内 setPolicy 切换（落链） */
  policy: SessionPolicy
  /** S4-S2：装配时解析的上下文窗口（D-C5：null = 渲染层不显示百分比） */
  readonly contextWindow: number | null
  /** S4-S3：会话级窗口声明（model/set 随链；null = 未声明，回退装配值） */
  sessionWindow: number | null = null
  /** S5（D-S5-3）：会话级思考档位（model/set 随链；null = 未选，off 同义） */
  sessionReasoning: 'off' | 'low' | 'medium' | 'high' | null = null
  /** 思考档位护栏输入（装配时定格：适配器 id + car.config llm.maxTokens 显式值；null = 假模型桥/无模型装配。
   *  选档面载荷与 session:set-model 守卫共用——见 shared/reasoning-limits.ts） */
  reasoningSource: ReasoningLimitsSource | null = null
  /** S5（D-S5-2）：压缩策略（sendTurn 自动挂载点判定入参） */
  readonly compactionCfg: CompactionConfig | undefined
  /** T-22（D-S6-7）打开即恢复：resume 时恢复层补记报告（全零 = null——clean resume 无恢复动作）。
   *  1.27.4/0.23.0（S-10）：+notExecutedTurns（恢复前未闭合用户输入清单——重发数据源；内核结构化类型随 dist） */
  recoveryReport: {
    turnsClosed: number
    pairedCalls: number
    notExecutedTurns?: Array<{ turnId: string; seq: number; text: string; dispatched: 'yes' | 'no' | 'unknown' }>
  } | null = null

  private readonly store: SessionFileStore
  private readonly authz: AuthzService
  private readonly fileSecurity: FileSecurityEngine | null
  private readonly commandSecurity: CommandSecurityEngine | null
  private readonly mcpToolUrl: Map<string, string> | null
  private readonly grants = new Set<string>()
  /** WB-5：命令安全会话级规则豁免集（ask 命令人审 'session' 决议 → 规则 id 记忆——不写工具级
   *  grant，防一豁免放行全部命令；handle 生命周期内存态，会话关闭即失效） */
  private readonly commandGrants = new Set<string>()
  /** VB2 批二：影子副本验证命令的会话级批准集（人审 'session' 决议 → 按命令原文记忆——与模型 bash_run 的工具级
   *  grant 分账：模型的 bash 放行不自动延伸给宿主验证执行器；handle 生命周期内存态） */
  private readonly verifyCommandGrants = new Set<string>()
  /** v0.20.0 提问窗口等待器（ask_user 桥——requestId = `q:<sessionId>:<n>`；无限等待用户裁决：
   *  respondQuestion 收答 / abortTurn·close 全量收口为 unanswered，禁静默代答）。
   *  批 B（S-03）：条目携带卡面载荷——运行时快照 pendingQuestions 的重建数据源 */
  private readonly questionWaiters = new Map<string, { resolve: (r: QuestionResolution) => void; push: QuestionPendingPush }>()
  private questionSeq = 0
  /** 批 B（S-03）：活动回合开始时刻（runtime.activeSince；空闲 = null） */
  activeSince: number | null = null
  /** 批 B（S-03）：连 turnEnd 都无法落链的回合故障（runtime.lastFault——内核可落链的 error 仍走 turnEnd）；下回合开始清除 */
  lastFault: { turnId?: string; code: string; message: string } | null = null
  /** 模型可见工具面（活引用）：attachRuntimeModel 以此为 toolDefs——attachSubagents 后置 push
   *  对每请求可见（R-DRILL-1：此前生产快照分叉致真模型看不见编排三工具）。
   *  C3（WB-1）：readonly 策略 = 本数组**原位裁剪**写声明工具（setPolicy 时 splice/rebuild——
   *  引用稳定 = 活引用语义不破）；执行注册表恒走 allTools（授权门保留：门拦 + 面藏双层） */
  readonly tools: HostToolDef[] = []
  /** C3：全量工具注册表（执行面——runTurnAndClose 派发 map 数据源；含被面藏的 write 声明工具） */
  private readonly allTools: HostToolDef[] = []
  private modelFn: HostModelFn | null = null
  private readonly waiters = new Map<string, (d: AuthzResponse) => void>()
  private turnSeq = 0
  private currentTurnIdValue = ''
  private readonly deps: SessionHandleDeps
  private subagents: SubagentManager | null = null
  /** T-FV-2：后台 bash 任务面（attachBashTasks 接线——工具入注册表 + 级联 + 孤儿收割） */
  private bashTasks: BashTaskManager | null = null
  private browserTasks: BrowserTasks | null = null
  /** T-MP 快照字段退役（WB-2P 实时跟随——每轮对账 store 渲染文本 vs 链上最后注入，见 prepareTurn） */
  /**
   * 批 C（0.23.0 / S-05）：排队意图的冻结发送选项（turnId → memoryInject）——入队时刻的发送
   * 选项轮到执行时原样消费（执行前设置变更不改写已排队回合）。句柄生命周期内存态：重启后
   * 未闭合引导由恢复层补记 interrupted，不再消费（R-8），故无需持久。
   */
  private readonly queuedIntents = new Map<string, boolean>()
  /** 批 C：FIFO 泵单飞守卫（同一时刻至多一个泵在排空队列——收口回调 / 普通回合收口两处触发不并发） */
  private pumping = false
  /** 句柄已收口（close）：store 已关——泵不得再在已关闭句柄上起跑排队回合 */
  private closed = false
  /**
   * 普通回合链在途（executeTurn 入口 → 收尾）。busy 在收口簿记与泵接续之间的微任务间隙已为 false
   * （收口回调里的新回合据此走普通路径）——落在这个间隙里的停止仍须暂停队列，故单独记一笔。
   */
  private executing = false
  /**
   * 0.24.0（ZS-1）：队列暂停位——**泵的唯一接续闸门**（停止旗标 abort.aborted 只属正在运行的那个回合，
   * 见 pump）。置位：用户停止（abortTurn——回合链在途即置，含收口回调所在的间隙；队列已空时不上屏，
   * 回合沉降时自清）、内核 error 收口且队列非空、回合故障。解除只经显式动作：resumeQueue（【继续队列】/
   * 「入队并继续」）或「停止时队列已空」之后到达的首条新消息；解除前排队回合不自续。
   * 句柄生命周期内存态：重启后未闭合排队由恢复层补记 interrupted 走重发面（R-8 既有语义），无需持久。
   */
  private queuePaused = false
  /**
   * 自动续轮标记（续轮 turnId → 所属 Run / 轮号 / 预约它的源回合）：跟随意图生命周期，不因后续用户消息
   * 清除——人类优先围栏（Q-CR3）据此识别队列里的自动续轮。CR-1 起续轮次数由 Run 预算约束（驱动器纯函数
   * 裁决），不再有「至多 1 段」的宿主侧硬上限。CR-3 收尾轮同样在册；stop = 收尾轮对应的止损裁决
   * （收尾轮让位撤回时据此直接落 stopped——收尾叙事之后必须有终态叙事）。
   */
  private readonly autoContinuations = new Map<string, { reason: ContinuationReason | null; sourceTurnId: string; runId: string; round: number; stop?: StopVerdict }>()
  /**
   * CR-1：退避等待中的重试轮（可续失败白名单内的瞬时故障——到点才入队）。等待期间用户停止 → stopped
   * （user-stopped）；用户新消息入队 → withdrawn（human-first，续轮尚未落链，无需撤回）。
   */
  private pendingRetry: { timer: ReturnType<typeof setTimeout>; verdict: ContinueVerdict } | null = null
  /**
   * CR-5b（K-1 步前检查）：本回合已处理过的用量事实 seq（turnId → seq）——同一条用量只处理一次
   * （修剪后不在同一步生成摘要，等下一步请求的用量报告再定）；回合收口即清。
   */
  private readonly inTurnAttempt = new Map<string, number>()
  /** 本回合已记过的跳过原因（turnId → 上一条原因）：同一原因在回合内只落一条叙事，不逐步刷屏 */
  private readonly inTurnSkipped = new Map<string, string>()

  /** CR-2（设计 §6.10）：在途模型请求的起点（null = 无请求在途）——进度快照的 activity 与「本轮第几步」的数据源 */
  private requestSince: number | null = null
  /** 请求代次（迟到的起止观察不得清掉后一个请求的在途标记） */
  private requestToken = 0
  /** CR-2：回合内的旁路工作（检查点摘要请求）——没有主请求与工具在跑时的当前活动 */
  private sideWork: { label: string; since: number } | null = null
  /** CR-2：同一同步段内的多次进度变更合并成一次推送 */
  private progressPushQueued = false
  /**
   * VB 批 §6.3：验收代次——sendTurn / abortTurn / close / acceptanceRetry / acceptanceOverride 递增，使在途验收失效
   * （沿 requestToken「迟到的观察不得清掉后一个请求的在途标记」同一机制）。verdict 返回时代次不符 = superseded，
   * 留痕但不驱动任何动作。acceptanceSupersede = 最近一次递增的原因（落 supersedeReason）。
   */
  private acceptanceToken = 0
  private acceptanceSupersede: AcceptanceSupersede | null = null
  /** VB 批：在途验收（R8 重入保护探针 acceptanceInFlightToken 的数据源；null = 无） */
  private acceptanceInFlight: AcceptanceInFlight | null = null
  /** VB 批 §4.4：活动边界 hold（每个 Run 同时至多一个；同步去重，不重复落叙事 / 不重复挂 timer） */
  private boundaryHold: BoundaryHoldState | null = null

  private constructor(init: HandleInit, opts: { log?: SessionLog; turnSeq?: number } = {}) {
    this.sessionId = init.sessionId
    this.workspaceId = init.workspaceId
    this.workspaceRoot = init.workspaceRoot
    this.sessionModel = init.configModel
    this.modelError = init.modelError
    this.deps = init.deps
    this.store = new SessionFileStore(init.deps.sessionsDir + '/' + init.sessionId + '.jsonl')
    this.log = opts.log ?? new SessionLog(init.sessionId)
    this.turnSeq = opts.turnSeq ?? 0
    this.policy = init.deps.securitySettings?.().sessionDefaultPolicy ?? 'default'
    this.contextWindow = init.deps.contextWindow ?? null
    this.compactionCfg = init.deps.compactionCfg
    this.allTools.push(
      ...mergeToolSources(
        builtinTools(
          init.workspaceRoot,
          init.deps.fileSecurity,
          init.deps.backup ? { store: init.deps.backup, ctx: { workspaceId: init.workspaceId, sessionId: init.sessionId } } : undefined,
          init.deps.userDataDir,
        ),
        init.deps.extraTools ?? [],
      ),
    )
    // v0.20.0 提问窗口工具（bridge 闭包 this——waiter/推送/收答全在本 handle；子代理面为
    // specDefs 独立装配不经此处——主会话专属交互面，结构性不漏子面）
    this.allTools.push(askUserTool((questions) => this.askUser(questions)))
    this.tools.push(...this.allTools)
    // C3（WB-1）：出生即 readonly（securitySettings 默认值）时面裁剪立即生效
    this.applyToolFaceTrim()
    this.mcpToolUrl = init.deps.mcpToolUrl ?? null
    this.fileSecurity = init.deps.fileSecurity ?? null
    this.commandSecurity = init.deps.commandSecurity ?? null
    this.authz = new AuthzService({ log: this.log, timeoutMs: init.deps.authzTimeoutMs })
    // 序 = 先落盘（fsync，fail-fast 保留）后推送（emit 永不 throw——推送失败不破坏落链）
    this.log.attachSink((line) => {
      this.store.append(line)
      const event = parseEventLine(line)
      this.deps.emitEvent(this.sessionId, event)
      this.onChainEvent(event)
      this.deps.onAppended?.(this.workspaceRoot, this.sessionId, this.store.path, line, event)
    })
  }

  /** 新建（本进程可续写）句柄：session-start 由此单点落链 */
  static createFresh(init: HandleInit): SessionHandle {
    const h = new SessionHandle(init)
    h.log.append('runtime', 'system', 'session', { type: 'session-start', workspaceId: init.workspaceId })
    // T-MP：个性化注入挂 sendTurn（WB-2P 实时跟随——每轮对账，无创建时快照）
    return h
  }

  /**
   * 跨运行续写重建（S3-S4，D-S2-6 退役）：log = 载入面产出的 SessionLog（链已验完整——
   * 调用方 service 断链 fail-visible 前置），store 同路径 O_APPEND 续写零截断。
   * turnSeq 对齐历史链（扫描既有 T<n> 取最大——新 turn 不与历史 turnId 撞号，usage 聚合按
   * turnId 扫描，撞号即串账）；session-start 不补记（链上已有）。
   * S6（D-S6-3 / R-8）：resume 即接入内核恢复层——未闭合 turn（含消费前崩溃的引导排队事件）
   * 补记 turnEnd=interrupted（内核 s56 定性锁定：消息已发未跑）；补记经 sink 落盘 + 推送，
   * 渲染层待执行徽标据此消隐。
   */
  static resume(init: HandleInit, log: SessionLog): SessionHandle {
    let maxTurn = 0
    for (const e of log.events) {
      const m = /^T(\d+)$/.exec(e.turnId)
      if (m) maxTurn = Math.max(maxTurn, Number(m[1]))
    }
    const h = new SessionHandle(init, { log, turnSeq: maxTurn })
    restoreModelParams(h, log.events)
    // T-MP：个性化 resume 不再恢复快照（WB-2P 实时跟随——下一 turn 对账 store 渲染文本
    // vs 链上最后注入，不一致即追加；一致则旧前缀继续生效）
    const report = recoverInterrupted(h.log)
    // T-22：补记报告出面（service 层 open 路径据此落 session/recover 叙事 + 渲染层明示——禁静默补记）
    h.recoveryReport =
      report.turnsClosed > 0 || report.pairedCalls > 0
        ? { turnsClosed: report.turnsClosed, pairedCalls: report.pairedCalls, notExecutedTurns: report.notExecutedTurns }
        : null
    if (report.turnsClosed > 0 || report.pairedCalls > 0) {
      console.error(`[host] resume 恢复层补记：interrupted turn ×${report.turnsClosed}、合成 toolResult ×${report.pairedCalls}`)
    }
    // VB 批 §6.2-4 / §4.4：验收在途时进程退出 → 补 interrupted 挂起交人（不自动重跑验收模型）；链尾未解除的
    // 边界 hold → 同样终止（对齐 R-8：重启后不自动起任何自动动作）
    h.recoverAcceptanceAfterRestart()
    return h
  }

  /** 生产装配（service 调用）：chatStep 模型回调或测试覆盖 */
  attachModelFn(fn: HostModelFn): void {
    // CR-2（设计 §6.10）：请求起止登记——进度快照的在途标记（activity / phase 与「本轮第几步」据此 +1）。
    // 只观察、不改返回的 promise：返回值仍是模型回调自己的 promise（首个请求与发送同拍的宿主时序不变）；
    // 响应侧事件落链时在途标记即清（见 onChainEvent），这里的清除只兜「没有任何响应事件」的失败请求。
    this.modelFn = () => {
      const token = ++this.requestToken
      this.requestSince = Date.now()
      this.requestProgressChange()
      let pending: ReturnType<HostModelFn>
      try {
        pending = fn()
      } catch (err) {
        this.clearRequest(token)
        throw err
      }
      const clear = (): void => this.clearRequest(token)
      pending.then(clear, clear)
      return pending
    }
  }

  private clearRequest(token: number): void {
    if (this.requestToken !== token || this.requestSince === null) return
    this.requestSince = null
    this.requestProgressChange()
  }

  /** CR-2：链事件落链 = 进度变更点（只读投影；推送按微任务合并）。响应侧事件落地 = 这一请求已出结果 */
  private onChainEvent(e: SessionEventDTO): void {
    if (this.requestSince !== null && e.turnId === this.currentTurnIdValue && (e.kind === 'usage' || e.kind === 'thinking' || e.kind === 'assistant' || e.kind === 'toolCall')) {
      this.requestSince = null
    }
    // AT-1（清单 H26）：usage 落链 = 待观测的工具面变更到读数（只读链、写旁车——不落链事件）
    if (e.kind === 'usage') this.settleToolfaceCacheObs(e)
    if (this.busy) this.requestProgressChange()
    // VB 批 §4.4：后台任务退出 / 子代理结算 = 边界 hold 的唤醒源（事件驱动，不轮询）。微任务延后一拍——
    // 让同一同步段里的 C7 引导 flush（onTaskComplete → steer）先落链，重算时现场已含完成事实
    if (this.boundaryHold && e.kind === 'system') {
      const t = payloadOfEvent(e)['type']
      if (t === 'bash/exit' || t === 'subagent/join' || t === 'subagent/kill' || t === 'subagent/exit') {
        queueMicrotask(() => this.reevaluateBoundaryHold())
      }
    }
  }

  private requestProgressChange(): void {
    if (!this.deps.onProgressChange || this.progressPushQueued) return
    this.progressPushQueued = true
    queueMicrotask(() => {
      this.progressPushQueued = false
      if (!this.closed) this.deps.onProgressChange?.()
    })
  }

  /**
   * CR-2：两轮之间的续轮——退避等待中的重试轮，或已落链排队、尚未开跑的自动续段（让位撤回的已不在册）。
   * busy 时恒 null（执行中的回合自己就是当前活动）；null = 没有 Run 在等下一轮。
   */
  private queuedContinuation(): { sourceTurnId: string; upcomingRound: number } | null {
    const pending = this.pendingRetry
    if (pending) return { sourceTurnId: pending.verdict.sourceTurnId, upcomingRound: pending.verdict.round }
    for (const t of this.queuedTurns()) {
      const auto = this.autoContinuations.get(t.turnId)
      if (auto) return { sourceTurnId: auto.sourceTurnId, upcomingRound: auto.round }
    }
    return null
  }

  /** CR-2：Run 进度投影——执行中的回合，或两轮之间已排入 / 退避等待的续轮；其余 = undefined（快照不带 progress） */
  private runProgress(pendingAuthz: number, pendingQuestions: number): RunProgressState | undefined {
    if (!this.busy && this.queuedContinuation() === null && !this.acceptanceInFlight && !this.boundaryHold) return undefined
    return runProgressOf({
      events: this.log.events as unknown as readonly SessionEventDTO[],
      budget: this.continuationSettings().budget,
      now: Date.now(),
      // 验收在途 / hold：以被验收（或等待中）的收口回合为活动回合——步数即该回合的步数
      activeTurnId: this.busy ? this.currentTurnIdValue : this.acceptanceInFlight ? this.acceptanceInFlight.close.turnId : this.boundaryHold ? this.boundaryHold.close.turnId : null,
      requestSince: this.requestSince,
      pendingAuthz,
      pendingQuestions,
      queued: this.busy ? null : this.queuedContinuation(),
      sideWork: this.sideWork,
    })
  }

  /**
   * K2（1.16 子 Agent）：编排管理器接线——三工具入父会话工具注册表（本 turn 起模型可见）。
   * 级联挂点 = abortTurn（杀父 → 全部活跃子链 abort）与 close（收口即级联）。
   */
  attachSubagents(m: SubagentManager): void {
    this.subagents = m
    this.attachTools(m.tools())
    m.reapOrphans() // F-P6：接线即孤儿收割（bash attachBashTasks 同口径——存量僵尸行重启自愈）
  }

  /**
   * T-FV-2：后台 bash 任务面接线——bash_run 工具入父会话工具注册表（本 turn 起模型可见），
   * 接线即孤儿收割（重启后链上无收口的 bash/start 补 stopped——K2 补记先例）。
   * 级联挂点 = abortTurn（杀父 → 全部运行中任务树杀）与 close（收口即级联）。
   */
  attachBashTasks(m: BashTaskManager): void {
    this.bashTasks = m
    this.attachTools(m.tools())
    m.reapOrphans()
  }

  /**
   * C3-B1/B-2：受控浏览器工具面接线——browser_open/browser_read/browser_act 入会话工具注册表
   * （本 turn 起模型可见；提案 §4.2 前台原子工具）。网络轴判定在 authorize ⓪″（browser_open
   * 目标 url 过 decideNetwork——Q-B3 readonly+网络轴与远程 MCP 同口径）+ act 运行面 pre/post
   * 双检（browserNetGate 注入）；高危确认门 ⓪‴；HITL 接管协议（emitHitl + isAborted）；
   * 窗口重建钩子（ensureWindow → push:browser-need-window 中继）；落链叙事 browser/* 由 manager 承载。
   */
  attachBrowserTasks(m: BrowserTasks): void {
    this.browserTasks = m
    this.attachTools(m.tools())
    // B-2：会话级钩子晚绑定（deps 由 service 注入——缺省形态测试零推送零重建）
    m.hooks({
      browserNetGate: (callId, url, phase) => this.browserNetGate(callId, url, phase),
      isAborted: () => this.abort.aborted,
      emitHitl: (p) => this.deps.emitBrowserHitl?.(p),
      ensureWindow: () => this.deps.emitBrowserNeedWindow?.(),
    })
  }

  /**
   * B-2（D-B2-3）：browser_act 导航网络轴（pre/post 双相——decideNetwork 规则面 + policy 语义
   * 与 authorize 编排同源；审计落 authz 链 kind='turnEnd' turnId='authz:*' 同款）。
   * pre 相（锚点 href 预检）：规则命中即判；未命中 = 拒（跨域导航请 browser_open 重走网络轴——防绕过）；
   * 只读策略白名单外恒拒。post 相（act 已引发导航）：规则命中即判；未命中 = 只读拒（导航已发生
   * 不可撤销——审计留痕 + 工具报错）、非只读 APPROVED 留痕 + note 标注（结果 crossNav）。
   */
  private browserNetGate(callId: string, url: string, phase: 'pre' | 'post'): BrowserNetGateResult {
    if (!this.fileSecurity) return { tier: 'allow' } // 无规则引擎（测试形态）→ 不拦（登记）
    const nd = this.fileSecurity.decideNetwork(url)
    if (nd) {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:net-rule:browser-act-${phase}:${callId}`, actor: 'user', capability: 'mcp', resource: url },
        { decision: nd.tier === 'allow' ? 'APPROVED' : 'DENIED', reason: `net-rule:${nd.rule.id} ${nd.tier} browser_act ${phase}` },
      )
      return { tier: nd.tier === 'allow' ? 'allow' : 'deny' }
    }
    if (this.policy === 'readonly') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:net-policy-ro:browser-act-${phase}:${callId}`, actor: 'user', capability: 'mcp', resource: url },
        { decision: 'DENIED', reason: `session-policy:readonly deny browser_act ${phase} 导航（网络轴未命中白名单——提案 §4.3 只读硬拒）` },
      )
      return { tier: 'deny' }
    }
    if (phase === 'pre') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:net-pre:browser-act:${callId}`, actor: 'user', capability: 'mcp', resource: url },
        { decision: 'DENIED', reason: 'browser-act:pre-nav 未命中网络白名单——跨域导航请 browser_open 重走网络轴（防绕过）' },
      )
      return { tier: 'deny' }
    }
    this.authz.decideByRule(
      { authorizationId: `${this.sessionId}:net-post:browser-act:${callId}`, actor: 'user', capability: 'mcp', resource: url },
      { decision: 'APPROVED', reason: 'browser-act:post-nav 已发生导航审计留痕（未命中白名单——不可撤销性登记）' },
    )
    return { tier: 'allow', note: 'post-nav-unadjudicated' }
  }

  /** T-FV-2：用户/渲染层任务控制面（宿主动作不过授权门——与 turn:abort 同口径；manager 落链） */
  bashRun(command: string, cwd?: string): { ok: true; taskId: string; state: 'running'; note: string } {
    if (!this.bashTasks) throw new Error('CAR-E-DESKTOP: 后台任务面未挂载（会话未打开或无运行时）')
    return this.bashTasks.run(command, cwd)
  }

  bashOutput(taskId: string): BashOutputResult {
    if (!this.bashTasks) throw new Error('CAR-E-DESKTOP: 后台任务面未挂载（会话未打开或无运行时）')
    return this.bashTasks.output(taskId)
  }

  bashKill(taskId: string): { ok: true; taskId: string; note: string } {
    if (!this.bashTasks) throw new Error('CAR-E-DESKTOP: 后台任务面未挂载（会话未打开或无运行时）')
    return this.bashTasks.kill(taskId, 'user')
  }

  /** T-FV-2：用户主动停子代理（subagent:kill IPC——manager.kill 自落 subagent/kill 链，渲染叙事行/行态现成消费者） */
  killSubagent(subagentId: string): { ok: true; subagentId: string; note: string } {
    if (!this.subagents) throw new Error('CAR-E-DESKTOP: 子 Agent 编排未挂载（会话未打开或无运行时）')
    return this.subagents.kill(subagentId)
  }

  /** 0.32.0 翻案⑧：活子链事件只读出口（无子代理面 / 非本会话子链 = null）——供 session:open 避开「打开即恢复」 */
  liveChildEvents(subagentId: string): readonly SessionEventDTO[] | null {
    return this.subagents?.liveChildEvents(subagentId) ?? null
  }

  currentTurnId(): string {
    return this.currentTurnIdValue
  }

  /** 链上留痕（model/set、session/rename、session/delete——resumable 才可落；索引面为标题/删除态权威）。返回落链 seq */
  appendNarrative(type: string, extra: Record<string, unknown> = {}): number {
    return this.log.append('runtime', 'system', 'session', { type, ...extra }).seq
  }

  /**
   * 1.27.4 / 0.23.0（S-10）：重发为新回合——`turn/retry` 叙事（model_visible=0，事件归属新回合）
   * 锚定来源（retryOfTurnId/retryOfSeq）；旧 interrupted 链不改写（append-only）；不自动重跑
   * （仅显式 IPC 触发）。目标校验 fail-visible：来源 user 事件必须在链，且其收口（若有）为
   * interrupted（恢复报告重发面）。
   * 0.24.0（ZS-3）：校验扩展——error（含 max-steps）/ max-tokens 收口的回合同样可重发为新回合
   * （失败块【重发为新回合】：同一条输入重来，原失败收口不改写）；completed / aborted / blocked 仍拒
   * （成功回合无重发语义；用户主动停止 = 直接续聊或走恢复重发面，不冒充失败）。
   */
  private appendRetryNarrative(newTurnId: string, retryOf: { turnId: string; seq: number }): void {
    const src = this.log.events.find((e) => e.kind === 'user' && e.turnId === retryOf.turnId)
    if (!src) throw new Error(`CAR-E-DESKTOP: 重发目标回合不存在（${retryOf.turnId}）——仅恢复报告列出的未执行输入可重发`)
    const end = this.log.events.find((e) => e.kind === 'turnEnd' && e.turnId === retryOf.turnId)
    const reason = end ? (end.meta as Record<string, unknown> | null)?.['reason'] : undefined
    // 未收口（恢复前的旧链形态 / 从未派发）维持可重发；收口态白名单见上
    if (end && !RETRYABLE_CLOSE_REASONS.includes(String(reason))) {
      throw new Error(
        `CAR-E-DESKTOP: 重发目标回合不可重发（${retryOf.turnId} reason=${String(reason)}）——仅 interrupted / error / max-tokens 收口的回合可重发`,
      )
    }
    this.log.append('runtime', 'system', newTurnId, { type: 'turn/retry', retryOfTurnId: retryOf.turnId, retryOfSeq: retryOf.seq })
  }

  /**
   * 会话策略切换（S3-S3）：default（默认安全）/ session（会话内放行）/ readonly（只读）。
   * 落链口径 = D-S2-3（既有 system kind + payload.type：`session/policy`）——EventKind 冻结面零新增；
   * 策略即时生效于后续 authorize 判定（在途 turn 收口后可见）。
   */
  setPolicy(policy: SessionPolicy): SessionPolicy {
    if (this.policy !== policy) {
      this.policy = policy
      this.applyToolFaceTrim()
      // 0.37.0（清单 F7）：裁了哪些落链——hidden = 注册表里不在模型可见面上的工具名（非只读策略 = 空数组）；
      // 先裁剪后落链，hidden 与落链时刻的实际面一致
      this.appendNarrative('session/policy', { policy, hidden: this.toolFaceFact().hidden })
    }
    return this.policy
  }

  /** C3（WB-1 · D-V171-1）：工具接线单点——allTools 恒收全量；readonly 面藏（恢复时自 allTools 重建） */
  private attachTools(defs: readonly HostToolDef[]): void {
    this.allTools.push(...defs)
    if (this.policy !== 'readonly') this.tools.push(...defs)
  }

  /**
   * 0.37.0（清单 F7）：工具面留痕的落链纪律——**装配期静默，运行期留痕**。
   * 建会话 / 打开时的工具面装配（子代理 / bash / 浏览器 / 知识工具 / 插件 MCP）不落叙事：既有契约
   * 「空会话链长恒 1（session-start 独占，列表派生据此判无可读内容）」「干净打开零追加（T22-5）」
   * 「首轮前无可压缩区间（k5-1）」都要求 session-start 与首个回合之间不多事件。初始面改记在**本句柄
   * 首次派发回合的 turn/dispatch 载荷**（face / hidden / unsignedPlugins——建会话与每次打开各一次，
   * 不多出事件）；此后的实际变更才落 `toolface/change`（运行时摘挂）与 `session/policy`（策略裁剪）。
   * faceTraceArmed 由 service 在五件套装完后置位——装配期经 syncKnowledgeTool 挂上的知识工具同样静默。
   */
  private faceTraceArmed = false
  private faceSnapshotDue = true
  private unsignedPlugins: UnsignedPluginNote[] = []

  /** 装配收尾（service 调用——建会话 / 打开两条建句柄路径，五件套装完后）：此后工具面的实际变更才落链 */
  armFaceTrace(): void {
    this.faceTraceArmed = true
  }

  /** C14①（0.36.1）：未签名 warn 放行的插件登记（内核签名门契约「告警放行并留痕」）——随本句柄首次派发
   * 的 turn/dispatch 载荷落链；装配期不另落叙事（同上纪律）。无未签名装载 = 不登记，缺席即事实 */
  noteUnsignedPlugins(states: readonly PluginState[]): void {
    this.unsignedPlugins = states
      .filter((s) => s.status === 'loaded' && !!s.warning)
      .map((s) => ({ id: s.id, name: s.name ?? s.id }))
  }

  /** 模型可见面与被藏工具名（allTools 恒全量；tools = 面上可见——引用稳定，只读名称） */
  private toolFaceFact(): { face: string[]; hidden: string[] } {
    const visible = new Set(this.tools.map((t) => t.name))
    return { face: [...visible], hidden: this.allTools.filter((t) => !visible.has(t.name)).map((t) => t.name) }
  }

  /**
   * 0.37.0（清单 F7）：工具面留痕——运行时摘挂落一条**对象形态** system 叙事 `toolface/change`（不进模型
   * 上下文、不上屏——只落链）。face = 变更后模型可见的工具名；hidden = 注册表里被藏的工具名（只读策略
   * 裁掉的）。无实际增删不落（知识工具开关关且面上本无该工具 = 零变化）；只读策略下挂载的工具进注册表
   * 但不进面——added 照记，hidden 里可见。装配期（armFaceTrace 之前）不落——初始面由首次派发承载。
   */
  private traceToolFaceChange(source: ToolFaceSource, added: readonly string[], removed: readonly string[]): void {
    if (!this.faceTraceArmed) return
    if (!added.length && !removed.length) return
    const fact = this.toolFaceFact()
    const changeSeq = this.appendNarrative('toolface/change', { source, added: [...added], removed: [...removed], face: fact.face, hidden: fact.hidden })
    this.armToolfaceCacheObs({ changeSeq, source, added: added.length, removed: removed.length, face: fact.face.length, hidden: fact.hidden.length })
  }

  /**
   * AT-1（清单 H26）：工具面变更 = 缓存前缀失效事件——登记待观测（见 toolfaceCacheObs.ts 头注）。基线 = 变更落链前
   * 最近一次 usage；请求代次锚定变更时刻（其后发起的首个请求的 usage 落链时出行，见 settleToolfaceCacheObs）。
   * 连坐 CAR_LLM_PROMPT_CACHE=off（内核 promptCacheOff 同一 env 源）：不登记。无落点（最小测试形态）= 不登记。
   */
  private toolfaceCachePending: ToolfaceCachePending[] = []
  private armToolfaceCacheObs(change: Omit<ToolfaceCachePending, 'ts' | 'baseline' | 'requestToken'>): void {
    if (!this.deps.toolfaceCacheObs || promptCacheObservationOff()) return
    const events = this.log.events as unknown as readonly SessionEventDTO[]
    let baseline: ToolfaceCachePending['baseline'] = null
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!
      if (e.kind === 'usage') {
        baseline = usageBaselineRef(e)
        break
      }
    }
    this.toolfaceCachePending.push({ ...change, ts: Date.now(), baseline, requestToken: this.requestToken })
  }

  /**
   * AT-1：usage 落链结算——代次未变 = 该 usage 属于变更前已在途的请求（按旧工具面出站，不归因，只更新基线）；
   * 代次已变 = 其后发起的首个请求到读数 → 每条待观测出一行、清空。（连坐开关在登记时判——env 进程内静态，无中途翻转面）
   */
  private settleToolfaceCacheObs(usage: SessionEventDTO): void {
    if (this.toolfaceCachePending.length === 0) return
    const ref = usageCacheRef(usage)
    const remain: ToolfaceCachePending[] = []
    for (const p of this.toolfaceCachePending) {
      if (this.requestToken === p.requestToken) {
        p.baseline = usageBaselineRef(usage)
        remain.push(p)
      } else {
        this.deps.toolfaceCacheObs?.append(deriveToolfaceCacheObsRow(this.sessionId, p, ref))
      }
    }
    this.toolfaceCachePending = remain
  }

  /**
   * C3（WB-1 · D-V171-1/D-V171-2）声明面裁剪：readonly 策略 = 模型可见面**原位**移除
   * `declaredSideEffect !== 'readonly'` 工具（未知类按最高约束——声明缺失视为 write）；
   * 引用稳定（splice/rebuild 不换数组对象——attach 时捕获的活引用语义保持，R-DRILL-1 纪律）；
   * 执行注册表（runTurnAndClose）恒走 allTools——授权门保留（纵深双层：门拦 + 面藏，BT-3 判据不动）。
   */
  private applyToolFaceTrim(): void {
    if (this.policy === 'readonly') {
      for (let i = this.tools.length - 1; i >= 0; i--) {
        if (this.tools[i]!.declaredSideEffect !== 'readonly') this.tools.splice(i, 1)
      }
      return
    }
    // 非 readonly：自全量注册表重建（保序——attach 顺序即 allTools 序）
    if (this.tools.length !== this.allTools.length) {
      this.tools.length = 0
      this.tools.push(...this.allTools)
    }
  }

  /**
   * LX-5（随批 B）：knowledge_read 工具面热同步（开关开 = 挂 def；关 = 摘除）。
   * 不走 private attachTools（readonly 策略下 attachTools 会跳过声明面）——原位改 allTools（先删旧项再追加末尾）
   * 后原位重建 this.tools（数组引用稳定；readonly 策略只保留 readonly 声明工具——knowledge_read 本来就是 readonly）。
   * 0.37.0（清单 F7）：挂 / 摘落 `toolface/change` 叙事（source = knowledge-tool；关且面上本无 = 零变化
   * 不落；装配期不落——见 faceTraceArmed）。
   */
  syncKnowledgeTool(def: HostToolDef | null): void {
    let removed = false
    for (let i = this.allTools.length - 1; i >= 0; i--) {
      if (this.allTools[i]!.name === 'knowledge_read') {
        this.allTools.splice(i, 1)
        removed = true
      }
    }
    if (def) this.allTools.push(def)
    this.tools.length = 0
    for (const t of this.allTools) {
      if (this.policy === 'readonly' && t.declaredSideEffect !== 'readonly') continue
      this.tools.push(t)
    }
    this.traceToolFaceChange('knowledge-tool', def ? [def.name] : [], removed ? ['knowledge_read'] : [])
  }

  /**
   * C7（AD-2 · D-V171-5）：后台完成引导 append（不起 run——与 sendTurn busy 分流同形态：
   * user 事件 `T<n>` 落链 → pendingSteerTurns FIFO 在下一 turn 收口后经 pump 消费，消费时经
   * prepareTurn 统一装配——批 C）。空闲期 append = 留待下次 sendTurn 触发消费（等待语义闭合，
   * 不即时烧 token）；0.24.0（ZS-1）起该引导即队列头——下次 sendTurn 的新消息排其后（FIFO，
   * 不再「新回合先跑、其请求里却夹着这条未答引导」），入队即起泵逐条消费。收口回调里 append 的
   * 引导在同一次收口被消费；但被用户停止的回合除外——停止即暂停队列，该引导留链待【继续队列】。
   */
  steer(text: string): { turnId: string } {
    const steerId = 'T' + String(++this.turnSeq)
    this.log.append('user', 'user', steerId, text)
    return { turnId: steerId }
  }

  /**
   * 会话级思考档位（S5 / D-S5-3）：off/low/medium/high——落链口径 = model/set payload 加法
   * （reasoning 键，EventKind 零新增）；off/缺席 = chatStep 不下发该字段（字节面零痕迹）。
   */
  setReasoning(effort: 'off' | 'low' | 'medium' | 'high'): void {
    if (this.sessionReasoning !== effort) {
      this.sessionReasoning = effort
      // model/set 复用（会话级参数同一链面）：payload.reasoning 随链
      this.appendNarrative('model/set', {
        model: this.sessionModel ?? '',
        reasoning: effort,
        ...(this.sessionWindow ? { contextWindow: this.sessionWindow } : {}),
      })
    }
  }

  /**
   * 请求级思考档（2026-12-20 长任务实战缺口六——旁路请求关思考）：收尾轮（CR-3，只交代不续跑）不带档位——
   * 与「关」同一字节面（不下发 reasoning、max_tokens 不随档）。摘要 / 进化 / wiki 等旁路请求本就不经此面
   * （service 里它们的 createChatModelFn 调用点不传 currentReasoning）。其余回合 = 会话档位。
   */
  requestReasoning(): 'off' | 'low' | 'medium' | 'high' | null {
    return this.autoContinuations.get(this.currentTurnId())?.stop ? null : this.sessionReasoning
  }

  /** 立即压缩（S5 / D-S5-2 IPC session:compact）：fail-visible（CAR-E-COMPACT-* 向渲染层传播）；保护段 N 来自配置 */
  compactNow(): { seq: number; compactedUpTo: number; compactedEvents: number } {
    const ev = applyRegularCompaction(this.log, { turnId: 'compaction', protectLastTurns: this.compactionCfg?.protectLastTurns ?? 4 })
    const p = ev.payload as { compactedUpTo: number; compactedEvents: number }
    return { seq: ev.seq, compactedUpTo: p.compactedUpTo, compactedEvents: p.compactedEvents }
  }

  /**
   * K5-C（V4）：token 维度阈值缺省装配（内核 1.18.0 D-51 消费面）。
   * enabled 仍由 car.config llm.compaction 显式开启（内核 1.13 兼容线——桌面不改缺省开关）；
   * 开启且用户未显式给 thresholdTokens 时，缺省 = 窗口 × 80%（2026-12-19 用户裁决「上下文超过 80%」
   * 触发；比例与算式在 shared/compaction-policy 单一事实源。ctx-pop 黄线仍是 >78% warn / >92% danger
   * ——黄线先于压缩线亮起）。窗口真值 = model/set 会话窗口 ?? 端点声明窗口
   * （service 同口径）；两者皆无 = 不装 token 维度（禁估算，modelMeta 缺口面同 D-C5）。
   * 用户显式 thresholdTokens 压过缺省（car.config 单一事实源）。
   */
  private armedCompactionCfg(): CompactionConfig | undefined {
    const cfg = this.compactionCfg
    if (!cfg || cfg.enabled !== true) return undefined
    if (cfg.thresholdTokens !== undefined) return cfg
    // 比例线 = 窗口 × 生效比例（缺省 80%；car.config llm.compaction.thresholdRatio 压过缺省——内核 1.29 登记该键，
    // 旧内核的 strict schema 会拒绝配置里出现它）。类型面经 unknown 读取：钉旧内核的类型声明里没有这个键。
    const ratio = (cfg as { thresholdRatio?: unknown }).thresholdRatio
    const thresholdTokens = defaultCompactionThreshold(this.sessionWindow ?? this.contextWindow, ratio)
    return thresholdTokens === null ? cfg : { ...cfg, thresholdTokens }
  }

  /** 已知事件全集（本会话生于本进程，内存即全量；usage/回放共用） */
  knownEvents(): readonly SessionEventDTO[] {
    return this.log.events as unknown as readonly SessionEventDTO[]
  }

  /**
   * 发送消息开 turn；S6（D-S6-3）busy 分流 = **引导发出**：执行中输入框保持可用——消息
   * 以新 turnId 落链排队（发出时刻 append user 事件——内核 SessionLog.append 本就可调），
   * 当前 turn 收口后 FIFO 续跑（pump）。**引导 ≠ 注入当前 turn 上下文**——内核投影隔离
   * （deriveMessages activeTurnId 口径）保证当前 turn 各步请求体零污染。
   *
   * 批 C（0.23.0 / S-05）：三段式——入队（enqueueIntent：只落 user + 冻结发送选项）→ 装配
   * （prepareTurn：**普通回合与排队回合共用同一函数**）→ 执行（executeTurn）。普通回合在
   * user 落链之前装配；排队回合轮到执行时经内核 runTurn.prepare 钩子装配（见 pump）。
   *
   * 0.24.0（ZS-1 / 批 A）：分流条件 = 忙 **或有未闭合排队回合**——新消息一律入队尾，不越过未闭合的
   * 排队回合直接开跑。起因（《ZCode会话交互借鉴…方案》§2.1 内核纯投影复现）：停止后留链的排队
   * 消息 T2 早于其后新回合 T3 的起点，D-47 隔离失效——T2 的文本进入 T3 请求（泄漏）、T3 抢先执行
   * （插队）、T2 随后被泵消费时其后紧跟的是 T3 的回答（问答错位）。收口后：任何回合执行时，它之前
   * 的排队回合要么已闭合、要么已撤回——三种错位在结构上消失。空闲期后台引导（C7 唤醒 steer）同口径。
   * resumeQueue（「入队并继续」）= 入队后解除暂停并续跑；缺省 = 入队后保持暂停（渲染层先确认）。
   * 例外：「停止后、当前回合收口前」且停止时队列已空——暂停横幅不显示、确认条无从弹出，此窗口的
   * 首条新消息 = 续聊意图，入队即解除暂停位（见下）。
   */
  sendTurn(
    text: string,
    opts: { memoryInject?: boolean; retryOf?: { turnId: string; seq: number }; resumeQueue?: boolean } = {},
  ): { turnId: string; steer?: boolean } {
    this.withdrawPendingRetry() // CR-1：退避等待中的重试轮给用户新消息让位（尚未落链，无需撤回）
    this.bumpAcceptance('human-first') // VB §6.3：人类新消息 = 在途验收失效（verdict 迟到时标 superseded，不驱动动作）
    const queuedBefore = this.queuedTurns().length // 不含正在运行的回合（其 user 事件同样未闭合）
    if (this.busy || queuedBefore > 0) {
      const steerId = this.enqueueIntent(text, opts.memoryInject === true, opts.retryOf)
      this.yieldQueuedContinuations(steerId) // 人类优先（Q-CR3）：排在它前面、尚未开跑的自动续段让位
      if (opts.resumeQueue === true) {
        this.resumeQueue() // 「入队并继续」：解除暂停；空闲 = 起泵，执行中 = 收口后由泵接续
      } else if (queuedBefore === 0 && this.queuePaused) {
        // 走得到这里 = 执行中且暂停位置位 = 「停止后、当前回合收口前」的窗口，且停止时队列已空——
        // 暂停横幅只在有排队回合时显示，用户没见过它，也就没有确认条可点：这条新消息 = 续聊意图，
        // 解除暂停位（否则它会停在一条用户从未确认过的暂停队列里）
        this.queuePaused = false
      } else if (!this.busy && !this.queuePaused) {
        // 空闲且未暂停：队列本就续跑（如队列头是空闲期后台引导 C7）——入队即起泵，不悬挂
        void this.pump()
      }
      return { turnId: steerId, steer: true }
    }
    if (!this.modelFn) {
      throw new Error(
        'CAR-E-LLM-CONFIG: 模型回调未装配——需要 car.config llm（baseUrl+model）与凭据' +
          '（OPENAI_API_KEY / ANTHROPIC_API_KEY；env 兜底需 CAR_ALLOW_ENV_CREDENTIALS=1——' +
          '内核适配器 resolve 未透传 llm.allowEnvFallback，接线缺口已登记）',
      )
    }
    const turnId = 'T' + String(++this.turnSeq)
    if (opts.retryOf) this.appendRetryNarrative(turnId, opts.retryOf)
    this.prepareTurn(text, opts.memoryInject === true)
    this.log.append('user', 'user', turnId, text)
    this.currentTurnIdValue = turnId
    this.busy = true
    this.abort.aborted = false
    this.queuePaused = false // 无未闭合排队回合才走得到这里——暂停位随新回合清零
    this.beginActiveTurn()
    void this.executeTurn(turnId)
    return { turnId }
  }

  /**
   * 批 C（S-05）：意图入队——只落 user 事件、分配 turnId、冻结本次发送选项。装配**不在此处**：
   * 注入行是 kind='system'，现在写会进当前回合后续请求（内核投影隔离只滤他回合 user 事件，
   * D-47 排队隔离红线）；轮到执行时才经 prepareTurn 统一装配。
   */
  private enqueueIntent(text: string, memoryInject: boolean, retryOf?: { turnId: string; seq: number }): string {
    const steerId = 'T' + String(++this.turnSeq)
    if (retryOf) this.appendRetryNarrative(steerId, retryOf)
    this.log.append('user', 'user', steerId, text)
    this.queuedIntents.set(steerId, memoryInject)
    this.deps.onRuntimeChange?.() // 批 B（S-03）：引导入队 = 队列变更点
    return steerId
  }

  /**
   * 批 C（0.23.0 / S-05 / 2026-12-04 交互复核）：回合上下文装配单点——**普通回合与排队回合
   * 共用**（注入逐项等价：能力引用 → wiki 页面引用 → 附件全文 → 记忆索引/召回 → 自动压缩 →
   * persona / user-profile / repo-wiki 常驻指令对账）。
   *  - 普通回合：sendTurn 在 user 事件落链之前调用——抛错 = 回合不开、user 未落链、busy 未置
   *    （S6M-4 死锁形态防线不动；整段装配先于 busy=true，任一步抛错都不留忙态）；
   *  - 排队回合：user 事件已在链上，轮到执行时经内核 runTurn.prepare 钩子调用（首个请求快照
   *    之前）——抛错由内核收口为 turnEnd error + stage:'prepare'，桌面不私补 turnEnd。
   * 纯链扫描 + 同步落链，不读 busy / 当前回合态（两条路径同一函数同一序）。
   *
   * LX-0（0.34.1 · LXD-1~LXD-5）：七个注入面的判重统一为「**存活才走原判据**」——判活真值 = 内核投影
   * （liveSystemTextSet：deriveMessages() 的字符串 system 集合，见 knowledgeInjectionLiveness.ts）。
   * 「链上注入过」≠「模型此刻看得见」：常规压缩把保护段之前的字符串 system 行全部折叠出视野，内核
   * 缺省摘要器又不收 system 行（内容不进摘要）——旧判重只问链历史，压缩后七面集体静默消失且永不回补。
   * 现规则：某面**最近一条**注入行的正文仍在存活集合 → 走该面原判据（一字不改——未压缩链逐字节零
   * 漂移）；不在（从未注入 / 已被常规或回合内压缩折叠）→ 重注当前最新文本（预算与 fail-visible 照旧）。
   * 折叠是前缀式的，同面更早的行不可能比最近一条活得更久——只看最近一条即充分。
   * live 在入口算一次；当轮自动压缩实际发生时重算一次并重跑记忆预算面前段（见 compactedHere）。
   */
  private prepareTurn(text: string, memoryInject: boolean): void {
    let live = liveSystemTextSet(this.log)
    // 记忆预算面前段（既有次序与合并预算扣减口径不变）：base = 本回合前一次装配已落的同面字符数——
    // 那些行在链尾，不会被紧随其后的常规压缩折叠；当轮自动压缩后重跑时可见注入总量 = base + 本次重注。
    const front = this.injectBudgetedFront(live, { capability: 0, wiki: 0, attachment: 0 }, memoryInject)
    // 每 turn 召回（D-Z5-3）：tags ∪ keywords ≥2 字符确定性子串匹配（内核 1.25——禁 LLM 禁估算）。
    // 召回零命中 = 零注入零落链（缺席无需取证）；预算 fail-visible 同步抛出（渲染层红条——禁静默截断）。
    if (memoryInject && this.deps.memoryStore) {
      const pool = (this.deps.memoryBudgetChars ?? 8000) - front.capability - front.wiki - front.attachment
      const rec = recallMemories(this.deps.memoryStore, text, { budgetChars: pool })
      if (rec.count > 0) {
        this.log.append('user', 'system', 'system', rec.rendered, {
          injection: 'memory-recall',
          hits: rec.hits,
          count: rec.count,
          chars: rec.totalChars,
        })
      }
    }
    // S5（D-S5-2）：自动压缩挂载点：先压缩后进回合（保护段 = 首个 system + 最近 N turn，
    // 内核 planCompaction 语义；N 来自配置；shouldCompact 缺省关 = 1.13 行为零变化）。
    // 批 C：排队回合的 user 事件先于压缩落链——它是最近出现的 turn，落在保护段内不被折叠。
    // 自动触发 = best-effort：shouldCompact 命中但保护段覆盖全部 turn（无可折叠区间）时
    // 跳过本回合压缩——非降级面（用户显式 session:compact 仍 fail-visible 传播 NORANGE）。
    const armed = this.armedCompactionCfg()
    let compactedHere = false
    if (armed && shouldCompact(this.log, armed)) {
      try {
        applyRegularCompaction(this.log, { turnId: 'compaction', protectLastTurns: armed.protectLastTurns ?? 4 })
        compactedHere = true
      } catch (err) {
        console.error('[host] 自动压缩跳过（无可折叠区间）：', err instanceof Error ? err.message : err)
      }
    }
    if (compactedHere) {
      // LX-0 约束 5：入口判活时仍存活、刚被本次压缩折叠的前段注入面（典型 = 上一轮注入、位于保护段
      // 之前的记忆索引 / 能力引用 / @页 / 附件）——用重算的存活集合再跑一次同一判据，只补折叠掉的那几项。
      // 本回合前段刚落的行在链尾（seq >= compactedUpTo）必存活——重跑对其是空操作；召回行不重跑
      // （每轮确定性推送，重跑 = 重复落链）。compactedHere === false 时本段不执行，事件序列与原码一致。
      live = liveSystemTextSet(this.log)
      this.injectBudgetedFront(live, front, memoryInject)
    }
    // T-MP → WB-2P：个性化注入（**实时跟随**语义，用户裁决 2026-11-22）——每轮对账：当前设置
    // 渲染文本 ≠ 链上存活的那份注入文本 → 追加新注入（落链）；无存活注入（首轮 / 压缩折叠后）亦注入。
    // 快照语义退役——改设置后已开会话下一 turn 即生效，resume 同样跟随最新设置。
    // 置于压缩块之后（压缩重注/设置变更注入事件都落在压缩边界之后不被折叠）；不受 memoryInject
    // 门控——persona/长期记忆是常驻指令面不是记忆预算面。
    const ps = this.deps.personalization?.() ?? { toneStyle: 'default', customPrompt: '', addressName: '', personaText: '' }
    const personaText = buildPersonaText(ps)
    if (personaText && this.chainNeedsConstantInjection('persona', personaText, live)) {
      this.log.append('user', 'system', 'system', personaText, {
        injection: 'persona',
        toneStyle: ps.toneStyle,
        chars: personaText.length,
      })
    }
    const up = this.deps.userProfile?.() ?? { enabled: false, entries: [] }
    const upText = buildUserProfileText(up)
    if (upText && this.chainNeedsConstantInjection('user-profile', upText, live)) {
      this.log.append('user', 'system', 'system', upText, {
        injection: 'user-profile',
        count: up.entries.length,
        chars: upText.length,
      })
    }
    // RW-2（v0.19 C1）：RepoWiki 知识回流总览注入（**固定摘要**形态——D-46 修订版红线：显式开关
    // 缺省关 + 固定注入 + 落链，非召回式）。置于 persona 同位（压缩块之后、记忆预算门外——常驻
    // 面语义）；三判据实时跟随（开关开 = 首轮/压缩折叠后/页文本变 → 注入；关 = 零新增行——旧行
    // append-only 留痕，压缩折叠后自然出上下文）；sha256 provenance 落 meta（LF-1 回执自含同族）。
    const rw = this.deps.repoWikiBackflow?.() ?? null
    if (rw && rw.text && this.chainNeedsConstantInjection('repo-wiki', rw.text, live)) {
      this.log.append('user', 'system', 'system', rw.text, {
        injection: 'repo-wiki',
        wsId: rw.wsId,
        pageId: rw.pageId,
        pageSha256: rw.pageSha256,
        chars: rw.bytes,
        truncated: rw.truncated,
        // LX-4（随批 B）：链上 meta 同步扩充（审计可回答「当时模型拿到的是哪个基线、有无滞后、是否已核验」——
        // meta 不进模型消息；模型只看到文本头，二者同源）
        ...(rw.trust ? { trustTier: trustTierOf(rw.trust) } : {}),
        ...(rw.trust?.baselineGitHead ? { baselineGitHead: rw.trust.baselineGitHead } : {}),
        ...(rw.trust && rw.trust.stalePageCount != null ? { stalePageCount: rw.trust.stalePageCount } : {}),
      })
    }
  }

  /**
   * 记忆预算面前段（prepareTurn 入口一次；当轮自动压缩后带 base 重跑一次）：能力引用 → wiki 页面引用
   * → 附件全文 → 记忆索引。合并预算口径（C-5）不变：各面按剩余额度装载、超限 fail-visible 禁静默截断。
   * LX-0：各面判重 = injectCapabilityRefs / injectWikiPageRefs / injectAttachments / memoryIndexAlive——
   * 统一「最近一条注入行存活才走原判据」。返回本段可见注入字符数（base + 本次落链）。
   */
  private injectBudgetedFront(
    live: ReadonlySet<string>,
    base: { capability: number; wiki: number; attachment: number },
    memoryInject: boolean,
  ): { capability: number; wiki: number; attachment: number } {
    const budget = this.deps.memoryBudgetChars ?? 8000
    const capabilityChars = base.capability + this.injectCapabilityRefs(live)
    const wikiChars = base.wiki + this.injectWikiPageRefs(budget - capabilityChars, live)
    const attachmentChars = base.attachment + this.injectAttachments(budget - capabilityChars - wikiChars, live)
    // S6（D-S6-2）→ 0.12.0（D-V12-7，内核 1.25 召回层消费）：首轮索引常驻（Z-5）——从未注入、或最近一条
    // 已被压缩折叠才注入**当前最新**索引；存活时不重注（非压缩期改记忆条目不触发重注）。
    if (memoryInject && this.deps.memoryStore && !this.memoryIndexAlive(live)) {
      const idx = buildMemoryIndex(this.deps.memoryStore, { budgetChars: budget - capabilityChars - wikiChars - attachmentChars })
      if (idx.count > 0) {
        this.log.append('user', 'system', 'system', idx.rendered, {
          injection: 'memory-index',
          count: idx.count,
          chars: idx.totalChars,
          ...(idx.driftRepaired ? { driftRepaired: idx.driftRepaired } : {}),
        })
      }
    }
    return { capability: capabilityChars, wiki: wikiChars, attachment: attachmentChars }
  }

  /** 批 B（S-03）：活动回合起点登记 + 快照推送（普通回合与引导消费共用——禁两处漂移）；上回合故障在此清除 */
  private beginActiveTurn(): void {
    this.activeSince = Date.now()
    this.lastFault = null
    this.deps.onRuntimeChange?.()
  }

  /**
   * 运行时快照（批 B / S-03——复核 §3 SessionRuntimeState）：活动回合 / 队列 / 等待卡 / 故障。
   * 只读投影宿主注册表现状（等待卡以注册表为权威），不落链不持久——不是第二份会话历史；
   * rev 由 service 递增后盖入（渲染层按 (hostEpoch, rev) 新者胜）。
   */
  runtimeState(rev: number): SessionRuntimeState {
    const pendingAuthz = this.deps.pendingAuthzFor?.(this.sessionId) ?? []
    const pendingQuestions = [...this.questionWaiters.values()].map((w) => w.push)
    const queue = this.queuedTurns().map((s) => ({ turnId: s.turnId, seq: s.seq, enqueuedAt: s.ts }))
    // VB 批：验收在途 / 边界 hold 期间 Run 未收口——无内核回合但仍是「运行中」（进度面出 activity）
    const phase: SessionRuntimeState['phase'] = !this.runInFlight()
      ? (this.lastFault ? 'faulted' : 'idle')
      : pendingQuestions.length > 0
        ? 'waiting-question'
        : pendingAuthz.length > 0
          ? 'waiting-authz'
          : 'running'
    const progress = this.runProgress(pendingAuthz.length, pendingQuestions.length)
    return {
      workspaceId: this.workspaceId,
      sessionId: this.sessionId,
      hostEpoch: this.deps.hostEpoch ?? 0,
      rev,
      phase,
      activeTurnId: this.busy ? this.currentTurnIdValue : null,
      activeSince: this.busy ? this.activeSince : null,
      queue,
      // 0.24.0（ZS-1）：暂停位仅在有排队回合时如实为真（停止时队列已空 = 无可暂停之物）
      queuePaused: this.queuePaused && queue.length > 0,
      pendingAuthz,
      pendingQuestions,
      ...(this.lastFault ? { lastFault: this.lastFault } : {}),
      // CR-2（设计 §6.10）：连续执行的进度投影——有 Run 在跑（含两轮之间）才带
      ...(progress ? { progress } : {}),
      ts: Date.now(),
    }
  }

  /**
   * LX-0（0.34.1 · LXD-1）：记忆索引是否仍在模型视野里——最近一条 memory / memory-index 注入行的正文
   * 存活于 live（双 meta 键：legacy 'memory' 与索引 'memory-index' 皆算——旧会话升级防双注入；从未注入 = 否）。
   * 取代旧判重 chainHasMemoryInjection（只问「链上是否注入过」——压缩折叠后索引永不回补）。
   */
  private memoryIndexAlive(live: ReadonlySet<string>): boolean {
    return lastLiveInjection(this.log.events, live, injectionMatcher(['memory', 'memory-index'])) !== undefined
  }

  /**
   * T-MP → WB-2P：常驻指令面注入需求判定（**实时跟随**语义，用户裁决 2026-11-22）。
   * LX-0（0.34.1 · LXD-2）：live = 该面**存活**的最近一条注入行（正文仍在模型可见投影里）。
   * ①live 缺席（首轮 / 已被常规或回合内压缩折叠）→ 注入当前最新文本；
   * ②live 在场且**当前渲染文本 ≠ 其正文**（设置变更 → 追加新注入——append-only 链上旧注入仍在前缀，
   *   模型以最近一份为准）→ 注入。两者皆否 = 不注入。
   * （旧实现的「②早于最后一条 compact 事件则重注」是死分支：内核 compact 事件是 kind='compact' 且
   *   payload 无 type 键，扫描时被 kind !== 'system' 提前跳过——压缩重注此前从未生效。）
   */
  private chainNeedsConstantInjection(key: 'persona' | 'user-profile' | 'repo-wiki', currentText: string, live: ReadonlySet<string>): boolean {
    const last = lastLiveInjection(this.log.events, live, injectionMatcher(key))
    if (!last) return true
    return String(last.payload ?? '') !== currentText
  }

  // ── T-24（PRD C-2/C-5）：能力引用面（引用=prompt 注入，EventKind 零新增） ──

  /**
   * 当轮活跃引用集（引用态扫描）：kind=system + meta.injection==='capability' 的 add/remove
   * 事件按链序收敛——同 refId 后者覆盖前者（撤销 = 补偿事件，链不可变）。
   * 纯函数 activeSkillRefsOf（VB2 批二抽到 acceptance-verdict——验收器第 2 级契约来源同用这一收敛）。
   */
  private activeCapabilityRefs(): string[] {
    return activeSkillRefsOf(this.log.events as unknown as readonly SessionEventDTO[])
  }

  /** 引用条目（选中即落链 add；重复引用幂等） */
  capabilityRefAdd(id: string): void {
    if (this.activeCapabilityRefs().includes(id)) return
    const entry = this.deps.loadCapabilities?.().find((e) => e.id === id)
    if (!entry) throw new Error(`CAR-E-DESKTOP: 能力条目不存在（${id}）`)
    this.log.append('user', 'system', 'system', entry.name, { injection: 'capability', refId: id, op: 'add' })
  }

  /** 撤销引用（remove 补偿事件落链——下一 turn 注入集不再含该条目） */
  capabilityRefRemove(id: string): void {
    if (!this.activeCapabilityRefs().includes(id)) {
      throw new Error(`CAR-E-DESKTOP: 引用不存在或已撤销（${id}）`)
    }
    this.log.append('user', 'system', 'system', id, { injection: 'capability', refId: id, op: 'remove' })
  }

  /**
   * turn 装配注入（sendTurn 挂载点）：活跃引用集非空且与上一注入集不同 → 渲染 spec 文本
   * append system ctx 行（meta.op='inject'）；维护中/已退役条目 meta.warnings 明示（禁静默注入）。
   * 返回注入字符数（与记忆注入合并预算 C-5——记忆面按剩余预算装载，超限 fail-visible 不静默截断）。
   * LX-0：last = **存活**的最近一条注入行——其在场且 refs 未变才跳过；已被压缩折叠 → 按当前活跃 refs 重注
   * （只比 refs 的口径是未压缩期既有行为，本补丁不顺便改）。
   */
  private injectCapabilityRefs(live: ReadonlySet<string>): number {
    if (!this.deps.loadCapabilities) return 0
    const activeIds = this.activeCapabilityRefs()
    if (!activeIds.length) return 0
    const last = lastLiveInjection(this.log.events, live, injectionMatcher('capability', 'inject'))
    if (last && JSON.stringify((last.meta as Record<string, unknown>)['refs']) === JSON.stringify(activeIds)) return 0
    const entries = this.deps.loadCapabilities()
    const parts: string[] = []
    const warnings: string[] = []
    for (const id of activeIds) {
      const entry = entries.find((e) => e.id === id)
      if (!entry) {
        warnings.push(`引用条目不可得（${id}）——本轮跳过（条目已删除或文件损坏）`)
        continue
      }
      const tag = entry.status === 'maintain' ? '【维护中】' : entry.status === 'retired' ? '【已退役】' : ''
      if (tag) warnings.push(`引用条目「${entry.name}」${tag}——注入明示`)
      parts.push(`## ${entry.name}（${entry.kind}${tag}）\n\n${entry.spec}`)
    }
    const rendered = parts.join('\n\n---\n\n')
    const chars = rendered.length
    const budget = this.deps.memoryBudgetChars ?? 8000
    if (chars > budget) {
      throw new Error(
        `CAR-E-MEM-BUDGET: 能力引用注入超合并预算（${chars} > ${budget} 字符——记忆+引用+附件共享上下文预算，fail-visible 禁静默截断）`,
      )
    }
    this.log.append('user', 'system', 'system', rendered, {
      injection: 'capability',
      op: 'inject',
      refs: activeIds,
      count: parts.length,
      chars,
      ...(warnings.length ? { warnings } : {}),
    })
    if (warnings.length) console.error('[host] 能力引用注入告警：', warnings.join('; '))
    return chars
  }

  // ── RW-2（v0.19 C1）：RepoWiki 页面引用面（ref-state 机制 wiki-page 家族——add/remove 补偿
  //    事件 + 每轮 inject 扫描；capability 家族同构同预算。**显式引用**形态：用户选中即落链，
  //    零自动召回——D-46 修订版「固定摘要 + 显式引用」口径） ──

  /** 当轮活跃 wiki 页面引用集（meta.injection==='wiki-page' 的 add/remove 链序收敛——refId = wiki:<pageId>） */
  private activeWikiPageRefs(): string[] {
    const state = new Map<string, boolean>()
    for (const e of this.log.events) {
      if (e.kind !== 'system') continue
      const meta = e.meta as Record<string, unknown> | null
      if (!meta || meta['injection'] !== 'wiki-page') continue
      if (meta['op'] !== 'add' && meta['op'] !== 'remove') continue
      state.set(String(meta['refId']), meta['op'] === 'add')
    }
    return [...state.entries()].filter(([, on]) => on).map(([id]) => id)
  }

  /** 页面引用（选中即落链 add；重复引用幂等；页缺失 fail-visible） */
  wikiPageRefAdd(pageId: string): void {
    const refId = `wiki:${pageId}`
    if (this.activeWikiPageRefs().includes(refId)) return
    const page = this.deps.loadWikiPage?.(pageId)
    if (!page) throw new Error(`CAR-E-DESKTOP: RepoWiki 页面不存在（${pageId}）——先在本工作区生成 RepoWiki`)
    this.log.append('user', 'system', 'system', page.title, { injection: 'wiki-page', refId, op: 'add' })
  }

  /** 撤销页面引用（remove 补偿事件落链——下一 turn 注入集不再含该页） */
  wikiPageRefRemove(pageId: string): void {
    const refId = `wiki:${pageId}`
    if (!this.activeWikiPageRefs().includes(refId)) {
      throw new Error(`CAR-E-DESKTOP: 页面引用不存在或已撤销（${pageId}）`)
    }
    this.log.append('user', 'system', 'system', refId, { injection: 'wiki-page', refId, op: 'remove' })
  }

  /**
   * turn 装配注入（sendTurn 挂载点）：活跃页面引用集与上一注入行（refs+文本）有变 → 渲染页面
   * 文本 append system ctx 行（meta.op='inject'，单页上限头截断 truncated 明示）。
   * 返回注入字符数（与能力引用/附件/记忆合并预算——超限 fail-visible，禁静默截断）。
   */
  private injectWikiPageRefs(budgetChars: number, live: ReadonlySet<string>): number {
    if (!this.deps.loadWikiPage) return 0
    const activeIds = this.activeWikiPageRefs()
    if (!activeIds.length) return 0
    // LX-0：last = 存活的最近一条注入行（缺席 = 已被压缩折叠或从未注入 → refs / 文本均视为有变）
    const last = lastLiveInjection(this.log.events, live, injectionMatcher('wiki-page', 'inject'))
    const parts: string[] = []
    const warnings: string[] = []
    const trusts: KnowledgeTrustInput[] = []
    let anyTruncated = false
    for (const refId of activeIds) {
      const pageId = refId.slice('wiki:'.length)
      const page = this.deps.loadWikiPage(pageId)
      if (!page) {
        warnings.push(`引用页面不可得（${pageId}）——本轮跳过（页面已删除或 RepoWiki 未生成）`)
        continue
      }
      const a = assembleWikiPageRefText(page)
      if (a.truncated) anyTruncated = true
      if (page.trust) trusts.push(page.trust)
      parts.push(a.text)
    }
    const rendered = parts.join('\n\n---\n\n')
    const refsChanged = !last || JSON.stringify((last.meta as Record<string, unknown>)['refs']) !== JSON.stringify(activeIds)
    const textChanged = !last || String(last.payload ?? '') !== rendered
    if (!refsChanged && !textChanged) return 0
    if (rendered.length > budgetChars) {
      throw new Error(
        `CAR-E-MEM-BUDGET: RepoWiki 页面引用注入超合并预算（${rendered.length} > ${budgetChars} 字符——记忆+引用+附件共享上下文预算，fail-visible 禁静默截断）`,
      )
    }
    // LX-4：meta 扩充汇总（全页带 trust 才写——旧最小构造零漂移）：
    //  trustTier = 全部页已核验才 human-reviewed 否则 unverified；stalePageCount = 各页数值之和（任一 null/缺即省略）；
    //  baselineGitHead = 各页一致且存在才写
    const allTrusted = trusts.length > 0 && trusts.length === parts.length
    const staleKnown = allTrusted && trusts.every((t) => t.stalePageCount != null)
    const staleSum = staleKnown ? trusts.reduce((n, t) => n + (t.stalePageCount ?? 0), 0) : null
    const head0 = trusts[0]?.baselineGitHead
    const baselineGitHead = allTrusted && head0 !== undefined && trusts.every((t) => t.baselineGitHead === head0) ? head0 : undefined
    this.log.append('user', 'system', 'system', rendered, {
      injection: 'wiki-page',
      op: 'inject',
      refs: activeIds,
      count: parts.length,
      chars: rendered.length,
      ...(anyTruncated ? { truncated: true } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(allTrusted ? { trustTier: trusts.every((t) => t.verified != null) ? 'human-reviewed' : 'unverified' } : {}),
      ...(staleSum != null ? { stalePageCount: staleSum } : {}),
      ...(baselineGitHead !== undefined ? { baselineGitHead } : {}),
    })
    if (warnings.length) console.error('[host] wiki 页面引用注入告警：', warnings.join('; '))
    return rendered.length
  }

  // ── T-25（PRD C-3）：附件面（file/attach 恒落链——文本全文注入 / 路径登记双形态） ──

  /**
   * 附件登记：fileSecurity 引擎判定（与 fs_read 同口径——工作区外 fallback-outside / deny 硬拒
   * 落链）；文本类且 ≤200KB = fulltext（turn 装配全文注入），其余 = path-ref（模型经 fs_read
   * 按需读取，走授权门/规则面——默认安全心智）。file/attach 叙事恒落链（append-only）。
   * M-9（安全复核 2026-11-29 P1）：规则面 ask 档（.ssh 等凭据目录）不再当作放行——fulltext
   * 注入 = 绕过授权门的读取通路，强转 path-ref（模型读取时走 fs_read 人审门——审查不旁路）。
   */
  attachmentAdd(paths: string[]): AttachmentRow[] {
    const out: AttachmentRow[] = []
    for (const p of paths) {
      let askGated = false
      if (this.fileSecurity) {
        const d = this.fileSecurity.decide('read', p, this.workspaceRoot)
        if (d.tier === 'deny' || d.tier === 'fallback-outside') {
          throw new Error(
            `CAR-E-DESKTOP: 附件路径被安全规则拒绝（${p}——${d.tier === 'deny' ? '命中拒绝规则' : '工作区外路径'}；与 fs_read 同口径硬拒落链）`,
          )
        }
        askGated = d.tier === 'ask'
      }
      const st = statSync(p) // 不存在 = fail-visible（含 ENOENT 全文）
      const mime = mimeOf(p)
      const fulltextCandidate = TEXT_EXTS.has(extOf(p)) && st.size <= ATTACHMENT_FULLTEXT_MAX && !askGated
      const mode: AttachmentRow['mode'] = fulltextCandidate ? 'fulltext' : 'path-ref'
      this.appendNarrative('file/attach', { path: p, size: st.size, mime, mode, ...(askGated ? { askGated: true } : {}) })
      out.push({ path: p, mode, size: st.size, mime })
    }
    return out
  }

  /** 撤销附件（file/attach-remove 补偿事件——未注入的不再注入；已注入行链上保留，零改写） */
  attachmentRemove(path: string): void {
    if (!this.activeAttachments().has(path)) {
      throw new Error(`CAR-E-DESKTOP: 附件不存在或已撤销（${path}）`)
    }
    this.appendNarrative('file/attach-remove', { path })
  }

  /** 会话附件态（file/attach + file/attach-remove 链序收敛——路径 → 登记行） */
  private activeAttachments(): Map<string, AttachmentRow> {
    const state = new Map<string, AttachmentRow>()
    for (const e of this.log.events) {
      if (e.kind !== 'system') continue
      const p = e.payload as Record<string, unknown> | null
      if (!p || p['type'] !== 'file/attach') continue
      state.set(String(p['path']), { path: String(p['path']), mode: p['mode'] === 'fulltext' ? 'fulltext' : 'path-ref', size: Number(p['size'] ?? 0), mime: String(p['mime'] ?? 'application/octet-stream') })
    }
    for (const e of this.log.events) {
      if (e.kind !== 'system') continue
      const p = e.payload as Record<string, unknown> | null
      if (!p || p['type'] !== 'file/attach-remove') continue
      state.delete(String(p['path']))
    }
    return state
  }

  /**
   * turn 装配注入：fulltext 态且未注入（链上无**存活**的同路径 injection:'attachment' 行——LX-0：
   * 已被压缩折叠则重新读盘注入）→ 全文 append
   * system ctx 行。返回注入字符数（C-5 合并预算——超剩余额度 fail-visible，禁静默截断）。
   * M-9（安全复核 2026-11-29 P1）：全文先过 redact 再落链（K-FS-4「链上不得进密钥原文」在
   * 附件注入通路兑现——.env 在 TEXT_EXTS，原文直落 = 红线破口）；meta.secretsRedacted 计数。
   */
  private injectAttachments(budgetChars: number, live: ReadonlySet<string>): number {
    const active = this.activeAttachments()
    if (![...active.values()].some((a) => a.mode === 'fulltext')) return 0
    // LX-0：按 path 维度只认**存活**的注入行——未折叠时同路径不重注、不重读盘（先查存活集合后读盘）
    const injected = liveInjectionKeys(this.log.events, live, injectionMatcher('attachment'), (meta) => String(meta['path']))
    let total = 0
    for (const a of active.values()) {
      if (a.mode !== 'fulltext' || injected.has(a.path)) continue
      let content: string
      try {
        content = readFileSync(a.path, 'utf8')
      } catch (err) {
        throw new Error(`CAR-E-DESKTOP: 附件读取失败（${a.path}）——${err instanceof Error ? err.message : err}（fail-visible 禁静默跳过）`)
      }
      const safe = redact(content)
      content = safe.redacted
      const chars = content.length
      if (total + chars > budgetChars) {
        throw new Error(
          `CAR-E-MEM-BUDGET: 附件注入超合并预算（${total + chars} > ${budgetChars} 字符——记忆+引用+附件共享上下文预算，fail-visible 禁静默截断）`,
        )
      }
      this.log.append('user', 'system', 'system', content, {
        injection: 'attachment',
        path: a.path,
        mime: a.mime,
        chars,
        ...(safe.redactedCount > 0 ? { secretsRedacted: safe.redactedCount } : {}),
      })
      total += chars
    }
    return total
  }

  /**
   * 单回合执行（turnId 对应的 user 事件由调用方保证已落链——普通 turn 与引导消费共用）。
   * C3：执行注册表恒走 allTools 全量（面藏不减执行能力——授权门照常判定，BT-3 判据不动）。
   * 内核 runTurn 自带全部收口语义（error/aborted/成对补记/turnEnd usage 聚合）——桌面 catch
   * 仅宿主日志，禁补造任何链上事件。authorizeAll（K-FS-1，1.13.0）：readonly 类（fs_read）
   * 同样进授权门——读取规则面可达。
   * 批 C（S-05）：prepare = 排队回合的装配钩子（内核 1.27.4 runTurn.prepare——首个请求快照之前；
   * 抛错由内核收口为 turnEnd error + stage:'prepare'）；普通回合已在 sendTurn 装配完毕，不传。
   * 返回：resolve true = 内核已收口（turnEnd 在链）；resolve false = 内核之外的异常路径。
   * 收口簿记（busy=false + 收口回调）在本函数的 then 回调里**同步**完成——两者之间不留 await
   * 间隙（旧实现二者同在一个回调：拆分后若隔开，间隙里先行开始的新回合会被收口回调误判为
   * 上一回合的空闲点）。
   */
  private runTurnAndClose(turnId: string, prepare?: () => void): Promise<boolean> {
    // 1.27.4 / 0.23.0（S-10 / 2026-12-04 交互复核）：调度叙事——回合被拾起执行即落 turn/dispatch
    //（model_visible=0：对象形态 system 不投影，与 settlement 同纪律；链序 = user 之后、首个请求
    // 快照之前）。内核恢复层据此区分「已派发中断」与「从未派发」（旧链无任何叙事 = unknown，不猜）。
    // 0.37.0（清单 F7）：本句柄首次派发（建会话 / 每次打开各一次）同条叙事带工具面事实——face = 模型
    // 可见的工具名、hidden = 注册表里被藏的（只读策略裁掉的）、unsignedPlugins = 未签名 warn 放行的插件
    // （C14①）。装配期不另落叙事（见 faceTraceArmed）；此后的实际变更走 toolface/change / session/policy。
    const faceFact = this.faceSnapshotDue ? this.toolFaceFact() : null
    if (faceFact) this.faceSnapshotDue = false
    this.log.append('runtime', 'system', turnId, {
      type: 'turn/dispatch',
      turnId,
      ...(faceFact
        ? { face: faceFact.face, hidden: faceFact.hidden, ...(this.unsignedPlugins.length ? { unsignedPlugins: this.unsignedPlugins.map((u) => ({ ...u })) } : {}) }
        : {}),
    })
    const tools = new Map<string, HostToolDef>(this.allTools.map((t) => [t.name, t]))
    // CR-1：检查点间隔 = 内核单回合步数上限（缺省 32 = 内核缺省，行为不变）
    const settings = this.continuationSettings()
    const turnPreset = { mode: 'confirm', authorizeAll: true, authorize: this.authorize, maxSteps: settings.budget.checkpointEverySteps } as const
    // CR-5b/c（内核 1.29 K-1 / K-4）：步前检查钩子与超窗恢复回调——两个可选项随 runTurn 传入；钉旧内核时
    // 被忽略（步前检查不生效、超窗仍以 error 收口——降级形态，doctor「回合内压缩」红行如实陈述）。
    return runTurn({
      log: this.log,
      turnId,
      model: this.modelFn!,
      tools,
      preset: turnPreset,
      signal: this.abort,
      prepare,
      beforeStep: () => this.beforeStepCheck(turnId),
      recover: (err: unknown) => this.recoverFromContextLimit(turnId, err),
    } as Parameters<typeof runTurn>[0]).then(
      (result) => {
        this.busy = false
        this.requestSince = null
        // VB 批：验收在途期间别的回合收口——「验收中」活动标签不因本回合的收口簿记被清
        this.sideWork = this.acceptanceInFlight ? this.sideWork : null
        this.inTurnAttempt.delete(turnId)
        this.inTurnSkipped.delete(turnId)
        // CR-1 续轮驱动器：检查点裁决（纯函数——只读链上事实与设置）→ 续轮 / 止损 / 收尾。
        // 2026-12-19 用户裁决 Q-CR7：输出截断（max-tokens）不再自动续。
        const close = closeFactOf(this.log.events[this.log.events.length - 1] as unknown as SessionEventDTO)
        // PG-2（VB 设计 §4.5）：裁决之前先交付 C7 后台完成引导——收口事实已在上面取定（flush 会 append
        // 引导 user 事件，链尾自此不再是 turnEnd，故 close 必须先取）。引导 seq 由此先于续轮 user：
        // FIFO 下模型先在引导回合里读结果，再决定要不要续；pendingBefore 也如实把引导计入排队数。
        // 无缓冲时 service 侧 flush 为 no-op（链形态与 0.38.0 逐字节一致）；afterTurnClosed 保留兜底二次 flush。
        try {
          this.deps.flushWakesBeforeDecision?.()
        } catch (err) {
          console.error('[host] 裁决前完成引导 flush 异常（收口不受影响）：', err instanceof Error ? err.message : err)
        }
        // CR-3：裁决之前先数排队回合——止损带收尾标记时，队列里有别的排队回合就不追加收尾轮（排队的
        // 用户消息先执行，不在它后面补一个迟到的收尾）；收尾轮自己入队后会多算一条，故在此取数。
        // 暂停位已置（用户刚点过停止 / 回合故障）同样不追加——收尾轮是自动回合，不排进暂停队列
        const pendingBefore = pendingSteerTurns(this.log).length
        const verdict = close
          ? checkpointDecide(this.log.events as unknown as readonly SessionEventDTO[], close, settings, Date.now(), this.deps.retryableErrorCodes)
          : null
        // VB 批（§3.2 / §7.1）：包装层只处理 checkpointDecide 的输出；armed = 验收开启且有可冻结契约的 Run——
        // 未 armed 的 Run 不进验收门（链形态与 0.38.0 一致，除 PG-1 / PG-2 与入口守卫 R3 / R4 命中时的叙事）。
        // 采集探针 → 守卫裁决 → 入队在同一同步 tick 内完成（§6.1 防 TOCTOU：中间不插 await）
        this.applyCheckpoint(close, verdict, pendingBefore, settings)
        // 0.24.0（ZS-1）：真正的 provider / 装配错误 = 队列暂停；步数边界与驱动器已裁决续轮 / 重试的失败
        // 排除在外——续轮就排在队首，暂停位会把它扣住（自动重试须自动执行）；止损与静默收尾仍暂停
        if (result.reason === 'error' && close?.detail !== 'max-steps' && verdict?.kind !== 'continue' && pendingBefore > 0) {
          this.queuePaused = true
        }
        this.afterTurnClosed()
        return true
      },
      (err) => {
        this.busy = false
        this.requestSince = null
        this.sideWork = null
        console.error(`[host] turn ${turnId} 异常（内核已收口）：`, err instanceof Error ? err.message : err)
        // 批 B（S-03）：内核 runTurn 之外的异常路径（turnEnd 未能落链的故障）——不伪造链上事件，
        // 只进运行时快照 lastFault（渲染层故障条 + 审计页可查宿主日志）
        this.lastFault = { turnId, code: 'turn-run-failed', message: err instanceof Error ? err.message : String(err) }
        // 0.24.0（ZS-1）：故障回合自身仍是未闭合 user（队列头部）——同样暂停，不自行重跑
        this.queuePaused = true
        return false
      },
    )
  }

  /**
   * 回合收口回调（T-ME：回合收口 = 宿主空闲点——auto 进化检查 / C7 唤醒引导 flush 挂这里；
   * 引导续跑的每条 turn 收口同此）。由 runTurnAndClose 在 busy=false 之后同步调用——先于队列
   * 接续：收口回调里 append 的引导本轮即被泵消费。回调异常不破坏收口（宿主日志）。
   */
  private afterTurnClosed(): void {
    try {
      this.deps.onTurnClosed?.()
    } catch (err) {
      console.error('[host] onTurnClosed 回调异常：', err instanceof Error ? err.message : err)
    }
    // VB 批 §4.4：human-message-queued / background-result-undelivered 的唤醒源 = 队列泵排空（引导回合 / 用户
    // 消息回合收口后重算；onTurnClosed 里的 C7 flush 已先落链）。同码 hold 幂等不动
    this.reevaluateBoundaryHold()
  }

  private continuationSettings(): ContinuationSettings {
    return this.deps.continuationSettings?.() ?? factoryContinuationSettings()
  }

  /**
   * CR-5b（内核 K-1 步前检查，设计 §13.4~§13.7）：每一步请求之前（快照之前）读一次压力事实——
   * 用量过线就先修剪超长工具结果，修剪无候选再做回合内压缩（按步保护，本回合用户原话保留）。
   *  - 压力事实必须晚于上一次瘦身，且同一条用量只处理一次（见 inTurnPressureSeq）；
   *  - 失败只告警：任何抛错落 context/compact { outcome:'skipped' } 叙事，由内核 K-1 兜住——回合继续执行；
   *  - 钉旧内核 / 未开启自动压缩 / 窗口未知 = 不动作；
   *  - **不让出**：不动作与同步落确定性摘要两条路都同步返回（内核 K-1 对同步钩子不多让一个微任务——
   *    首个请求与发送同拍的宿主时序不变）；只有真的去等模型摘要（Q-CR9）时才返回 Promise。
   */
  private beforeStepCheck(turnId: string): void | Promise<void> {
    try {
      if (!kernelPruneToolResults()) return
      const cfg = this.armedCompactionCfg()
      const usageSeq = inTurnPressureSeq(this.log.events as unknown as Parameters<typeof inTurnPressureSeq>[0], cfg?.thresholdTokens, this.inTurnAttempt.get(turnId))
      if (usageSeq === null) return
      this.inTurnAttempt.set(turnId, usageSeq)
      if (this.pruneOversized(turnId)) return // 先修剪：下一步的用量报告才是修剪后的真实结果
      const compacted = this.compactInTurn(turnId, IN_TURN_PROTECT_STEPS, false)
      return typeof compacted === 'boolean' ? undefined : compacted.then(() => undefined)
    } catch (err) {
      this.appendContextNote(turnId, 'skipped', err instanceof Error ? err.message : String(err))
    }
  }

  /** CR-5c（内核 K-3）：修剪超长工具结果（原始结果不改写，投影原位替换）；有修剪才落叙事 */
  private pruneOversized(turnId: string): boolean {
    const prune = kernelPruneToolResults()
    if (!prune) return false
    const targets = prune(this.log, { turnId })
    if (targets.length === 0) return false
    this.log.append('runtime', 'system', turnId, { type: 'context/compact', outcome: 'pruned', count: targets.length })
    return true
  }

  /**
   * CR-5c（内核 K-4 超窗恢复）：模型请求以疑似超窗失败时，内核先调用本回调——不看触发线做一次强制瘦身：
   * 先修剪，再按步保护缩到最小（只保留最近 1 步）。确实缩小了 → true（内核重试同一步，每回合至多 1 次）；
   * 无可修剪、无可折叠区间 → false（按现状以 error 收口，kind 不变）。有检查点摘要通道时为异步（内核等待）。
   */
  private recoverFromContextLimit(turnId: string, _err: unknown): boolean | Promise<boolean> {
    let shrank = false
    try {
      shrank = this.pruneOversized(turnId)
      const compacted = this.compactInTurn(turnId, 1, true)
      return typeof compacted === 'boolean' ? shrank || compacted : compacted.then((ok) => shrank || ok)
    } catch (err) {
      if (!shrank) {
        this.appendContextNote(turnId, 'skipped', `强制压缩未执行：${err instanceof Error ? err.message : String(err)}`)
        return false // 恢复回调自身异常 = 不重试（原错误收口，不被回调错误顶替）
      }
      return true
    }
  }

  /**
   * 回合内压缩（按步保护）。有检查点摘要通道（Q-CR9）且内核出面 planCompaction 时：先取折叠区间与保留集合 →
   * 请求模型生成的检查点摘要 → 落链；否则同步落内核的确定性摘要。返回是否确实压缩。
   * forced = 超窗恢复路径（跳过说明带「强制压缩未执行」前缀）。
   */
  private compactInTurn(turnId: string, protectLastSteps: number, forced: boolean): boolean | Promise<boolean> {
    const inTurn = { turnId, protectLastSteps }
    const planFn = kernelPlanCompaction()
    if (!this.deps.checkpointRequest || !planFn) {
      applyInTurnCompaction(this.log, { turnId: 'compaction', inTurn }) // NORANGE 上抛——调用方落跳过说明
      return true
    }
    let plan: InTurnPlan
    try {
      plan = planFn(this.log, { inTurn })
    } catch {
      // 规划即无可折叠区间：交 applyCompaction 落同一判定（必然抛出同一 NORANGE——走调用方的跳过说明）
      applyInTurnCompaction(this.log, { turnId: 'compaction', inTurn })
      return true
    }
    return this.checkpointThenCompact(turnId, inTurn, plan, forced)
  }

  /**
   * 检查点摘要路径（Q-CR9，设计 §13.9）：旁路请求模型摘要 → 以内核摘要缝注入落链；请求未成（失败 / 空 / 超时）
   * 退回确定性摘要。本方法不抛错；用户停止 / 句柄已关 = 不再压缩。
   * 前序摘要合并（K-5 / 内核 1.30，设计 §13.13）：请求之前先取此刻活着的前序摘要交给提示词——摘要成功即取代它们；
   * 退回路径经内核缺省合并器同样取代（前序原文保留）。旧内核（探不到 liveSummaries）= 维持各自顺延。
   */
  private async checkpointThenCompact(turnId: string, inTurn: { turnId: string; protectLastSteps: number }, plan: InTurnPlan, forced: boolean): Promise<boolean> {
    const kept = new Set(plan.inTurn?.keptSeqs ?? [])
    const folded = plan.events.filter((e) => !kept.has(e.seq))
    const transcript = renderCheckpointTranscript(folded)
    // 与落链时的取代判据是内核的同一个函数（liveSummaries）：摘要器拿什么做前序、compact 就取代什么
    const liveFn = kernelLiveSummaries()
    const prior = liveFn ? liveFn(this.log).map((s) => s.summary) : []
    let text: string | null = null
    let usage: CheckpointUsage | undefined
    let why = '折叠区间内没有可摘要的记录'
    if (transcript) {
      // CR-2：旁路摘要请求期间 = Run 的当前活动（「压缩上下文」——可长达数十秒，进度面如实呈现）
      this.sideWork = { label: SIDE_WORK_COMPACTION, since: Date.now() }
      this.requestProgressChange()
      let outcome: CheckpointOutcome | null
      try {
        outcome = await this.runCheckpoint(buildCheckpointPrompt(transcript, { turnId, foldedSteps: plan.inTurn?.compactedSteps ?? 0, foldedEvents: folded.length }, prior))
      } finally {
        this.sideWork = null
        this.requestProgressChange()
      }
      if (this.abort.aborted || this.closed) return false
      text = checkpointTextOf(outcome?.text)
      usage = outcome?.usage
      if (!text) why = describeCheckpointFailure(outcome ?? null, this.checkpointTimeoutMs())
    }
    let compacted: ReturnType<typeof applyInTurnCompaction>
    try {
      compacted = applyInTurnCompaction(this.log, { turnId: 'compaction', inTurn, ...(text ? { summarize: () => text } : {}) })
    } catch (err) {
      this.appendContextNote(turnId, 'skipped', `${forced ? '强制压缩未执行：' : ''}${err instanceof Error ? err.message : String(err)}`)
      return false
    }
    // 留痕：摘要请求不进主链——它的用量在此落链（计量事实）；退回确定性摘要时写明原因；
    // 合并份数取自实际落链的 compact 载荷（取代了几份前序摘要；无 = 不注明）
    const merged = mergedCountOf(compacted?.payload)
    this.log.append('runtime', 'system', turnId, text
      ? { type: 'context/compact', outcome: 'checkpoint', source: 'model', chars: text.length, ...(usage ? { usage } : {}), ...(merged ? { merged } : {}) }
      : { type: 'context/compact', outcome: 'checkpoint', source: 'deterministic', reason: why, ...(merged ? { merged } : {}) })
    return true
  }

  private checkpointTimeoutMs(): number {
    const ms = this.deps.checkpointTimeoutMs
    return typeof ms === 'number' && ms > 0 ? ms : CHECKPOINT_TIMEOUT_MS
  }

  /**
   * 旁路摘要请求（带时限）：时限与用户停止走同一信号面——到点或停止后请求侧的零 chunk 取消检查据此中断在途
   * 请求。永不拒绝：未成按 outcome 返回（调用方退回确定性摘要）。
   */
  private runCheckpoint(prompt: string): Promise<CheckpointOutcome | null> {
    const request = this.deps.checkpointRequest
    if (!request) return Promise.resolve(null)
    const self = this
    return new Promise((resolve) => {
      let settled = false
      let timedOut = false
      const finish = (v: CheckpointOutcome | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(v)
      }
      const signal = { get aborted(): boolean { return timedOut || self.abort.aborted } }
      const timer = setTimeout(() => {
        timedOut = true
        finish({ text: null, reason: 'timeout' })
      }, self.checkpointTimeoutMs())
      const failed = (err: unknown): CheckpointOutcome => ({ text: null, reason: 'failed', detail: err instanceof Error ? err.message : String(err) })
      let pending: Promise<CheckpointOutcome | null>
      try {
        pending = request(prompt, signal)
      } catch (err) {
        finish(failed(err))
        return
      }
      pending.then((r) => finish(r ?? { text: null, reason: 'empty' }), (err: unknown) => finish(failed(err)))
    })
  }

  /** 回合内压缩的宿主叙事（对象形态 system——模型不可见）：pruned / skipped 两种结局上屏可查；同因同回合只记一条 */
  private appendContextNote(turnId: string, outcome: 'pruned' | 'skipped', reason: string): void {
    if (outcome === 'skipped') {
      if (this.inTurnSkipped.get(turnId) === reason) return
      this.inTurnSkipped.set(turnId, reason)
    }
    this.log.append('runtime', 'system', turnId, { type: 'context/compact', outcome, reason })
  }

  /**
   * CR-1：按「续轮」裁决排入下一轮。非重试类立即入队（沿用标准 enqueueIntent → FIFO pump：新 turnId +
   * 叙事 + user 事件全部落链，不把「继续」偷偷拼进当前模型上下文）；超窗降级先做一次强制压缩；
   * 瞬时故障类按退避等待后才入队（等待期间可被停止 / 让位取消）。
   */
  private scheduleRound(verdict: ContinueVerdict): void {
    if (verdict.forcedCompaction && !this.shrinkContextForRetry()) {
      // 已无可折叠区间 = 上下文无法再缩小——重试只会再次超窗，按现状收口；不出收尾轮（上下文缩不下去，收尾请求只会再超窗）
      this.stopRun({
        ...verdict, kind: 'stop', code: 'retry-exhausted',
        message: '上下文疑似超出窗口，且已无可折叠的历史——不再自动重试',
        cause: verdict.reason, reason: verdict.reason,
        wrapup: false, summary: this.summaryOf(verdict.sourceTurnId),
      })
      return
    }
    if (verdict.backoffMs <= 0) {
      this.enqueueContinuation(verdict)
      return
    }
    const timer = setTimeout(() => {
      this.pendingRetry = null
      if (this.closed) return
      this.enqueueContinuation(verdict)
      // 退避期间没有泵在跑：空闲且未暂停就起泵，不悬挂
      if (!this.busy && !this.queuePaused) void this.pump()
    }, verdict.backoffMs)
    this.pendingRetry = { timer, verdict }
    this.deps.onRuntimeChange?.()
  }

  /**
   * 超窗降级（旧内核无 K-4 时的 §13.8）：续轮之前做一次不看触发线的强制压缩——保护段缩到最小
   * （只保护刚失败的那一轮）。无可折叠区间 → false（调用方按现状收口）。
   */
  private shrinkContextForRetry(): boolean {
    try {
      applyRegularCompaction(this.log, { turnId: 'compaction', protectLastTurns: 1 })
      return true
    } catch (err) {
      console.warn(`[host] 超窗降级：强制压缩未执行（${err instanceof Error ? err.message : String(err)}）`)
      return false
    }
  }

  /** 续轮落链：scheduled 叙事（runId / round / progress / budget——旧键 attempt / maxAttempts 保留）+ 带来源标记的 user 事件 */
  private enqueueContinuation(verdict: ContinueVerdict): void {
    const continuationId = 'T' + String(++this.turnSeq)
    this.log.append('runtime', 'system', verdict.sourceTurnId, {
      type: 'turn/continuation',
      outcome: 'scheduled',
      runId: verdict.runId,
      round: verdict.round,
      sourceTurnId: verdict.sourceTurnId,
      continuationTurnId: continuationId,
      reason: verdict.reason,
      attempt: verdict.round,
      maxAttempts: verdict.budget.rounds.max,
      progress: verdict.progress,
      budget: verdict.budget,
    })
    // 续轮 user 事件 = 内核回合契约要求的一条已落链 user 事件；meta.source 让渲染层把它与人的消息区分
    this.log.append('user', 'user', continuationId, verdict.prompt, {
      source: 'continuation', runId: verdict.runId, round: verdict.round, reason: verdict.reason,
    })
    this.queuedIntents.set(continuationId, false)
    this.autoContinuations.set(continuationId, {
      reason: verdict.reason, sourceTurnId: verdict.sourceTurnId, runId: verdict.runId, round: verdict.round,
    })
    this.deps.onRuntimeChange?.()
  }

  /**
   * CR-3 收尾轮（设计 §6.8；2026-12-19 用户裁决 Q-CR5 默认开启）：有原因码的自动止损之后追加一轮，只交代
   * 不续跑。与续轮同一入队通道（新 turnId + 叙事 + user 事件全部落链，经 FIFO 泵执行）。收尾叙事记下
   * 原因码 / 说明 / 成因 / 可续成因——收尾轮收口后 checkpointDecide 沿用它落 stopped（不变量 4：不再续轮，
   * 也不再出第二个收尾轮）。
   */
  private enqueueWrapup(verdict: StopVerdict): void {
    const continuationId = 'T' + String(++this.turnSeq)
    this.log.append('runtime', 'system', verdict.sourceTurnId, {
      type: 'turn/continuation',
      outcome: 'wrapup',
      runId: verdict.runId,
      round: verdict.round + 1,
      sourceTurnId: verdict.sourceTurnId,
      continuationTurnId: continuationId,
      reason: verdict.reason,
      code: verdict.code,
      message: verdict.message,
      cause: verdict.cause,
      attempt: verdict.round + 1,
      maxAttempts: verdict.budget.rounds.max,
      progress: verdict.progress,
      budget: verdict.budget,
      summary: verdict.summary,
    })
    // 收尾 user 事件 = 内核回合契约要求的一条已落链 user 事件；meta.source 让渲染层把它与人的消息区分
    this.log.append('user', 'user', continuationId, wrapupPrompt(verdict.message), {
      source: 'wrapup', runId: verdict.runId, round: verdict.round + 1,
    })
    this.queuedIntents.set(continuationId, false)
    this.autoContinuations.set(continuationId, {
      reason: verdict.reason, sourceTurnId: verdict.sourceTurnId, runId: verdict.runId, round: verdict.round + 1, stop: verdict,
    })
    this.deps.onRuntimeChange?.()
  }

  /**
   * 止损叙事：code / message = 止损原因码与说明（预算 / 无进展 / 拒绝熔断 / 重试用尽 / 用户停止 / 开关关闭）；
   * 续轮中途以不可续成因收口时无 code，只有 cause（收口事实）。审计与渲染都读这两个字段，
   * 不读预约时的旧成因。CR-3：带收口汇总（R7）。
   */
  private stopRun(verdict: StopVerdict): void {
    this.log.append('runtime', 'system', verdict.sourceTurnId, {
      type: 'turn/continuation',
      outcome: 'stopped',
      runId: verdict.runId,
      round: verdict.round,
      sourceTurnId: verdict.sourceTurnId,
      reason: verdict.reason,
      cause: verdict.cause,
      ...(verdict.code ? { code: verdict.code, message: verdict.message } : {}),
      attempt: verdict.round,
      maxAttempts: verdict.budget.rounds.max,
      progress: verdict.progress,
      budget: verdict.budget,
      summary: verdict.summary,
    })
    this.deps.onRuntimeChange?.()
    this.notifyRunTerminal(verdict.runId, verdict.sourceTurnId, 'stopped')
  }

  /** 止损叙事的收口汇总：从「续轮」裁决转「止损」的两处（强制压缩失败 / 退避等待中被停止）现场取 Run 事实 */
  private summaryOf(turnId: string): ClosingSummary {
    return runOf(this.log.events as unknown as readonly SessionEventDTO[], turnId).summary
  }

  /**
   * CR-2（设计 §6.9 的末检查点）：Run 正常收口落 finished 叙事——末轮的步数 / 调用 / 待办 / 预算在链上有了
   * 落点，段头与收口汇总（CR-3）不必从别处推断。只在多轮 Run 上落：单轮即结束的普通回合链形态不变
   * （runClosing 返回 null）；止损走 stopped（自带 progress），不在此列。
   * VB 批：acceptance 给出 = 验收路径（通过 / 确定性跳过 / 人工按现状收口）——单轮 Run 也落 finished
   * （验收闭合本身成为终态锚点，§7.2 与 DL 批衔接），叙事带可选键 acceptance（旧 reader 忽略未知键）。
   */
  private finishRun(turnId: string, settings: ContinuationSettings, acceptance?: { specHash: string; verdictSeq: number; attempts: number; skipped?: boolean; overridden?: boolean }): void {
    const events = this.log.events as unknown as readonly SessionEventDTO[]
    const closing = runClosing(events, turnId, settings.budget, Date.now(), acceptance ? { force: true } : {})
    if (closing) {
      this.log.append('runtime', 'system', turnId, {
        type: 'turn/continuation',
        outcome: 'finished',
        runId: closing.run.runId,
        round: closing.run.round,
        sourceTurnId: turnId,
        attempt: closing.run.round,
        maxAttempts: settings.budget.maxRounds,
        progress: closing.progress,
        budget: closing.budget,
        summary: closing.run.summary,
        ...(acceptance ? { acceptance } : {}),
      })
    }
    // DL 批（DL §7②）：收口层终态回调（单轮无叙事的 Run 也触发——对账纯函数读链自判终态）
    this.notifyRunTerminal(closing ? closing.run.runId : runOf(events, turnId).runId, turnId, 'finished')
  }

  /** DL 批：Run 终态回调（回调异常不破坏收口——与 onTurnClosed 同纪律） */
  private notifyRunTerminal(runId: string, turnId: string, outcome: 'finished' | 'stopped'): void {
    try {
      this.deps.onRunTerminal?.(runId, turnId, outcome)
    } catch (err) {
      console.error('[host] onRunTerminal 回调异常：', err instanceof Error ? err.message : err)
    }
  }

  // ────────────── VB 批：收口包装层（入口守卫 / 验收门 / 边界 hold）──────────────
  //
  // 分层（设计 §3）：L0 边界门控 boundaryGate（纯函数，零模型调用）回答「此刻允不允许进入验收 / 自动续轮」；
  // 确定性跳过回答「这个任务需不需要模型验收」；L2 verifier 子代理只在前两者放行后才产出 verdict。三层类型
  // 彻底分离——边界未就绪在任何路径上都不会被翻译成 pass。

  /**
   * checkpointDecide 输出的宿主包装（§3.2 / §7.1）：只处理裁决面的三种输出，不改裁决面内部判据。
   *  - continue → PG-1 → 入口守卫（**所有 Run**——VB2 批用户令「非验收 Run 入口守卫 R3/R4」：mode continuation 只补
   *    安全缺口 R3 等人 / R4 链残缺，不收紧已拍板的 FIFO；边界就绪时与原路径逐字节一致）→ scheduleRound；
   *  - stop    → 原样（CR-3 收尾轮的 pendingBefore / queuePaused 守卫不动）；
   *  - finish  → armed 且 close.reason === 'completed' 且非 C7 引导回合 → 验收门；否则原 finishRun 路径。
   * 未 armed 的 Run 链形态与 0.38.0 一致（除 PG-1 / PG-2，以及 R3 / R4 命中时的 hold / 止损叙事——那正是本批补的缺口）。
   */
  private applyCheckpoint(close: TurnCloseFact | null, verdict: Verdict | null, pendingBefore: number, settings: ContinuationSettings): void {
    if (!close) return
    // 活动 hold 的锚回合之后又有非引导回合收口 = 现场已被新回合接管（人类消息 / 另一个 Run）——hold 让位。
    // C7 引导回合是验收门自己等的那条送达，不算接管
    this.releaseStaleBoundaryHold(close)
    const armed = this.acceptanceArmed()
    if (verdict?.kind === 'continue') {
      // PG-1（VB 设计 §4.5）：暂停位已置（用户在收口间隙点过【停止】，而本回合仍以 completed /
      // max-steps 收口）时不排自动续轮——续轮是自动回合，排进暂停队列会悬挂到未来某次【继续队列】
      // 才引爆（与 CR-3 收尾轮的 !queuePaused 保护同口径）。改判止损：复用 user-stopped 原因码与
      // 说明（不新增 StopCode，既有穷尽 switch 不破），不出收尾轮（用户的决定，不烧请求）。
      if (this.queuePaused) {
        this.stopRun({
          ...verdict,
          kind: 'stop',
          code: 'user-stopped',
          message: USER_STOPPED_MESSAGE,
          cause: close.detail || close.reason || 'unknown',
          wrapup: false,
          summary: this.summaryOf(verdict.sourceTurnId),
        })
      } else {
        // 入口守卫（mode continuation）对所有自动续轮生效：只补安全缺口（R3 等人 / R4 链残缺），不收紧已拍板的
        // FIFO 行为——边界就绪 = proceed = 原 scheduleRound；等人边界不塞自动回合（Strands goal.py:41 教训）
        this.guardContinuation(close, verdict)
      }
    } else if (verdict?.kind === 'stop') {
      if (verdict.wrapup && pendingBefore === 0 && !this.queuePaused) {
        this.enqueueWrapup(verdict)
      } else {
        this.stopRun(verdict)
      }
    } else if (verdict?.kind === 'finish') {
      // 验收门只卡在「模型自然收尾」候选点（Q-VB-1）：close.reason 须为 completed——单轮被停止 / 出错 /
      // 截断的 finish 不是验收时点；C7 引导回合是独立回合，不属任何验收 Run
      if (armed && close.reason === 'completed' && !this.isNoticeTurn(close.turnId)) {
        this.enterAcceptance(close, settings)
      } else {
        this.finishRun(close.turnId, settings)
      }
    }
  }

  /** Run 未收口的三种宿主态（无内核回合也算）：回合在跑 / 验收在途 / 边界 hold */
  private runInFlight(): boolean {
    return this.busy || this.acceptanceInFlight !== null || this.boundaryHold !== null
  }

  /** OR-A1：优雅收口轮询判据（公开面——shutdown.drainForShutdown 据此判在途；与 runtimeState.phase 同源） */
  isInFlight(): boolean {
    return this.runInFlight()
  }

  /** 空闲且无泵在跑时起泵（异步路径——验收结算 / hold 重算——入队后用；收口段内泵自会接续，不重复起） */
  private kickPump(): void {
    if (!this.chainActive && !this.queuePaused) void this.pump()
  }

  /** armed = 验收开启且有契约来源（Q-VB-6：无契约不验收） */
  private acceptanceArmed(): boolean {
    return this.continuationSettings().acceptance.enabled && this.specSource() !== null
  }

  /**
   * 契约来源（§5.1 三级优先级）：第 1 级会话显式 > 第 2 级技能随附 GOALS.md > 第 3 级工作区默认 `.car/GOALS.md`。
   * 文件类来源（第 2 / 3 级）须工作区验收开关开启（VB2 批——工作区内容不能自己决定要不要跑验收）。
   * 读取抛错 = 来源不可用（kind:'error'，验收门 fail-closed 交人；不按无契约放行）。
   */
  private specSource(): { kind: SpecSourceKind; content: string; refs?: string[] } | { kind: 'error'; message: string } | null {
    try {
      const explicit = this.deps.acceptanceSpecText?.() ?? null
      if (explicit && explicit.trim()) return { kind: 'explicit', content: explicit }
      if (this.deps.workspaceAcceptanceEnabled?.() ?? false) {
        const skill = this.skillSpecSource()
        if (skill) return skill
        const ws = this.deps.workspaceGoals?.() ?? null
        if (ws && ws.trim()) return { kind: 'workspace', content: ws }
      }
      return null
    } catch (err) {
      return { kind: 'error', message: `契约来源读取失败：${err instanceof Error ? err.message : String(err)}` }
    }
  }

  /**
   * 第 2 级：当前活跃引用的技能（链上 capability add/remove 收敛——activeSkillRefsOf）里随附 GOALS.md 的那些。
   * 单技能 = 原文原样冻结（contentHash 即该文件哈希，可回溯）；多技能 = 取并集合并（composeSkillSpec）。
   */
  private skillSpecSource(): { kind: 'skill'; content: string; refs: string[] } | null {
    if (!this.deps.skillGoals) return null
    const parts: SkillSpecPart[] = []
    for (const id of activeSkillRefsOf(this.knownEvents())) {
      const content = this.deps.skillGoals(id)
      if (content && content.trim()) parts.push({ skillId: id, content })
    }
    if (parts.length === 0) return null
    return { kind: 'skill', content: parts.length === 1 ? parts[0]!.content : composeSkillSpec(parts), refs: parts.map((p) => p.skillId) }
  }

  /** 链上本 Run 的冻结契约（acceptance/spec——Run 内至多一份；执行者中途改 GOALS.md 不影响本 Run） */
  private frozenSpecOf(runId: string): { specId: string; content: string; contentHash: string; sourceKind: string; sourceRef?: string; seq: number } | null {
    const events = this.knownEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!
      if (!isPayloadType(e, 'acceptance/spec')) continue
      const p = payloadOfEvent(e)
      if (p['runId'] !== runId) continue
      return {
        specId: String(p['specId'] ?? ''),
        content: typeof p['content'] === 'string' ? p['content'] : '',
        contentHash: String(p['contentHash'] ?? ''),
        sourceKind: String(p['sourceKind'] ?? ''),
        ...(typeof p['sourceRef'] === 'string' && p['sourceRef'] ? { sourceRef: p['sourceRef'] } : {}),
        seq: e.seq,
      }
    }
    return null
  }

  /** 本 Run 的验收契约：链上已冻结的优先（防「执行者改考卷」），未冻结 = 现读来源解析 */
  private specForRun(run: RunFact):
    | { frozen: boolean; spec: AcceptanceSpec; content: string; specId: string; specHash: string; sourceKind: string; sourceRef?: string }
    | { error: string } {
    const fr = this.frozenSpecOf(run.runId)
    if (fr) {
      const r = parseAcceptanceSpec(fr.content)
      return r.ok
        ? { frozen: true, spec: r.spec, content: fr.content, specId: fr.specId, specHash: fr.contentHash, sourceKind: fr.sourceKind, ...(fr.sourceRef ? { sourceRef: fr.sourceRef } : {}) }
        : { error: `链上冻结的契约无法解析：${r.error}` }
    }
    const src = this.specSource()
    if (!src) return { error: '无契约来源' }
    if (src.kind === 'error') return { error: src.message }
    const r = parseAcceptanceSpec(src.content)
    return r.ok
      ? {
        frozen: false, spec: r.spec, content: src.content, specId: 'AS-' + run.runId, specHash: specHashOf(src.content), sourceKind: src.kind,
        ...(src.refs && src.refs.length ? { sourceRef: src.refs.join(',') } : {}),
      }
      : { error: `验收契约无法解析：${r.error}` }
  }

  /** C7 引导回合（user 事件带完成通知前缀）——独立回合，不属任何验收 Run */
  private isNoticeTurn(turnId: string): boolean {
    const e = this.knownEvents().find((x) => x.kind === 'user' && x.turnId === turnId)
    return isC7NoticeText(e?.payload)
  }

  private turnEndOf(turnId: string): SessionEventDTO | undefined {
    const events = this.knownEvents()
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!
      if (e.kind === 'turnEnd' && e.turnId === turnId) return e
    }
    return undefined
  }

  private closeFactOfTurn(turnId: string): TurnCloseFact | null {
    return closeFactOf(this.turnEndOf(turnId))
  }

  /** 同一同步 tick 采集的只读探针（§4.2 / §6.1——值拷贝；queuedTurns 沿 pendingSteerTurns 口径） */
  private boundaryProbes(): BoundaryProbes {
    const events = this.knownEvents()
    const userBy = new Map<string, SessionEventDTO>()
    for (const e of events) if (e.kind === 'user') userBy.set(e.turnId, e)
    const queuedTurns: QueuedTurnFact[] = this.queuedTurns().map((t) => {
      const source = userSourceOf(userBy.get(t.turnId))
      return { turnId: t.turnId, seq: t.seq, text: t.text, ...(source ? { source } : {}) }
    })
    const tail = this.log.events[this.log.events.length - 1]
    return {
      queuedTurns,
      abortSignalAborted: this.abort.aborted,
      queuePaused: this.queuePaused,
      chainActive: this.chainActive,
      questionWaiterCount: this.questionWaiters.size,
      authzWaiterCount: this.deps.pendingAuthzFor ? this.deps.pendingAuthzFor(this.sessionId).length : null,
      pendingWakeCount: this.deps.pendingWakeCount?.() ?? 0,
      lastEventSeq: tail ? tail.seq : 0,
      acceptanceInFlightToken: this.acceptanceInFlight?.token ?? null,
    }
  }

  /** 守卫 stop → 止损裁决（守卫的 queue-paused 落无原因码 + 说明——PG-1 口径；其余沿用既有原因码） */
  private hostStop(close: TurnCloseFact, d: Extract<BoundaryGateDecision, { kind: 'stop' }>, settings: ContinuationSettings): StopVerdict {
    if (d.code === 'broken-boundary') return hostStopVerdict(this.knownEvents(), close, 'broken-boundary', settings, Date.now(), { message: d.message })
    if (d.code === 'queue-paused') return hostStopVerdict(this.knownEvents(), close, null, settings, Date.now(), { message: d.message })
    return hostStopVerdict(this.knownEvents(), close, 'user-stopped', settings, Date.now(), { message: USER_STOPPED_MESSAGE })
  }

  /** 入口守卫（mode continuation，§4.1-1）：CR-1 continue 入队之前——只补安全缺口，不收紧已拍板的 FIFO 行为 */
  private guardContinuation(close: TurnCloseFact, verdict: ContinueVerdict): void {
    const settings = this.continuationSettings()
    const d = boundaryGate(this.knownEvents(), close, this.boundaryProbes(), { mode: 'continuation', holdMaxMs: BOUNDARY_HOLD_MAX_MS, detachTasks: false })
    if (d.kind === 'proceed') {
      this.scheduleRound(verdict)
      this.kickPump()
      return
    }
    if (d.kind === 'stop') {
      this.stopRun(this.hostStop(close, d, settings))
      return
    }
    this.enterBoundaryHold(d, 'continuation', close, () => this.reDecide(close))
  }

  /** 入口守卫 hold 解除后重算检查点——hold 期间墙钟预算照算，不拿收口时刻的旧裁决入队 */
  private reDecide(close: TurnCloseFact): void {
    const settings = this.continuationSettings()
    const v = checkpointDecide(this.knownEvents(), close, settings, Date.now(), this.deps.retryableErrorCodes)
    if (v.kind === 'continue') this.guardContinuation(close, v)
    else this.applyCheckpoint(close, v, this.queuedTurns().length, settings)
  }

  /** R6 前置：验收前先同步 flush C7 缓冲（deps 异常不破坏收口） */
  private flushWakesSafely(): void {
    try {
      this.deps.flushWakesBeforeDecision?.()
    } catch (err) {
      console.error('[host] 验收前完成引导 flush 异常（守卫照常裁决）：', err instanceof Error ? err.message : err)
    }
  }

  /**
   * R6 前置②：autoWakeup 关（缺省）时服务层根本不缓冲完成通知——验收门自己补一条 C7 引导（与 C7 同文案形态，
   * 模型按同一方式处理），让完成事实先经引导回合送达。验收门是 opt-in 路径：开关管的是「提醒档」，
   * 「后台结果未送达不评半成品」是验收自己的洁净前提。
   */
  private injectRunNotices(run: RunFact): void {
    const undelivered = runBackgroundFacts(this.knownEvents(), run).bash.filter((b) => b.exitSeq !== null && !b.notified && !b.stopped)
    if (undelivered.length === 0) return
    const lines = undelivered.map((b) => `${b.taskId}（exit ${b.exitCode ?? '信号'}）`).join('；')
    this.steer(`${C7_NOTICE_PREFIX} ${undelivered.length === 1 ? '后台任务' : `${undelivered.length} 个后台任务`}已完成：${lines}。如需结果请用 bash_output（参数 taskId）读取其尾部输出，再按任务语义继续。`)
  }

  /**
   * 验收门（§3.2 的 ①~⑤）。close = 被验收的自然收口回合（hold 期间可早于链尾——以它为锚重入）。
   * 全程不占内核回合：verifier 在跑时句柄空闲，用户消息照常执行——§6.3 的 superseded 由此而来。
   * 链序：acceptance/spec（冻结）→ acceptance/skip ｜ subagent/spawn(判据 + specHash) → 子链取证 →
   * subagent/join → acceptance/verdict → finished / scheduled(acceptance-retry) / stopped。
   */
  private enterAcceptance(close: TurnCloseFact, settings: ContinuationSettings): void {
    if (this.closed) return
    const events = this.knownEvents()
    const run = runOf(events, close.turnId)
    this.flushWakesSafely()
    const contract = this.specForRun(run)
    if ('error' in contract) {
      // 契约坏形态 / 来源读取失败 = fail-closed 交人（不猜契约，也不按无契约放行）
      this.stopRun(hostStopVerdict(events, close, 'acceptance-paused', settings, Date.now(), { message: `验收契约不可用（${contract.error}）——已暂停，等待人工处理` }))
      return
    }
    const { spec } = contract
    if (!spec.detachTasks) this.injectRunNotices(run)
    // ① 验收边界守卫
    const decision = boundaryGate(this.knownEvents(), close, this.boundaryProbes(), { mode: 'acceptance', holdMaxMs: settings.acceptance.holdMaxMs, detachTasks: spec.detachTasks })
    if (decision.kind === 'stop') {
      this.stopRun(this.hostStop(close, decision, settings))
      return
    }
    if (decision.kind === 'hold') {
      this.enterBoundaryHold(decision, 'acceptance', close, () => this.enterAcceptance(close, this.continuationSettings()))
      return
    }
    // ③ 冻结契约（判据先行；contentHash = 规范化后的 sha256，createdSeq = 进入验收门时的收口 seq）
    const closeSeq = this.turnEndOf(close.turnId)?.seq ?? this.log.events[this.log.events.length - 1]!.seq
    if (!contract.frozen) {
      this.log.append('runtime', 'system', close.turnId, {
        type: 'acceptance/spec',
        specId: contract.specId,
        runId: run.runId,
        sourceTurnId: close.turnId,
        sourceKind: contract.sourceKind,
        ...(contract.sourceRef ? { sourceRef: contract.sourceRef } : {}),
        content: contract.content,
        contentHash: contract.specHash,
        createdSeq: closeSeq,
      })
    }
    const attempt = this.acceptanceAttemptOf(run, close.turnId)
    const acceptanceKey = acceptanceKeyOf(run.runId, close.turnId, contract.specHash, attempt)
    // ② 确定性跳过（纯问答：零写入 + 未声明交付物 + 契约不要求测试证据）——不调模型
    const skip = acceptanceSkipOf(run, spec)
    if (skip) {
      const ev = this.log.append('runtime', 'system', close.turnId, {
        type: 'acceptance/skip', runId: run.runId, acceptanceKey, sourceTurnId: close.turnId,
        specId: contract.specId, specHash: contract.specHash, reason: skip.reason,
      })
      this.finishRun(close.turnId, settings, { specHash: contract.specHash, verdictSeq: ev.seq, attempts: attempt, skipped: true })
      return
    }
    // 幂等重放（§6.2）：同 key 的结论已在链上——不重调模型（其后果在落链当时已执行）
    if (this.verdictOfKey(acceptanceKey)) return
    // ④ 证据组装 + 派生验收器（宿主发起；计入并发上限，不占模型扇出累计名额——Q-VB-5 案 A）
    const specSeq = this.frozenSpecOf(run.runId)?.seq ?? closeSeq
    const key = { runId: run.runId, acceptanceKey }
    const inFlight: AcceptanceInFlight = {
      token: this.acceptanceToken, runId: run.runId, close, specId: contract.specId, specHash: contract.specHash, spec,
      attempt, acceptanceKey, subagentId: `SA-acc-${run.runId}-${attempt}`, spawnSeq: -1, specSeq, verifySeq: -1,
      pack: buildEvidencePack(this.knownEvents(), { turnId: close.turnId, seq: closeSeq }, spec), failInput: null, verifyAbort: null,
    }
    if (!this.subagents) {
      this.landAcceptanceError(inFlight, '验收器未装配（子代理面缺席）')
      return
    }
    // ④′ VB2 批二：契约声明了 verify.commands 且执行器已装配 → 先在影子副本独立重跑（异步阶段，全程不占内核回合）；
    // 证据并入后再派验收器。未声明 / 未装配 = 批一口径直接派生
    if (spec.verify.commands.length > 0 && this.deps.verifyRunner) {
      this.startVerifyPhase(inFlight)
      return
    }
    this.spawnVerifier(inFlight)
  }

  /** ④ 派生验收器：证据包（可含影子副本验证事实）→ spawn(verifier) → join → 结算 */
  private spawnVerifier(fl: AcceptanceInFlight): void {
    if (this.closed) return
    if (!this.subagents) {
      this.landAcceptanceError(fl, '验收器未装配（子代理面缺席）')
      return
    }
    const { spec } = fl
    const runner = this.deps.verifyRunner
    // verify_read 只在契约声明了 verify.commands 时有证据可读（否则工具在场但调用即报「没有影子副本验证证据」）
    const evidenceDir = runner && spec.verify.commands.length > 0 ? path.join(runner.evidenceRoot, safeSegment(fl.runId), fl.specHash) : null
    fl.pack = buildEvidencePack(this.knownEvents(), { turnId: fl.close.turnId, seq: this.turnEndOf(fl.close.turnId)?.seq ?? fl.specSeq }, spec, { runId: fl.runId, acceptanceKey: fl.acceptanceKey })
    try {
      this.subagents.spawn(verifierPrompt(spec, fl.specId, fl.specHash, fl.pack), fl.subagentId, 'verifier', { exemptCumulative: true, verifyEvidenceDir: evidenceDir })
    } catch (err) {
      this.landAcceptanceError(fl, `验收器派生失败：${err instanceof Error ? err.message : String(err)}`)
      return
    }
    const spawnEv = this.knownEvents().find((e) => isPayloadType(e, 'subagent/spawn') && payloadOfEvent(e)['subagentId'] === fl.subagentId)
    fl.spawnSeq = spawnEv?.seq ?? this.log.events[this.log.events.length - 1]!.seq
    this.acceptanceInFlight = fl
    this.sideWork = { label: '验收中…', since: Date.now() }
    this.deps.onRuntimeChange?.()
    void this.subagents.join(fl.subagentId).then(
      (joined) => this.settleAcceptance(fl, joined.ok ? null : `验收器未正常收口：${joined.note || joined.reason}`),
      (err) => this.settleAcceptance(fl, `验收器汇合异常：${err instanceof Error ? err.message : String(err)}`),
    )
  }

  /**
   * ④′ 影子副本验证阶段（VB2 批二，设计 §5.2 批二）：链序 acceptance/spec → acceptance/run(start) → [副本 + 逐条授权
   * + 执行 + 指纹复核] → acceptance/run(end) → subagent/spawn … 命令授权逐条过会话策略 / 命令安全规则 / 人审门
   * （与模型 bash_run 同口径——只读策略不执行、deny 硬拒、ask 弹卡）；输出原文不进链（尾部脱敏后随证据包）。
   */
  private startVerifyPhase(fl: AcceptanceInFlight): void {
    const runner = this.deps.verifyRunner!
    const ctl = verifyAbortController()
    fl.verifyAbort = ctl.abort
    this.acceptanceInFlight = fl
    this.sideWork = { label: '影子副本验证中…', since: Date.now() }
    const startedAt = Date.now()
    this.log.append('runtime', 'system', fl.close.turnId, {
      type: 'acceptance/run', phase: 'start', runId: fl.runId, acceptanceKey: fl.acceptanceKey, sourceTurnId: fl.close.turnId,
      specId: fl.specId, specHash: fl.specHash, startedAt,
      commands: fl.spec.verify.commands.map((c) => ({ id: c.id, command: redact(c.run).redacted })),
    })
    fl.verifySeq = this.log.events[this.log.events.length - 1]!.seq
    this.deps.onRuntimeChange?.()
    const evidenceDir = path.join(runner.evidenceRoot, safeSegment(fl.runId), fl.specHash)
    const shadowDir = path.join(runner.shadowRoot, `${safeSegment(fl.runId)}-${startedAt.toString(36)}`)
    let plan: VerifyPlanItem[]
    try {
      plan = planVerifyCommands(fl.spec.verify.commands)
    } catch (err) {
      // 计划护栏违规（条数 / 长度 / 时限 / id）= 一条不跑，如实落 error 交人
      this.onVerifyDone(fl, { outcome: 'error', shadow: null, commands: [], workspaceUnchanged: true, changedPaths: [], startedAt, finishedAt: Date.now(), note: err instanceof Error ? err.message : String(err) }, evidenceDir)
      return
    }
    void runVerifyCommands(plan, {
      workspaceRoot: this.workspaceRoot,
      shadowDir,
      evidenceDir,
      signal: ctl.signal,
      authorize: (item, index) => this.authorizeVerifyCommand(fl, item, index),
    }).then(
      (res) => this.onVerifyDone(fl, res, evidenceDir),
      (err) => this.onVerifyDone(fl, { outcome: 'error', shadow: null, commands: [], workspaceUnchanged: true, changedPaths: [], startedAt, finishedAt: Date.now(), note: `执行器异常：${err instanceof Error ? err.message : String(err)}` }, evidenceDir),
    )
  }

  /**
   * 验证命令授权（与模型 bash_run 的 authorize ⓪ / ⓪⁴ 同口径，审计落父链）：
   *  只读策略 → 不执行；本会话已按命令粒度批准过 → 放行；命令安全规则 deny → 拒、allow → 放行；ask 档命中的规则
   *  全部已有会话级豁免 → 放行；未命中规则且策略「会话内放行」→ 放行；其余 → 人审门（'session' 决议 = 该命令本会话免问）。
   */
  private async authorizeVerifyCommand(fl: AcceptanceInFlight, item: VerifyPlanItem, index: number): Promise<'allow' | 'deny' | 'skip'> {
    if (this.policy === 'readonly') return 'skip'
    if (this.verifyCommandGrants.has(item.command)) return 'allow'
    const cd = this.commandSecurity?.decide(item.command) ?? null
    const req = (tag: string) => ({ authorizationId: `${this.sessionId}:${fl.runId}:verify-command:${tag}:${index}`, actor: 'user' as const, capability: 'fs-write' as const, resource: item.command })
    if (cd?.tier === 'deny') {
      this.authz.decideByRule(req(`rule:${cd.rule.id}`), { decision: 'DENIED', reason: `command-rule:${cd.rule.id} deny（verify-runner 影子副本验证）` })
      return 'deny'
    }
    if (cd?.tier === 'allow') {
      this.authz.decideByRule(req(`rule:${cd.rule.id}`), { decision: 'APPROVED', reason: `command-rule:${cd.rule.id} allow（verify-runner 影子副本验证）` })
      return 'allow'
    }
    const askRules = cd?.askRules ?? []
    if ((cd && askRules.every((r) => this.commandGrants.has(r.id))) || (!cd && this.policy === 'session')) {
      this.authz.decideBySessionPolicy({ ...req('policy'), resource: item.command })
      return 'allow'
    }
    const ok = await this.humanGate(
      { id: `verify-${index}`, tool: 'bash_run', args: { command: item.command } },
      'fs-write',
      item.command,
      `${this.sessionId}:${fl.runId}:verify-command:ask:${index}`,
      () => {
        for (const r of askRules) this.commandGrants.add(r.id)
        this.verifyCommandGrants.add(item.command)
      },
      { reason: ASK_WHY.verifyCommand, ...(askRules.length ? { commandRules: askRules.map((r) => ({ id: r.id, ...(r.note ? { note: r.note } : {}), ...(this.commandGrants.has(r.id) ? { granted: true } : {}) })) } : {}) },
    )
    return ok ? 'allow' : 'deny'
  }

  /** ④′ 影子副本验证结束：落 acceptance/run(end)（输出不进链）→ 取代检查 → 并入证据派生验收器 */
  private onVerifyDone(fl: AcceptanceInFlight, res: VerifyRunResult, evidenceDir: string): void {
    fl.verifyAbort = null
    if (this.closed) return // store 已关不落链；重启后由 recoverAcceptanceAfterRestart 补 interrupted
    const supersede: AcceptanceSupersede | null =
      this.acceptanceToken !== fl.token ? this.acceptanceSupersede ?? 'token-stale' : this.humanTakeoverAfter(fl.verifySeq) ? 'human-first' : null
    const commands = res.commands.map((c) => ({
      id: c.id, command: redact(c.command).redacted, outcome: c.outcome, exitCode: c.exitCode, durationMs: c.durationMs,
      outputBytes: c.outputBytes, truncated: c.truncated, logFile: c.logFile,
      outputTail: c.tail ? redact(c.tail).redacted.slice(-OUTPUT_TAIL_MAX_CHARS) : null,
    }))
    const run = { outcome: res.outcome, shadow: res.shadow, workspaceUnchanged: res.workspaceUnchanged, changedPaths: res.changedPaths, note: res.note, commands }
    this.log.append('runtime', 'system', fl.close.turnId, {
      type: 'acceptance/run', phase: 'end', runId: fl.runId, acceptanceKey: fl.acceptanceKey, sourceTurnId: fl.close.turnId,
      specId: fl.specId, specHash: fl.specHash, outcome: res.outcome, run,
      evidenceDir: `acceptance-evidence/${safeSegment(fl.runId)}/${fl.specHash}`,
      startedAt: res.startedAt, finishedAt: res.finishedAt,
      ...(supersede ? { superseded: true, supersedeReason: supersede } : {}),
    })
    void writeVerifyManifest(evidenceDir, { runId: fl.runId, acceptanceKey: fl.acceptanceKey, specId: fl.specId, specHash: fl.specHash, ...run, startedAt: res.startedAt, finishedAt: res.finishedAt }).catch(() => undefined)
    if (this.acceptanceInFlight === fl) {
      this.acceptanceInFlight = null
      if (!this.boundaryHold) this.sideWork = null
    }
    this.deps.onRuntimeChange?.()
    // 等着「验收在途」的 hold（另一个 Run 的验收门）以本阶段结束为唤醒源
    queueMicrotask(() => this.reevaluateBoundaryHold())
    if (supersede) {
      // 杀父级联之外的用户停止（停的是别的在跑回合）：镜像批一「验收器被用户停止中断」——挂起交人，可【重试验收】；
      // stopped-final / override = Run 已收口，不再追加；human-first = 用户已接管，旧 Run 不留终态（批一同口径）
      if (supersede === 'user-stopped') {
        const ev = this.log.append('runtime', 'system', fl.close.turnId, {
          type: 'acceptance/verdict', runId: fl.runId, acceptanceKey: fl.acceptanceKey, sourceTurnId: fl.close.turnId,
          attempt: fl.attempt, specId: fl.specId, specHash: fl.specHash, subagentId: fl.subagentId, outcome: 'interrupted',
          note: '影子副本验证在途时用户停止了另一回合——验收未完成', superseded: true, supersedeReason: supersede,
        })
        this.pauseRun(fl, ev.seq, { outcome: 'error', detail: '影子副本验证被用户停止中断' })
      }
      return
    }
    // 幂等：验证期间链上已有同 key 结论（重启恢复竞态）→ 不再派生
    if (this.verdictOfKey(fl.acceptanceKey)) return
    this.spawnVerifier(fl)
  }

  /** 验收调用序号（§5.4 / §6.2）：已预约的反馈续轮数与本收口回合已有 verdict 数取大——纯链派生，重启重放同值 */
  private acceptanceAttemptOf(run: RunFact, closeTurnId: string): number {
    return Math.max(acceptanceRetriesOf(this.knownEvents(), run), this.verdictCountOf(run.runId, closeTurnId))
  }

  private verdictCountOf(runId: string, closeTurnId: string): number {
    let n = 0
    for (const e of this.knownEvents()) {
      if (!isPayloadType(e, 'acceptance/verdict')) continue
      const p = payloadOfEvent(e)
      if (p['runId'] === runId && p['sourceTurnId'] === closeTurnId) n++
    }
    return n
  }

  private verdictOfKey(acceptanceKey: string): SessionEventDTO | undefined {
    return this.knownEvents().find((e) => isPayloadType(e, 'acceptance/verdict') && payloadOfEvent(e)['acceptanceKey'] === acceptanceKey)
  }

  /** spec 落链 / 派生之后是否有**人类**消息被执行或在队（自动续轮与 C7 引导不算；被撤回的不算）——§6.3-2 */
  private humanTakeoverAfter(seq: number): boolean {
    const events = this.knownEvents()
    const ended = new Set<string>()
    for (const e of events) if (e.seq > seq && e.kind === 'turnEnd') ended.add(e.turnId)
    const pending = new Set(this.queuedTurns().map((t) => t.turnId))
    for (const e of events) {
      if (e.seq <= seq || e.kind !== 'user') continue
      const source = userSourceOf(e)
      if (source === 'continuation' || source === 'wrapup' || isC7NoticeText(e.payload)) continue
      if (ended.has(e.turnId) || pending.has(e.turnId)) return true
    }
    return false
  }

  /** 验收器未能产出可解析的结论（派生失败 / 未正常收口）——如实落 error，挂起交人 */
  private landAcceptanceError(fl: AcceptanceInFlight, detail: string): void {
    const ev = this.log.append('runtime', 'system', fl.close.turnId, {
      type: 'acceptance/verdict', runId: fl.runId, acceptanceKey: fl.acceptanceKey, sourceTurnId: fl.close.turnId,
      attempt: fl.attempt, specId: fl.specId, specHash: fl.specHash, subagentId: fl.subagentId, outcome: 'error', detail,
    })
    this.pauseRun(fl, ev.seq, { outcome: 'error', detail })
  }

  /** ⑤ 验收结算：解析 → 语义硬校验 → 迟到 / 取代检查 → 落 verdict → 后续动作 */
  private settleAcceptance(fl: AcceptanceInFlight, failure: string | null): void {
    if (this.closed) return // store 已关不落链；重启后由 recoverAcceptanceAfterRestart 补 interrupted
    if (this.acceptanceInFlight === fl) this.acceptanceInFlight = null
    if (!this.boundaryHold) this.sideWork = null
    const events = this.knownEvents()
    let p: Record<string, unknown>
    if (failure) {
      p = { outcome: 'error', detail: failure }
    } else {
      const child = this.subagents?.childEvidence(fl.subagentId) ?? null
      const parsed = parseAcceptanceVerdict(child?.lastAssistantText ?? null)
      const v = validateAcceptanceVerdict(parsed, { pack: fl.pack, spec: fl.spec, readFiles: new Set((child?.readFiles ?? []).map((x) => normalizePathLexical(x))) }, events)
      if (v.ok) {
        p = { outcome: v.verdict.verdict, checks: v.verdict.checks, ...(v.verdict.feedback ? { feedback: v.verdict.feedback } : {}), ...(v.verdict.summary !== undefined ? { summary: v.verdict.summary } : {}) }
      } else if (v.kind === 'rejected-pass') {
        // 模型给了 pass 但契约要求的独立测试证据不在链上——驳回为 unverifiable；原输出与驳回理由都留痕
        p = { outcome: 'unverifiable', verdict: parsed?.verdict, checks: parsed?.checks ?? [], rejectedPassReason: v.rejectedPassReason, detail: v.detail }
      } else {
        p = { outcome: 'unparsed', detail: v.detail }
      }
    }
    const supersede: AcceptanceSupersede | null =
      this.acceptanceToken !== fl.token ? this.acceptanceSupersede ?? 'token-stale' : this.humanTakeoverAfter(fl.spawnSeq) ? 'human-first' : null
    const verdictSeq = this.log.append('runtime', 'system', fl.close.turnId, {
      type: 'acceptance/verdict', runId: fl.runId, acceptanceKey: fl.acceptanceKey, sourceTurnId: fl.close.turnId,
      attempt: fl.attempt, specId: fl.specId, specHash: fl.specHash, subagentId: fl.subagentId, ...p,
      ...(supersede ? { superseded: true, supersedeReason: supersede } : {}),
    }).seq
    if (supersede === 'user-stopped') {
      // 杀父级联把在途验收器一并中断（用户停的是当时在跑的新回合）——Run 不留在无终态的悬空里：挂起交人
      this.pauseRun(fl, verdictSeq, { outcome: 'error', detail: '验收器被用户停止中断' })
    } else if (!supersede) {
      this.landAcceptance(fl, verdictSeq, p)
    }
    this.deps.onRuntimeChange?.()
    // 等着「验收在途」的 hold（另一个 Run 的验收门）以在途结算为唤醒源
    queueMicrotask(() => this.reevaluateBoundaryHold())
  }

  /** verdict 落链后的 Run 动作（§5.4）——只在未被取代时调用 */
  private landAcceptance(fl: AcceptanceInFlight, verdictSeq: number, p: Record<string, unknown>): void {
    const events = this.knownEvents()
    const settings = this.continuationSettings()
    if (p['outcome'] === 'pass') {
      this.finishRun(fl.close.turnId, settings, { specHash: fl.specHash, verdictSeq, attempts: fl.attempt + 1 })
      return
    }
    if (p['outcome'] === 'fail') {
      // 反馈续轮用尽（attempt = 已用掉的反馈续轮数；缺省 2、硬顶 3）——不出收尾轮（Q-VB-4 案 A）
      if (fl.attempt >= settings.acceptance.retriesMax) {
        this.stopRun(hostStopVerdict(events, fl.close, 'acceptance-retry-exhausted', settings, Date.now(), { reason: 'acceptance-retry' }))
        return
      }
      const failed = (Array.isArray(p['checks']) ? (p['checks'] as AcceptanceCheck[]) : []).filter((c) => c && c.status === 'unmet').map((c) => `${c.id}：${c.evidence}`)
      fl.failInput = { feedback: typeof p['feedback'] === 'string' ? p['feedback'] : '', failed }
      this.landAcceptanceFail(fl)
      return
    }
    // unverifiable / unparsed / error：fail-closed 挂起交人（不判 pass、不自动续 actor、不扣重试名额）
    this.pauseRun(fl, verdictSeq, p)
  }

  /** 验收挂起叙事：说明按结论类型如实写，原 verdict 叙事在前不改写 */
  private pauseRun(fl: AcceptanceInFlight, verdictSeq: number, p: Record<string, unknown>): void {
    void verdictSeq
    const detail = typeof p['detail'] === 'string' ? p['detail'].slice(0, 200) : ''
    const summary = typeof p['summary'] === 'string' ? p['summary'].slice(0, 200) : ''
    const outcome = String(p['outcome'])
    const why =
      p['rejectedPassReason'] ? `模型判 pass 但被宿主驳回：${detail}`
        : outcome === 'unverifiable' ? `证据不足或无法核实${summary ? `：${summary}` : detail ? `：${detail}` : ''}`
          : outcome === 'unparsed' ? `验收结论无法解析${detail ? `：${detail}` : ''}`
            : `验收器未正常完成${detail ? `：${detail}` : ''}`
    this.stopRun(hostStopVerdict(this.knownEvents(), fl.close, 'acceptance-paused', this.continuationSettings(), Date.now(), { message: `验收未能给出通过结论（${outcome}）——${why}；已暂停，等待人工处理` }))
  }

  /** fail 的反馈续轮入队前过反馈落地守卫（§6.3 mode resume-after-verify）+ 预算重算（hold 可能等了很久） */
  private landAcceptanceFail(fl: AcceptanceInFlight): void {
    const events = this.knownEvents()
    const settings = this.continuationSettings()
    const input = fl.failInput ?? { feedback: '', failed: [] }
    // 验收重试计入 Run 原有总预算——不得成为突破预算的后门（§5.4）
    const verdict = acceptanceRetryVerdict(events, fl.close, settings, acceptanceRetryPrompt(input.feedback, input.failed, fl.specHash, fl.attempt + 1, settings.acceptance.retriesMax))
    if (verdict.kind === 'stop') {
      this.stopRun(verdict)
      return
    }
    const d = boundaryGate(events, fl.close, this.boundaryProbes(), { mode: 'resume-after-verify', holdMaxMs: settings.acceptance.holdMaxMs, detachTasks: fl.spec.detachTasks })
    if (d.kind === 'proceed') {
      this.scheduleRound(verdict)
      this.kickPump()
      return
    }
    if (d.kind === 'stop') {
      this.stopRun(this.hostStop(fl.close, d, settings))
      return
    }
    this.enterBoundaryHold(d, 'resume-after-verify', fl.close, () => this.landAcceptanceFail(fl))
  }

  // ── 边界 hold 生命周期（§4.4：事件驱动唤醒 + 预算兜底）──

  private enterBoundaryHold(d: Extract<BoundaryGateDecision, { kind: 'hold' }>, mode: BoundaryMode, close: TurnCloseFact, resume: () => void): void {
    const run = runOf(this.knownEvents(), close.turnId)
    const cur = this.boundaryHold
    // 幂等：同源回合 + 同 mode + 同码 = 最新链尾状态，不重复落叙事、不重复挂 timer
    if (cur && cur.close.turnId === close.turnId && cur.mode === mode && cur.code === d.code) {
      cur.resume = resume
      return
    }
    if (cur) this.releaseBoundaryHold(cur, cur.close.turnId === close.turnId ? 'changed' : 'superseded', d.code)
    const settings = this.continuationSettings()
    const now = Date.now()
    // 兜底上限只许更短不许突破 Run 墙钟预算——hold 期间预算照算，不能靠 hold 冻结时间绕过预算
    const holdMaxMs = mode === 'continuation' ? BOUNDARY_HOLD_MAX_MS : settings.acceptance.holdMaxMs
    const deadline = holdDeadlineMs(run, holdMaxMs, settings.budget.maxWallClockMs, now)
    const tail = this.log.events[this.log.events.length - 1]
    this.log.append('runtime', 'system', close.turnId, {
      type: 'turn/boundary-hold', runId: run.runId, sourceTurnId: close.turnId, mode, code: d.code,
      waitingOn: d.waitingOn, message: d.message, wake: d.wake, heldAtSeq: tail ? tail.seq : 0, wallClockDeadlineMs: deadline,
    })
    const hold: BoundaryHoldState = { code: d.code, mode, runId: run.runId, close, timer: null, waitingOn: d.waitingOn, resume }
    hold.timer = setTimeout(() => this.onBoundaryHoldTimeout(hold), Math.max(0, deadline - now))
    this.boundaryHold = hold
    this.sideWork = { label: HOLD_LABELS[d.code], since: now }
    this.deps.onRuntimeChange?.()
    // R6：完成引导已在队列里但没有泵在跑（空闲期 flush 只落链不起泵）——起泵消费；引导回合收口后 afterTurnClosed 重算
    if (d.code === 'background-result-undelivered') this.kickPump()
  }

  private releaseBoundaryHold(hold: BoundaryHoldState, reason: 'cleared' | 'changed' | 'superseded' | 'timeout' | 'restart', nextCode?: BoundaryHoldCode): void {
    if (hold.timer) clearTimeout(hold.timer)
    hold.timer = null
    if (this.boundaryHold === hold) {
      this.boundaryHold = null
      if (!this.acceptanceInFlight) this.sideWork = null
    }
    if (this.closed) return
    this.log.append('runtime', 'system', hold.close.turnId, {
      type: 'turn/boundary-release', runId: hold.runId, sourceTurnId: hold.close.turnId, mode: hold.mode, code: hold.code, reason,
      ...(nextCode ? { nextCode } : {}),
    })
  }

  /** 锚回合之后又有非引导回合收口 = 现场已被新回合接管——hold 让位（每个句柄同时至多一个活动 hold） */
  private releaseStaleBoundaryHold(close: TurnCloseFact): void {
    const hold = this.boundaryHold
    if (hold && hold.close.turnId !== close.turnId && !this.isNoticeTurn(close.turnId)) this.releaseBoundaryHold(hold, 'superseded')
  }

  /** 兜底到期仍未解除 → stopped（boundary-hold-timeout，wrapup:false）；入口守卫 hold 到期按当前墙钟重算（预算到期落预算码） */
  private onBoundaryHoldTimeout(hold: BoundaryHoldState): void {
    if (this.boundaryHold !== hold || this.closed) return
    const settings = this.continuationSettings()
    if (hold.mode === 'continuation') {
      const v = checkpointDecide(this.knownEvents(), hold.close, settings, Date.now(), this.deps.retryableErrorCodes)
      if (v.kind === 'stop') {
        this.releaseBoundaryHold(hold, 'timeout')
        this.stopRun(v)
        return
      }
    }
    this.releaseBoundaryHold(hold, 'timeout')
    const waiting = hold.waitingOn.length ? `：${hold.waitingOn.join('、')}` : ''
    this.stopRun(hostStopVerdict(this.knownEvents(), hold.close, 'boundary-hold-timeout', settings, Date.now(), { message: `等待边界解除超时（${hold.code}${waiting}）——已停止自动动作` }))
    this.deps.onRuntimeChange?.()
  }

  /**
   * 唤醒重算（事件驱动：bash/exit、subagent/join·exit·kill、respondQuestion、授权结算、resumeQueue、每次回合收口）。
   * 以 hold 的锚回合 + 最新现场重问守卫：同码 = 仍在等（幂等不动）；换码 = release(changed) + 新 hold；
   * 解除 = release(cleared) + resume；stop = release(cleared) + 止损。
   */
  private reevaluateBoundaryHold(): void {
    const hold = this.boundaryHold
    if (!hold || this.closed) return
    // 等着「验收在途」的 hold：在途结算路径（settleAcceptance 末尾）会再来重算
    if (hold.code === 'acceptance-in-flight' && this.acceptanceInFlight) return
    const settings = this.continuationSettings()
    const contract = this.specForRun(runOf(this.knownEvents(), hold.close.turnId))
    const detachTasks = 'error' in contract ? false : contract.spec.detachTasks
    const d = boundaryGate(this.knownEvents(), hold.close, this.boundaryProbes(), { mode: hold.mode, holdMaxMs: settings.acceptance.holdMaxMs, detachTasks })
    if (d.kind === 'hold' && d.code === hold.code) return
    this.releaseBoundaryHold(hold, d.kind === 'hold' ? 'changed' : 'cleared', d.kind === 'hold' ? d.code : undefined)
    if (d.kind === 'proceed') hold.resume()
    else if (d.kind === 'hold') this.enterBoundaryHold(d, hold.mode, hold.close, hold.resume)
    else this.stopRun(this.hostStop(hold.close, d, settings))
    this.deps.onRuntimeChange?.()
  }

  private bumpAcceptance(reason: AcceptanceSupersede): void {
    this.acceptanceToken++
    this.acceptanceSupersede = reason
  }

  /**
   * 停止覆盖在途验收 / 活动 hold（R1：用户停止 = Run 以 user-stopped 收口；不跑验收、不落 finished）。
   * 迟到的验收结论照常留痕（superseded / stopped-final），不驱动任何动作。
   */
  private stopAcceptanceByUser(): void {
    const fl = this.acceptanceInFlight
    const hold = this.boundaryHold
    const anchor = fl?.close ?? hold?.close
    if (!anchor) return
    if (hold) this.releaseBoundaryHold(hold, 'superseded')
    this.bumpAcceptance('stopped-final')
    if (fl) {
      this.acceptanceInFlight = null
      // VB2 批二：影子副本验证阶段——树杀在跑命令、清副本、终结其人审卡（requestId 前缀 = 会话:Run）
      if (fl.verifyAbort) {
        fl.verifyAbort()
        this.deps.cancelTurnAuthz?.(this.sessionId, fl.runId)
      }
      if (fl.spawnSeq >= 0) {
        try {
          this.subagents?.kill(fl.subagentId)
        } catch {
          // 已收口 / 不存在 = 无需终止（汇合 promise 自会返回，结算路径按 superseded 留痕）
        }
      }
    }
    this.sideWork = null
    this.stopRun(hostStopVerdict(this.knownEvents(), anchor, 'user-stopped', this.continuationSettings(), Date.now(), { message: USER_STOPPED_MESSAGE }))
    this.deps.onRuntimeChange?.()
  }

  /** 三键适用的 Run：最近一条验收挂起类止损（其后没有 finished / 新预约） */
  private pausedRunOf(runId: string): { closeTurnId: string; code: string } | null {
    let paused: { closeTurnId: string; code: string } | null = null
    for (const e of this.knownEvents()) {
      if (e.kind !== 'system') continue
      const p = payloadOfEvent(e)
      if (p['type'] !== 'turn/continuation' || p['runId'] !== runId) continue
      const outcome = p['outcome']
      if (outcome === 'stopped' && typeof p['code'] === 'string' && ACCEPTANCE_PAUSED_CODES.has(p['code'])) {
        paused = { closeTurnId: String(p['sourceTurnId'] ?? ''), code: p['code'] }
      } else if (outcome === 'finished' || outcome === 'scheduled' || outcome === 'wrapup') {
        paused = null
      }
    }
    return paused
  }

  /**
   * 【重试验收】（人工三键之一）：重跑验收器，不续 actor。以挂起时的收口回合为锚重新进验收门——契约沿链上
   * 冻结件，attempt = 该收口回合已有 verdict 数（新 key，不撞幂等重放）；边界不就绪照常 hold。
   */
  acceptanceRetry(runId: string): { acceptanceKey: string } {
    const paused = this.pausedRunOf(runId)
    if (!paused) throw new Error(`CAR-E-ACCEPTANCE-STATE: runId=${runId} 不在验收挂起态——无可重试的验收（已通过 / 未进验收门 / 已收口）`)
    if (this.acceptanceInFlight) throw new Error(`CAR-E-ACCEPTANCE-INFLIGHT: 已有验收在途（${this.acceptanceInFlight.runId}）——等结论返回再重试`)
    const close = this.closeFactOfTurn(paused.closeTurnId)
    if (!close) throw new Error(`CAR-E-ACCEPTANCE-STATE: runId=${runId} 的收口回合 ${paused.closeTurnId} 无 turnEnd——无法重试验收`)
    this.bumpAcceptance('retry')
    if (this.boundaryHold?.runId === runId) this.releaseBoundaryHold(this.boundaryHold, 'superseded')
    this.enterAcceptance(close, this.continuationSettings())
    return { acceptanceKey: this.inFlightKeyOf(runId) }
  }

  /**
   * 【按现状收口】（人工三键之一）：人担责收口——另落 acceptance/overridden，原 verdict 不改写为 pass（审计保留
   * 未通过 / 未验证事实）。其后 Run 以 finished 收口，finished.acceptance.overridden = true。
   */
  acceptanceOverride(runId: string, reason?: string): { seq: number } {
    const paused = this.pausedRunOf(runId)
    if (!paused) throw new Error(`CAR-E-ACCEPTANCE-STATE: runId=${runId} 不在验收挂起态——无可收口的验收（已通过 / 未进验收门 / 已收口）`)
    this.bumpAcceptance('override')
    const fl = this.acceptanceInFlight
    if (fl && fl.runId === runId) {
      // VB2 批二：影子副本验证阶段——先停验证（树杀 + 清副本 + 终结其人审卡）
      if (fl.verifyAbort) {
        fl.verifyAbort()
        this.deps.cancelTurnAuthz?.(this.sessionId, fl.runId)
      }
      if (fl.spawnSeq >= 0) {
        try {
          this.subagents?.kill(fl.subagentId)
        } catch {
          // 已收口 = 无需终止
        }
      }
    }
    if (this.boundaryHold?.runId === runId) this.releaseBoundaryHold(this.boundaryHold, 'superseded')
    const fr = this.frozenSpecOf(runId)
    const note = reason?.trim()
    const ev = this.log.append('runtime', 'system', paused.closeTurnId, {
      type: 'acceptance/overridden', runId, sourceTurnId: paused.closeTurnId, by: 'user',
      ...(note ? { reason: note.slice(0, 500) } : {}),
      ...(fr ? { specId: fr.specId, specHash: fr.contentHash, verdictSeq: this.lastVerdictSeqOf(runId, paused.closeTurnId) } : {}),
    })
    this.finishRun(paused.closeTurnId, this.continuationSettings(), fr ? { specHash: fr.contentHash, verdictSeq: ev.seq, attempts: this.verdictCountOf(runId, paused.closeTurnId), overridden: true } : undefined)
    this.deps.onRuntimeChange?.()
    return { seq: ev.seq }
  }

  /** 在途验收的 key（enterAcceptance 可能已起跑——经方法读取，绕开 TS 对字段收窄的跨调用盲区） */
  private inFlightKeyOf(runId: string): string {
    const fl = this.acceptanceInFlight as AcceptanceInFlight | undefined
    return fl && fl.runId === runId ? fl.acceptanceKey : ''
  }

  private lastVerdictSeqOf(runId: string, closeTurnId: string): number | null {
    let seq: number | null = null
    for (const e of this.knownEvents()) {
      if (!isPayloadType(e, 'acceptance/verdict')) continue
      const p = payloadOfEvent(e)
      if (p['runId'] === runId && p['sourceTurnId'] === closeTurnId) seq = e.seq
    }
    return seq
  }

  /** 授权等待结算（service 在 settleAuthzWaiter 之后调用——子链人审也在同一注册表）：边界 hold 的唤醒源之一 */
  noteAuthzSettled(): void {
    if (this.boundaryHold) queueMicrotask(() => this.reevaluateBoundaryHold())
  }

  /**
   * 跨运行重建时的验收恢复（resume 末尾调用一次；幂等——链上已有终态则零落链）。
   *  - 验收在途时进程退出：补 acceptance/verdict { outcome:'interrupted' } + stopped(acceptance-paused)——
   *    不自动重跑验收模型（对齐 R-8：重启后不自动跑中断回合）；VB2 批二：影子副本验证在途（acceptance/run 有 start
   *    无 end）同口径——先补 run(end, aborted) 再补 verdict(interrupted)；
   *  - 链尾未解除的边界 hold：release(restart) + 止损——验收门前的 hold → acceptance-paused（可【重试验收】），
   *    入口守卫 / 反馈落地 hold → boundary-hold-timeout（说明写明是重开终止）。
   */
  private recoverAcceptanceAfterRestart(): void {
    const events = this.knownEvents()
    const settings = this.continuationSettings()
    // ① 在途验收：verifier 派生叙事没有 join / kill / exit 收口，也没有带该 subagentId 的 verdict
    const closed = new Set<string>()
    const spawns: SessionEventDTO[] = []
    for (const e of events) {
      if (e.kind !== 'system') continue
      const p = payloadOfEvent(e)
      const sid = typeof p['subagentId'] === 'string' ? p['subagentId'] : ''
      if (p['type'] === 'subagent/spawn' && p['subagentType'] === 'verifier') spawns.push(e)
      else if ((p['type'] === 'subagent/join' || p['type'] === 'subagent/kill' || p['type'] === 'subagent/exit' || p['type'] === 'acceptance/verdict') && sid) closed.add(sid)
    }
    for (const s of spawns) {
      const sid = String(payloadOfEvent(s)['subagentId'])
      if (closed.has(sid)) continue
      const parentTurnId = typeof payloadOfEvent(s)['parentTurnId'] === 'string' ? String(payloadOfEvent(s)['parentTurnId']) : s.turnId
      const close = this.closeFactOfTurn(parentTurnId)
      if (!close) continue
      const run = runOf(events, parentTurnId)
      if (this.runTerminalAfter(run.runId, s.seq)) continue
      const fr = this.frozenSpecOf(run.runId)
      const attempt = this.acceptanceAttemptOf(run, parentTurnId)
      this.log.append('runtime', 'system', parentTurnId, {
        type: 'acceptance/verdict', runId: run.runId, acceptanceKey: acceptanceKeyOf(run.runId, parentTurnId, fr?.contentHash ?? '', attempt),
        sourceTurnId: parentTurnId, attempt, ...(fr ? { specId: fr.specId, specHash: fr.contentHash } : {}), subagentId: sid,
        outcome: 'interrupted', note: '宿主重启时验收在途——未自动重跑验收模型',
      })
      this.stopRun(hostStopVerdict(this.knownEvents(), close, 'acceptance-paused', settings, Date.now(), { message: '验收在途时会话被关闭——已暂停，可点【重试验收】' }))
    }
    // ①′ VB2 批二：影子副本验证在途时进程退出——acceptance/run(start) 没有同 key 的 end、也没有带该 key 的 verdict。
    //    命令结果不明（执行器随进程消失）= 按中止补记 end + verdict(interrupted) + stopped(acceptance-paused)；不自动重跑
    const verifyEnded = new Set<string>()
    const verifyStarts: SessionEventDTO[] = []
    for (const e of events) {
      if (e.kind !== 'system') continue
      const p = payloadOfEvent(e)
      if (p['type'] !== 'acceptance/run') continue
      const key = typeof p['acceptanceKey'] === 'string' ? p['acceptanceKey'] : ''
      if (!key) continue
      if (p['phase'] === 'start') verifyStarts.push(e)
      else if (p['phase'] === 'end') verifyEnded.add(key)
    }
    for (const s of verifyStarts) {
      const p = payloadOfEvent(s)
      const key = String(p['acceptanceKey'])
      if (verifyEnded.has(key)) continue
      const parentTurnId = typeof p['sourceTurnId'] === 'string' ? String(p['sourceTurnId']) : s.turnId
      const close = this.closeFactOfTurn(parentTurnId)
      if (!close) continue
      const run = runOf(events, parentTurnId)
      if (this.runTerminalAfter(run.runId, s.seq)) continue
      if (this.verdictOfKey(key)) continue
      const specId = String(p['specId'] ?? '')
      const specHash = String(p['specHash'] ?? '')
      const attempt = this.acceptanceAttemptOf(run, parentTurnId)
      this.log.append('runtime', 'system', parentTurnId, {
        type: 'acceptance/run', phase: 'end', runId: run.runId, acceptanceKey: key, sourceTurnId: parentTurnId, specId, specHash,
        outcome: 'aborted',
        run: { outcome: 'aborted', shadow: null, workspaceUnchanged: false, changedPaths: [], note: '宿主重启时影子副本验证在途——命令结果不明，验证后指纹未复核', commands: [] },
        evidenceDir: `acceptance-evidence/${safeSegment(run.runId)}/${specHash}`,
        startedAt: typeof p['startedAt'] === 'number' ? p['startedAt'] : null, finishedAt: Date.now(),
        superseded: true, supersedeReason: 'closed',
      })
      this.log.append('runtime', 'system', parentTurnId, {
        type: 'acceptance/verdict', runId: run.runId, acceptanceKey: key, sourceTurnId: parentTurnId, attempt,
        ...(specId ? { specId, specHash } : {}), subagentId: `SA-acc-${run.runId}-${attempt}`,
        outcome: 'interrupted', note: '宿主重启时影子副本验证在途——未自动重跑', superseded: true, supersedeReason: 'closed',
      })
      this.stopRun(hostStopVerdict(this.knownEvents(), close, 'acceptance-paused', settings, Date.now(), { message: '会话关闭时影子副本验证在途——已暂停，可点【重试验收】' }))
    }
    // ② 链尾未解除的 hold（runId → 最新一条 hold 叙事；其后的 release / 终态叙事即解除）
    const openHold = new Map<string, SessionEventDTO>()
    for (const e of events) {
      if (e.kind !== 'system') continue
      const p = payloadOfEvent(e)
      const runId = typeof p['runId'] === 'string' ? p['runId'] : ''
      if (!runId) continue
      if (p['type'] === 'turn/boundary-hold') openHold.set(runId, e)
      else if (p['type'] === 'turn/boundary-release') openHold.delete(runId)
      else if (p['type'] === 'turn/continuation' && ['finished', 'stopped', 'scheduled', 'wrapup'].includes(String(p['outcome']))) openHold.delete(runId)
    }
    for (const [runId, e] of openHold) {
      const p = payloadOfEvent(e)
      const sourceTurnId = typeof p['sourceTurnId'] === 'string' ? p['sourceTurnId'] : e.turnId
      const close = this.closeFactOfTurn(sourceTurnId)
      if (!close) continue
      const code = String(p['code'] ?? '')
      const mode = String(p['mode'] ?? '')
      this.log.append('runtime', 'system', sourceTurnId, { type: 'turn/boundary-release', runId, sourceTurnId, mode, code, reason: 'restart' })
      if (mode === 'acceptance') {
        this.stopRun(hostStopVerdict(this.knownEvents(), close, 'acceptance-paused', settings, Date.now(), { message: `会话重新打开时验收仍在等待边界解除（${code}）——已暂停，可点【重试验收】` }))
      } else {
        this.stopRun(hostStopVerdict(this.knownEvents(), close, 'boundary-hold-timeout', settings, Date.now(), { message: `会话重新打开时仍在等待边界解除（${code}）——等待已终止，需要时手动继续` }))
      }
    }
  }

  private runTerminalAfter(runId: string, seq: number): boolean {
    for (const e of this.knownEvents()) {
      if (e.seq <= seq || e.kind !== 'system') continue
      const p = payloadOfEvent(e)
      if (p['type'] === 'turn/continuation' && p['runId'] === runId && (p['outcome'] === 'finished' || p['outcome'] === 'stopped')) return true
    }
    return false
  }

  /**
   * 人类优先（Q-CR3，2026-12-19 用户裁决）：用户新消息入队时，队列里排在它前面、**尚未开跑**的
   * 自动续段一律撤回——撤回走批 A 的内核 retractQueuedTurn（该输入不执行、不进任何模型请求）并落
   * withdrawn 叙事。
   *  - 范围仅限「续段预约之后入队的消息」：检查点之前已在队列里的用户消息本来就排在续段前面，
   *    不触发撤回（续段照常排在它后面）；
   *  - 已开跑的续段不撤回（要立即打断用【停止】）——泵在同一拍里拾起队首，故让位窗口只出现在
   *    「前面还有回合在跑 / 队列暂停」这两种续段尚在排队的形态；
   *  - 钉旧内核（无 retractQueuedTurn）= 退化回 FIFO（续段先行），不阻断本次发送。
   */
  private yieldQueuedContinuations(beforeTurnId: string): void {
    if (this.autoContinuations.size === 0) return
    const retract = kernelRetractQueuedTurn()
    if (!retract) return
    const order = this.queuedTurns()
    const at = order.findIndex((t) => t.turnId === beforeTurnId)
    if (at <= 0) return
    for (const t of order.slice(0, at)) {
      const auto = this.autoContinuations.get(t.turnId)
      if (!auto) continue
      try {
        this.retractQueuedTurn(t.turnId, 'human-first')
      } catch (err) {
        // 撤回不成（如校验失败）= 该段留在队列里照 FIFO 执行；不吞错、不阻断用户这条消息
        console.error(`[host] 自动续段 ${t.turnId} 让位撤回失败（保持排队）：`, err instanceof Error ? err.message : err)
        continue
      }
      this.autoContinuations.delete(t.turnId)
      this.log.append('runtime', 'system', auto.sourceTurnId, {
        type: 'turn/continuation',
        outcome: 'withdrawn',
        runId: auto.runId,
        round: auto.round,
        sourceTurnId: auto.sourceTurnId,
        continuationTurnId: t.turnId,
        reason: auto.reason,
        cause: 'human-first',
        attempt: auto.round,
        maxAttempts: this.continuationSettings().budget.maxRounds,
      })
      // CR-3：让位的是收尾轮 → Run 的止损照常落账（收尾叙事之后必须有终态叙事——否则链上只有「收尾轮」没有止损）
      if (auto.stop) this.stopRun(auto.stop)
      this.deps.onRuntimeChange?.()
    }
  }

  /**
   * CR-1（T16 停止终结）：退避等待中的重试轮随用户停止一并终结——落 stopped(user-stopped)，
   * 其后不再出现该 Run 的续轮叙事。
   */
  private stopPendingRetry(): boolean {
    const pending = this.pendingRetry
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingRetry = null
    this.stopRun({
      ...pending.verdict, kind: 'stop', code: 'user-stopped', message: '已按你的停止指令结束',
      cause: pending.verdict.reason, reason: pending.verdict.reason,
      wrapup: false, summary: this.summaryOf(pending.verdict.sourceTurnId),
    })
    return true
  }

  /**
   * CR-1（人类优先的第三种形态）：退避等待中的重试轮尚未落链——用户新消息入队即取消，落 withdrawn
   * （continuationTurnId 为 null：没有需要撤回的输入）。
   */
  private withdrawPendingRetry(): void {
    const pending = this.pendingRetry
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingRetry = null
    const v = pending.verdict
    this.log.append('runtime', 'system', v.sourceTurnId, {
      type: 'turn/continuation',
      outcome: 'withdrawn',
      runId: v.runId,
      round: v.round,
      sourceTurnId: v.sourceTurnId,
      continuationTurnId: null,
      reason: v.reason,
      cause: 'human-first',
      attempt: v.round,
      maxAttempts: v.budget.rounds.max,
    })
    this.deps.onRuntimeChange?.()
  }

  /**
   * 回合执行入口（普通回合 sendTurn）：执行 → 收口簿记（runTurnAndClose 内同步完成）→ 接续排空队列。
   * 收尾推快照：泵已排空（或已停止 / 已故障 / 已由先行开始的新回合接管）→ 推一份现势快照；
   * 接续的每个回合由 beginActiveTurn 各自推过活动快照——相邻回合之间不推空闲
   * （批 B / S-03「T1→T2 无假 idle」）。
   */
  private async executeTurn(turnId: string, prepare?: () => void): Promise<void> {
    this.executing = true
    try {
      if (!(await this.runTurnAndClose(turnId, prepare))) {
        this.deps.onRuntimeChange?.() // 批 B（S-03）：回合故障 = 快照变更点（lastFault 已登记）
        return
      }
      await this.pump(false) // 收尾快照由本函数下发（泵不重复推）
      this.deps.onRuntimeChange?.()
    } finally {
      this.executing = false
    }
  }

  /** 回合链在途：活动回合执行中，或收口簿记 → 泵接续之间的间隙（收口回调里的停止落在此） */
  private get chainActive(): boolean {
    return this.busy || this.pumping || this.executing
  }

  /**
   * 批 C（0.23.0 / S-05）：单一异步 FIFO 泵——取代「递归 drainPending + 25ms 轮询 busy 翻转」。
   * pendingSteerTurns 按 seq 序逐条消费：每条 = 以其自身 turnId 开 runTurn 并 **await 到收口**
   * （结构上不存在「未收口被重复发起」的窗口——R-v03-1 的 busy 门控与已尝试守卫由此收敛为
   * 单飞守卫 pumping：同一时刻至多一个泵）；轮到的回合先经 prepareTurn 统一装配（内核
   * runTurn.prepare 钩子——发送选项取入队时的冻结值）。
   * 停止语义（0.24.0 / ZS-1 改写——旧「pending 留链，下次 sendTurn 收口后统一消费」即新回合
   * 越过排队消息先跑的缺陷形态，见 sendTurn 头注）：abort = 中断当前 turn + **暂停队列**——pending
   * 留链不自续，只经 resumeQueue 显式续跑；新消息一律入队尾（不插队）。异常形态：回合在内核之外
   * 失败（turnEnd 未落链）→ 同样暂停，pending 留链（fail-visible 留链 + lastFault 快照）。
   *
   * 接续闸门 = 暂停位 queuePaused，且仅此一个（0.24.0 定稿）：停止旗标 abort.aborted 是内核 signal，
   * 只属被停止的那个回合——它在回合运行期间无法清除（清了 = 撤销用户刚点的停止），故不能拿来当队列
   * 闸门：「停止后、当前回合收口前点继续」会被残留旗标挡在泵首行，队列停在不显示【继续】的假续跑上。
   * 轮到的排队回合从干净旗标起跑（此刻上一回合的内核 runTurn 已结束）。
   *
   * emitOnIdle（0.24.0 / ZS-1）：泵由【继续队列】/ 空闲入队起跑时没有 executeTurn 的收尾快照——泵排空
   * （或被暂停 / 故障截停）后自己补一份（活动回合 → 空闲的迁移必须下发，否则渲染层停在最后一个
   * 排队回合的忙态上）；executeTurn 路径传 false（其收尾快照即此份，禁双推）。
   */
  private async pump(emitOnIdle = true): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    let ran = false
    try {
      for (;;) {
        if (this.closed) return
        // 只在无活动回合时接续：回合收口到本循环续体之间隔着 await——该微任务间隙里若有新的普通
        // 回合先行开始（sendTurn 见 busy=false 走普通路径），队列由那个回合收口后的泵接续；此刻
        // 不得把「正在执行的回合」当成未闭合 user 重复起跑（同一 turnId 双跑、双收口）
        if (this.busy) return
        // 0.24.0（ZS-1）：暂停的队列不自续——只经 resumeQueue 显式解除（用户停止 / error 收口 / 故障后）
        if (this.queuePaused) return
        const pending = pendingSteerTurns(this.log)
        if (!pending.length) return
        const next = pending[0]!
        // 非本句柄入队的引导（C7 唤醒 flush）无冻结选项 = 缺省（与未带选项的普通回合同口径）
        const memoryInject = this.queuedIntents.get(next.turnId) ?? false
        this.queuedIntents.delete(next.turnId)
        const text = typeof next.text === 'string' ? next.text : ''
        this.abort.aborted = false // 被停止的回合已收口——本回合从干净旗标起跑
        this.currentTurnIdValue = next.turnId
        this.busy = true
        this.beginActiveTurn()
        // 收口簿记（busy=false + 收口回调——C7 唤醒 flush 可在本轮回调里 append 引导）由
        // runTurnAndClose 同步完成；closed=false（内核之外的异常路径）→ 停止接续
        ran = true
        const closed = await this.runTurnAndClose(next.turnId, () => this.prepareTurn(text, memoryInject))
        if (!closed) return
      }
    } finally {
      this.pumping = false
      this.settleQueuePause()
      if (emitOnIdle && ran && !this.busy) this.deps.onRuntimeChange?.()
    }
  }

  /**
   * 0.24.0（ZS-1）：暂停位沉降——队列已空且无活动回合 = 无可暂停之物，清位（其后到达的后台引导 /
   * 新消息照常续跑，不残留一个空暂停）。暂停横幅只按「有排队回合」显示，空队列上的暂停位用户既看不见
   * 也无处点【继续】。
   */
  private settleQueuePause(): void {
    if (this.queuePaused && !this.busy && this.queuedTurns().length === 0) this.queuePaused = false
  }

  /**
   * 排队回合（未闭合且未撤回的 user 输入，落链序）。执行中不含正在运行的回合——它的 user 事件同样
   * 未闭合，但正在被消费（内核 pendingSteerTurns.excludeTurnId 口径；快照 / 续跑数 / 入队判定同源）。
   */
  private queuedTurns(): ReturnType<typeof pendingSteerTurns> {
    return pendingSteerTurns(this.log, this.busy ? { excludeTurnId: this.currentTurnIdValue } : {})
  }

  /**
   * v0.20.0 提问窗口桥（ask_user run → 本桥）：铸造 `q:<sessionId>:<n>` waiter 锚点 →
   * pending 推送（渲染层内联卡）→ 挂起等待 respondQuestion。**无限等待**（2026-11-28 用户
   * 裁决——交互桌面主场景用户在看，等待比猜更诚实）；abortTurn/close 全量收口为 unanswered。
   * 提问通道未装配（deps.emitQuestionPending 缺席——最小测试形态）= unanswered fail-visible。
   */
  private askUser(questions: AskQuestion[]): Promise<{ answered: boolean; aborted?: boolean; answers?: Array<{ question: string; header?: string; selected: string[]; other?: string; note?: string }> }> {
    const emit = this.deps.emitQuestionPending
    if (!emit) return Promise.resolve({ answered: false, aborted: true })
    const n = ++this.questionSeq
    const requestId = `q:${this.sessionId}:${n}`
    return new Promise<QuestionResolution>((resolve) => {
      const push: QuestionPendingPush = {
        kind: 'pending',
        workspaceId: this.workspaceId,
        sessionId: this.sessionId,
        requestId,
        questions,
        ts: Date.now(),
      }
      this.questionWaiters.set(requestId, { resolve, push })
      emit(push)
      // 批 B（S-03）：等待卡登记 = 快照变更点（宿主注册表为权威——pending 推送只是增量通知；
      // 刷新/切会话后由 session:open 的 runtime.pendingQuestions 重建同一张卡）
      this.deps.onRuntimeChange?.()
    }).then((r) => {
      if (r.kind === 'unanswered') return { answered: false, aborted: true }
      // 答复按序对齐 + 防御式净化（selected 须命中选项 label——链上不进未知标签；other/note 500 封顶）
      return {
        answered: true,
        answers: questions.map((q, i) => {
          const a = r.answers[i] ?? {}
          const valid = new Set(q.options.map((o) => o.label))
          const selected = Array.isArray(a['selected']) ? (a['selected'] as unknown[]).filter((s): s is string => typeof s === 'string' && valid.has(s)) : []
          const other = typeof a['other'] === 'string' && a['other'].trim() ? a['other'].trim().slice(0, 500) : undefined
          const note = typeof a['note'] === 'string' && a['note'].trim() ? a['note'].trim().slice(0, 500) : undefined
          return { question: q.question, ...(q.header ? { header: q.header } : {}), selected, ...(other ? { other } : {}), ...(note ? { note } : {}) }
        }),
      }
    })
  }

  /** 用户作答收口（QuestionRespond dispatch 入口——requestId 配对；未在等 = fail-visible 报错） */
  respondQuestion(requestId: string, answers: QuestionAnswerInput[]): void {
    const w = this.questionWaiters.get(requestId)
    if (!w) throw new Error(`CAR-E-DESKTOP: 提问 requestId 未在等（${requestId}）——已答/已收口/异会话`)
    this.questionWaiters.delete(requestId)
    w.resolve({ kind: 'answered', answers })
    // 批 B（S-03）：收口显式推送 + 快照变更点（条目已先移除——原 waiter 至多结算一次）
    this.emitQuestionResolved(w.push, 'answered')
    this.deps.onRuntimeChange?.()
    // VB 批 §4.4：awaiting-human-input hold 的唤醒源
    if (this.boundaryHold) queueMicrotask(() => this.reevaluateBoundaryHold())
  }

  /** 提问卡收口显式推送（批 B / S-03——渲染层据此清卡，不再依赖提交动作或任意 turnEnd） */
  private emitQuestionResolved(push: QuestionPendingPush, outcome: QuestionResolvedPush['outcome']): void {
    this.deps.emitQuestionResolved?.({
      kind: 'resolved',
      workspaceId: push.workspaceId,
      sessionId: push.sessionId,
      requestId: push.requestId,
      outcome,
    })
  }

  /** 提问等待器全量收口（abortTurn/close 入口——unanswered 交回模型，工具错误是结果非中断） */
  private resolveAllQuestionsUnanswered(): void {
    let resolved = 0
    for (const [id, w] of [...this.questionWaiters]) {
      this.questionWaiters.delete(id)
      w.resolve({ kind: 'unanswered', aborted: true })
      this.emitQuestionResolved(w.push, 'unanswered')
      resolved++
    }
    if (resolved > 0) this.deps.onRuntimeChange?.() // 批 B（S-03）：等待卡全清 = 快照变更点
  }

  /**
   * 停止当前回合。0.23.0（S-01/#3 / 2026-12-04 交互复核）：期望回合锚定——expectedTurnId
   * 给出且与当前活动回合不符时不误停：空闲（无活动回合）= alreadySettled（不置旗标——
   * idle 误置 aborted 会杀掉后续排队回合与下一回合）；busy 但已换道 = activeChanged
   * （停止意图指向旧回合，新回合继续跑）。未给期望 = 既有无条件全量收口（旧调用方兼容）。
   */
  abortTurn(expectedTurnId?: string): 'aborted' | 'alreadySettled' | 'activeChanged' {
    // CR-1（T16）：退避等待中的重试轮也属于「可停止」——期望回合号给出时须与发起重试的那一轮相符
    const pending = this.pendingRetry
    if (pending && (expectedTurnId === undefined || expectedTurnId === pending.verdict.sourceTurnId)) {
      this.stopPendingRetry()
      return 'aborted'
    }
    // VB 批 R1：停止覆盖在途验收 / 活动 hold（此刻没有活动回合——expectedTurnId 命中验收源回合或未给都算命中）
    const acceptanceAnchor = this.acceptanceInFlight?.close.turnId ?? this.boundaryHold?.close.turnId ?? null
    if (acceptanceAnchor !== null && (expectedTurnId === undefined || expectedTurnId === acceptanceAnchor)) {
      this.stopAcceptanceByUser()
      if (expectedTurnId !== undefined && !this.busy) return 'aborted'
    }
    if (expectedTurnId !== undefined && (!this.busy || this.currentTurnIdValue !== expectedTurnId)) {
      return this.busy ? 'activeChanged' : 'alreadySettled'
    }
    this.abort.aborted = true
    // VB 批：另一个回合在跑时停止 → 杀父级联会中断在途验收器；在途验收随之失效（结算路径按 superseded 留痕并挂起）
    if (this.acceptanceInFlight) {
      this.bumpAcceptance('user-stopped')
      // VB2 批二：影子副本验证阶段没有子链可级联——显式树杀 + 清副本 + 终结其人审卡
      const fl = this.acceptanceInFlight
      if (fl.verifyAbort) {
        fl.verifyAbort()
        this.deps.cancelTurnAuthz?.(this.sessionId, fl.runId)
      }
    }
    // 0.24.0（ZS-1）：停止 = 中断当前回合 + **暂停队列**——留链的排队回合不再自动续跑（旧语义
    // 「留链待下次 sendTurn 收口后消费」会让新回合越过它们先跑，见 sendTurn 头注）；收口途中到达的
    // 后台引导 / 新消息同样落进暂停队列（停止即停止——被停止的回合收口后不自动起新回合烧 token）。
    // 有回合链在途即置位（不看队列此刻是否为空——收口回调里 / 收口途中到达的也归暂停队列）：
    // 横幅只按「有排队回合」显示暂停，队列已空时这位不上屏、回合沉降时自清（settleQueuePause）。
    // 置位即推快照——渲染层此刻就看到暂停态，收口前发来的新消息走确认条（入队 / 入队并继续），
    // 而不是无声落进一条暂停队列。
    if (this.chainActive && !this.queuePaused) {
      this.queuePaused = true
      this.deps.onRuntimeChange?.()
    }
    // 0.23.0（S-01/#2）：停止同步终结本回合授权等待卡（宿主注册表原子移除——迟到批准不得写
    // grant；回调以 cancelled 归 false，内核二次取消检查补 aborted-before-dispatch）
    this.deps.cancelTurnAuthz?.(this.sessionId, this.currentTurnIdValue)
    // v0.20.0：在途提问挂起即时收口（unanswered——run 返回后内核按 aborted 收口 turn）
    this.resolveAllQuestionsUnanswered()
    // T-K2-4：杀父级联——全部活跃子链 abort（内核以 aborted 收口）+ 在途子链人审即时取消
    this.subagents?.abortAll()
    // T-FV-2：bash 后台任务级联（turn 中断 = 全部运行中任务树杀）
    this.bashTasks?.abortAll()
    return 'aborted'
  }

  /**
   * 0.24.0（ZS-1）：继续已暂停的队列——解除暂停并按落链序续跑（【继续队列】/「入队并继续」共用）。
   * 空闲 = 起泵；执行中（停止后、当前回合收口前）= 只解除暂停，收口后由泵接续——不另起泵
   * （防同回合双跑），也不碰停止旗标（那是正在收口的回合的内核 signal，轮到的排队回合自行清）。
   * 返回本次续跑的排队回合数（0 = 队列已空 / 执行中无排队——幂等无副作用）。
   */
  resumeQueue(): { resumed: number } {
    const pending = this.queuedTurns()
    this.queuePaused = false
    this.deps.onRuntimeChange?.()
    // VB 批 §4.4：queue-paused hold 的唤醒源——解除暂停即以最新现场重算
    this.reevaluateBoundaryHold()
    if (!this.busy && pending.length > 0) void this.pump()
    return { resumed: pending.length }
  }

  /**
   * 0.24.0（ZS-2）：撤回一条从未派发的排队消息——内核 retractQueuedTurn 唯一写入点（校验 + 追加
   * turn/retract 叙事；该输入不执行且不进后续任何模型请求）。校验失败原码透传且零落链
   * （CAR-E-RETRACT-NOTFOUND / -CLOSED / -DISPATCHED / -DUPLICATE / -COMPACTED）；钉旧内核 = 显式不可用。
   */
  retractQueuedTurn(turnId: string, reason?: string): { seq: number } {
    const retract = kernelRetractQueuedTurn()
    if (!retract) throw new Error(RETRACT_NEEDS_KERNEL)
    const ev = retract(this.log, turnId, reason ? { reason } : {})
    this.queuedIntents.delete(turnId) // 冻结的发送选项随出队释放
    this.settleQueuePause() // 最后一条排队回合撤回 = 无可暂停之物（暂停位不残留）
    this.deps.onRuntimeChange?.() // 出队 = 队列变更点
    return { seq: (ev.payload as { seq: number }).seq }
  }

  /**
   * 授权门（runTurn preset.authorize 集成点——S3-S2 重排 + S3-S3 会话策略编排）：
   * ⓪会话策略「只读」先于规则面（policy 是比规则更严的约束——写/删一律拒，决策 100% 落链；
   *   读取照常走规则面，.ssh 等凭据目录的询问档在只读模式下依然可达）；
   * ①规则面（fileSecurity 引擎首条命中）：allow/deny = decideByRule policy 直判落链（reason 带
   *   ruleId，审计可回答「为什么没问人」）；fallback-outside = 现行沙盒语义硬拒（同样落链）；
   * ①′会话策略「会话内放行」后置于规则面（拒绝红线仍先决）——逐次 decideBySessionPolicy 落链；
   * ②会话 grant 面（按工具——平台 sessionGrants 同口径）：命中走 decideBySessionPolicy 幂等落链；
   * ③人审门（现行 S2 流程原样）：decideByUser 120s 超时默认拒绝，三档 once/session/deny。
   *   批准返回后复查一次（0.36.1 · C14②，recheckAfterHumanWait）：等待期间会话策略 / 规则已变 = 不派发并补记。
   *   确认卡带「因何问我」（0.37.0 · F2 d）：沿编排记下落到人审门的成因——只给规则 id 与注记，不带资源原文。
   * ⓪⁴命令安全规则面（WB-5：bash_run 命令内容首中即停——deny 硬拒 / allow 直判 / ask 恒走人审门
   *   且会话策略与 grants 不短路；'session' 决议记规则 id 豁免）；
   * capability 按工具分派（K-FS-3：fs-read/fs-write/fs-delete；未知工具按最高约束 fs-write——T-22）。
   */
  private readonly authorize = async (call: { id: string; tool: string; args: Record<string, unknown> }): Promise<boolean> => {
    // ⓪⁼（0.12.0 / D-V12-6）：readonly 工具面直判——fileviewer_get_view（本地查看器态读面，零副作用
    // 零网络轴零敏感目录语义）policy 直判落链（审计可回答「为什么没问人」——decideByRule 同口径）；
    // 会话策略「只读」亦放行（读面语义）。选区内容过 redact 在工具 run 内承担（D-V12-6 双护栏）。
    if (call.tool === 'fileviewer_get_view') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'viewer-state（userData/viewer-state.json 交接投影）' },
        { decision: 'APPROVED', reason: 'readonly toolface auto-approve（fileviewer_get_view——本地查看器态，redact 在 run 内承担）' },
      )
      return true
    }
    // ⓪⁼（0.16.0 / B-3 / D-VB3-1）：browser_shot——页面读语义 + 受管证据落盘（§4.8 视觉验收）。
    // PNG 字节零进链（叙事仅元数据），落盘限 userData/browser-shots 受管目录（不触碰工作区/系统路径）；
    // 会话策略「只读」亦放行（读面语义——fileviewer_get_view 同款）。
    if (call.tool === 'browser_shot') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'mcp', resource: 'browser-shot（userData/browser-shots 受管证据）' },
        { decision: 'APPROVED', reason: 'ro-toolface auto-approve（browser_shot——页面读语义+受管证据落盘，PNG 字节零进链）' },
      )
      return true
    }
    // ⓪⁼（v0.20.0 / todo 面）：todo_write——会话内待办清单维护面（模型工作记忆，零用户资产/
    // 网络轴/敏感目录触达；全量覆写落链 toolCall——链即真值，渲染面板为纯投影）。
    // 会话策略「只读」亦放行（非资产变更——fileviewer_get_view/browser_shot 同族口径）。
    if (call.tool === 'todo_write') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-write', resource: 'todo（会话内待办清单——全量覆写，非文件系统）' },
        { decision: 'APPROVED', reason: 'ro-toolface auto-approve（todo_write——会话内待办维护，零用户资产/网络/敏感目录触达）' },
      )
      return true
    }
    // ⓪⁼（v0.20.0 / 提问窗口）：ask_user——模型向用户结构化提问（交互面本体即用户作答，
    // 零用户资产/网络/敏感目录触达；进人审门 = 循环自锁，结构性排除）。
    // 会话策略「只读」亦放行（fileviewer_get_view/todo_write 同族口径）。
    if (call.tool === 'ask_user') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'ask-user（提问窗口——交互作答面，非文件系统）' },
        { decision: 'APPROVED', reason: 'ro-toolface auto-approve（ask_user——用户交互作答面，提问工具进人审门即循环自锁）' },
      )
      return true
    }
    // ⓪⁼（2026-12-20 / 长任务实战缺口三）：bash_output——后台任务输出尾部回读。读面：任务本身的授权
    // 已在 bash_run 过门（命令规则面 / 人审门 / 会话策略），输出过内核 redact（K-FS-4），零新副作用轴；
    // 不直判 = 默认策略下「读自己刚获批命令的输出」再弹一次人审。会话策略「只读」亦放行（读面语义）。
    if (call.tool === 'bash_output') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: `bash-output（后台任务 ${String(call.args['taskId'] ?? '?')} 输出尾部——已脱敏）` },
        { decision: 'APPROVED', reason: 'ro-toolface auto-approve（bash_output——后台任务输出回读，redact 在 run 内承担）' },
      )
      return true
    }
    // ⓪⁼（LX-5 · 随批 B）：knowledge_read——受管知识按需只读面直判（仅当前工作区 wiki/manifest 在册页与 memory 条目，
    // 非文件路径面——无 path 语义；redact 在 run 内承担）。**实时读开关**：关 = 拒绝 fail-closed（审计留痕）/
    // 开 = APPROVED。置于 readonly 策略拒绝之前 → 只读会话天然放行（读面语义——fileviewer_get_view 同族口径）。
    if (call.tool === 'knowledge_read') {
      if (!(this.deps.knowledgeToolEnabled?.() ?? false)) {
        this.authz.decideByRule(
          { authorizationId: `${this.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'knowledge_read（知识工具开关未开）' },
          { decision: 'DENIED', reason: 'knowledge-tool:disabled（开关未开——fail-closed）' },
        )
        return false
      }
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:ro-tool:${call.tool}:${call.id}`, actor: 'user', capability: 'fs-read', resource: 'knowledge_read（受管知识按需读：仅当前工作区 wiki/manifest 在册页与 memory 条目，非文件路径面）' },
        { decision: 'APPROVED', reason: 'readonly toolface auto-approve（knowledge_read——用户已开启知识工具开关，id 白名单读取，redact 在 run 内承担）' },
      )
      return true
    }
    const action = fileActionOf(call.tool)
    // capability 分派：fs 三件按动作（K-FS-3）；MCP 工具 = 'mcp'；browser_* = 'mcp'（Q-B3 同口径——
    // readonly 声明 + 网络轴）；未知工具按最高约束 fs-write（T-22）
    const capability: AuthzRequest['capability'] =
      call.tool === 'fs_read'
        ? 'fs-read'
        : call.tool === 'fs_delete'
          ? 'fs-delete'
          : call.tool.startsWith('mcp_') || call.tool.startsWith('browser_')
            ? 'mcp'
            : 'fs-write'
    const resource = action
      ? typeof call.args['path'] === 'string'
        ? String(call.args['path'])
        : describeResource(call.tool, call.args)
      : call.tool.startsWith('mcp_')
        ? `${call.tool}（远程 MCP）`
        : describeResource(call.tool, call.args)
    // 0.37.0（清单 F2 d）：确认卡「因何问我」——沿编排记下落到人审门的成因（只给规则 id 与注记，不带资源原文）
    let askWhy: string = ASK_WHY.noRule
    // ⓪会话策略「只读」：写/删/未知类（MCP 工具副作用未知 = 按最高约束）一律拒；fs_read 不在此拦截；
    // browser_read 同为读取语义（C3-B1——readonly 声明，网络门在 open 时承担）不在此拦截
    if (this.policy === 'readonly' && action !== 'read' && call.tool !== 'browser_read') {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:policy-ro:${call.tool}:${call.id}`, actor: 'user', capability, resource },
        { decision: 'DENIED', reason: `session-policy:readonly deny ${action ?? call.tool}` },
      )
      return false
    }
    // ⓪′网络轴（S4：远程 MCP 工具——server url 判定，规则面先于一切；未命中 = ask 落入后续编排）
    if (action === null && call.tool.startsWith('mcp_') && this.fileSecurity) {
      const url = this.mcpToolUrl?.get(call.tool)
      if (url) {
        const nd = this.fileSecurity.decideNetwork(url)
        if (nd) {
          const netReq = {
            authorizationId: `${this.sessionId}:net-rule:${call.tool}:${call.id}`,
            actor: 'user' as const,
            capability,
            resource: url,
          }
          this.authz.decideByRule(netReq, {
            decision: nd.tier === 'allow' ? 'APPROVED' : 'DENIED',
            reason: `net-rule:${nd.rule.id} ${nd.tier} ${nd.rule.pattern}`,
          })
          return nd.tier === 'allow'
        }
        // 未命中 → ask（现行策略：MCP 工具全过人审门）——落入 grant 面 / 人审门
      }
      askWhy = ASK_WHY.mcpNoRule
    }
    // ⓪″网络轴（C3-B1：browser_open 目标 url——Q-B3 readonly+网络轴；白名单外首次人审 +
    // 会话 grant 缓存由现行编排承接；只读策略下白名单外 = 硬拒〔提案 §4.3「只读策略硬拒」〕）
    if (call.tool === 'browser_open' && this.fileSecurity) {
      const url = typeof call.args['url'] === 'string' ? String(call.args['url']) : ''
      if (url) {
        const nd = this.fileSecurity.decideNetwork(url)
        if (nd) {
          const netReq = {
            authorizationId: `${this.sessionId}:net-rule:${call.tool}:${call.id}`,
            actor: 'user' as const,
            capability,
            resource: url,
          }
          this.authz.decideByRule(netReq, {
            decision: nd.tier === 'allow' ? 'APPROVED' : 'DENIED',
            reason: `net-rule:${nd.rule.id} ${nd.tier} ${nd.rule.pattern}`,
          })
          return nd.tier === 'allow'
        }
        if (this.policy === 'readonly') {
          this.authz.decideByRule(
            { authorizationId: `${this.sessionId}:net-policy-ro:${call.tool}:${call.id}`, actor: 'user', capability, resource: url },
            { decision: 'DENIED', reason: 'session-policy:readonly deny browser_open（网络轴未命中白名单——提案 §4.3 只读硬拒）' },
          )
          return false
        }
        askWhy = ASK_WHY.browserDomain
        // 未命中且非只读策略 → 落 grant 面（B-2 = 域名粒度持久化）/ 人审门（首次某域人审，同域后续免审）
      }
    }
    // ⓪‴（B-2 / D-B2-2）：browser_act 高危子集恒走人审门——会话策略「会话内放行」与 grants
    // 不短路（提案 §4.3 第 2 条「即便『完全』策略下也弹确认卡」；确定性风险分类器 classifyActRisk）
    if (call.tool === 'browser_act' && classifyActRisk(call.args)) {
      return await this.humanGate(
        call,
        capability,
        `browser_act 高危动作（${describeActTarget(call.args)}）`,
        `${this.sessionId}:${this.currentTurnIdValue}:browser-act-risk:${call.id}`,
        undefined,
        { reason: ASK_WHY.actRisk },
      )
    }
    // ⓪⁴（v0.19 / WB-5）：bash_run 命令安全规则面——命令内容首中即停（deny 硬拒 / allow 直判 /
    // ask 恒走人审门，「会话内放行」策略与 grants 不短路——高危命令逐条对质）；ask 的 'session'
    // 决议记规则 id 会话级豁免（不写工具级 grant——防一豁免放行全部命令）；未命中 = 零开销直落
    // 后续编排（现行 M3 行为不变）
    if (call.tool === 'bash_run' && this.commandSecurity) {
      const command = typeof call.args['command'] === 'string' ? String(call.args['command']) : ''
      if (command.trim()) {
        const cd = this.commandSecurity.decide(command)
        if (cd) {
          const ruleId = cd.rule.id
          if (cd.tier === 'deny') {
            this.authz.decideByRule(
              { authorizationId: `${this.sessionId}:command-rule:${ruleId}:${call.id}`, actor: 'user', capability, resource: command },
              { decision: 'DENIED', reason: `command-rule:${ruleId} deny（${cd.rule.note ?? cd.rule.pattern}）` },
            )
            return false
          }
          if (cd.tier === 'allow') {
            this.authz.decideByRule(
              { authorizationId: `${this.sessionId}:command-rule:${ruleId}:${call.id}`, actor: 'user', capability, resource: command },
              { decision: 'APPROVED', reason: `command-rule:${ruleId} allow（${cd.rule.note ?? cd.rule.pattern}）` },
            )
            return true
          }
          // ask（0.36.1 · 清单 C13——复合命令遮蔽收口）：命中的 ask 规则**全部**有会话级豁免才放行
          //（旧形态只看首中规则：`rm -rf a && git reset --hard` 在 rm-rf 豁免后整条放行，后段借道逃审）；
          // 否则恒走人审门，确认卡逐条列出全部命中规则（已豁免的也列出并标明）；'session' 决议 =
          // 对卡上列出的全部规则记会话级豁免（不写工具级 grant——防一豁免放行全部命令）
          const askRules = cd.askRules ?? [cd.rule]
          if (askRules.every((r) => this.commandGrants.has(r.id))) {
            this.authz.decideBySessionPolicy({
              authorizationId: `${this.sessionId}:command-grant:${ruleId}:${call.id}`,
              actor: 'user',
              capability,
              resource: command,
            })
            return true
          }
          return await this.humanGate(
            call,
            capability,
            command,
            `${this.sessionId}:${this.currentTurnIdValue}:command-rule:${ruleId}:${call.id}`,
            () => {
              for (const r of askRules) this.commandGrants.add(r.id)
            },
            {
              reason: askWhyCommandRules(askRules.map((r) => r.id)),
              commandRules: askRules.map((r) => ({
                id: r.id,
                ...(r.note ? { note: r.note } : {}),
                ...(this.commandGrants.has(r.id) ? { granted: true } : {}),
              })),
            },
          )
        }
      }
    }
    // ①规则面
    if (action && this.fileSecurity) {
      const d = this.fileSecurity.decide(action, call.args['path'], this.workspaceRoot)
      const ruleReq = {
        authorizationId: `${this.sessionId}:rule:${call.tool}:${call.id}`,
        actor: 'user' as const,
        capability,
        resource: d.target,
      }
      if (d.tier === 'allow') {
        this.authz.decideByRule(ruleReq, { decision: 'APPROVED', reason: `file-rule:${d.rule!.id} allow ${action}` })
        return true
      }
      if (d.tier === 'deny') {
        const reason = d.rule
          ? `file-rule:${d.rule.id} deny ${action}`
          : `file-arg:missing-path deny ${action}`
        this.authz.decideByRule(ruleReq, { decision: 'DENIED', reason })
        return false
      }
      if (d.tier === 'fallback-outside') {
        this.authz.decideByRule(ruleReq, {
          decision: 'DENIED',
          reason: `file-fallback:outside-workspace deny ${action} (现行沙盒语义——未命中规则不放宽)`,
        })
        return false
      }
      if (d.tier === 'ask') askWhy = d.rule ? askWhyFileRule(d.rule.id) : ASK_WHY.noRule
      else if (d.tier === 'fallback-inside') askWhy = ASK_WHY.fileFallbackInside
      // 'ask' | 'fallback-inside' → 落入策略「会话内放行」/ grant 面 / 人审门
    }
    // ①′会话策略「会话内放行」：规则面之后（拒绝红线先决）、grant 面之前——逐次 policy 直判落链
    if (this.policy === 'session') {
      this.authz.decideBySessionPolicy({
        authorizationId: `${this.sessionId}:policy-session:${call.tool}:${call.id}`,
        actor: 'user',
        capability,
        resource,
      })
      return true
    }
    // ②会话 grant 面：browser_open = 域名粒度持久化（B-2 / §4.7 consent 硬化——派发前现读盘，
    // 撤销立即生效；存储失败 = 拒绝授权与派发绝不降级）；其余工具维持工具粒度内存 grant（B-1 形态）
    if (call.tool === 'browser_open' && this.deps.browserGrants) {
      const url = typeof call.args['url'] === 'string' ? String(call.args['url']) : ''
      const domain = url ? domainOfUrl(url) : null
      if (domain) {
        let granted: boolean
        try {
          granted = this.deps.browserGrants.has(this.sessionId, `browser_open@${domain}`)
        } catch (e) {
          this.authz.decideByRule(
            { authorizationId: `${this.sessionId}:grants-store-error:${call.tool}:${call.id}`, actor: 'user', capability, resource: url },
            { decision: 'DENIED', reason: `browser-grants store error（fail-visible——${e instanceof Error ? e.message : '存储失败'}，清除授权记录可修复）` },
          )
          return false
        }
        if (granted) {
          this.authz.decideBySessionPolicy({
            authorizationId: `${this.sessionId}:policy:browser_open@${domain}:${call.id}`,
            actor: 'user',
            capability,
            resource: url,
          })
          return true
        }
      }
    } else if (call.tool !== 'browser_open' && this.grants.has(call.tool)) {
      this.authz.decideBySessionPolicy({
        authorizationId: `${this.sessionId}:policy:${call.tool}:${call.id}`,
        actor: 'user',
        capability,
        resource,
      })
      return true
    }
    // ③人审门（现行 S2 流程原样；browser_act 高危子集经 ⓪‴ 直入此门）
    return await this.humanGate(
      call,
      capability,
      resource,
      `${this.sessionId}:${this.currentTurnIdValue}:${call.tool}:${call.id}`,
      undefined,
      { reason: askWhy },
    )
  }

  /**
   * 0.36.1（清单 C14②）：人审等待后复查——策略 / 规则 / grant 的检查都在 `await decideByUser`
   * 之前，确认卡挂着期间把会话策略切到 readonly（或把规则改成 deny），批准返回后原先照样派发。
   * 批准返回后按同一批判定面重读一次：仍被**只读策略或 deny 类规则**拒绝 = 不派发并补记
   *（链上本次 APPROVED/user 之后追加一条 DENIED 的复查叙事——审计可答「批准了为什么没执行」），
   * 本次不写 grant。只复查 deny 类（readonly / 文件规则 deny 与工作区外 / 命令规则 deny / 网络轴
   * 非放行）——ask 已由本次人审兑现、allow 无碍。返回否决原因（null = 复查通过）。
   */
  private recheckAfterHumanWait(call: { id: string; tool: string; args: Record<string, unknown> }): string | null {
    const action = fileActionOf(call.tool)
    if (this.policy === 'readonly' && action !== 'read' && call.tool !== 'browser_read') {
      return `session-policy:readonly deny ${action ?? call.tool}${AUTHZ_RECHECK_TAIL}`
    }
    if (action && this.fileSecurity) {
      const d = this.fileSecurity.decide(action, call.args['path'], this.workspaceRoot)
      if (d.tier === 'deny') {
        return `${d.rule ? `file-rule:${d.rule.id} deny ${action}` : `file-arg:missing-path deny ${action}`}${AUTHZ_RECHECK_TAIL}`
      }
      if (d.tier === 'fallback-outside') return `file-fallback:outside-workspace deny ${action}${AUTHZ_RECHECK_TAIL}`
    }
    if (call.tool === 'bash_run' && this.commandSecurity) {
      const command = typeof call.args['command'] === 'string' ? String(call.args['command']) : ''
      const cd = command.trim() ? this.commandSecurity.decide(command) : null
      if (cd?.tier === 'deny') return `command-rule:${cd.rule.id} deny（${cd.rule.note ?? cd.rule.pattern}）${AUTHZ_RECHECK_TAIL}`
    }
    if (this.fileSecurity) {
      const url =
        call.tool.startsWith('mcp_')
          ? (this.mcpToolUrl?.get(call.tool) ?? null)
          : call.tool === 'browser_open' && typeof call.args['url'] === 'string'
            ? call.args['url']
            : null
      if (url) {
        const nd = this.fileSecurity.decideNetwork(url)
        if (nd && nd.tier !== 'allow') return `net-rule:${nd.rule.id} ${nd.tier} ${nd.rule.pattern}${AUTHZ_RECHECK_TAIL}`
      }
    }
    return null
  }

  /**
   * ③人审门（B-2 从 authorize 编排提取共用——正常门与高危门同源）：内核 decideByUser 120s
   * 超时默认拒绝；三档响应。session 档授予面：browser_open = 域名粒度持久化（§4.7——写失败
   * 不阻断本次已批准授权，下次派发重查自然缺失 = 再次人审）；其余工具 = 工具粒度内存 grant。
   */
  private async humanGate(
    call: { id: string; tool: string; args: Record<string, unknown> },
    capability: AuthzRequest['capability'],
    resource: string,
    authorizationId: string,
    /** WB-5：'session' 决议的授予面覆盖（命令安全 = 规则 id 豁免——不写工具级 grant；缺省 = 既有行为） */
    grantOnSession?: () => void,
    /** 0.36.1（清单 C13 ②）：pending 推送的加法字段（命令安全确认卡逐条列出命中规则）；0.37.0（清单 F2 d）增
     *  `reason`「因何问我」（只给规则 id 与注记，不带资源原文）；缺省 = 既有形态 */
    pendingExtra?: Pick<AuthzPendingPush, 'commandRules' | 'reason'>,
  ): Promise<boolean> {
    // 0.12.0（D-V12-3）：holder 形态——闭包 let 变量在 decideByUser await 边界的 CFA 窄化会把外层读点
    // 判成 never（属性读不受影响）；对象形态实答 = 附注随决策落链（内核 1.25.1，批准/拒绝两档皆可带）
    const answered: { v: { response: AuthzResponse; note?: string } | null } = { v: null }
    const decision = await this.authz.decideByUser(
      { authorizationId, actor: 'user', capability, resource },
      async () => {
        this.deps.emitAuthzPending({
          kind: 'pending',
          workspaceId: this.workspaceId,
          sessionId: this.sessionId,
          requestId: authorizationId,
          tool: call.tool,
          callId: call.id, // 0.25.0（ZS-5）：与聊天流工具卡互锚
          capability,
          resource,
          ...(pendingExtra ?? {}),
          timeoutMs: this.deps.authzTimeoutMs,
          ts: Date.now(),
        })
        answered.v = await this.deps.waitAuthzDecision(this.sessionId, authorizationId)
        // 0.23.0（S-02）：grant 写出移出回调——回调返回值在内核超时竞速落定后被丢弃，回调内写
        // grant = 迟到「会话内允许」绕过超时判决留下会话级放行（复核复现 late-session-approval-
        // after-timeout：第二回合免审执行实锤）。移出后 grant 与链上 APPROVED 单向绑定（下分支）。
        // 1.27.4（S-09）：timeout / cancelled 不走「用户实答 false」形态——reject 短路内核竞速
        //（内核计时器同语义 default-deny——链上 EXPIRED/timeout 字节不变）；用户显式拒绝 =
        // {approve:false} → 内核 DENIED/user（旧链 EXPIRED 原样可读）。answered.v 已定格，
        // 下方 resolved push 的 outcome 口径不变。
        if (answered.v.response === 'timeout' || answered.v.response === 'cancelled') {
          throw new Error(`CAR-E-DESKTOP-AUTHZ-SHORTCIRCUIT: ${answered.v.response}（default-deny 通道——非用户实答）`)
        }
        return {
          approve: answered.v.response === 'once' || answered.v.response === 'session',
          ...(typeof answered.v.note === 'string' && answered.v.note.trim() ? { note: answered.v.note.trim().slice(0, 500) } : {}),
        }
      },
    )
    // 0.36.1（清单 C14②）：批准返回后复查一次会话策略与规则——等待期间切成 readonly / 规则改 deny
    // = 不派发并补记（链上本次 APPROVED 之后追加一条 DENIED 复查叙事；resolved 推送带 veto）
    const veto = decision.decision === 'APPROVED' ? this.recheckAfterHumanWait(call) : null
    if (veto) {
      this.authz.decideByRule(
        { authorizationId: `${this.sessionId}:recheck:${call.tool}:${call.id}`, actor: 'user', capability, resource },
        { decision: 'DENIED', reason: veto },
      )
    }
    // 0.23.0（S-02）：grant 写出 = 仅内核裁决 APPROVED 且本次实答 'session'（与链上决策单向绑定；
    // 竞态窗口闭合——内核 EXPIRED 落链后迟到的 session 实答到此必为 answered.v 命中但 decision 非 APPROVED）。
    // 0.36.1（C14②）：复查否决同样不写 grant（批准的那次执行没有发生——策略恢复后再问一次）
    if (!veto && decision.decision === 'APPROVED' && answered.v?.response === 'session') {
      if (grantOnSession) {
        grantOnSession()
      } else if (call.tool === 'browser_open') {
        const url = typeof call.args['url'] === 'string' ? String(call.args['url']) : ''
        const domain = url ? domainOfUrl(url) : null
        if (domain) {
          try {
            this.deps.browserGrants?.grant(this.sessionId, `browser_open@${domain}`)
          } catch (e) {
            console.error(`[host] browser grant 持久化失败（${domain}）：`, e instanceof Error ? e.message : e)
          }
        }
        // 无域名可解析（畸形 url）→ 不授予——下次派发仍人审（fail-visible）
      } else {
        this.grants.add(call.tool)
      }
    }
    // 1.27.4（S-09）：链上「用户显式拒绝」= DENIED/user、「超时/取消」= EXPIRED/timeout（内核
    // tagged race；旧链 EXPIRED 原样可读）。桌面 resolved push 的 outcome 口径不变——展示层
    // 早已按回调实答区分（denied/timeout/cancelled），链面以内核为真值（不旁路不改写）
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
      workspaceId: this.workspaceId,
      sessionId: this.sessionId,
      requestId: authorizationId,
      outcome,
      decidedBy: outcome === 'approved' ? 'user' : outcome === 'cancelled' ? 'host' : 'timeout',
      ...(veto ? { veto } : {}),
    })
    return decision.decision === 'APPROVED' && !veto
  }

  /** 渲染层 authz:respond 入口（未知 requestId = 已超时/已决——fail-visible） */
  respondAuthz(requestId: string, decision: Exclude<AuthzResponse, 'cancelled'>): void {
    const w = this.waiters.get(requestId)
    if (!w) throw new Error(`CAR-E-DESKTOP: 授权请求不存在或已决（${requestId}）`)
    this.waiters.delete(requestId)
    w(decision)
    this.noteAuthzSettled()
  }

  /** 授权等待注册（service 把 waitAuthzDecision 回调接到这里） */
  awaitAuthzDecision(requestId: string): Promise<AuthzResponse> {
    return new Promise((resolve) => {
      this.waiters.set(requestId, resolve)
    })
  }

  /** 句柄收口：store 关闭（续写 CAR-E-STORE fail-fast）+ 在途授权以 cancelled 决 */
  close(): void {
    for (const [id, w] of this.waiters) {
      w('cancelled')
      this.deps.emitAuthzResolved({
        kind: 'resolved',
        workspaceId: this.workspaceId,
        sessionId: this.sessionId,
        requestId: id,
        outcome: 'cancelled',
        decidedBy: 'host',
      })
    }
    this.waiters.clear()
    // v0.20.0：会话关闭 = 在途提问全量收口（unanswered——禁静默代答，禁悬挂烧等待器）
    this.resolveAllQuestionsUnanswered()
    if (this.pendingRetry) {
      // CR-1：退避等待中的重试轮随句柄收口取消（不落叙事——会话已关，重启后默认不自动续）
      clearTimeout(this.pendingRetry.timer)
      this.pendingRetry = null
    }
    // VB 批：在途验收 / 活动 hold 随句柄收口失效（不落叙事——重启后由 recoverAcceptanceAfterRestart 补记）
    this.bumpAcceptance('closed')
    if (this.boundaryHold) {
      if (this.boundaryHold.timer) clearTimeout(this.boundaryHold.timer)
      this.boundaryHold = null
    }
    // VB2 批二：影子副本验证在途——树杀在跑命令并清副本（副本清理在执行器的 finally 里随中止落地；
    // 进程被杀来不及清的残留由启动清扫收）
    if (this.acceptanceInFlight?.verifyAbort) {
      this.acceptanceInFlight.verifyAbort()
      this.deps.cancelTurnAuthz?.(this.sessionId, this.acceptanceInFlight.runId)
    }
    this.closed = true
    this.abort.aborted = true
    // T-K2-4：级联收口 = abort 全部子链 + 子链 store 关闭（与父 store 关闭同点）
    this.subagents?.closeAll()
    // T-FV-2：bash 后台任务级联收口
    this.bashTasks?.closeAll()
    this.store.close()
  }

  /** 用量聚合（usage 事件真实值求和——D-S2-4 禁估算） */
  usage(): SessionUsageResult {
    return usageOver(this.knownEvents())
  }
}

/** usage 聚合纯函数（resumable 传 log.events；只读会话传解析回放集——同一口径） */
/**
 * 链上会话级参数读回（2026-12-20 长任务实战缺口七——重启后档位不回填）：model/set 是会话级参数的落链口径
 * （链即真值）。恢复句柄此前恒为「窗口未声明 / 思考档未选」——界面（读链）显示的档位重启后不随请求下发
 * （max_tokens 回内核缺省、压缩触发线回退端点窗口），直到再选一次模型。
 * 语义与 session:set-model 写入口逐条对齐：窗口取最近一次 model/set（该条无键 = 未声明——写入口每次整体覆盖）；
 * 思考档取最近一次**带 reasoning 键**的 model/set（选模型不带档位 = 档位不变——写入口只在该键在场时覆盖）。
 * 模型名不在此读回（维持 car.config 缺省——既有行为，不在本缺口内改动）。
 */
function restoreModelParams(h: SessionHandle, events: readonly { kind: string; payload: unknown }[]): void {
  let latestSeen = false
  let reasoning: 'off' | 'low' | 'medium' | 'high' | null = null
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.kind !== 'system') continue
    const p = (e.payload ?? null) as Record<string, unknown> | null
    if (!p || p['type'] !== 'model/set') continue
    if (!latestSeen) {
      latestSeen = true
      const cw = p['contextWindow']
      if (typeof cw === 'number' && cw > 0) h.sessionWindow = cw
    }
    const re = p['reasoning']
    if (reasoning === null && (re === 'off' || re === 'low' || re === 'medium' || re === 'high')) reasoning = re
    if (latestSeen && reasoning !== null) break
  }
  if (reasoning !== null) h.sessionReasoning = reasoning
}

export function usageOver(events: readonly SessionEventDTO[]): SessionUsageResult {
  let turns = 0
  let requests = 0
  const usageTurns = new Set<string>()
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheCreation = 0
  let lastInput: number | null = null
  let lastOutput: number | null = null
  let reasoning = 0
  let hasReasoning = false
  let lastReasoning: number | null = null
  // FR-2（2027-01-02，清单 H21 = A）：演化侧只读分项——聚合 memory/evolution 叙事携带的 usage
  //（一次性 log 的 usage 事件不进会话总量，此处单列 = 执行 / 演化分账观测）；无带 usage 的叙事不带键
  let evoRuns = 0
  let evoInput = 0
  let evoOutput = 0
  let evoCacheRead = 0
  let evoCacheCreation = 0
  for (const e of events) {
    if (e.kind === 'turnEnd' && !e.turnId.startsWith('authz:')) turns++
    if (e.kind === 'system') {
      const np = (e.payload ?? {}) as Record<string, unknown>
      if (np['type'] === 'memory/evolution') {
        const u = (np['usage'] ?? null) as Record<string, unknown> | null
        if (u && typeof u['input'] === 'number' && typeof u['output'] === 'number') {
          // 旧形态叙事（两分量）的缓存分量按 0 计入 = 「未记录」而非「零命中」
          evoRuns++
          evoInput += u['input'] as number
          evoOutput += u['output'] as number
          evoCacheRead += typeof u['cacheRead'] === 'number' ? (u['cacheRead'] as number) : 0
          evoCacheCreation += typeof u['cacheCreation'] === 'number' ? (u['cacheCreation'] as number) : 0
        }
      }
    }
    if (e.kind !== 'usage') continue
    const p = (e.payload ?? {}) as Record<string, unknown>
    const n = (k: string): number => (typeof p[k] === 'number' ? (p[k] as number) : 0)
    input += n('input')
    output += n('output')
    cacheRead += n('cacheRead')
    cacheCreation += n('cacheCreation')
    // S5（D-S5-3 / K-MP-2b）：分段事实聚合——provider 真实细分，无事实不带键（禁估算）
    const seg = (p['segments'] ?? null) as { reasoningTokens?: unknown } | null
    if (seg && typeof seg.reasoningTokens === 'number') {
      reasoning += seg.reasoningTokens
      hasReasoning = true
      lastReasoning = seg.reasoningTokens
    }
    if (typeof p['input'] === 'number') lastInput = p['input'] as number
    if (typeof p['output'] === 'number') lastOutput = p['output'] as number
    requests++
    usageTurns.add(e.turnId)
  }
  return {
    turns,
    requests,
    turnsWithUsage: usageTurns.size,
    input,
    output,
    cacheRead,
    cacheCreation,
    lastInput,
    lastOutput,
    ...(hasReasoning ? { segments: { reasoningTokens: reasoning }, lastSegments: { reasoningTokens: lastReasoning! } } : {}),
    coverage: turns > 0 ? usageTurns.size / turns : null,
    ...(evoRuns > 0 ? { evolution: { runs: evoRuns, input: evoInput, output: evoOutput, cacheRead: evoCacheRead, cacheCreation: evoCacheCreation } } : {}),
  }
}

function describeResource(tool: string, args: Record<string, unknown>): string {
  if (fileActionOf(tool) && typeof args['path'] === 'string') return String(args['path'])
  return JSON.stringify(args).slice(0, 120)
}
