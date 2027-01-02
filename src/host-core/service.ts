/**
 * 宿主服务装配（宿主核心门面；零 Electron import——S1 规划 D-S1-1，S2 扩展）
 *
 * S2 编排面：常驻句柄注册表（本进程新建会话可续写）+ 推送出口（service 层 emit
 * 永不 throw——推送失败不破坏落链）+ 授权等待注册表（requestId 全局唯一，内嵌
 * sessionId）+ 会话索引面（标题/删除态权威源）。
 * dispatch 通道校验 = 契约白名单 + 载荷形状逐通道 fail-visible。
 */
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { forkInSession, loadSessionLog, MemoryStore, pendingSteerTurns, redact, SessionLog } from '@lqc123qwe/car-runtime'
import {
  IpcChannel,
  IpcPushTopic,
  type AuthzDecisionInput,
  type AuthzPendingPush,
  type FileDiffResultDTO,
  type FileOpenResultDTO,
  type FileRestoreResultDTO,
  type FilePreviewResultDTO,
  type HostProbeResult,
  type MemoryEvolveResultDTO,
  type QuestionAnswerInput,
  type RepoWikiExportResultDTO,
  type RepoWikiHistoryDTO,
  type RepoWikiManifestDTO,
  type RepoWikiRevisionDTO,
  type RepoWikiRollbackResultDTO,
  type RepoWikiVerifyResultDTO,
  type CapabilityRollbackResultDTO,
  type CapabilityHistoryDTO,
  type SessionInfo,
  type SessionEventDTO,
  type SessionOpenResult,
  type SessionRestoreResult,
  type SessionRuntimeState,
  type SessionUsageResult,
  type ToolSourceHotStateDTO,
  type WorkspaceInfo,
} from '../shared/ipc-contract.ts'
import { IMAGE_PREVIEW_MAX_BYTES, classifyPreviewFile, imageMimeOf } from '../shared/file-preview.ts'
import { COMPACTION_THRESHOLD_PCT, COMPACTION_THRESHOLD_RATIO, defaultCompactionThreshold, effectiveThresholdRatio } from '../shared/compaction-policy.ts'
import { memoryPressureOf, EVOLVE_AUTO_PCT, EVOLVE_REVIEW_TIMEOUT_MS, type EvolutionCandidate } from '../shared/memory-evolution.ts'
import { buildEvolvePrompt, parseEvolveResponse } from './memoryEvolve.ts'
import { harnessSurfaceOf } from './harnessSurface.ts'
import { SUBAGENT_TYPES } from './subagentTypes.ts'
import {
  buildBaseline,
  buildOutlinePrompt,
  buildPagePrompt,
  buildPageSources,
  corpusSha256,
  parseOutlineResponse,
  readGitHead,
  scanWorkspace,
  stripFences,
  REPO_WIKI_CHAR_BUDGET,
  REPO_WIKI_MAX_FILES,
  SAFE_ID_RE,
  type WikiCorpusFile,
  type WikiOutlinePage,
} from './repoWiki.ts'
import { computeWikiStale, peekGitHead, type StaleComputeResult } from './repoWikiChangeMap.ts'
import {
  buildReviseEvent,
  historyRowsOf,
  pageEntryAfterRollback,
  diskIsRecorded,
  planRollback,
  reviseHistoryOf,
  sha256Text,
  snapshotOfPage,
  type WikiPageSnapshot,
} from './repoWikiRevise.ts'
import { probeSeam } from './probe.ts'
import { WorkspaceRegistry } from './workspaces.ts'
import { listDirLevel, listWorkspaceEntries, searchWorkspaceContent, searchWorkspacePaths } from './workspace-files.ts'
import { SessionHandle, usageOver, type AuthzResponse } from './session-handle.ts'
import { SubagentManager, childSessionIds, recoverChildSessions, type ChildModelFnOpts } from './subagent.ts'
import { BashTaskManager } from './bashTasks.ts'
import { BrowserTasks, BROWSER_CDP_PORT } from './browserTasks.ts'
import { createBrowserStore } from './browserStore.ts'
import { createBashWakeupStore, type BashWakeupStore } from './wakeupStore.ts'
import { createBrowserGrantsStore } from './browserGrants.ts'
import {
  assertSafeId,
  listSessions,
  noteSessionAppended,
  parseSessionEvents,
  readSessionIndex,
  searchSessionContents,
  sessionInfo,
  sessionStoragePlan,
  writeSessionIndex,
  type SessionIndexEntry,
  type SessionStoragePlan,
} from './sessions.ts'
import { createSessionStorageStore } from './sessionStorageStore.ts'
import { sessionAuditReport, exportSessionForensics } from './auditReport.ts'
import { nullPriceProvider, workspaceMeteringSummary, type PriceProvider } from './metering.ts'
import { pluginRegistryStore, loadPlugins, createMcpFace, mergeToolSources, type McpFace, type PluginState, type PluginLoadResult } from './toolSources.ts'
import { createHotReload, fsWatchDef, type HotReloadHandle, type HotWatcherDef } from './hotReload.ts'
import { createHotReloadStore } from './hotReloadStore.ts'
import { listCapabilities, writeCapability, editCapability, deleteCapability, loadCapability, restoreCapability, capabilitiesDirFor, CAPABILITY_ID_RE, type CapabilityEntry } from './capabilities.ts'
import { CAPABILITY_ROLLBACK_TYPE, capabilityHistoryOf, planCapabilityRollback } from './capabilityHistory.ts'
import { skillMdToCapability } from './skill-import.ts'
import { warmCarConfig, loadCarConfig, mergeLlmConfig, type LlmAdapter, type RoutingDecision } from '@lqc123qwe/car-runtime'
import { retractDoctorRow } from './turnRetract.ts'
import { inTurnDoctorRow } from './turnCompact.ts'
import type { CheckpointRequest } from './turnCheckpoint.ts'
import { MODEL_META, resolveModelMeta } from './modelMeta.ts'
import { runDoctor, summarizeRecentFailures, summarizeRecentSettlements, summarizeChainDiskRecon, summarizeGitEvidence, summarizePluginSignatures, type TurnEndLite, type DoctorRow } from './doctor.ts'
import { collectChainDiskReconAcross } from './reconciliation.ts'
import { collectGitEvidence } from './gitEvidence.ts'
import { drainForShutdown, SHUTDOWN_DRAIN_TIMEOUT_MS } from './shutdown.ts'
import type { SettlementLite } from '../shared/settlement-rows.ts'
import { createChatModelFn, loadHostRuntime, type HostRuntime } from './model.ts'
import { builtinTools, fsReadTool, knowledgeReadTool, memoryEntryDescription, type KnowledgeReadProvider, type KnowledgeWikiCatalogItem } from './tools.ts'
import { createFileSecurityEngine, type FileSecurityEngine } from './fileSecurity.ts'
import { createFileSecurityStore } from './fileSecurityStore.ts'
import { createCommandSecurityEngine, type CommandSecurityEngine } from './commandSecurity.ts'
import { createCommandSecurityStore } from './commandSecurityStore.ts'
import { createSecuritySettingsStore, type SessionPolicy } from './securitySettingsStore.ts'
import { createContinuationStore, ACCEPTANCE_RETRIES_HARD_CAP } from './continuation-run.ts'
import { parseAcceptanceSpec } from './acceptance-verdict.ts'
import { createAcceptanceSpecStore } from './acceptanceSpecStore.ts'
import { createWorkspaceAcceptanceStore } from './workspaceAcceptanceStore.ts'
import { sweepEvidenceRoot, sweepShadowRoot } from './verify-runner.ts'
import { createDeliveryStore } from './deliveryStore.ts'
import { createDelivery, DELIVERY_NOTIFY_BODY_MAX_CHARS, DESKTOP_NOTIFY_SURFACE, type SurfaceAdapter } from './delivery.ts'
import { createDeliverySettingsStore } from './deliverySettingsStore.ts'
import { createToolfaceCacheObsStore } from './toolfaceCacheObs.ts'
import { createPersonalizationStore } from './personalizationStore.ts'
import { createUserProfileStore } from './userProfileStore.ts'
import { buildDisciplineText } from '../shared/userProfile.ts'
import { buildOverviewInjectionText, REPO_WIKI_OVERVIEW_BUDGET, trustTierOf, type KnowledgeTrustInput, type RepoWikiBackflowState, type WikiPageContent } from '../shared/repoWikiBackflow.ts'
import { checkReasoningLevel, reasoningLimitsOf, type ReasoningLimitsDTO } from '../shared/reasoning-limits.ts'
import { createRepoWikiSettingsStore, type RepoWikiSettingsStore } from './repoWikiSettingsStore.ts'
import { createBackupStore } from './backupStore.ts'
import { applyRestore, assessRestore, ERR_BUSY, ERR_NO_CHANGE, ERR_READONLY, fileChangeAt, resolveInsideWorkspace, resolveInsideBackup, sha256Of } from './fileRestore.ts'
import type { HostModelFn, HostToolDef } from './types.ts'

export interface HostServiceOptions {
  /** 桌面 = app.getPath('userData')；测试 = 注入临时目录（D-S1-4） */
  userDataDir: string
  /** 默认 120_000（内核 AuthzService 同值）；测试注入短超时 */
  authzTimeoutMs?: number
  /**
   * 批 B（0.23.0 / S-04）：宿主代次——main 每次拉起宿主 +1 并经 CAR_HOST_EPOCH 注入（host-entry 读取）；
   * 运行时快照携带此值，渲染层据此丢弃旧代次快照。缺省 0 = 未注入（裸宿主 / 测试形态）。
   */
  hostEpoch?: number
  /**
   * 价目 Provider（S3-S5 / R-D5）：缺省 null Provider——金额「价目未同步」（禁 0 禁估算）；
   * 平台 t_model_price 同步可用后注入实现
   */
  priceProvider?: PriceProvider
  /**
   * 测试注入：覆盖 chatStep 生产路径的模型回调工厂（内核 runTurn 仍真跑——行为证明）。
   * 工厂接收句柄：假模型须复刻 chatStep 的落链行为（assistant 文本非空即 append——
   * chatStep.ts:129 口径），否则事件流与生产路径不等价。
   */
  modelFnOverride?: (h: SessionHandle) => HostModelFn
  /**
   * K2（1.16 子 Agent）：测试注入——覆盖子 Agent 模型回调工厂（生产 = createChatModelFn
   * 同装配的受限形态；子链 runTurn 仍真跑——行为证明）。缺席且 runtime 不可用 = 编排工具不挂。
   */
  childModelFnOverride?: (o: ChildModelFnOpts) => HostModelFn
  /**
   * T-ME：auto 进化候选复核超时（缺省 120s——timeout-default-deny 同语义；测试注入短值）。
   * 仅 auto 运行挂计时器；手动运行不超时。
   */
  memoryEvolveReviewTimeoutMs?: number
}

export type PushMessage = { topic: string; payload: unknown }

// ── M-8（安全复核 2026-11-29 P0）：capability 导入文件面收紧 ─────────────────────
// main 侧 dialog 交接令牌已收口「路径来源」；本面为宿主纵深：扩展名白名单（仅 .md——SKILL.md
// 互认面）+ 大小上限（读盘前 stat 拒超大）+ fileSecurity.hardReject('read') 全语义（deny 规则 +
// 工作区外均拒——与 fs_read 同口径：预览/导入不得成为安全周界外的读文件通道；复核原文口径）。
// 行为注记：导入来源由此收紧为「工作区内 .md」——跨工作区 SKILL.md 复用走工作区文件复制。
export const CAPABILITY_IMPORT_FILE_MAX_BYTES = 512 * 1024

export interface CapabilityImportGateError {
  ok: false
  error: string
}

export function capabilityImportGate(
  fileSecurity: FileSecurityEngine,
  workspaceRoot: string,
  file: string,
): CapabilityImportGateError | null {
  if (!/\.md$/i.test(file)) return { ok: false, error: '仅支持 .md（SKILL.md 互认面——其他扩展名一律拒绝）' }
  let size = 0
  try {
    size = statSync(file).size
  } catch {
    return null // 不存在/不可 stat → 交给后续 readFileSync 自然 fail-visible（ENOENT 全文）
  }
  if (size > CAPABILITY_IMPORT_FILE_MAX_BYTES) {
    return { ok: false, error: `文件超限（${size} > ${CAPABILITY_IMPORT_FILE_MAX_BYTES} 字节——导入面拒超大文件）` }
  }
  const reject = fileSecurity.hardReject('read', file, workspaceRoot)
  if (reject) return { ok: false, error: reject.replace('fs_read', 'capability:import') }
  return null
}

export interface HostService {
  dispatch(channel: string, payload: unknown): Promise<unknown>
  /** 推送出口注册（host-entry 转 utilityProcess parentPort → main 转渲染层） */
  onPush(handler: (m: PushMessage) => void): void
  /** MCP stdio 子进程等生命周期收口（测试 finally / 宿主退出前调用） */
  dispose(): void
}

export function createHostService(opts: HostServiceOptions): HostService {
  const registry = new WorkspaceRegistry(opts.userDataDir)
  const authzTimeoutMs = opts.authzTimeoutMs ?? 120_000
  // 文件安全（S3-S2）：应用级单例——store（userData/file-security.json 持久化）+ 引擎（规则面判定）
  const fileSecurityStore = createFileSecurityStore(opts.userDataDir)
  const fileSecurity: FileSecurityEngine = createFileSecurityEngine(fileSecurityStore)
  // 命令安全（WB-5 v0.19 C2）：应用级单例——store（userData/command-security.json 分置）+ 引擎（bash_run 命令内容面）
  const commandSecurityStore = createCommandSecurityStore(opts.userDataDir)
  const commandSecurity: CommandSecurityEngine = createCommandSecurityEngine(commandSecurityStore)
  // 安全中心设置 + 自动备份（S3-S3）：默认策略 / 备份开关与配额（backup 配置闭包即时读设置）
  const securitySettings = createSecuritySettingsStore(opts.userDataDir)
  // CR-1（0.26.0）：连续执行设置（Run 预算等——每次检查点现读，设置变更对下一个检查点即生效）
  const continuationStore = createContinuationStore(opts.userDataDir)
  // VB / DL 批：会话级显式验收契约 + 交付层（登记表 / 设置）——缺省关 / 空表，无登记零漂移
  const acceptanceSpecs = createAcceptanceSpecStore(opts.userDataDir)
  // VB2 批二：工作区级独立验收开关（文件类契约来源——技能随附 / 工作区默认 GOALS.md——须该工作区显式开启才生效）
  const workspaceAcceptance = createWorkspaceAcceptanceStore(opts.userDataDir)
  // VB2 批二：影子副本验证的落盘根（userData 受管证据 + 副本根；启动时各清一次残留）
  const verifyEvidenceRoot = join(opts.userDataDir, 'acceptance-evidence')
  const verifyShadowRoot = join(opts.userDataDir, 'acceptance-shadow')
  // 启动清扫（best-effort，失败只留痕）：残留副本按 2h 龄清（单轮验证上限 8×10min < 2h——不会误清在途副本）；证据按 14d 龄清
  void sweepShadowRoot(verifyShadowRoot, 2 * 3600_000).catch((err) => console.error('[verify-runner] 副本根清扫异常：', err instanceof Error ? err.message : err))
  void sweepEvidenceRoot(verifyEvidenceRoot, 14 * 24 * 3600_000).catch((err) => console.error('[verify-runner] 证据根清扫异常：', err instanceof Error ? err.message : err))
  const deliveryStore = createDeliveryStore(opts.userDataDir)
  const deliverySettings = createDeliverySettingsStore(opts.userDataDir)
  // AT-1（清单 H26）：工具面前缀稳定性观测行的旁车落点（懒建文件——首条变更前零文件；CAR_LLM_PROMPT_CACHE=off 连坐零残留）
  const toolfaceCacheObs = createToolfaceCacheObsStore(opts.userDataDir)
  // T-MP：个性化设置（端侧偏好——不进审计链；会话创建时快照注入）
  const personalizationStore = createPersonalizationStore(opts.userDataDir)
  // WB-2：用户级画像（userData 级 = 跨工作区；显式开关出厂关 + 预算 fail-visible——会话创建时快照注入）
  const userProfileStore = createUserProfileStore(opts.userDataDir)
  const backup = createBackupStore(opts.userDataDir, () => securitySettings.get().autoBackup)
  // v0.20 批三：会话/日志存储全局数据根（userData/session-storage.json——main 与宿主共读，
  // get 读盘直读保跨进程新鲜度；改道仅对新会话生效，存量冻结原地）
  const sessionStorageStore = createSessionStorageStore(opts.userDataDir)
  /** 会话存储解析计划（每次现算——cfg 读盘直读；纯函数零副作用） */
  function sessionPlanFor(workspaceId: string, workspaceRoot: string): SessionStoragePlan {
    return sessionStoragePlan(workspaceRoot, workspaceId, sessionStorageStore.get())
  }
  // 价目 Provider（S3-S5 / R-D5 两模式）：本地模式 = null Provider（金额「价目未同步」禁 0）；
  // 平台价目同步可用后由装配方注入实现（接口面预留）
  const priceProvider: PriceProvider = opts.priceProvider ?? nullPriceProvider()
  // —— S4-S1：插件/MCP 工具源装载面 ——
  const pluginRegistry = pluginRegistryStore(opts.userDataDir)
  let lastPluginLoad: PluginState[] | null = null
  const mcpFaces = new Map<string, { fp: string; face: McpFace }>()
  /** 工作区 MCP 面懒建（config 指纹缓存——mcp.servers 变更才重建；register 逐 server 隔离） */
  async function ensureMcpFace(workspaceId: string, root: string): Promise<McpFace> {
    await warmCarConfig({ cwd: root })
    const loaded = loadCarConfig({ cwd: root })
    if (loaded.error) throw new Error(loaded.error)
    const servers = loaded.config.mcp?.servers ?? {}
    const fp = JSON.stringify(servers)
    const cached = mcpFaces.get(workspaceId)
    if (cached && cached.fp === fp) return cached.face
    cached?.face.close()
    const face = createMcpFace(servers)
    await face.registerAll()
    mcpFaces.set(workspaceId, { fp, face })
    return face
  }
  /** 工具源装载（S3-S2 builtin + S4 插件/MCP）——session:create / resume 共用；
   *  C1（W-4）：热更新缺省关（D-V10-2）——开启且 last-good 在位时插件源取热快照（MCP 面不变） */
  async function loadExtraTools(workspaceId: string, root: string): Promise<{ extraTools: HostToolDef[]; mcpToolUrl: Map<string, string>; pluginStates: PluginState[] }> {
    const face = await ensureMcpFace(workspaceId, root)
    const hotSnap = hotHandle?.get().value ?? null
    const pluginLoad = hotSnap ?? (await loadPlugins(pluginRegistry.get()))
    lastPluginLoad = pluginLoad.states
    const extraTools = [...pluginLoad.tools, ...face.tools()]
    const mcpToolUrl = new Map<string, string>()
    for (const t of extraTools) {
      const u = face.urlOf(t.name)
      if (u) mcpToolUrl.set(t.name, u)
    }
    return { extraTools, mcpToolUrl, pluginStates: pluginLoad.states }
  }
  // C14①（0.36.1）：未签名插件 warn 放行的会话链留痕 = handle.noteUnsignedPlugins（面板 / doctor 之外链上
  // 留 id 与 manifest 名，不出路径）。0.37.0 起随句柄**首次派发的 turn/dispatch 载荷**落链：装配期（创建
  // 与打开即恢复两条建句柄路径）不另落叙事——既有契约「空会话链长恒 1」「干净打开零追加」不动（未签名
  // 插件在位时旧落法会让每条新会话 2 个事件、每次打开再 +1）。无未签名装载 = 不登记，缺席即事实。

  // —— C1：工具源热更新（W-4 last-good 快照语义；缺省关 D-V10-2）——
  // 能力库登记：读径即热（每请求闭包重读盘，loadCapabilities 闭包即时 listCapabilities）——
  // 无冻结快照面，W-4 能力库缺口在本架构不存在，热引擎只作用于插件工具源
  const hotStore = createHotReloadStore(opts.userDataDir)
  let hotHandle: HotReloadHandle<PluginLoadResult> | null = null
  /** watcher 定义：登记文件（目录监听滤 plugin-paths.json——原子写 rename-over 后目录监听仍活）+ 各插件文件 */
  const hotWatcherDefs = (): HotWatcherDef[] => [
    fsWatchDef('plugin-paths.json', opts.userDataDir, (fn) => fn === null || fn === 'plugin-paths.json'),
    ...pluginRegistry.get().map((r) => fsWatchDef(`plugin:${r.id}`, r.file)),
  ]
  async function ensureHotHandle(): Promise<HotReloadHandle<PluginLoadResult> | null> {
    if (!hotStore.get().toolSourcesHot) return null
    if (!hotHandle) {
      hotHandle = createHotReload<PluginLoadResult>({ label: 'tool-sources', rebuild: () => loadPlugins(pluginRegistry.get()) })
      hotHandle.arm(hotWatcherDefs())
    }
    await hotHandle.refresh('ensure')
    lastPluginLoad = hotHandle.get().value?.states ?? lastPluginLoad
    return hotHandle
  }
  /** 登记变更后重挂 watcher（新插件文件集）+ 立即重建（states 即时新鲜——修旧账：register 后 states 曾陈旧至下次会话创建） */
  async function hotRefreshAfterRegistryChange(): Promise<void> {
    const h = await ensureHotHandle()
    if (!h) return
    h.arm(hotWatcherDefs())
    await h.refresh('registry-change')
    lastPluginLoad = h.get().value?.states ?? lastPluginLoad
  }
  function toolSourceHotState(): ToolSourceHotStateDTO {
    const snap = hotHandle?.get()
    return {
      enabled: hotStore.get().toolSourcesHot,
      degraded: hotHandle?.degraded() ?? false,
      hasSnapshot: snap?.value != null,
      lastCommitAt: snap?.committedAt ?? null,
      loadErrors: snap?.loadErrors ?? [],
      watching: hotHandle?.watching() ?? [],
    }
  }
  const handles = new Map<string, SessionHandle>()
  // 0.23.0（S-02 / 2026-12-04 交互复核）：授权 waiter 原子终结注册表——裸 Promise 升级为
  // {resolve, timer} 条目 + settle 单出口（删除 + 清计时器 + resolve，先到先决：答复/超时/取消
  // 只能赢一次）。宿主侧镜像超时与内核 decideByUser 同源 authzTimeoutMs——内核竞速落定
  // （EXPIRED 落链）时同步移除可答入口，迟到响应拿 alreadySettled（复现实锤：裸 Promise 在
  // 超时后仍保留 → 迟到 session 写 grant → 下一回合免审执行）。
  interface AuthzWaiterEntry {
    resolve: (d: { response: AuthzResponse; note?: string }) => void
    timer: ReturnType<typeof setTimeout>
  }
  const authzWaiters = new Map<string, AuthzWaiterEntry>()
  /** 已终结授权 requestId 墓碑（迟到响应 alreadySettled 判别面；会话收口按前缀清理 + FIFO 封顶） */
  const settledAuthz = new Set<string>()
  /**
   * 批 B（0.23.0 / S-03）：在途授权卡卡面元数据（requestId → AuthzPendingPush）——运行时快照
   * pendingAuthz 的重建数据源。emitAuthzPending 时登记、settle/镜像超时时移除；sessionId 为卡片
   * 展示所在的会话（子链卡携父会话 id → 归入父快照）。
   */
  const authzPendingMeta = new Map<string, AuthzPendingPush>()
  /** 批 B（S-03）：运行时修订号——每份快照 +1（宿主进程内单调；渲染层按 (hostEpoch, rev) 新者胜） */
  let runtimeRev = 0

  /**
   * 运行时快照推送（批 B / S-03）：修订号递增 + push:session-runtime。会话无活句柄（已关闭 / 已删除 /
   * 宿主重启后尚未重开）= 无运行时可报，静默跳过。
   */
  function emitRuntimeFor(sessionId: string): void {
    const h = [...handles.values()].find((x) => x.sessionId === sessionId)
    if (!h) return
    emit(IpcPushTopic.SessionRuntime, runtimeSnapshotOf(h))
  }

  /** 批 C（S-06）：取一份新修订的运行时快照（push 与 turn:send 回包共用——两路同源同修订序） */
  function runtimeSnapshotOf(handle: SessionHandle): SessionRuntimeState {
    return handle.runtimeState(++runtimeRev)
  }

  /** 批 D（S-07）：宿主链头 seq（session:open 回包——渲染层投影对齐依据；空链 = null） */
  function headSeqOf(events: readonly SessionEventDTO[]): number | null {
    return events.length > 0 ? events[events.length - 1]!.seq : null
  }

  function emitRuntimeForAuthz(requestId: string): void {
    const push = authzPendingMeta.get(requestId)
    if (push) emitRuntimeFor(push.sessionId)
  }

  /** 会话在途授权卡（批 B / S-03）——以注册表 authzWaiters 为准、meta 供卡面：已终结条目恒不在册 */
  function pendingAuthzCardsFor(sessionId: string): AuthzPendingPush[] {
    const out: AuthzPendingPush[] = []
    for (const requestId of authzWaiters.keys()) {
      const push = authzPendingMeta.get(requestId)
      if (push && push.sessionId === sessionId) out.push(push)
    }
    return out
  }

  function registerAuthzWaiter(requestId: string, resolve: (d: { response: AuthzResponse; note?: string }) => void): void {
    const timer = setTimeout(() => {
      if (authzWaiters.get(requestId)?.timer !== timer) return // 已被答复/取消先行 settle
      authzWaiters.delete(requestId)
      markAuthzSettled(requestId)
      resolve({ response: 'timeout' })
      emitRuntimeForAuthz(requestId) // 批 B（S-03）：镜像超时 = 等待卡收口变更点
      wakeBoundaryHoldForAuthz(requestId) // VB 批 §4.4：超时也是结算——等人边界 hold 重算
      authzPendingMeta.delete(requestId)
    }, authzTimeoutMs)
    authzWaiters.set(requestId, { resolve, timer })
    emitRuntimeForAuthz(requestId) // 批 B（S-03）：等待卡登记变更点（pending 推送已先于注册发出）
  }

  function markAuthzSettled(requestId: string): void {
    settledAuthz.add(requestId)
    if (settledAuthz.size > 2000) {
      const oldest = settledAuthz.values().next().value
      if (oldest !== undefined) settledAuthz.delete(oldest)
    }
  }

  /** 原子 settle（答复/取消共用单出口）——false = 已终结（调用方回 alreadySettled） */
  function settleAuthzWaiter(requestId: string, value: { response: AuthzResponse; note?: string }): boolean {
    const entry = authzWaiters.get(requestId)
    if (!entry) return false
    authzWaiters.delete(requestId)
    clearTimeout(entry.timer)
    markAuthzSettled(requestId)
    entry.resolve(value)
    // 批 B（S-03）：等待卡收口变更点——同步先于回调续体（resolve 续体在微任务），快照不带该卡
    emitRuntimeForAuthz(requestId)
    wakeBoundaryHoldForAuthz(requestId) // VB 批 §4.4：等人边界 hold 的唤醒源（子链人审同注册表）
    authzPendingMeta.delete(requestId)
    return true
  }

  /** VB 批 §4.4：授权结算（答复 / 取消 / 镜像超时）后通知卡片所属父会话的句柄重算边界 hold */
  function wakeBoundaryHoldForAuthz(requestId: string): void {
    const sid = authzPendingMeta.get(requestId)?.sessionId
    const h = sid ? [...handles.values()].find((x) => x.sessionId === sid) : undefined
    h?.noteAuthzSettled()
  }

  function purgeSettledAuthzFor(sessionId: string): void {
    for (const id of [...settledAuthz]) {
      if (id.startsWith(sessionId + ':')) settledAuthz.delete(id)
    }
  }

  const pushHandlers = new Set<(m: PushMessage) => void>()

  const key = (workspaceId: string, sessionId: string): string => workspaceId + '::' + sessionId

  function emit(topic: string, payload: unknown): void {
    for (const h of pushHandlers) {
      try {
        h({ topic, payload })
      } catch (err) {
        // 推送失败禁破坏落链（sink 内 emit——console 留痕后继续）
        console.error(`[host] push 失败（${topic}）：`, err instanceof Error ? err.message : err)
      }
    }
  }

  function requireString(v: unknown, label: string): string {
    if (typeof v !== 'string' || v.length === 0) {
      throw new Error(`CAR-E-DESKTOP: 载荷缺少 ${label}（string）`)
    }
    return v
  }

  function requireAliveHandle(workspaceId: string, sessionId: string): SessionHandle {
    const h = handles.get(key(workspaceId, sessionId))
    if (!h) {
      throw new Error(
        `CAR-E-DESKTOP: 会话不可续写（${sessionId}）——仅本进程新建的会话可运行 turn（先前运行的会话为只读回放，D-S2-6）`,
      )
    }
    return h
  }

  // ── T-FV（原型 fv-mask 复刻）：文件查看器（预览 = fs_read 同管线；打开动作落链；回放 = 只读预览不落链） ──

  /** file/preview | file/open 叙事落链（alive 句柄存在才落——回放/未打开 = logged:false，弹层注记） */
  function fileNarrative(
    workspaceId: string,
    sessionId: string,
    type: 'file/preview' | 'file/open' | 'file/diff',
    extra: Record<string, unknown>,
  ): boolean {
    const handle = handles.get(key(workspaceId, sessionId))
    if (!handle) return false
    handle.appendNarrative(type, extra)
    return true
  }

  /**
   * 受限预览读取：text/csv/html = fs_read 同管线（hardReject 拒 deny/工作区外、二进制拒读、
   * 256KB 截断、redact 脱敏——用户预览与模型读取同一纪律，不另开旁路）；binary 仅 stat 元信息
   * （不读内容——pdf/xlsx 面）；image（B-3）读字节 ≤8MB 回 dataUrl（受管证据目录 carve-out
   * ——用户自阅面非模型面）。规则面命中 tier/ruleId 随叙事（informational——拦截已由
   * fs_read 口径承担）。
   */
  async function filePreview(workspaceId: string, sessionId: string, rawPath: string): Promise<FilePreviewResultDTO> {
    const root = registry.pathOf(workspaceId)
    const kind = classifyPreviewFile(rawPath)
    const decision = fileSecurity.decide('read', rawPath, root)
    const ruleCtx = { tier: decision.tier, ...(decision.rule ? { ruleId: decision.rule.id } : {}) }
    if (kind === 'image') {
      // B-3（D-VB3-3）：图片内嵌预览（≤8MB 栅格类——§4.8 截图证据的用户仲裁可视面）。
      // 受管证据目录 carve-out：userData/browser-shots 在出厂 userData deny 面内，但这是
      // 用户自阅面非模型面（模型 fs 面不触碰证据目录——shot_read 受管交接承担）；
      // 其余路径照常走 hardReject（deny/工作区外拒，与 fs_read 同口径）。
      // abs 一律 resolve 归一（B-3 真模型演练实证：正斜杠绝对路径 C:/... 不归一时
      // startsWith(反斜杠 evidenceRoot) 必 miss → carve-out 失效越界误拒）。
      const abs = resolve(isAbsolute(rawPath) ? rawPath : resolve(root, rawPath))
      const evidenceRoot = resolve(opts.userDataDir, 'browser-shots')
      const inEvidence = abs === evidenceRoot || abs.startsWith(evidenceRoot + sep)
      if (!inEvidence) {
        const msg = fileSecurity.hardReject('read', rawPath, root)
        if (msg) throw new Error(msg)
      }
      const st = statSync(abs) // 不存在 = fail-visible（ENOENT 全文）
      if (st.isDirectory()) throw new Error(`CAR-E-DESKTOP: 预览目标是目录（${rawPath}）`)
      if (st.size > IMAGE_PREVIEW_MAX_BYTES) {
        throw new Error(`CAR-E-DESKTOP: 图片超预览上限（${st.size}B > ${IMAGE_PREVIEW_MAX_BYTES}B——经系统程序打开）`)
      }
      const mime = imageMimeOf(rawPath)
      const logged = fileNarrative(workspaceId, sessionId, 'file/preview', {
        path: rawPath,
        kind,
        bytes: st.size,
        ...(inEvidence ? { evidenceCarveout: true } : {}),
        ...ruleCtx,
      })
      return {
        path: abs,
        kind,
        size: st.size,
        mtime: st.mtimeMs,
        dataUrl: `data:${mime};base64,${readFileSync(abs).toString('base64')}`,
        logged,
        ...ruleCtx,
      }
    }
    if (kind === 'binary') {
      const abs = isAbsolute(rawPath) ? rawPath : resolve(root, rawPath)
      const st = statSync(abs) // 不存在 = fail-visible（ENOENT 全文）
      if (st.isDirectory()) throw new Error(`CAR-E-DESKTOP: 预览目标是目录（${rawPath}）`)
      const logged = fileNarrative(workspaceId, sessionId, 'file/preview', { path: rawPath, kind, bytes: st.size, ...ruleCtx })
      return { path: abs, kind, size: st.size, mtime: st.mtimeMs, logged, ...ruleCtx }
    }
    const read = (await fsReadTool(root, fileSecurity).run({ path: rawPath })) as {
      path: string
      bytes: number
      totalBytes: number
      truncated?: boolean
      redactedCount: number
      content: string
    }
    const abs = isAbsolute(rawPath) ? rawPath : resolve(root, rawPath)
    const st = statSync(abs)
    const logged = fileNarrative(workspaceId, sessionId, 'file/preview', {
      path: rawPath,
      kind,
      bytes: read.bytes,
      redacted: read.redactedCount,
      ...ruleCtx,
    })
    return {
      path: abs,
      kind,
      size: st.size,
      mtime: st.mtimeMs,
      content: read.content,
      ...(read.truncated ? { truncated: true } : {}),
      redactedCount: read.redactedCount,
      logged,
      ...ruleCtx,
    }
  }

  /** 打开动作落链（file/open——shell 成功后由渲染层调用，留痕 = 已发生事实；宿主只管叙事） */
  function fileOpenLog(workspaceId: string, sessionId: string, rawPath: string, how: 'system' | 'browser'): FileOpenResultDTO {
    const logged = fileNarrative(workspaceId, sessionId, 'file/open', { path: rawPath, how })
    return { ok: true, logged }
  }

  /**
   * 0.30.0 批 E（ZS-16）：变更 diff 取数（只读）——写前原件 = 链上备份件（fs_read 同管线：备份根内词法校验、
   * 二进制拒读、256KB 截断、redact 脱敏）；写后 = 链上 args.content（同脱敏）；还原安全评估随包
   * （alive 会话落 file/diff 叙事；只读回放 = logged:false，评估为 readonly）。
   */
  async function fileDiff(workspaceId: string, sessionId: string, seq: number): Promise<FileDiffResultDTO> {
    const root = registry.pathOf(workspaceId)
    const alive = handles.get(key(workspaceId, sessionId))
    const idx = readSessionIndex(root)
    const deleted = idx.sessions[sessionId]?.deleted === true
    if (deleted) throw new Error('CAR-E-DESKTOP: 会话已删除——无可查看的文件变更')
    const plan = sessionPlanFor(workspaceId, root)
    const file = plan.fileFor(sessionId)
    const events: readonly SessionEventDTO[] = alive ? [...alive.knownEvents()] : existsSync(file) ? loadSessionLog(file).log.events : []
    const ch = fileChangeAt(events, seq)
    if (!ch) throw new Error(ERR_NO_CHANGE(seq))
    // before：写前备份件
    let before: string | null = null
    let beforeState: FileDiffResultDTO['beforeState'] = ch.kind === 'create' ? 'none' : 'missing'
    let beforeBytes: number | null = null
    let truncated: boolean | undefined
    let redactedCount = 0
    const backupAbs = ch.backupPath !== null ? resolveInsideBackup(ch.backupPath, backup.root()) : null
    if (ch.backupPath !== null && backupAbs === null) beforeState = 'unreadable'
    else if (backupAbs !== null && existsSync(backupAbs)) {
      if (statSync(backupAbs).isDirectory()) beforeState = 'directory'
      else {
        try {
          const r = (await fsReadTool(backup.root()).run({ path: backupAbs })) as { totalBytes: number; truncated?: boolean; redactedCount: number; content: string }
          before = r.content
          beforeBytes = r.totalBytes
          truncated = r.truncated
          redactedCount = r.redactedCount
          beforeState = 'available'
        } catch (err) {
          beforeState = err instanceof Error && err.message.includes('二进制') ? 'binary' : 'unreadable'
        }
      }
    }
    // after：链上 args.content（删除 = 无 after）
    let after: string | null = null
    let afterBytes: number | null = null
    if (ch.content !== null) {
      const r = redact(ch.content)
      after = r.redacted
      afterBytes = Buffer.byteLength(ch.content, 'utf8')
      redactedCount += r.redactedCount
    } else if (ch.tool === 'fs_delete') afterBytes = null
    // 当前盘面
    const target = resolveInsideWorkspace(ch.path, root)
    const currentExists = target !== null && existsSync(target)
    const currentSha256 = currentExists && !statSync(target!).isDirectory() ? sha256Of(readFileSync(target!)) : null
    const restore = assessRestore(ch, { exists: currentExists, sha256: currentSha256 }, { alive: alive !== undefined, beforeState, targetInside: target !== null })
    const logged = fileNarrative(workspaceId, sessionId, 'file/diff', { path: ch.path, seq, kind: ch.kind })
    return {
      path: ch.path,
      kind: ch.kind,
      tool: ch.tool,
      turnId: ch.turnId,
      seq: ch.seq,
      before,
      after,
      beforeState,
      beforeBytes,
      afterBytes,
      afterSha256: ch.afterSha256,
      ...(truncated ? { truncated: true } : {}),
      redactedCount,
      restore,
      logged,
    }
  }

  /**
   * 0.30.0 批 E（ZS-16）：安全还原——只还原文件、不回滚会话链。校验全在写盘之前（只读回放 / turn 进行中 /
   * 新建无原件 / 备份淘汰或越界 / 当前 ≠ after 未强制 / 自动备份关闭无处先保）= throw，文件不动；
   * 通过 = 先保后变（当前内容再备份）→ 写回原件 → 落盘校验 → file/restore 叙事落链。
   */
  function fileRestore(workspaceId: string, sessionId: string, seq: number, forced: unknown): FileRestoreResultDTO {
    const handle = handles.get(key(workspaceId, sessionId))
    if (!handle) throw new Error(ERR_READONLY)
    if (handle.busy) throw new Error(ERR_BUSY)
    const ch = fileChangeAt([...handle.knownEvents()], seq)
    if (!ch) throw new Error(ERR_NO_CHANGE(seq))
    const root = registry.pathOf(workspaceId)
    const result = applyRestore(ch, forced, {
      workspaceRoot: root,
      backupRoot: backup.root(),
      backupEnabled: () => securitySettings.get().autoBackup.enabled,
      backupBefore: (target) => {
        const rec = backup.backupBefore(target, root, { workspaceId, sessionId })
        return rec ? { path: rec.path, bytes: rec.bytes } : null
      },
      exists: existsSync,
      readBytes: (p) => readFileSync(p),
      write: (target, bytes) => {
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, bytes)
      },
    })
    handle.appendNarrative('file/restore', {
      path: result.path,
      fromSeq: result.fromSeq,
      bytes: result.restoredBytes,
      ...(result.forced ? { forced: true } : {}),
    })
    return { ok: true, path: result.path, fromSeq: result.fromSeq, forced: result.forced, backup: result.backup, restoredSha256: result.restoredSha256, logged: true }
  }

  // S6（D-S6-1）：工作区记忆存储（per-workspace 懒创建；dir = <workspaceRoot>/.car/memory/）
  const memoryStores = new Map<string, MemoryStore>()
  function getMemoryStore(workspaceRoot: string): MemoryStore {
    let store = memoryStores.get(workspaceRoot)
    if (!store) {
      store = new MemoryStore(join(workspaceRoot, '.car', 'memory'))
      memoryStores.set(workspaceRoot, store)
    }
    return store
  }

  // ── T-ME：记忆进化（手动 + auto）——LLM 直调核（memoryEvolve.ts 纯函数 + 一次性内存 log），
  //    批准落盘走内核 MemoryStore（kind='memory' 事件自动落链）；复核校验 = 链派生（重启安全） ──
  const evolveReviewTimeoutMs = opts.memoryEvolveReviewTimeoutMs ?? EVOLVE_REVIEW_TIMEOUT_MS
  /** 进化模式（workspace 级内存态——端侧 localStorage 权威经 memory:evolve-mode 同步；缺省 manual） */
  const evolveModes = new Map<string, 'manual' | 'auto'>()
  /** 运行中守卫（session 级单飞——LLM 直调不并发） */
  const evolveInFlight = new Set<string>()
  /** auto 运行的复核超时计时器（key = ws::sid::runId；dispose 全清） */
  const evolveTimers = new Map<string, ReturnType<typeof setTimeout>>()

  /** 未决候选存在检查（链派生——上一轮候选未复核完不叠跑 auto） */
  function evolutionPendingExists(handle: SessionHandle): boolean {
    const runs = new Map<string, number>()
    const decided = new Set<string>()
    for (const e of handle.log.events) {
      if (e.kind !== 'system') continue
      const p = e.payload as Record<string, unknown> | null
      if (!p) continue
      const t = String(p['type'] ?? '')
      if (t === 'memory/evolution') {
        const cands = Array.isArray(p['candidates']) ? (p['candidates'] as unknown[]).length : 0
        runs.set(String(p['runId'] ?? '?'), cands)
      } else if (t === 'memory/evolution-apply' || t === 'memory/evolution-reject') {
        decided.add(String(p['runId'] ?? '?') + '::' + String(p['cid'] ?? ''))
      }
    }
    for (const [runId, n] of runs) {
      let undecided = n
      for (const d of decided) if (d.startsWith(runId + '::')) undecided--
      if (undecided > 0) return true
    }
    return false
  }

  /**
   * 进化运行：LLM 直调（一次性内存 SessionLog——chatStep 投影不污染会话链；toolDefs 空 = 无工具面），
   * 候选解析后落链 memory/evolution（usage 从一次性 log 的 usage 事件提取——禁估算，无则省键）。
   * auto = true 时挂复核超时计时器；失败落 memory/evolution-failed 叙事（禁静默）后 rethrow。
   */
  async function memoryEvolve(workspaceId: string, sessionId: string, auto: boolean): Promise<MemoryEvolveResultDTO> {
    const k = key(workspaceId, sessionId)
    if (evolveInFlight.has(k)) throw new Error('CAR-E-DESKTOP: 进化运行进行中——等待完成后再试')
    const handle = requireAliveHandle(workspaceId, sessionId)
    const store = getMemoryStore(handle.workspaceRoot)
    const entries = store.list()
    if (entries.length === 0) throw new Error('CAR-E-DESKTOP: 记忆为空——无可进化的对象（先在面板或对话沉淀记忆）')
    const { runtime, modelError } = await loadRuntimeFor(handle.workspaceRoot)
    if (!runtime) throw new Error(`CAR-E-DESKTOP: 进化运行需要会话模型（${modelError ?? '模型未装配'}）`)
    const runId = 'EV-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex')
    const evolveLog = new SessionLog('evolve-' + runId)
    const model = createChatModelFn({
      runtime,
      log: evolveLog,
      signal: { aborted: false },
      currentTurnId: () => 'evolve',
      currentModel: () => handle.sessionModel ?? '',
      toolDefs: [],
    })
    evolveInFlight.add(k)
    try {
      // chatStep 消息投影 = log 上本 turnId 的事件——prompt 以 user 事件先行落一次性 log
      evolveLog.append('user', 'user', 'evolve', buildEvolvePrompt(entries.map((e) => ({ id: e.id, text: e.text, updatedAt: e.updatedAt }))))
      const step = await model()
      if (step.stopReason !== 'stop' || !step.text || !step.text.trim()) {
        throw new Error(`CAR-E-DESKTOP: 进化运行未返回有效文本（stopReason=${step.stopReason}）`)
      }
      const parsed = parseEvolveResponse(step.text, new Set(entries.map((e) => e.id)), handle.log.events as unknown as readonly SessionEventDTO[])
      if (parsed.candidates.length === 0) {
        throw new Error(`CAR-E-DESKTOP: 进化候选解析为空（剔除 ${parsed.dropped} 条不合规）——模型输出不合规`)
      }
      const usageEv = evolveLog.events.find((e) => e.kind === 'usage')
      const up = (usageEv?.payload ?? {}) as Record<string, unknown>
      const num = (k: string): number | undefined => (typeof up[k] === 'number' ? (up[k] as number) : undefined)
      // FR-2（2027-01-02，清单 H21 = A）：演化用量对齐 LlmUsage 四分量——此前只取 input/output 两分量，
      // 缓存命中场景演化成本与主链 D-33 口径不一致。在场条件不变（input/output 皆事实才带 usage），
      // cacheRead / cacheCreation 逐字段取自一次性 log 的 usage 事件、无事实不带键（禁估算，D-Z5-4）；
      // providerRaw 不重复落链（对拍恒以主链为准）。
      const usage = num('input') !== undefined && num('output') !== undefined
        ? {
            input: num('input')!,
            output: num('output')!,
            ...(num('cacheRead') !== undefined ? { cacheRead: num('cacheRead')! } : {}),
            ...(num('cacheCreation') !== undefined ? { cacheCreation: num('cacheCreation')! } : {}),
          }
        : undefined
      const pressure = memoryPressureOf(entries)
      const modelId = handle.sessionModel ?? ''
      handle.appendNarrative('memory/evolution', {
        runId,
        auto,
        model: modelId,
        pressure,
        purpose: 'evolution', // FR-2：用途标记（同 compaction 先例；消费面按 purpose 分项——步数判定只看 usage 事件，叙事不计步）
        ...(usage ? { usage } : {}),
        candidates: parsed.candidates,
        dropped: parsed.dropped,
      })
      if (auto) {
        const tk = k + '::' + runId
        evolveTimers.set(
          tk,
          setTimeout(() => {
            evolveTimers.delete(tk)
            if (!handles.has(k)) return
            for (const c of parsed.candidates) {
              try {
                memoryEvolveDecide(workspaceId, sessionId, runId, c.cid, false, undefined, 'review-timeout')
              } catch {
                /* 已决竞态 = 忽略（复核语义幂等） */
              }
            }
          }, evolveReviewTimeoutMs),
        )
      }
      return {
        runId,
        auto,
        model: modelId,
        pressure,
        candidates: parsed.candidates,
        ...(usage ? { usage } : {}),
        logged: true,
      }
    } catch (err) {
      if (auto) {
        try {
          handle.appendNarrative('memory/evolution-failed', { runId, auto: true, reason: (err instanceof Error ? err.message : String(err)).slice(0, 200) })
        } catch {
          /* 链写失败 = 上层 rethrow 已可见 */
        }
      }
      throw err
    } finally {
      evolveInFlight.delete(k)
    }
  }

  /**
   * 候选复核裁决（链派生校验——run 候选 − apply/reject 已决集，重启安全无内存 stash）。
   * approve = 内核 MemoryStore 落盘（kind='memory' 事件自动落链）+ memory/evolution-apply 叙事；
   * reject = memory/evolution-reject 叙事（feedback 或 reason 留痕）。
   */
  function memoryEvolveDecide(
    workspaceId: string,
    sessionId: string,
    runId: string,
    cid: string,
    approve: boolean,
    feedback?: string,
    rejectReason?: string,
  ): { ok: true; op: EvolutionCandidate['op']; memoryId?: string } {
    const handle = requireAliveHandle(workspaceId, sessionId)
    let found: EvolutionCandidate | undefined
    const decided = new Set<string>()
    for (const e of handle.log.events) {
      if (e.kind !== 'system') continue
      const p = e.payload as Record<string, unknown> | null
      if (!p) continue
      const t = String(p['type'] ?? '')
      if (t === 'memory/evolution' && p['runId'] === runId) {
        for (const c of (p['candidates'] as EvolutionCandidate[]) ?? []) {
          if (c && c.cid === cid) found = c
        }
      } else if ((t === 'memory/evolution-apply' || t === 'memory/evolution-reject') && p['runId'] === runId && p['cid'] === cid) {
        decided.add(cid)
      }
    }
    if (!found) throw new Error(`CAR-E-DESKTOP: 进化候选不存在（${runId}/${cid}）`)
    if (decided.has(cid)) throw new Error(`CAR-E-DESKTOP: 进化候选已决（${runId}/${cid}）——复核幂等禁重复落盘`)
    const store = getMemoryStore(handle.workspaceRoot)
    if (approve) {
      let memoryId: string | undefined
      if (found.op === 'add') {
        memoryId = store.write(handle.log, { text: found.text, ...(found.tags ? { tags: found.tags } : {}), sourceSession: handle.sessionId }).id
      } else if (found.op === 'update') {
        memoryId = store.edit(handle.log, found.targetId!, found.text, found.tags).id
      } else {
        store.remove(handle.log, found.targetId!)
        memoryId = found.targetId
      }
      handle.appendNarrative('memory/evolution-apply', {
        runId,
        cid,
        op: found.op,
        ...(found.targetId ? { targetId: found.targetId } : {}),
        ...(memoryId ? { memoryId } : {}),
      })
      return { ok: true, op: found.op, ...(memoryId ? { memoryId } : {}) }
    }
    handle.appendNarrative('memory/evolution-reject', {
      runId,
      cid,
      op: found.op,
      ...(rejectReason ? { reason: rejectReason } : feedback && feedback.trim() ? { feedback: feedback.trim().slice(0, 500) } : {}),
    })
    return { ok: true, op: found.op }
  }

  /** auto 触发（回合收口空闲点）：模式 auto + 无在途 run + 无未决候选 + 压力达阈值 → fire-and-forget */
  function onTurnClosedFor(workspaceId: string, sessionId: string): void {
    // C7（AD-2）：收口点 = 聚合引导 flush 位（busy 翻 false 后攒批交付——防完成风暴）
    const closedHandle = handles.get(key(workspaceId, sessionId))
    if (closedHandle) flushBashWakeup(closedHandle)
    if (evolveModes.get(workspaceId) !== 'auto') return
    const handle = handles.get(key(workspaceId, sessionId))
    if (!handle || evolveInFlight.has(key(workspaceId, sessionId))) return
    if (evolutionPendingExists(handle)) return
    const entries = getMemoryStore(handle.workspaceRoot).list()
    if (entries.length === 0 || memoryPressureOf(entries).pct < EVOLVE_AUTO_PCT) return
    void memoryEvolve(workspaceId, sessionId, true).catch((err) => {
      console.error('[host] 自动进化失败（已落 memory/evolution-failed）：', err instanceof Error ? err.message : err)
    })
  }

  // ── T-RW：RepoWiki（工作区级本地生成——扫描→大纲→逐页→落盘 userData/repo-wiki/<wsId>/，
  //    零上传；落链承载 = 该工作区活跃会话；进度经 push:repo-wiki；dispatch 20s 超时 →
  //    generate 即时返回 runId、编排 fire-and-forget；取消旗标步间检查） ──

  /** 编排中止信号（区别于失败——aborted 落链口径不同） */
  class RepoWikiAbort extends Error {
    constructor() {
      super('RepoWiki generation aborted')
    }
  }

  const repoWikiInFlight = new Set<string>()
  const repoWikiCancel = new Map<string, boolean>()

  function repoWikiDir(workspaceId: string): string {
    return join(opts.userDataDir, 'repo-wiki', workspaceId)
  }

  // ── RW-2（v0.19 C1）：知识回流开关 store（per-workspace 懒创建）+ 注入态/页面读取 provider ──

  const repoWikiSettingsStores = new Map<string, RepoWikiSettingsStore>()

  function repoWikiSettingsStoreOf(workspaceId: string): RepoWikiSettingsStore {
    let s = repoWikiSettingsStores.get(workspaceId)
    if (!s) {
      s = createRepoWikiSettingsStore(repoWikiDir(workspaceId))
      repoWikiSettingsStores.set(workspaceId, s)
    }
    return s
  }

  // ── LX-4（随批 B · Q-LX4「直接生效不加子开关」）：注入面新鲜度/信任级状态头 + 人工回源核验 ──
  //    状态头三行纯函数在 shared/repoWikiBackflow.ts（零 I/O 零墙钟）；本层产出 KnowledgeTrustInput。
  //    新鲜度 = computeWikiStale（LX-2 真实变更映射）的只读快照缓存：prepareTurn 为同步消费点，进入 sync 消费前
  //    由调用方 await primeWikiStale；缓存键 = 确定性指纹（禁 timer / 禁墙钟过期——同状态两次装配逐字节相等）。

  const wikiStaleSnapshots = new Map<string, { fp: string; currentGitHead: string | null; result: StaleComputeResult }>()

  /** 状态头缓存指纹：manifest 原文 + HEAD + 基线 stats（size:mtimeMs）+ scanWorkspace 清单（工作树改动也令缓存失效） */
  function wikiStaleFingerprint(manifest: RepoWikiManifestDTO, root: string): { fp: string; head: string | null } {
    const manifestRaw = JSON.stringify(manifest)
    const head = peekGitHead(root) ?? readGitHead(root)
    const statsParts: string[] = []
    const files = manifest.baseline?.files ?? {}
    for (const rel of Object.keys(files).sort()) {
      try {
        const st = statSync(join(root, rel))
        statsParts.push(`${rel}:${st.size}:${st.mtimeMs}`)
      } catch {
        statsParts.push(`${rel}:-`)
      }
    }
    const scanPart = scanWorkspace(root).files.join('|')
    const fp = sha256Text(manifestRaw + '\0' + (head ?? '∅') + '\0' + statsParts.join('\0') + '\0' + scanPart)
    return { fp, head }
  }

  /**
   * 新鲜度快照预热（TurnSend / WikiPageRefAdd / repoWikiGet 共用）：与 UI 共用一份只读快照；
   * 无 manifest 或无 baseline → null（旧 manifest 不报滞后——状态头走「未知」分支）；指纹命中直接复用缓存。
   */
  async function primeWikiStale(workspaceId: string): Promise<StaleComputeResult | null> {
    const manifest = repoWikiGetRaw(workspaceId)
    if (!manifest?.baseline) return null
    let root: string
    try {
      root = registry.pathOf(workspaceId)
    } catch {
      return null
    }
    let fpInfo: { fp: string; head: string | null }
    try {
      fpInfo = wikiStaleFingerprint(manifest, root)
    } catch {
      return null
    }
    const cached = wikiStaleSnapshots.get(workspaceId)
    if (cached && cached.fp === fpInfo.fp) return cached.result
    const readTool = fsReadTool(root, fileSecurity)
    const result = await computeWikiStale({
      root,
      manifest: { baseline: manifest.baseline, pages: manifest.pages },
      currentGitHead: fpInfo.head,
      readContent: async (rel) => {
        try {
          return ((await readTool.run({ path: rel })) as { content: string }).content
        } catch {
          return null // 二进制 / 被规则拒绝 / 越界 = 读不了——保留候选判定（保守报变）
        }
      },
    })
    wikiStaleSnapshots.set(workspaceId, { fp: fpInfo.fp, currentGitHead: fpInfo.head, result })
    return result
  }

  /** 当前页正文 sha256 对应的有效核验记录：会话链 repo-wiki/verify（权威源，取最后一条）→ manifest 页级 verified（缓存镜像） */
  function verifiedOfPage(
    workspaceId: string,
    sessionId: string,
    pageId: string,
    pageSha256Full: string,
    manifest: RepoWikiManifestDTO | null,
  ): { by: string; at: string } | undefined {
    let found: { by: string; at: string } | undefined
    if (sessionId) {
      let events: readonly SessionEventDTO[] = []
      try {
        events = chainEventsOf(workspaceId, sessionId).events
      } catch {
        events = []
      }
      for (const e of events) {
        if (e.kind !== 'system') continue
        const p = e.payload as unknown
        if (p == null || typeof p !== 'object') continue
        const o = p as Record<string, unknown>
        if (o['type'] !== 'repo-wiki/verify' || o['pageId'] !== pageId || o['pageSha256'] !== pageSha256Full) continue
        if (typeof o['verifiedBy'] !== 'string' || typeof o['verifiedAt'] !== 'string') continue
        found = { by: o['verifiedBy'], at: o['verifiedAt'] }
      }
    }
    if (found) return found
    const pageMeta = manifest?.pages.find((pg) => pg.id === pageId)
    if (pageMeta?.verified && pageMeta.verified.pageSha256 === pageSha256Full) {
      return { by: pageMeta.verified.by, at: pageMeta.verified.at }
    }
    return undefined
  }

  /** LX-4：状态头输入（确定性——全部离散稳定值；pageRev = 页正文 sha256 前 8 位；sha 不符核验自动失效） */
  function knowledgeTrustOf(
    workspaceId: string,
    sessionId: string,
    pageId: string,
    md: string,
    manifestGiven?: RepoWikiManifestDTO | null,
  ): KnowledgeTrustInput {
    const manifest = manifestGiven === undefined ? repoWikiGetRaw(workspaceId) : manifestGiven
    const shaFull = sha256Text(md)
    const baseline = manifest?.baseline
    const pageMeta = manifest?.pages.find((pg) => pg.id === pageId)
    const snap = wikiStaleSnapshots.get(workspaceId)
    let stalePageCount: number | null = null
    // 有 baseline + 页带 files（LX-1 血缘）+ 快照在位 → 精确页级计数；否则 null（未定位到页级）
    if (baseline && Array.isArray(pageMeta?.files) && snap) {
      const hit = snap.result.detail.affectedPages.find((x) => x.id === pageId)
      stalePageCount = hit ? hit.changedSources.length + hit.deletedSources.length : 0
    }
    const repoHeadMoved = baseline?.gitHead != null && snap?.currentGitHead != null && snap.currentGitHead !== baseline.gitHead
    const verified = verifiedOfPage(workspaceId, sessionId, pageId, shaFull, manifest)
    const baselineLabel = baseline ? (baseline.gitHead ? baseline.gitHead.slice(0, 8) : '非git基线') : undefined
    return {
      pageId,
      pageRev: shaFull.slice(0, 8),
      ...(baselineLabel !== undefined ? { baselineLabel } : {}),
      ...(baseline?.gitHead ? { baselineGitHead: baseline.gitHead } : {}),
      stalePageCount,
      repoHeadMoved,
      ...(verified ? { verified } : {}),
    }
  }

  /** 总览注入态（provider——session-handle sendTurn 每轮对账消费）：开关关 / 页缺失 = null 零注入 */
  function repoWikiBackflowStateOf(workspaceId: string, sessionId: string): RepoWikiBackflowState | null {
    if (!repoWikiSettingsStoreOf(workspaceId).get().backflowEnabled) return null
    const overview = join(repoWikiDir(workspaceId), 'pages', '00.md')
    if (!existsSync(overview)) return null
    let md = ''
    try {
      md = readFileSync(overview, 'utf8')
    } catch {
      return null // 读失败 = 零注入（fail-visible 于生成面；注入面禁半截态）
    }
    if (!md.trim()) return null
    // LX-4：状态头只在已决定注入的页上附加（trust 在场 → 头插标题后、正文前；正文截断口径不变）
    const trust = knowledgeTrustOf(workspaceId, sessionId, '00', md)
    const built = buildOverviewInjectionText(md, REPO_WIKI_OVERVIEW_BUDGET, trust)
    const text = built.text
    return {
      wsId: workspaceId,
      pageId: '00',
      text,
      pageSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      bytes: Buffer.byteLength(text, 'utf8'),
      truncated: built.truncated,
      trust,
    }
  }

  /** 页面读取面（@页面引用 add 校验 + 每轮 inject 装配数据源 + knowledge_read 同源）：页缺失/非法 id = null */
  function loadWikiPageOf(workspaceId: string, sessionId: string): (pageId: string) => WikiPageContent | null {
    return (pageId) => {
      // LX-1：页 id 读取面与大纲 SAFE_ID_RE 对齐（原窄正则 /^\d{2}$/ 会把大纲已接受的合法 id 判成「页面不存在」）；
      // 路径拼接只用通过安全面且在 manifest 在册的 id——「能进 manifest 的页」≡「能被 @引用 / 读取的页」
      if (!SAFE_ID_RE.test(pageId)) return null
      const manifest = repoWikiGetRaw(workspaceId)
      const meta = manifest?.pages.find((pg) => pg.id === pageId)
      if (!meta) return null
      const file = join(repoWikiDir(workspaceId), 'pages', `${pageId}.md`)
      if (!existsSync(file)) return null
      let md = ''
      try {
        md = readFileSync(file, 'utf8')
      } catch {
        return null
      }
      // LX-4：页面引用装配同带状态头输入（与 00 总览同一 knowledgeTrustOf 口径）
      return { pageId, title: meta.title || `RepoWiki 页面 ${pageId}`, md, trust: knowledgeTrustOf(workspaceId, sessionId, pageId, md, manifest) }
    }
  }

  /** C2：manifest 原始读取（无 stale 计算、无 md 随取——导出面复用） */
  function repoWikiGetRaw(workspaceId: string): RepoWikiManifestDTO | null {
    const file = join(repoWikiDir(workspaceId), 'manifest.json')
    if (!existsSync(file)) return null
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as RepoWikiManifestDTO
    } catch {
      return null
    }
  }

  async function repoWikiGet(workspaceId: string): Promise<RepoWikiManifestDTO | null> {
    const m = repoWikiGetRaw(workspaceId)
    if (!m) return null
    const dir = repoWikiDir(workspaceId)
    // C1（RW-5）+ LX-2 + LX-4：滞后对比读取时现算并与状态头共用同一只读快照缓存（不落盘不落链——确定性零 LLM；
    // 旧 manifest 无 baseline = 不带键）。LX-2 起由真实变更映射产出：git 提交间 diff + 未提交修改 + 新增文件 +
    // sha256 两阶段对拍（内容确认走 fs_read 同管线——脱敏与生成时取指纹的口径同源）；git 不可用 / 超时 /
    // 基线提交不可达一律回退 stats 估算口径并显式标注。
    const report = m.baseline ? await primeWikiStale(workspaceId) : null
    const stale = report?.stale
    const staleDetail = report?.detail
    // 页面正文随取（≤6 页全量可承受——渲染层双栏直用，免二次 IPC）
    return {
      ...m,
      ...(stale ? { stale } : {}),
      ...(staleDetail ? { staleDetail } : {}),
      pages: m.pages.map((p) => {
        const pf = join(dir, 'pages', p.id + '.md')
        if (!existsSync(pf)) return { ...p }
        const md = readFileSync(pf, 'utf8')
        // LX-4：sha256 = 当前盘页正文 sha256（UI「标记已核验」按钮入参；派生键不落盘）
        return { ...p, md, sha256: sha256Text(md) }
      }),
    }
  }

  function repoWikiStop(workspaceId: string): { ok: true } {
    if (repoWikiInFlight.has(workspaceId)) repoWikiCancel.set(workspaceId, true)
    return { ok: true }
  }

  // ── LX-3（随批 A · Q-LX3「仅当前会话链」）：页原子修订 + 链上版本栈 + 回滚 ──
  //    口径见 repoWikiRevise.ts：先上链留底（repo-wiki/revise 对象叙事——模型不可见）→ 再 tmp+rename；
  //    回滚 = 追加 op:'rollback' 补偿叙事（append-only）+ 原子写回 + manifest 页条目同步（标题 / 字数 / 血缘）。

  /** 读盘页正文（缺失 / 非文件 = null） */
  function readWikiPageText(dir: string, pageId: string): string | null {
    const file = join(dir, 'pages', `${pageId}.md`)
    if (!existsSync(file)) return null
    try {
      return readFileSync(file, 'utf8')
    } catch {
      return null
    }
  }

  /** rename 有界重试：Windows 下目标被杀软 / 编辑器短暂占用会 EPERM / EBUSY——同步退避上限约 80ms，仍失败即抛（fail-visible） */
  const RENAME_BACKOFF_MS = [20, 60] as const
  function renameWithRetry(from: string, to: string): void {
    const sleeper = new Int32Array(new SharedArrayBuffer(4))
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(from, to)
        return
      } catch (err) {
        if (attempt > RENAME_BACKOFF_MS.length) throw err
        Atomics.wait(sleeper, 0, 0, RENAME_BACKOFF_MS[attempt - 1]!)
      }
    }
  }

  /** 页原子写 · 暂存：正文完整写成 tmp（未触碰在册页） */
  function stageWikiPage(dir: string, pageId: string, md: string): void {
    writeFileSync(join(dir, 'pages', `${pageId}.md.tmp`), md, 'utf8')
  }

  /** 页原子写 · 替换：tmp → rename（单页原子；失败即抛——旧页保持完整原文，不留半截写） */
  function commitWikiPage(dir: string, pageId: string): void {
    renameWithRetry(join(dir, 'pages', `${pageId}.md.tmp`), join(dir, 'pages', `${pageId}.md`))
  }

  /** 失败路径清理残留 tmp（清理失败不掩盖主错） */
  function discardWikiPageStages(dir: string, pageIds: ReadonlyArray<string>): void {
    for (const id of pageIds) {
      try {
        rmSync(join(dir, 'pages', `${id}.md.tmp`), { force: true })
      } catch {
        /* 清理失败不掩盖主错 */
      }
    }
  }

  /** manifest tmp+rename 原子替换（生成与回滚同一写序；替换失败清理残留 tmp——在册 manifest 保持旧版完整原文） */
  function writeWikiManifestAtomic(dir: string, manifest: RepoWikiManifestDTO): void {
    const tmp = join(dir, 'manifest.json.tmp')
    writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8')
    try {
      renameWithRetry(tmp, join(dir, 'manifest.json'))
    } catch (err) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* 清理失败不掩盖主错 */
      }
      throw err
    }
  }

  /**
   * 当前会话链事件（版本历史只读数据源）：活句柄 = 句柄已知事件；只读回放（未打开 / 断链）= 盘上链文件——
   * 与 fileDiff 同口径（回放可看不可写）。会话文件缺失 / 已删除 = 空链。
   */
  function chainEventsOf(workspaceId: string, sessionId: string): { events: readonly SessionEventDTO[]; writable: boolean } {
    const alive = handles.get(key(workspaceId, sessionId))
    if (alive) return { events: [...alive.knownEvents()], writable: true }
    assertSafeId('会话', sessionId)
    const root = registry.pathOf(workspaceId)
    if (readSessionIndex(root).sessions[sessionId]?.deleted === true) return { events: [], writable: false }
    const file = sessionPlanFor(workspaceId, root).fileFor(sessionId)
    return { events: existsSync(file) ? loadSessionLog(file).log.events : [], writable: false }
  }

  /** 版本历史（当前会话链上的修订记录元数据；pristine = 盘页内容仍全部有链上留底；writable = 会话可续写） */
  function repoWikiHistory(workspaceId: string, sessionId: string, pageId: string): RepoWikiHistoryDTO {
    if (!SAFE_ID_RE.test(pageId)) throw new Error('CAR-E-DESKTOP: RepoWiki 页面 id 非法（仅允许字母数字与 . _ -）')
    const chain = chainEventsOf(workspaceId, sessionId)
    const revisions = reviseHistoryOf(chain.events, pageId)
    const curMd = readWikiPageText(repoWikiDir(workspaceId), pageId)
    const curSha = curMd == null ? null : sha256Text(curMd)
    return {
      pageId,
      currentSha256: curSha,
      pristine: diskIsRecorded(revisions, curSha),
      writable: chain.writable,
      rows: historyRowsOf(revisions),
    }
  }

  /** 单条修订正文（对比视图数据源——链上 payload；只读） */
  function repoWikiRevision(workspaceId: string, sessionId: string, pageId: string, seq: unknown): RepoWikiRevisionDTO {
    if (!SAFE_ID_RE.test(pageId)) throw new Error('CAR-E-DESKTOP: RepoWiki 页面 id 非法（仅允许字母数字与 . _ -）')
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) throw new Error('CAR-E-DESKTOP: seq 须为非负整数')
    const rev = reviseHistoryOf(chainEventsOf(workspaceId, sessionId).events, pageId).find((r) => r.seq === seq)
    if (!rev) throw new Error(`CAR-E-DESKTOP: 修订记录不存在（页 ${pageId} seq ${seq}）——版本历史只覆盖当前会话链`)
    return {
      pageId,
      seq: rev.seq,
      op: rev.op,
      before: rev.before ?? null,
      after: rev.after,
      beforeSha256: rev.beforeSha256 ?? null,
      afterSha256: rev.afterSha256,
    }
  }

  /**
   * 回滚：先上链（op:'rollback' 补偿叙事——before = 当前盘页正文 + 当前页条目快照）→ 再原子写回 →
   * manifest 页条目同步。盘页在记录后被外部改过 / 目标为初版 / 生成进行中一律拒绝（fail-visible）。
   */
  function repoWikiRollback(workspaceId: string, sessionId: string, pageId: string, fromSeq: unknown): RepoWikiRollbackResultDTO {
    if (repoWikiInFlight.has(workspaceId)) {
      throw new Error('CAR-E-DESKTOP: RepoWiki 生成进行中（该工作区）——等待完成或先停止再回滚')
    }
    if (!handles.has(key(workspaceId, sessionId))) {
      throw new Error('CAR-E-DESKTOP: 会话不在可续写状态（未打开 / 断链只读回放 / 已删除）——回滚须向该会话链追加记录，请打开该会话后重试')
    }
    const handle = requireAliveHandle(workspaceId, sessionId)
    if (!SAFE_ID_RE.test(pageId)) throw new Error('CAR-E-DESKTOP: RepoWiki 页面 id 非法（仅允许字母数字与 . _ -）')
    if (typeof fromSeq !== 'number' || !Number.isInteger(fromSeq) || fromSeq < 0) {
      throw new Error('CAR-E-DESKTOP: fromSeq 须为非负整数')
    }
    const dir = repoWikiDir(workspaceId)
    const manifest = repoWikiGetRaw(workspaceId)
    const current = manifest?.pages.find((x) => x.id === pageId)
    if (!manifest || !current) throw new Error('CAR-E-DESKTOP: RepoWiki 未生成或页面不在册（该工作区）——回滚只针对 manifest 在册页')
    const revisions = reviseHistoryOf(handle.log.events, pageId)
    const curMd = readWikiPageText(dir, pageId)
    const plan = planRollback(revisions, fromSeq, curMd)
    if (!plan.ok || curMd == null) throw new Error(plan.ok ? 'CAR-E-DESKTOP: 页文件缺失——请重新生成 RepoWiki' : plan.error)
    if (plan.noop) throw new Error('CAR-E-DESKTOP: 页面当前已是该版本——无需回滚')
    const target = plan.targetMd
    const ev = handle.log.append('runtime', 'system', 'session', {
      type: 'repo-wiki/revise',
      runId: 'RW-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex'),
      pageId,
      op: 'rollback',
      before: curMd,
      after: target,
      beforeSha256: sha256Text(curMd),
      afterSha256: sha256Text(target),
      beforePage: snapshotOfPage(current),
    })
    stageWikiPage(dir, pageId, target)
    try {
      commitWikiPage(dir, pageId)
    } catch (err) {
      discardWikiPageStages(dir, [pageId])
      throw err
    }
    const entry = pageEntryAfterRollback(current, target, plan.target.beforePage)
    writeWikiManifestAtomic(dir, { ...manifest, pages: manifest.pages.map((x) => (x.id === pageId ? entry : x)) })
    return { ok: true, pageId, fromSeq, seq: ev.seq, chars: target.length, title: entry.title }
  }

  /**
   * LX-4：人工回源核验（用户对照代码核验后「标记已核验」——OKF verified/human: 信任级的 CAR 实现）。
   * TOCTOU 防护：重读盘页算 sha，必须与调用方看到的 pageSha256 一致，不一致拒绝且**不落链**。
   * 通过后：链上追加对象叙事 repo-wiki/verify（权威源；对象 payload 不进模型）+ manifest 页级 verified（缓存镜像）。
   * 生效条件写死：verified.pageSha256 === 当前页正文实际 sha256 才判 human-reviewed——页文任何改动即自动回落，无需清理。
   */
  function repoWikiVerify(workspaceId: string, sessionId: string, pageId: string, pageSha256: string): RepoWikiVerifyResultDTO {
    const handle = requireAliveHandle(workspaceId, sessionId)
    if (!SAFE_ID_RE.test(pageId)) throw new Error('CAR-E-DESKTOP: RepoWiki 页面 id 非法（仅允许字母数字与 . _ -）')
    if (!/^[0-9a-fA-F]{64}$/.test(pageSha256)) throw new Error('CAR-E-DESKTOP: pageSha256 非法（须为 64 位十六进制 sha256）')
    const dir = repoWikiDir(workspaceId)
    const curMd = readWikiPageText(dir, pageId)
    if (curMd == null) throw new Error(`CAR-E-DESKTOP: RepoWiki 页面不存在或未生成（${pageId}）——无法核验`)
    const curSha = sha256Text(curMd)
    if (curSha !== pageSha256.toLowerCase()) {
      throw new Error(
        `CAR-E-DESKTOP: 页面已变化，请刷新后重核（当前 ${curSha.slice(0, 8)} ≠ 提交 ${pageSha256.slice(0, 8)}）——拒绝为旧版背书`,
      )
    }
    const by = 'human:user'
    const at = new Date().toISOString()
    // 权威源：链上对象叙事（payload.type = repo-wiki/verify；模型不可见）
    const ev = handle.log.append('runtime', 'system', 'session', { type: 'repo-wiki/verify', pageId, pageSha256: curSha, verifiedBy: by, verifiedAt: at })
    const manifest = repoWikiGetRaw(workspaceId)
    const pageMeta = manifest?.pages.find((x) => x.id === pageId)
    if (manifest && pageMeta) {
      writeWikiManifestAtomic(dir, {
        ...manifest,
        pages: manifest.pages.map((x) => (x.id === pageId ? { ...x, verified: { pageSha256: curSha, at, by } } : x)),
      })
    }
    return { ok: true, pageId, pageSha256: curSha, by, at, seq: ev.seq }
  }

  // ── C2（RW-4 · Q-R4）：导出（main 侧目录对话框选定 dir 后转发；渲染层载荷不含 dir） ──
  // 白名单写盘：仅 manifest.pages 声明的页（SAFE_ID_RE 复验——禁路径逃逸）+ manifest 副本；
  // 共享 = 用户自行 push（零自动 push 面）；落链承载 = 活跃会话（生成同款前置校验）。
  function repoWikiExport(workspaceId: string, sessionId: string, dir: string): RepoWikiExportResultDTO {
    const handle = requireAliveHandle(workspaceId, sessionId)
    if (!isAbsolute(dir)) throw new Error('CAR-E-DESKTOP: RepoWiki 导出目录非绝对路径（对话框应返回绝对路径）')
    const m = repoWikiGetRaw(workspaceId)
    if (!m) throw new Error('CAR-E-DESKTOP: RepoWiki 未生成（该工作区）——先生成再导出')
    const src = repoWikiDir(workspaceId)
    for (const p of m.pages) {
      if (!SAFE_ID_RE.test(p.id)) throw new Error(`CAR-E-DESKTOP: RepoWiki 导出名单校验失败（pageId ${p.id.slice(0, 32)}）——拒绝写盘`)
    }
    mkdirSync(join(dir, 'pages'), { recursive: true })
    let fileCount = 0
    for (const p of m.pages) {
      const pf = join(src, 'pages', p.id + '.md')
      if (!existsSync(pf)) continue // 残缺 manifest 容错（缺页跳过——fileCount 如实计数）
      copyFileSync(pf, join(dir, 'pages', p.id + '.md'))
      fileCount++
    }
    copyFileSync(join(src, 'manifest.json'), join(dir, 'manifest.json'))
    fileCount++
    handle.appendNarrative('repo-wiki/export', { dir, fileCount, generatedAt: m.generatedAt })
    return { ok: true, dir, fileCount }
  }

  function repoWikiGenerate(workspaceId: string, sessionId: string): { runId: string } {
    if (repoWikiInFlight.has(workspaceId)) {
      throw new Error('CAR-E-DESKTOP: RepoWiki 生成进行中（该工作区）——等待完成或先停止')
    }
    requireAliveHandle(workspaceId, sessionId) // 落链承载前置校验（D-46②）
    const runId = 'RW-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex')
    repoWikiInFlight.add(workspaceId)
    repoWikiCancel.set(workspaceId, false)
    void runWikiGeneration(workspaceId, sessionId, runId).catch((err) => {
      console.error('[host] RepoWiki 编排异常（应为已兜底路径）：', err instanceof Error ? err.message : err)
    })
    return { runId }
  }

  async function runWikiGeneration(workspaceId: string, sessionId: string, runId: string): Promise<void> {
    const t0 = Date.now()
    const usageTotal = { input: 0, output: 0 }
    let usageSeen = false
    const progress = (step: string, pct: number, message: string, extra: Record<string, unknown> = {}): void => {
      emit(IpcPushTopic.RepoWiki, { workspaceId, runId, step, pct, message, ...extra })
    }
    const alive = (): SessionHandle | undefined => handles.get(key(workspaceId, sessionId))
    const cancelled = (): boolean => repoWikiCancel.get(workspaceId) === true
    /** 一次 LLM 直调（一次性内存 log——usage 提取禁估算；工具面空） */
    const callModel = async (runtime: NonNullable<Awaited<ReturnType<typeof loadRuntimeFor>>['runtime']>, prompt: string): Promise<{ text: string; usage?: { input: number; output: number } }> => {
      const log = new SessionLog('rw-' + runId + '-' + Math.random().toString(36).slice(2, 6))
      const model = createChatModelFn({
        runtime,
        log,
        signal: { aborted: false },
        currentTurnId: () => 'wiki',
        currentModel: () => alive()?.sessionModel ?? '',
        toolDefs: [],
      })
      log.append('user', 'user', 'wiki', prompt)
      const step = await model()
      if (step.stopReason !== 'stop' || !step.text || !step.text.trim()) {
        throw new Error(`RepoWiki LLM 调用未返回有效文本（stopReason=${step.stopReason}）`)
      }
      const u = log.events.find((e) => e.kind === 'usage')
      const up = (u?.payload ?? {}) as Record<string, unknown>
      const usage = typeof up['input'] === 'number' && typeof up['output'] === 'number' ? { input: up['input'] as number, output: up['output'] as number } : undefined
      if (usage) {
        usageTotal.input += usage.input
        usageTotal.output += usage.output
        usageSeen = true
      }
      return { text: step.text, usage }
    }
    try {
      const handle = alive()
      if (!handle) throw new Error('会话已关闭（落链承载不可用）')
      const root = registry.pathOf(workspaceId)
      const { runtime, modelError } = await loadRuntimeFor(root)
      if (!runtime) throw new Error(`RepoWiki 生成需要会话模型（${modelError ?? '模型未装配'}）`)

      // ① scan：fs_read 同管线逐文件（decide 预筛 + catch 分类）——语料天然脱敏/截断
      progress('scan', 5, '扫描工作区文件…（排除 .git/node_modules/拒绝路径）')
      const scan = scanWorkspace(root)
      const readTool = fsReadTool(root, fileSecurity)
      const corpus: WikiCorpusFile[] = []
      const excluded = { denied: 0, binary: 0, other: 0 }
      let budgetSkipped = 0
      let totalChars = 0
      for (const rel of scan.files) {
        if (cancelled()) throw new RepoWikiAbort()
        if (corpus.length >= REPO_WIKI_MAX_FILES || totalChars >= REPO_WIKI_CHAR_BUDGET) {
          budgetSkipped++
          continue
        }
        const d = fileSecurity.decide('read', rel, root)
        if (d.tier === 'deny' || d.tier === 'fallback-outside') {
          excluded.denied++
          continue
        }
        try {
          const r = (await readTool.run({ path: rel })) as { content: string }
          corpus.push({ path: rel, content: r.content })
          totalChars += r.content.length
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (msg.includes('二进制')) excluded.binary++
          else if (msg.includes('被文件规则拒绝') || msg.includes('越界')) excluded.denied++
          else excluded.other++
        }
      }
      handle.appendNarrative('repo-wiki/scan', {
        runId,
        fileCount: corpus.length,
        totalChars,
        excluded,
        budgetSkipped,
        prunedDirs: scan.prunedDirs,
        files: corpus.map((c) => c.path),
      })
      progress('scan', 10, `扫描完成：${corpus.length} 文件 / ${totalChars} 字符（.git/node_modules/拒绝路径已排除）`)

      // ② outline：LLM 直调出页面大纲（≤6 页）
      if (cancelled()) throw new RepoWikiAbort()
      const outline: WikiOutlinePage[] = parseOutlineResponse(
        (await callModel(runtime, buildOutlinePrompt(corpus))).text,
        new Set(corpus.map((c) => c.path)),
      )
      handle.appendNarrative('repo-wiki/outline', { runId, pages: outline.map((p) => ({ id: p.id, title: p.title, files: p.files.length })) })
      progress('outline', 25, `大纲就绪：${outline.length} 页`)

      // ③ pages：逐页 LLM 直调（每步间查取消 + 会话存活）
      const pages: Array<{ id: string; title: string; md: string; chars: number; durationMs: number }> = []
      for (let i = 0; i < outline.length; i++) {
        const p = outline[i]!
        if (cancelled()) throw new RepoWikiAbort()
        if (!alive()) throw new Error('会话已关闭（落链承载不可用——生成中止）')
        const t1 = Date.now()
        const { text, usage } = await callModel(runtime, buildPagePrompt(p, corpus))
        const md = stripFences(text)
        handle.appendNarrative('repo-wiki/page', {
          runId,
          pageId: p.id,
          title: p.title,
          chars: md.length,
          durationMs: Date.now() - t1,
          ...(usage ? { usage } : {}),
        })
        pages.push({ id: p.id, title: p.title, md, chars: md.length, durationMs: Date.now() - t1 })
        progress('page', 25 + Math.round(((i + 1) / outline.length) * 65), `已生成 ${i + 1}/${outline.length} 页：${p.title}`, { pagesDone: i + 1 })
      }

      // ④ write：userData/repo-wiki/<wsId>/——LX-3 起逐页「先上链留底（repo-wiki/revise 对象叙事）→ 再 tmp+rename
      //    原子替换」；取消 / 失败发生在 LLM 阶段时根本不动盘（既有 RW-4 stop 语义不变）。
      //    多页非事务但窗口最小：全部页先暂存 tmp（内容完整成文）→ 再逐页 rename；任一步失败清理残留 tmp 后抛——
      //    已替换页各自有链上留底可逐页回滚，未替换页保持原文
      const dir = repoWikiDir(workspaceId)
      mkdirSync(join(dir, 'pages'), { recursive: true })
      const writer = alive()
      if (!writer) throw new Error('会话已关闭（落链承载不可用——写盘中止）')
      const prevPages = repoWikiGetRaw(workspaceId)?.pages ?? []
      const sha256Of = corpusSha256(corpus)
      try {
        for (const p of pages) {
          writer.appendNarrative('repo-wiki/revise', {
            ...buildReviseEvent({
              runId,
              pageId: p.id,
              before: readWikiPageText(dir, p.id),
              after: p.md,
              beforePage: snapshotOfPage(prevPages.find((x) => x.id === p.id)),
            }),
          })
          stageWikiPage(dir, p.id, p.md)
        }
        for (const p of pages) commitWikiPage(dir, p.id)
      } catch (err) {
        discardWikiPageStages(dir, pages.map((p) => p.id))
        throw err
      }
      const outlineOf = new Map(outline.map((o) => [o.id, o] as const))
      const manifest: RepoWikiManifestDTO = {
        workspaceId,
        generatedAt: Date.now(),
        model: alive()?.sessionModel ?? '',
        durationMs: Date.now() - t0,
        // LX-1：页级来源血缘随 manifest 持久化（files / focus = 大纲过滤后原值；sources = 程序赋号 s1..sn + 生成时语料指纹）
        // LX-4：人工核验记录跨重生成保留（verified 绑定 pageSha256——新正文 sha 不符自动失效；sha 相同则核验态自然延续）
        pages: pages.map((p) => {
          const files = outlineOf.get(p.id)?.files ?? []
          const prevVerified = prevPages.find((x) => x.id === p.id)?.verified
          return {
            id: p.id,
            title: p.title,
            chars: p.chars,
            files: [...files],
            focus: outlineOf.get(p.id)?.focus ?? '',
            sources: buildPageSources(files, sha256Of),
            ...(prevVerified ? { verified: { pageSha256: prevVerified.pageSha256, at: prevVerified.at, by: prevVerified.by } } : {}),
          }
        }),
        ...(usageSeen ? { usage: { ...usageTotal } } : {}),
        // C1（RW-5）：生成基线随 manifest 记（语料 stats + gitHead——滞后对比源）。
        // LX-2：扫描见面但未入语料的文件随基线记录（skipped）——新增对拍口径：预算跳过 / 规则拒绝 / 二进制 / 读失败不算「新增」
        baseline: buildBaseline(
          root,
          corpus.map((c) => c.path),
          scan.files.filter((f) => !corpus.some((c) => c.path === f)),
        ),
      }
      writeWikiManifestAtomic(dir, manifest)
      // LX-4：新 manifest 落盘后指纹自然变化 → 预热下一轮状态头（失败不阻断生成结果——下一轮消费点会再 prime）
      await primeWikiStale(workspaceId).catch(() => null)
      const h = alive()
      if (h) {
        h.appendNarrative('repo-wiki/done', {
          runId,
          pages: pages.length,
          totalChars: pages.reduce((n, p) => n + p.chars, 0),
          durationMs: manifest.durationMs,
          ...(usageSeen ? { usage: { ...usageTotal } } : {}),
        })
      }
      progress('done', 100, `RepoWiki 已生成 ${pages.length} 页（本地落盘 · 零上传）`, { pagesDone: pages.length })
    } catch (err) {
      const aborted = err instanceof RepoWikiAbort || cancelled()
      const msg = err instanceof Error ? err.message : String(err)
      const h = alive()
      if (h) {
        if (aborted) h.appendNarrative('repo-wiki/aborted', { runId, atMs: Date.now() - t0 })
        else h.appendNarrative('repo-wiki/failed', { runId, reason: msg.slice(0, 200) })
      }
      progress(
        aborted ? 'aborted' : 'error',
        0,
        aborted ? '已停止（生成随时可停）' : `生成失败：${msg.slice(0, 120)}`,
        aborted ? {} : { error: msg.slice(0, 200) },
      )
    } finally {
      repoWikiInFlight.delete(workspaceId)
      repoWikiCancel.delete(workspaceId)
    }
  }

  /**
   * LX-5（随批 B · Q-LX5 主会话 + 子代理声明档）：knowledge_read 数据面 provider——按 workspaceId + sessionId 钉死
   * （无 workspaceId/path 入参面）；wiki 面与 @页面引用 / 00 总览同源（repoWikiGetRaw + loadWikiPageOf +
   * knowledgeTrustOf），memory 面与白盒记忆同源（getMemoryStore）。
   */
  function knowledgeReadProviderFor(workspaceId: string, sessionId: string): KnowledgeReadProvider {
    const root = registry.pathOf(workspaceId)
    return {
      async listWiki() {
        const m = repoWikiGetRaw(workspaceId)
        if (!m) return []
        const dir = repoWikiDir(workspaceId)
        const out: KnowledgeWikiCatalogItem[] = []
        for (const p of m.pages) {
          // 盘页缺失 = 不进目录（与被 @引用时「引用页面不可得」同口径）
          const md = readWikiPageText(dir, p.id)
          if (md == null) continue
          const trust = knowledgeTrustOf(workspaceId, sessionId, p.id, md, m)
          out.push({
            id: p.id,
            title: p.title,
            ...(p.focus ? { focus: p.focus } : {}),
            chars: p.chars,
            trustTier: trustTierOf(trust),
            stalePageCount: trust.stalePageCount,
          })
        }
        return out
      },
      async readWiki(id) {
        const page = loadWikiPageOf(workspaceId, sessionId)(id)
        if (!page) return null
        const trust = page.trust ?? knowledgeTrustOf(workspaceId, sessionId, page.pageId, page.md)
        return { id: page.pageId, title: page.title, md: page.md, pageSha256: sha256Text(page.md), trust }
      },
      async listMemory() {
        return getMemoryStore(root).list().map((e) => ({
          id: e.id,
          ...(e.type ? { type: e.type } : {}),
          description: memoryEntryDescription(e),
          tags: Array.isArray(e.tags) ? [...e.tags] : [],
          keywords: Array.isArray(e.keywords) ? [...e.keywords] : [],
        }))
      },
      async readMemory(id) {
        const e = getMemoryStore(root).get(id)
        if (!e) return null
        return {
          id: e.id,
          text: e.text,
          ...(e.type ? { type: e.type } : {}),
          ...(e.description !== undefined ? { description: e.description } : {}),
          tags: Array.isArray(e.tags) ? [...e.tags] : [],
          keywords: Array.isArray(e.keywords) ? [...e.keywords] : [],
          updatedAt: e.updatedAt,
        }
      },
    }
  }

  /** LX-5：按 knowledgeToolEnabled 实时挂 / 摘句柄的 knowledge_read（设置变更即时生效——6 触点之 service 联动） */
  function attachKnowledgeToolFor(workspaceId: string, handle: SessionHandle): void {
    if (repoWikiSettingsStoreOf(workspaceId).get().knowledgeToolEnabled) {
      handle.syncKnowledgeTool(knowledgeReadTool(knowledgeReadProviderFor(workspaceId, handle.sessionId)))
    } else {
      handle.syncKnowledgeTool(null)
    }
  }

  function depsFor(workspaceId: string, sessionId: string, workspaceRoot: string, contextWindow: number | null): Parameters<typeof SessionHandle.createFresh>[0]['deps'] {
    return {
      workspaceId,
      authzTimeoutMs,
      // v0.20 批三：会话冻结目录——新会话 = primary（数据根改道后），续跑会话 = 原文件所在目录（链不断）
      sessionsDir: sessionPlanFor(workspaceId, workspaceRoot).dirFor(sessionId),
      emitEvent: (sessionId, event) => emit(IpcPushTopic.SessionEvent, { workspaceId, sessionId, event }),
      // 0.31.0 批 F（ZS-17）：链落盘后同步维护列表侧车（stat 即盘面真相；基线不符即作废条目）
      onAppended: (workspaceRoot, sid, file, line, event) => noteSessionAppended(workspaceRoot, sid, file, line, event),
      emitAuthzPending: (p) => {
        authzPendingMeta.set(p.requestId, p) // 批 B（S-03）：卡面登记（运行时快照 pendingAuthz 数据源）
        emit(IpcPushTopic.AuthzPending, p)
      },
      emitAuthzResolved: (p) => emit(IpcPushTopic.AuthzResolved, p),
      // v0.20.0 提问窗口推送（ask_user 挂起即推——渲染层内联卡；收答走 handle.respondQuestion）
      emitQuestionPending: (p) => emit(IpcPushTopic.QuestionPending, p),
      // 批 B（S-03）：提问收口显式推送 + 运行时快照（修订号递增；无活句柄 = 静默跳过）
      emitQuestionResolved: (p) => emit(IpcPushTopic.QuestionResolved, p),
      onRuntimeChange: () => emitRuntimeFor(sessionId),
      // CR-2（设计 §6.10）：进度变更——回合执行期间逐事件的运行时快照（与 onRuntimeChange 同出口、同修订序）
      onProgressChange: () => emitRuntimeFor(sessionId),
      pendingAuthzFor: (sid) => pendingAuthzCardsFor(sid),
      // 批 B（S-04）：宿主代次（main 拉起时经 env 注入——0 = 未注入）
      hostEpoch: opts.hostEpoch ?? 0,
      // B-2：浏览器 HITL 接管推送 + 窗口重建触发 + consent grants 持久化（§4.7）
      emitBrowserHitl: (p) => emit(IpcPushTopic.BrowserHitl, p),
      emitBrowserNeedWindow: () => emit(IpcPushTopic.BrowserNeedWindow, { ts: Date.now() }),
      browserGrants,
      waitAuthzDecision: (_sessionId: string, requestId: string) =>
        new Promise<{ response: AuthzResponse; note?: string }>((resolve) => {
          registerAuthzWaiter(requestId, resolve) // 0.23.0（S-02）：注册表镜像超时 + settle 单出口
        }),
      // 0.23.0（S-01）：abortTurn 回合级授权等待终结（迟到批准不得写 grant）
      cancelTurnAuthz: (sessionId, turnId) => cancelTurnAuthzWaiters(sessionId, turnId),
      fileSecurity,
      // WB-5（v0.19 C2）：命令安全引擎（bash_run 命令内容面——authorize ⓪⁴）
      commandSecurity,
      securitySettings: () => securitySettings.get(),
      backup,
      contextWindow,
      // Z-7（D-V12-2）：userData 目录（viewer-state.json 交接——fileviewer_get_view 工具注册前提）
      userDataDir: opts.userDataDir,
      // AT-1（清单 H26）：工具面变更 → 缓存重建观测行旁车落点（不进链）
      toolfaceCacheObs,
      // S6（D-S6-1）：工作区记忆存储注入（per-workspace 懒创建——<workspaceRoot>/.car/memory/）
      memoryStore: getMemoryStore(workspaceRoot),
      // T-24（PRD C-1）：能力库读取面（<workspaceRoot>/.car/capabilities/ 白盒目录）
      loadCapabilities: () => listCapabilities(workspaceRoot).entries,
      // T-ME：回合收口 = 宿主空闲点（auto 进化检查）
      onTurnClosed: () => onTurnClosedFor(workspaceId, sessionId),
      // PG-2（VB 设计 §4.5）：检查点裁决之前的 C7 完成引导 flush——引导 seq 先于续轮 user，
      // pendingBefore 如实计数（onTurnClosed 里的 flush 保留为兜底；缓冲已清则 no-op）
      flushWakesBeforeDecision: () => {
        const h = handles.get(key(workspaceId, sessionId))
        if (h) flushBashWakeup(h)
      },
      // CR-1：连续执行设置读取面（每次检查点现读）
      continuationSettings: () => continuationStore.get(),
      // VB 批（Q-VB-6）：契约来源——第 1 级会话显式 > 第 3 级工作区默认 .car/GOALS.md（第 2 级技能随附登记待令）
      acceptanceSpecText: () => acceptanceSpecs.get(sessionId),
      workspaceGoals: () => readWorkspaceGoals(workspaceRoot),
      // VB2 批二：文件类来源（第 2 级技能随附 / 第 3 级工作区默认）须该工作区独立验收开关开启；第 2 级 = 活跃技能的
      // `<workspace>/.car/capabilities/<id>.GOALS.md`（随附文件、单技能原样 / 多技能并集合并）；verifyRunner = 影子副本执行器装配
      workspaceAcceptanceEnabled: () => workspaceAcceptance.isEnabled(workspaceId),
      skillGoals: (id) => readSkillGoals(workspaceRoot, id),
      verifyRunner: { evidenceRoot: verifyEvidenceRoot, shadowRoot: verifyShadowRoot },
      // §4.2 探针：C7 缓冲里尚未 flush 的完成通知数
      pendingWakeCount: () => pendingWakes.get(workspaceId + '::' + sessionId)?.length ?? 0,
      // DL 批（DL §7②）：收口层终态回调 → 对账补发（对账纯函数读链自判终态）
      onRunTerminal: () => reconcileDeliveriesFor(sessionId),
      // T-MP：个性化设置面（创建时快照——store.state 闭包即时读）
      personalization: () => personalizationStore.state(),
      // WB-2：用户级画像面（创建时快照——store.state 闭包即时读；显式开关出厂关）
      userProfile: () => userProfileStore.state(),
      // RW-2（v0.19 C1）+ LX-4：RepoWiki 知识回流面（开关缺省关 = null 零注入；开启 = 00 总览页定长注入态 + 状态头）
      repoWikiBackflow: () => repoWikiBackflowStateOf(workspaceId, sessionId),
      // RW-2 + LX-4：RepoWiki 页面读取面（@页面引用 add 校验 + 每轮 inject 装配数据源；带状态头输入）
      loadWikiPage: loadWikiPageOf(workspaceId, sessionId),
      // LX-5（随批 B）：AI 按需只读知识工具开关（实时读 store——关 = knowledge_read 不入工具面 / 授权门拒绝）
      knowledgeToolEnabled: () => repoWikiSettingsStoreOf(workspaceId).get().knowledgeToolEnabled,
    }
  }

  function cancelSessionAuthz(sessionId: string): void {
    for (const requestId of [...authzWaiters.keys()]) {
      if (!requestId.startsWith(sessionId + ':')) continue
      const h = [...handles.values()].find((x) => x.sessionId === sessionId)
      const workspaceId = h?.workspaceId
      settleAuthzWaiter(requestId, { response: 'cancelled' })
      emit(IpcPushTopic.AuthzResolved, {
        kind: 'resolved', sessionId, requestId, outcome: 'cancelled', decidedBy: 'host',
        ...(workspaceId ? { workspaceId } : {}),
      })
    }
    purgeSettledAuthzFor(sessionId)
  }

  /**
   * 0.23.0（S-01/#2）：回合级授权等待终结（abortTurn deps.cancelTurnAuthz 接线）——按
   * `${sessionId}:${turnId}:` 前缀原子 settle（迟到批准不得写 grant）。resolved 推送不在此发：
   * 等待卡属主 humanGate 在回调续体里恰好发一次（pending/resolved 一比一；此处再发 = 同卡
   * 两条 resolved）。主链三处人审门（通用 ③ / browser-act-risk / command-rule ask）的
   * authorizationId 回合 id 同位，前缀匹配全覆盖。子链等待卡 requestId 以子会话 id 开头不经此
   * （子链取消走 subagents.abortAll → child.cancelAuthz → cancelAuthzWaiter）。
   */
  function cancelTurnAuthzWaiters(sessionId: string, turnId: string): void {
    const prefix = `${sessionId}:${turnId}:`
    for (const requestId of [...authzWaiters.keys()]) {
      if (requestId.startsWith(prefix)) settleAuthzWaiter(requestId, { response: 'cancelled' })
    }
  }

  /** 0.23.0（S-02）：子链人审取消竞速胜出后的注册表终结（条目移除 + 墓碑——迟到响应 alreadySettled） */
  function cancelAuthzWaiter(requestId: string): void {
    settleAuthzWaiter(requestId, { response: 'cancelled' })
  }

  /**
   * CR-5c / Q-CR9（设计 §13.9）：回合内压缩的检查点摘要请求通道——旁路直调会话模型（一次性内存 SessionLog：
   * 投影不污染会话链、用量不进压力事实；工具面空；usage 提取禁估算）。与主模型同一个 runtime（压缩时不重装配）；
   * runtime 缺席 / 测试覆盖（modelFnOverride）= undefined → 句柄只用内核的确定性摘要。
   */
  function checkpointRequestFor(workspaceId: string, sessionId: string, runtime: HostRuntime | null): CheckpointRequest | undefined {
    if (!runtime || opts.modelFnOverride) return undefined
    return async (prompt, signal) => {
      const handle = handles.get(key(workspaceId, sessionId))
      const log = new SessionLog('checkpoint-' + Date.now().toString(36))
      const model = createChatModelFn({
        runtime,
        log,
        signal,
        currentTurnId: () => 'compaction',
        currentModel: () => handle?.sessionModel ?? '',
        toolDefs: [],
        // 摘要 / 旁路请求按模型默认设置走（2026-12-20 用户裁决）：不带会话档位、也不显式关思考——
        // 请求里无 thinking 字段，由模型 / 网关默认决定（tokenhub 虽接受 thinking disabled 但不兑现）
      })
      // chatStep 消息投影 = log 上本 turnId 的事件——提示词以 user 事件先行落一次性 log
      log.append('user', 'user', 'compaction', prompt)
      const step = await model()
      if (step.stopReason !== 'stop' || !step.text || !step.text.trim()) {
        return { text: null, reason: step.stopReason === 'error' ? 'failed' : 'empty', detail: `stopReason=${step.stopReason}` }
      }
      const u = (log.events.find((e) => e.kind === 'usage')?.payload ?? {}) as Record<string, unknown>
      const num = (k: string): number | undefined => (typeof u[k] === 'number' ? (u[k] as number) : undefined)
      const cacheRead = num('cacheRead')
      const cacheCreation = num('cacheCreation')
      const usage = typeof u['input'] === 'number' && typeof u['output'] === 'number'
        ? { input: u['input'] as number, output: u['output'] as number, ...(cacheRead !== undefined ? { cacheRead } : {}), ...(cacheCreation !== undefined ? { cacheCreation } : {}) }
        : undefined
      return { text: step.text, ...(usage ? { usage } : {}) }
    }
  }

  /** 模型回调装配（session:create 与跨运行续写共用——modelFnOverride 优先，生产走 createChatModelFn） */
  function attachRuntimeModel(handle: SessionHandle, runtime: HostRuntime | null, root: string, extraTools: HostToolDef[]): void {
    if (opts.modelFnOverride) {
      handle.attachModelFn(opts.modelFnOverride(handle))
      return
    }
    if (runtime) {
      // 思考档位护栏输入（选档面载荷与 session:set-model 守卫共用；显式 maxTokens 原样入参——桌面不改写）
      handle.reasoningSource = { adapterId: runtime.llm.adapterId, maxTokens: runtime.llm.maxTokens }
      handle.attachModelFn(
        createChatModelFn({
          runtime,
          log: handle.log,
          signal: handle.abort,
          currentTurnId: () => handle.currentTurnId(),
          currentModel: () => handle.sessionModel ?? '',
          // 工具可见面 = handle.tools 活引用（K2 编排三工具经 attachSubagents 后置 push 进同一数组——
          // R-DRILL-1 修复：此前此处固化 builtin+extra 快照，真模型看不见 subagent_spawn/join/kill，
          // 执行注册表（runTurnFor 用 this.tools）与模型可见面分叉——演练实链暴露，mock 网关时代不可达）
          toolDefs: handle.tools,
          // S5（D-S5-3）：会话级思考档位实时读（model/set 即时生效）；收尾轮不带档（缺口六——旁路回合关思考）
          currentReasoning: () => handle.requestReasoning(),
          // 1.19.0：流式增量推送面（渲染提示——不落链，事实本体在 JSONL；assistant 事件到达即收口）
          onDelta: (d) =>
            emit(IpcPushTopic.SessionDelta, {
              workspaceId: handle.workspaceId,
              sessionId: handle.sessionId,
              turnId: d.turnId,
              ...(d.textDelta !== undefined ? { textDelta: d.textDelta } : {}),
              ...(d.toolName !== undefined ? { toolName: d.toolName } : {}),
              // v0.9.0（内核 1.22 / D-SD2）：思考掩蔽流透传（可选键——老内核 d 无此键零影响）
              ...(d.thinkingDelta !== undefined ? { thinkingDelta: d.thinkingDelta } : {}),
              ts: Date.now(),
            }),
        }),
      )
    }
  }

  /** 思考档位护栏载荷（session:create / session:open 响应加法键；生产装配句柄才有——假模型桥/无模型装配缺席） */
  function reasoningLimitsOfHandle(handle: SessionHandle): { reasoningLimits?: ReasoningLimitsDTO } {
    return handle.reasoningSource ? { reasoningLimits: reasoningLimitsOf(handle.reasoningSource) } : {}
  }

  /** 装载模型（configModel 锚点）；装配失败不阻塞会话面，原因必须回到渲染层（S2 修补：禁吞 console） */
  // —— S4-S2：自定义端点（main safeStorage 解密后经 credentials:key-push 内存推送——不落盘不打印） ——
  // K5-F：一 URL 多模型（Claude Code 式）——models 首条 = 装配锚点
  let endpoint: { baseUrl: string; key: string; adapterId?: 'openai-compat' | 'anthropic'; models: Array<{ id: string; contextWindow: number | null }> } | null = null

  /** 装载模型（doctor/会话共用）：端点覆盖 > car.config（R-D6）；contextWindow = 元数据表/端点声明（D-C5 无值 null）。
   *  S5（D-S5-1）：routingSink holder 随装配返回——RuntimeCore 先建、句柄 log 后建回填（routing/decide 落链）。 */
  async function loadRuntimeFor(root: string): Promise<{
    runtime: Awaited<ReturnType<typeof loadHostRuntime>> | null
    modelError: string | null
    contextWindow: number | null
    routingSink: { current: ((d: RoutingDecision) => void) | null }
  }> {
    let runtime: Awaited<ReturnType<typeof loadHostRuntime>> | null = null
    let modelError: string | null = null
    const routingSink: { current: ((d: RoutingDecision) => void) | null } = { current: null }
    try {
      runtime = await loadHostRuntime(root, endpoint, {
        // onDecide → holder（句柄 log 回填后落链；未回填期决策丢弃——会话创建早于任何请求）
        routingSink: (d) => routingSink.current?.(d),
      })
    } catch (err) {
      modelError = err instanceof Error ? err.message : String(err)
      console.error('[host] 模型未装配（turn 发送将被拒绝）：', modelError)
    }
    const activeModel = endpoint?.models[0]?.id ?? runtime?.llm.model ?? null
    const meta = resolveModelMeta(activeModel)
    const contextWindow = meta?.contextWindow ?? endpoint?.models[0]?.contextWindow ?? null
    return { runtime, modelError, contextWindow, routingSink }
  }

  /** routing/decide 落链（S5 / D-S5-1）：句柄 log 回填——事件链只追加红线 */
  function wireRoutingSink(routingSink: { current: ((d: RoutingDecision) => void) | null }, handle: SessionHandle): void {
    routingSink.current = (d) => {
      handle.log.append('runtime', 'routing', d.turnId ?? 'T0', {
        type: 'decide',
        selected: d.selected,
        reason: d.reason,
        retries: d.retries,
        attempts: d.attempts,
      })
    }
  }

  /**
   * K2（1.16 子 Agent）：编排管理器装配（session:create 与 resume 共用——禁两份漂移）。
   * 子 Agent 模型锚点 = 继承父会话现值（Q-A2 基线）；K3（D-K2-2 / 内核 1.16.0）：
   * `car.config llm.subagent.model` 覆盖继承——**池（modelPool）或端点覆盖（R-D6）激活时被压过**
   * （与 llm.model 同口径，service 层置 undefined）；护栏上限同键位可配（缺省 = Q-A3 常量）。
   * 模型回调不可装配（runtime null 且无测试覆盖）= 编排工具不挂——spawn 面零暴露。
   * config 载体：调用点上游 loadExtraTools 已 warmCarConfig（同 root）——此处同步装载安全。
   */
  function attachSubagentsFor(workspaceId: string, root: string, handle: SessionHandle, runtime: HostRuntime | null): void {
    const makeChildModelFn =
      opts.childModelFnOverride ??
      (runtime
        ? (o: ChildModelFnOpts) =>
            createChatModelFn({
              runtime,
              log: o.log,
              signal: o.signal,
              currentTurnId: o.currentTurnId,
              currentModel: o.currentModel,
              toolDefs: o.toolDefs,
              // 子 Agent 继承会话思考档（2026-12-20 用户令）：与主模型同一取值口（每请求实时读；
              // 收尾轮回 null = 不带档）；会话未选档 = null → 请求字节面不变
              currentReasoning: () => handle.requestReasoning(),
              // 1.19.0：子链流式增量（sessionId = 子链 id——推送归组；父视图过滤不消费，审计/后续面可用）
              ...(o.sessionId
                ? {
                    onDelta: (d: { turnId: string; textDelta?: string; toolName?: string }) =>
                      emit(IpcPushTopic.SessionDelta, {
                        workspaceId,
                        sessionId: o.sessionId,
                        turnId: d.turnId,
                        ...(d.textDelta !== undefined ? { textDelta: d.textDelta } : {}),
                        ...(d.toolName !== undefined ? { toolName: d.toolName } : {}),
                        ts: Date.now(),
                      }),
                  }
                : {}),
            })
        : null)
    if (!makeChildModelFn) return
    const cfgLoaded = loadCarConfig({ cwd: root })
    const subCfg = cfgLoaded.error ? undefined : cfgLoaded.config.llm?.subagent
    const overrideable = !cfgLoaded.error && !cfgLoaded.config.modelPool && !endpoint
    handle.attachSubagents(
      new SubagentManager({
        parentSessionId: handle.sessionId,
        workspaceId,
        workspaceRoot: root,
        // v0.20 批三：子链落父会话冻结目录旁（「子链落同 sessionsDir」约定——父冻结后子随父，不随全局改道漂移）
        sessionsDir: sessionPlanFor(workspaceId, root).dirFor(handle.sessionId),
        // B-3（D-VB3-1）：visual 判定档 shot_read 受管证据读面（userData/browser-shots）
        userDataDir: opts.userDataDir,
        authzTimeoutMs,
        parentLog: handle.log,
        parentPolicy: () => handle.policy,
        parentCurrentTurnId: () => handle.currentTurnId(),
        parentModel: () => handle.sessionModel,
        // WB-2P：纪律面继承（spawn 时即时渲染——实时跟随语义同源：改设置后新 spawn 即新规则）
        discipline: () => buildDisciplineText(personalizationStore.state().customPrompt, userProfileStore.state()),
        subagent: subCfg ? { ...subCfg, model: overrideable ? subCfg.model : undefined } : undefined,
        fileSecurity,
        emitEvent: (sessionId, event) => emit(IpcPushTopic.SessionEvent, { workspaceId, sessionId, event }),
        onAppended: (sid, file, line, event) => noteSessionAppended(root, sid, file, line, event),
        emitAuthzPending: (p) => {
          authzPendingMeta.set(p.requestId, p) // 批 B（S-03）：子链卡同登记（携父会话 id → 归入父快照）
          emit(IpcPushTopic.AuthzPending, p)
        },
        emitAuthzResolved: (p) => emit(IpcPushTopic.AuthzResolved, p),
        waitAuthzDecision: (_sessionId: string, requestId: string) =>
          new Promise<{ response: AuthzResponse; note?: string }>((resolve) => {
            registerAuthzWaiter(requestId, resolve) // 0.23.0（S-02）：子链同注册表——镜像超时 + settle 单出口
          }),
        // 0.23.0（S-02）：子链人审被 kill/abortAll 取消后同步终结注册表条目（迟到响应 alreadySettled）
        cancelAuthzWaiter: (requestId) => cancelAuthzWaiter(requestId),
        // LX-5（0.36.0 · Q-LX5 声明档）：子代理 knowledge 档的 knowledge_read 定义——钉死父会话 workspaceId + 父会话链
        // （核验记录查询源）；实时读开关（关 = null → spawn fail-visible）
        knowledgeTool: () =>
          repoWikiSettingsStoreOf(workspaceId).get().knowledgeToolEnabled
            ? knowledgeReadTool(knowledgeReadProviderFor(workspaceId, handle.sessionId))
            : null,
        knowledgeToolEnabled: () => repoWikiSettingsStoreOf(workspaceId).get().knowledgeToolEnabled,
        makeChildModelFn,
        registerChildSession: (sessionId, title) => {
          const idx = readSessionIndex(root)
          idx.sessions[sessionId] = idx.sessions[sessionId] ?? { title }
          writeSessionIndex(root, idx)
        },
      }),
    )
  }

  /**
   * T-FV-2：后台 bash 任务面装配——无运行时依赖（宿主 spawn 自管），无条件挂载；
   * 接线即孤儿收割（重启后链上无收口的 bash/start 补 stopped 收口）。
   */
  function attachBashTasksFor(root: string, handle: SessionHandle): void {
    handle.attachBashTasks(
      new BashTaskManager({
        parentLog: handle.log,
        workspaceRoot: root,
        // C7（AD-2）：自然退出接回回调（stopped 不触发——见 bashTasks.ts 收口注记）
        onTaskComplete: (t) => queueBashWakeup(handle, t),
        // WB-5（v0.19 C2）：执行侧 deny re-check 纵深兜底（authorize ⓪⁴ 门拦为主层）
        commandSecurity,
      }),
    )
  }

  /**
   * C3-B1/B-2：受控浏览器工具面装配——**缺省关**（D-V10-2 / 提案 T-B5：browserEnabled 设置 + 宿主
   * 重启生效的 CDP 端口）；启用态挂 browser_open/browser_read/browser_act（网络轴 authorize ⓪″ +
   * act 运行面 pre/post 双检；高危门 ⓪‴；HITL 接管协议；落链 browser/* 由 manager 承载）。
   * partition 'persist:car-browser'（Q-B4 单分片——账号体系接入后扩展分片键，登记）；
   * 受控窗口 = main 进程创建（宿主启动时、设置启用态、need-window 中继重建）。
   * B-2 §4.7：browser grants 持久化 store（会话×域名分片——authorize 派发前现读盘）。
   */
  const browserStore = createBrowserStore(opts.userDataDir)
  const bashWakeupStore: BashWakeupStore = createBashWakeupStore(opts.userDataDir)
  const browserGrants = createBrowserGrantsStore(join(opts.userDataDir, 'browser-grants.json'))
  // C7（AD-2）：完成引导聚合缓冲（key = ws::sid——busy 期攒、收口/空闲 flush 单条引导防完成风暴）
  const pendingWakes = new Map<string, Array<{ taskId: string; exitCode: number | null; outputBytes: number }>>()

  /** C7：完成入队 + 即时 flush 尝试（提醒档 = 零链事件——store 缺省 false deny-by-default） */
  function queueBashWakeup(handle: SessionHandle, t: { taskId: string; exitCode: number | null; outputBytes: number }): void {
    if (!bashWakeupStore.get().autoWakeup) return
    const k = handle.workspaceId + '::' + handle.sessionId
    const buf = pendingWakes.get(k) ?? []
    buf.push(t)
    pendingWakes.set(k, buf)
    flushBashWakeup(handle)
  }

  /** C7：flush（busy = 在途攒着——onTurnClosed 收口后二次 flush；空闲 append = FIFO 留待下次 turn 收口交付） */
  function flushBashWakeup(handle: SessionHandle): void {
    if (handle.busy) return
    const k = handle.workspaceId + '::' + handle.sessionId
    const buf = pendingWakes.get(k)
    if (!buf || buf.length === 0) return
    pendingWakes.set(k, [])
    const lines = buf.map((t) => `${t.taskId}（exit ${t.exitCode ?? '信号'} · 输出 ${t.outputBytes}B）`).join('；')
    handle.steer(`[后台任务完成通知] ${buf.length === 1 ? '后台任务' : `${buf.length} 个后台任务`}已完成：${lines}。如需结果请用 bash_output（参数 taskId）读取其尾部输出，再按任务语义继续。`)
  }
 
  // ── DL 批：交付层（DL-1 ~ DL-5）——只补显式登记过的 surface；无登记 = 现状行为逐字节不变 ──
  /** 桌面通知面（本批唯一在册实现）：宿主对账补发 → push:delivery → 渲染层经既有 notify:show 链发出系统通知 */
  const desktopNotifyAdapter: SurfaceAdapter = {
    id: DESKTOP_NOTIFY_SURFACE,
    deliver(text, meta) {
      // 渲染层未连接（启动早期）= 明确失败：条目留在 pending，下轮对账（UI 连接 / 会话打开 / Run 收口）再试
      if (pushHandlers.size === 0) return 'failed'
      const state = meta.outcome === 'finished' ? '完成' : meta.outcome === 'stopped' ? '已停止' : '未完成'
      emit(IpcPushTopic.Delivery, {
        ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
        sessionId: meta.sessionId,
        title: `任务${state}`,
        // 通知正文沿既有通道上限（main 侧截 200 字符）——取尾部（结论所在）；全文在会话链里
        body: text.slice(-DELIVERY_NOTIFY_BODY_MAX_CHARS),
      })
      return 'sent' // 同进程推送：emit 永不 throw（处理器异常只留宿主日志）
    },
  }
  const delivery = createDelivery({
    store: deliveryStore,
    adapterFor: (surfaceId) => (surfaceId === DESKTOP_NOTIFY_SURFACE ? desktopNotifyAdapter : null),
    // 补发动作落链（收口层）：会话在册 = 宿主叙事 delivery；未打开 = 只记登记表 + 宿主日志（不为一条叙事重开句柄）
    narrate: (n) => {
      const h = [...handles.values()].find((x) => x.sessionId === n.sessionId)
      if (!h) {
        console.error(`[delivery] ${n.deliveryId} → ${n.surfaceId}：${n.outcome}（attempts=${n.attempts}${n.note ? `，${n.note}` : ''}）——会话未打开，只记登记表与宿主日志`)
        return
      }
      try {
        h.appendNarrative('delivery', { ...n })
      } catch (err) {
        console.error('[delivery] 补发叙事落链失败（登记表已记终态）：', err instanceof Error ? err.message : err)
      }
    },
  })
  /** 对账输入：在册句柄读内存链；未打开的会话从盘上回读（条目带 workspaceId 才定位得到文件） */
  function deliveryEventsOf(sessionId: string): readonly SessionEventDTO[] | null {
    const live = [...handles.values()].find((x) => x.sessionId === sessionId)
    if (live) return live.knownEvents()
    const withWs = deliveryStore.list().find((e) => e.sessionId === sessionId && e.workspaceId)
    const workspaceId = withWs?.workspaceId
    if (!workspaceId) return null
    try {
      const file = join(sessionPlanFor(workspaceId, registry.pathOf(workspaceId)).dirFor(sessionId), sessionId + '.jsonl')
      return existsSync(file) ? (loadSessionLog(file).log.events as unknown as readonly SessionEventDTO[]) : null
    } catch {
      return null // 断链 / 读失败 = 本轮跳过（不按「未落链」处理——那是提交结果未知的专门语义）
    }
  }
  function reconcileDeliveriesFor(sessionId: string): void {
    const pending = deliveryStore.list().filter((e) => e.state === 'pending' && e.sessionId === sessionId)
    if (pending.length === 0) return
    void delivery.reconcile(pending, deliveryEventsOf).catch((err) => console.error('[delivery] 对账异常：', err instanceof Error ? err.message : err))
  }
  /** 全量对账（UI 连接 / 重连 = DL-2 触发点；渲染层未连接时适配器明确失败，条目留 pending 下轮再试） */
  function reconcileDeliveriesAll(): void {
    void delivery.reconcileAll(deliveryEventsOf).catch((err) => console.error('[delivery] 启动对账异常：', err instanceof Error ? err.message : err))
  }
  /** VB 批：工作区默认契约 `<workspace>/.car/GOALS.md`（不存在 = null；其他读错误上抛 → 验收门 fail-closed） */
  function readWorkspaceGoals(root: string): string | null {
    const file = join(root, '.car', 'GOALS.md')
    try {
      return readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }
  /**
   * VB2 批二：第 2 级契约来源——技能随附 GOALS.md（`<workspace>/.car/capabilities/<id>.GOALS.md`，与条目单 JSON 同目录的
   * 旁文件——零 schema 改动、白盒可编辑；listCapabilities 只认 .json 故不被当成条目）。不存在 = null；id 非法 / 其他读错误上抛。
   */
  function readSkillGoals(root: string, id: string): string | null {
    if (!CAPABILITY_ID_RE.test(id)) throw new Error(`技能 id 非法（${id.slice(0, 32)}）`)
    const file = join(capabilitiesDirFor(root), id + '.GOALS.md')
    try {
      return readFileSync(file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  function attachBrowserFor(handle: SessionHandle): void {
    if (!browserStore.get().browserEnabled) return
    handle.attachBrowserTasks(new BrowserTasks({ parentLog: handle.log, userDataDir: opts.userDataDir, cdpPort: BROWSER_CDP_PORT }))
  }
  /** B-2 §4.7 revoke 语义：设置页「清除浏览器授权记录」动作（清空落盘 = 撤销立即生效） */
  function revokeBrowserGrants(): void {
    browserGrants.revokeAll()
    console.error('[host] browser grants 已清除（revoke——派发前重查即失效）')
  }

  /**
   * 跨运行句柄重建公共路径（T-22 / T-20 结论）：验链（调用方先决）→ 五件套同构
   * （loadRuntimeFor + loadExtraTools + SessionHandle.resume + wireRoutingSink +
   * attachRuntimeModel）。session:open（打开即恢复）与 turn:send（惰性兜底）共用——
   * 禁两份漂移；断链 fail-visible 拒绝续写（先修审计面）。
   */
  async function buildResumedHandle(workspaceId: string, sessionId: string, title: string): Promise<SessionHandle> {
    const root = registry.pathOf(workspaceId)
    // v0.20 批三：冻结定位——改道后旧会话仍从原文件续（fileFor 逐级探测）
    const file = sessionPlanFor(workspaceId, root).fileFor(sessionId)
    if (!existsSync(file)) throw new Error(`CAR-E-DESKTOP: 会话不存在（${sessionId}）`)
    const loaded = loadSessionLog(file)
    if (loaded.brokenAt !== null) {
      throw new Error(`CAR-E-DESKTOP: 会话哈希链断裂（brokenAt seq=${loaded.brokenAt}）——拒绝续写（先修审计面）`)
    }
    const { runtime, modelError, contextWindow, routingSink } = await loadRuntimeFor(root)
    const { extraTools, mcpToolUrl, pluginStates } = await loadExtraTools(workspaceId, root)
    const handle = SessionHandle.resume(
      {
        sessionId,
        workspaceId,
        workspaceRoot: root,
        configModel: runtime?.llm.model ?? null,
        modelError,
        deps: { ...depsFor(workspaceId, sessionId, root, contextWindow), extraTools, mcpToolUrl, compactionCfg: runtime?.compaction, checkpointRequest: checkpointRequestFor(workspaceId, sessionId, runtime) },
      },
      loaded.log,
    )
    handle.title = title
    handle.noteUnsignedPlugins(pluginStates)
    wireRoutingSink(routingSink, handle)
    attachRuntimeModel(handle, runtime, root, extraTools)
    attachSubagentsFor(workspaceId, root, handle, runtime)
    attachBashTasksFor(root, handle)
    attachBrowserFor(handle)
    attachKnowledgeToolFor(workspaceId, handle) // LX-5：知识工具开关开启时挂 knowledge_read（关 = 零变化）
    handle.armFaceTrace() // 0.37.0（清单 F7）：五件套装完——装配期静默，此后工具面的实际变更才落链
    handles.set(key(workspaceId, sessionId), handle)
    reconcileDeliveriesFor(sessionId) // DL-2：会话打开即对该会话的 pending 交付对账（异步，不阻塞打开）
    return handle
  }

  async function dispatch(channel: string, payload: unknown): Promise<unknown> {
    const p = (payload ?? {}) as Record<string, unknown>
    switch (channel) {
      // —— S4-S2：端点 Key 内存推送（main safeStorage 解密后独占调用——渲染层/宿主均不持明文盘面） ——
      case 'credentials:key-push': {
        if (p['clear'] === true) {
          endpoint = null
          return { ok: true, active: false }
        }
        const baseUrl = requireString(p.baseUrl, 'baseUrl')
        const key = requireString(p.key, 'key')
        // K5-F：模型列表归一（字符串/{id,contextWindow} 混装容错；去空去重；≥1 条 fail-visible）
        const rawModels = Array.isArray(p.models) ? p.models : []
        const models: Array<{ id: string; contextWindow: number | null }> = []
        for (const e of rawModels) {
          const id = typeof e === 'string' ? e.trim() : typeof (e as { id?: unknown })?.id === 'string' ? (e as { id: string }).id.trim() : ''
          if (!id || models.some((m) => m.id === id)) continue
          const w = (e as { contextWindow?: unknown })?.contextWindow
          models.push({ id, contextWindow: typeof w === 'number' && w > 0 ? w : null })
        }
        if (!models.length) throw new Error('CAR-E-DESKTOP: credentials:key-push 模型列表为空（端点至少一个模型）')
        endpoint = {
          baseUrl,
          key,
          models,
          // K5-D（V2）：adapterId 随端点（main 已枚举校验；宿主侧缺省 openai-compat）
          adapterId: p.adapterId === 'anthropic' ? 'anthropic' : 'openai-compat',
        }
        return { ok: true, active: true }
      }
      // —— S4-S2：doctor 全项（值不打印——输出面只有布尔/键名/耗时/错误类别） ——
      case 'doctor:run': {
        const workspaceId = p['workspaceId'] ? requireString(p.workspaceId, 'workspaceId') : null
        let llm: { adapterId?: string; allowEnvFallback?: boolean; baseUrl?: string } = { allowEnvFallback: false, baseUrl: undefined }
        let configError: string | null = null
        let poolMembers: Array<{ id: string; baseUrl: string; model: string; adapterId: 'openai-compat' | 'anthropic' }> = []
        let failureRow: DoctorRow | null = null
        let settlementRowResult: DoctorRow | null = null
        let reconRow: DoctorRow | null = null
        let gitRow: DoctorRow | null = null
        if (workspaceId) {
          try {
            const root = registry.pathOf(workspaceId)
            await warmCarConfig({ cwd: root })
            const loaded = loadCarConfig({ cwd: root })
            if (loaded.error) configError = loaded.error
            else {
              llm = mergeLlmConfig(process.env, loaded.config, {})
              // S5（D-S5-5）：池端点 → doctor 池健康行（probe 只需 baseUrl/adapterId——id 为展示定位）
              poolMembers = (loaded.config.modelPool?.endpoints ?? []).map((ep, i) => ({
                id: ep.id ?? `ep-${i + 1}`,
                baseUrl: ep.baseUrl,
                model: ep.model,
                adapterId: ep.adapterId ?? 'openai-compat',
              }))
            }
          } catch (err) {
            configError = err instanceof Error ? err.message : String(err)
          }
          // C2（W-1c）：近期失败细类扫描——最近 3 个会话 JSONL 尾部 turnEnd（kind/abortedAt 中文标签，
          // doctor.ts summarizeRecentFailures 纯汇总；1.22 旧事件无 kind = reason 原样）
          try {
            // v0.20 批三：scanDirs 聚合扫描（主档 + 历史根 + 缺省档——改道后近因跨目录取全）
            const plan = sessionPlanFor(workspaceId, registry.pathOf(workspaceId))
            const candidates: Array<{ dir: string; f: string; m: number }> = []
            for (const dir of plan.scanDirs) {
              try {
                for (const f of readdirSync(dir)) {
                  if (f.endsWith('.jsonl')) candidates.push({ dir, f, m: statSync(join(dir, f)).mtimeMs })
                }
              } catch { /* 目录不可读跳过（容错同下） */ }
            }
            const files = candidates.sort((a, b) => b.m - a.m).slice(0, 3)
            const turnEnds: TurnEndLite[] = []
            const settlements: SettlementLite[] = []
            for (const { dir, f } of files) {
              const lines = readFileSync(join(dir, f), 'utf8').split('\n')
              for (const line of lines.slice(-200)) {
                try {
                  const e = JSON.parse(line) as { kind?: string; ts?: number; meta?: Record<string, unknown>; payload?: { type?: string } }
                  if (e.kind === 'turnEnd') turnEnds.push({ ts: e.ts ?? 0, meta: e.meta ?? null })
                  // W-2（D-B2-9）：settlement 回执同扫描收集（1.23 及更早链无此事件 = 空表容错）
                  else if (e.kind === 'system' && e.payload?.type === 'settlement') settlements.push(e.payload as unknown as SettlementLite)
                } catch { /* 半行容错 */ }
              }
            }
            failureRow = summarizeRecentFailures(turnEnds)
            settlementRowResult = summarizeRecentSettlements(settlements)
          } catch { /* 会话目录不可读 = 无此行（医生面不因扫描失败而红） */ }
          // C6（LF-1 · Q-LF1）：链盘对账——工作区全部链扫描（读取时纯计算不落链；案 B 主/案 A 兜底）
          // v0.20 批三：scanDirs 聚合（主档/历史根/缺省档逐目录扫描合并——冻结会话链各归其档）
          try {
            const plan = sessionPlanFor(workspaceId, registry.pathOf(workspaceId))
            const recon = collectChainDiskReconAcross(plan.scanDirs, registry.pathOf(workspaceId))
            reconRow = summarizeChainDiskRecon(recon.rows, recon.sessions, recon.warnings, recon.unavailable)
          } catch { /* 对账面失败不阻塞医生面（无此行容错） */ }
          // OR-B3（清单 H16 · Q-OR-7）：git 证据面行——只读 status（基线 HEAD，不出 diff：医生面只要计数）；
          // 非 git 工作区零 git 调用不出行（空态零漂移）；git 失败 = 红行带 git 原话（fail-visible，禁静默空面）
          try {
            gitRow = summarizeGitEvidence(await collectGitEvidence(registry.pathOf(workspaceId), { includeDiff: false }))
          } catch (err) {
            gitRow = { label: 'git 证据面', ok: false, detail: `git 证据面异常：${err instanceof Error ? err.message : String(err)}` }
          }
        }
        const rows = [
          ...(configError
            ? [{ label: '工作区配置', ok: false, detail: configError }]
            : []),
          ...(await runDoctor({
            // K5-D（V2）：端点激活时 adapterId 随端点声明（anthropic 探 GET /v1/models + x-api-key；
            // 否则 car.config llm.adapterId 原语义）
            llm: endpoint ? { ...llm, adapterId: endpoint.adapterId ?? 'openai-compat' } : llm,
            endpointKeyPresent: endpoint !== null,
            effectiveBaseUrl: endpoint?.baseUrl ?? llm.baseUrl ?? '',
            probeKey: endpoint?.key ?? process.env[(endpoint?.adapterId ?? llm.adapterId) === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'] ?? null,
            poolMembers,
          }).then((r) => r.rows)),
          // v0.4（T-31 / R-K7-1）：压缩武装真值行——桌面装配口径（无 compaction 键 = 缺省开 K5-D；
          // 键在场 = 内核语义）；窗口真值 = 端点锚点声明（会话内 model/set 可覆盖，doctor 只显端点面）。
          // 滑窗口径网关（商汤 usage ≈ 真实 40%）提示声明网关口径窗口——禁估算红线：内核不做系数修正。
          (() => {
            const compCfg = (llm as { compaction?: { enabled?: boolean; thresholdTokens?: number; thresholdRatio?: unknown } }).compaction
            const compEnabled = compCfg === undefined ? true : compCfg.enabled === true
            const anchorWin = endpoint?.models?.[0]?.contextWindow ?? null
            if (compCfg?.thresholdTokens != null) return { label: '压缩武装', ok: true, detail: `thresholdTokens=${compCfg.thresholdTokens}（car.config 显式——单一事实源压过缺省）` }
            if (!compEnabled) return { label: '压缩武装', ok: true, detail: '关闭（llm.compaction.enabled=false）' }
            // CR-5a（Q-CR11）：生效比例 = car.config llm.compaction.thresholdRatio（合法值）压过缺省 80%
            const ratio = effectiveThresholdRatio(compCfg?.thresholdRatio)
            const pct = Math.round(ratio * 100)
            const ratioNote = ratio === COMPACTION_THRESHOLD_RATIO ? `${pct}%` : `${pct}%（thresholdRatio=${ratio} 压过缺省 ${COMPACTION_THRESHOLD_PCT}%）`
            return anchorWin
              ? { label: '压缩武装', ok: true, detail: `token 阈值 ${defaultCompactionThreshold(anchorWin, compCfg?.thresholdRatio)}（端点声明 ${Math.round(anchorWin / 1000)}k × ${ratioNote}；滑窗口径网关建议声明网关口径等效窗口）` }
              : { label: '压缩武装', ok: false, detail: '未武装（锚点模型无窗口声明——禁估算；端点面板补窗口 k 或 car.config 显式 thresholdTokens）' }
          })(),
          ...(failureRow ? [failureRow] : []),
          ...(settlementRowResult ? [settlementRowResult] : []),
          ...(reconRow ? [reconRow] : []),
          ...(gitRow ? [gitRow] : []),
          // 0.24.0（ZS-2）：排队消息撤回在位性——钉旧内核（< 1.27.6）= 红行如实陈述（禁静默可用）
          retractDoctorRow(),
          // 0.26.0 CR-5b/c：回合内压缩在位性——钉旧内核（< 1.29）= 红行如实陈述（步前检查不生效、超窗仍以 error 收口）
          inTurnDoctorRow(),
          // 0.36.1（清单 C14①）：插件签名行——warn 档未签名放行 / 装载失败 = 红行（应用级登记，与工作区无关）
          summarizePluginSignatures(lastPluginLoad),
        ]
        return { rows }
      }
      // —— S4-S2：模型元数据（内置静态表 + 端点声明——ctx 百分比真值来源；Key 永不出面） ——
      // —— S5（D-S5-4）：池成员随元数据返回（模型菜单分组数据面——car.config modelPool） ——
      case 'models:meta': {
        const wid = p['workspaceId'] ? requireString(p.workspaceId, 'workspaceId') : null
        let pool: Array<{ id: string; baseUrl: string; model: string; adapterId: 'openai-compat' | 'anthropic' }> = []
        if (wid) {
          try {
            const root = registry.pathOf(wid)
            await warmCarConfig({ cwd: root })
            const loaded = loadCarConfig({ cwd: root })
            if (!loaded.error) {
              pool = (loaded.config.modelPool?.endpoints ?? []).map((ep, i) => ({
                id: ep.id ?? `ep-${i + 1}`,
                baseUrl: ep.baseUrl,
                model: ep.model,
                adapterId: ep.adapterId ?? 'openai-compat',
              }))
            }
          } catch { /* 工作区配置不可读 = 空池（元数据面不因池失败而红） */ }
        }
        return { meta: MODEL_META, endpoint: endpoint ? { baseUrl: endpoint.baseUrl, adapterId: endpoint.adapterId ?? 'openai-compat', models: endpoint.models } : null, pool }
      }
      case IpcChannel.HostProbe: {
        const probe = probeSeam()
        return probe satisfies HostProbeResult
      }
      // OR-A1：宿主优雅收口（main 退出路径独占——在途回合 abort → 有界等待 turnEnd 落盘 → 级联 close）
      case IpcChannel.HostShutdown: {
        const timeoutMs = typeof p.timeoutMs === 'number' && p.timeoutMs > 0 ? p.timeoutMs : SHUTDOWN_DRAIN_TIMEOUT_MS
        return drainForShutdown({
          handles: () => [...handles.values()],
          now: () => Date.now(),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          timeoutMs,
        })
      }
      // B-2 §4.7 revoke：浏览器网络授权记录清除（consent 存储单写者 = 宿主——控制面留痕）
      case IpcChannel.BrowserRevokeGrants: {
        revokeBrowserGrants()
        return { ok: true }
      }
      case IpcChannel.WorkspaceRegister: {
        const info = await registry.register(requireString(p.path, 'path'))
        return info satisfies WorkspaceInfo
      }
      case IpcChannel.WorkspaceList:
        return registry.list()
      case IpcChannel.SessionCreate: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const root = registry.pathOf(workspaceId)
        const sessionId = 'S-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex')
        // v0.20 批三：新会话落 primary（数据根改道即生效于新会话；存量冻结原地）
        const plan = sessionPlanFor(workspaceId, root)
        mkdirSync(plan.primary, { recursive: true })
        const { runtime, modelError, contextWindow, routingSink } = await loadRuntimeFor(root)
        // S4-S1：工具源装载（builtin + 插件 + MCP）——跨源同名显式报错（mergeToolSources）
        const { extraTools, mcpToolUrl, pluginStates } = await loadExtraTools(workspaceId, root)
        const handle = SessionHandle.createFresh({
          sessionId,
          workspaceId,
          workspaceRoot: root,
          configModel: runtime?.llm.model ?? null,
          modelError,
          deps: { ...depsFor(workspaceId, sessionId, root, contextWindow), extraTools, mcpToolUrl, compactionCfg: runtime?.compaction, checkpointRequest: checkpointRequestFor(workspaceId, sessionId, runtime) },
        })
        handle.noteUnsignedPlugins(pluginStates)
        // S5（D-S5-1）：routing/decide 落链出口回填（先于任何请求——未回填期无决策丢失面）
        wireRoutingSink(routingSink, handle)
        attachRuntimeModel(handle, runtime, root, extraTools)
        attachSubagentsFor(workspaceId, root, handle, runtime)
    attachBashTasksFor(root, handle)
    attachBrowserFor(handle)
        attachKnowledgeToolFor(workspaceId, handle) // LX-5：知识工具开关开启时挂 knowledge_read（关 = 零变化）
        handle.armFaceTrace() // 0.37.0（清单 F7）：五件套装完——装配期静默，此后工具面的实际变更才落链
        handles.set(key(workspaceId, sessionId), handle)
        const idx = readSessionIndex(root)
        idx.sessions[sessionId] = idx.sessions[sessionId] ?? {}
        writeSessionIndex(root, idx)
        const info = sessionInfo(root, workspaceId, sessionId, plan)
        return { ...info, modelError, contextWindow, ...reasoningLimitsOfHandle(handle) } satisfies SessionInfo
      }
      case IpcChannel.SessionList: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        return listSessions(registry.pathOf(workspaceId), workspaceId, sessionPlanFor(workspaceId, registry.pathOf(workspaceId)))
      }
      // 0.34.0 P1-6：会话内容搜索（Host 扫 JSONL user/assistant 正文；按会话返回命中片段）
      case IpcChannel.SessionSearch: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const query = requireString(p.query, 'query')
        const root = registry.pathOf(workspaceId)
        return { query, hits: searchSessionContents(root, workspaceId, sessionPlanFor(workspaceId, root), query) }
      }
      // 0.34.0 P1-7：@ 文件/目录引用候选（只读列举工作区，相对路径，限深限量）
      case IpcChannel.WorkspaceListFiles: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const query = typeof p.query === 'string' ? p.query : ''
        return { entries: listWorkspaceEntries(registry.pathOf(workspaceId), query) }
      }
      // CW-1（清单 H2/H4 = Q-CW1/4）：文件停靠页单层懒加载列举（独立新通道；列举不入链——用户文件系统视图非模型读取）
      case IpcChannel.WorkspaceFsList: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const dirPath = typeof p.dirPath === 'string' ? p.dirPath : ''
        const cursor = typeof p.cursor === 'string' ? p.cursor : undefined
        const limit = typeof p.limit === 'number' ? p.limit : undefined
        return listDirLevel(registry.pathOf(workspaceId), dirPath, { cursor, limit })
      }
      // CW-1（清单 H5 = Q-CW3）：路径子串（缺省）/ 有限内容搜索（contentSearch 显式开关；判定门 = fs_read 同口径 hardReject）
      case IpcChannel.WorkspaceSearchFiles: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const query = typeof p.query === 'string' ? p.query : ''
        const root = registry.pathOf(workspaceId)
        const limit = typeof p.limit === 'number' ? p.limit : undefined
        if (p.contentSearch === true) {
          return searchWorkspaceContent(root, query, {
            hardReject: (rel) => fileSecurity.hardReject('read', rel, root) ?? null,
            now: () => Date.now(),
          })
        }
        return searchWorkspacePaths(root, query, limit)
      }
      // OR-B3（清单 H16）：git 证据面——只读 status / diff（基线 HEAD），读时纯计算不落链；非 git 工作区 = not-git
      case IpcChannel.WorkspaceGitEvidence: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        return collectGitEvidence(registry.pathOf(workspaceId), { includeDiff: true })
      }
      case IpcChannel.SessionOpen: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        // C8（AD-3）：游标装载——afterSeq 提供时 events 仅返回 seq > afterSeq 增量段（eventCount 恒 = 链全长）
        const afterSeq = typeof p.afterSeq === 'number' && Number.isFinite(p.afterSeq) && p.afterSeq >= 0 ? p.afterSeq : undefined
        const root = registry.pathOf(workspaceId)
        const alive = handles.get(key(workspaceId, sessionId))
        if (alive) {
          const known = [...alive.knownEvents()]
          return {
            sessionId,
            workspaceId,
            exists: true,
            eventCount: known.length,
            headSeq: headSeqOf(known),
            // 2026-12-21 会话命名：title 与列表同一派生单点（活句柄的 alive.title 不随自动标题更新——不再透传）
            title: sessionInfo(root, workspaceId, sessionId, sessionPlanFor(workspaceId, root)).title,
            model: alive.sessionModel,
            modelError: alive.modelError,
            contextWindow: alive.sessionWindow ?? alive.contextWindow,
            events: afterSeq != null ? known.filter((e) => e.seq > afterSeq) : known,
            recovery: null,
            // 批 B（S-03）：活句柄 = 运行时快照随打开返回（在途授权/提问卡、活动回合、引导队列——
            // 刷新/切会话再回来不丢作答入口；同步取在返回点，无 await 间隙）
            runtime: alive.runtimeState(++runtimeRev),
            ...reasoningLimitsOfHandle(alive),
            policy: alive.policy, // 0.36.1（清单 C14②）：界面策略以宿主实际执行值为准
          } satisfies SessionOpenResult
        }
        // 0.32.0 翻案⑧：子链实时视图——子代理仍在运行时子链句柄不在 handles 表；若走下方「打开即恢复」，
        // 会把在途子链回合当中断回合补记 turnEnd=interrupted 并重启（实测：实时视图一打开就把子代理打断）。
        // 先在同工作区存活父句柄的子代理管理器里找活子链：有则直接回放链上已知事件（不建新句柄、不触发恢复）。
        for (const h of handles.values()) {
          if (h.workspaceId !== workspaceId || h.sessionId === sessionId) continue
          const childEvents = h.liveChildEvents(sessionId)
          if (childEvents) {
            const known = [...childEvents]
            return {
              sessionId,
              workspaceId,
              exists: true,
              eventCount: known.length,
              headSeq: headSeqOf(known),
              title: '子 Agent · 子链',
              model: null,
              modelError: null,
              contextWindow: null,
              events: afterSeq != null ? known.filter((e) => e.seq > afterSeq) : known,
              recovery: null,
            } satisfies SessionOpenResult
          }
        }
        // T-22（D-S6-7）打开即恢复：链完整且未删除 → open 即建可续写句柄——恢复补记
        //（recoverInterrupted + pendingSteerTurns 扫描）先于回放返回，首屏即补记后状态；
        // 恢复动作落 session/recover 叙事 + recovery 报告随返回（禁静默补记）。
        // 只读回放保留面：断链（VD3 断链查看需求）/ 已删除（索引面权威）/ 文件缺失。
        assertSafeId('会话', sessionId)
        const idx = readSessionIndex(root)
        const plan = sessionPlanFor(workspaceId, root)
        const file = plan.fileFor(sessionId)
        const deleted = idx.sessions[sessionId]?.deleted === true
        const fileExists = existsSync(file)
        let loaded: ReturnType<typeof loadSessionLog> | null = null
        if (fileExists && !deleted) {
          const l = loadSessionLog(file)
          if (l.brokenAt === null) loaded = l
          else console.error(`[host] session:open 断链（brokenAt seq=${l.brokenAt}）——保持只读回放`)
        }
        if (loaded) {
          // 2026-12-21 会话命名：句柄标题取有效标题单点（自动标题 / 默认名 / 旧占位自愈——不再字面「未命名会话」）
          const handle = await buildResumedHandle(workspaceId, sessionId, sessionInfo(root, workspaceId, sessionId, plan, idx).title)
          // 1.27.4/0.23.0（S-10）：pendingSteers 更名 pendingAfterRecovery（恢复后仍排队——不自动重跑）
          const pendingAfterRecovery = pendingSteerTurns(handle.log).length
          const rec = handle.recoveryReport
          // T-K2-4：父 open 恢复 = 父链补记（既有路径）+ 子链按载荷枚举逐一 recover（K1 POC 转正式）；
          // 断链子链只读跳过（broken 计数明示），不影响父链恢复
          // v0.20 批三：子链恢复按父冻结目录（子链落父旁约定——不随全局改道漂移）
          const childRec = recoverChildSessions(plan.dirFor(sessionId), sessionId)
          if (rec || childRec.recovered > 0 || childRec.broken > 0) {
            handle.appendNarrative('session/recover', {
              interruptedTurns: rec?.turnsClosed ?? 0,
              syntheticToolResults: rec?.pairedCalls ?? 0,
              pendingAfterRecovery,
              ...(rec?.notExecutedTurns?.length ? { notExecutedTurns: rec.notExecutedTurns.length } : {}),
              ...(childRec.recovered > 0 || childRec.broken > 0 ? { childSessions: { recovered: childRec.recovered, broken: childRec.broken } } : {}),
            })
          }
          const known = [...handle.knownEvents()]
          return {
            sessionId,
            workspaceId,
            exists: true,
            eventCount: known.length,
            headSeq: headSeqOf(known),
            title: handle.title,
            model: handle.sessionModel,
            modelError: handle.modelError,
            contextWindow: handle.sessionWindow ?? handle.contextWindow,
            events: afterSeq != null ? known.filter((e) => e.seq > afterSeq) : known,
            recovery: {
              interruptedTurns: rec?.turnsClosed ?? 0,
              syntheticToolResults: rec?.pairedCalls ?? 0,
              pendingAfterRecovery,
              ...(rec?.notExecutedTurns?.length ? { notExecutedTurns: rec.notExecutedTurns } : {}),
              ...(childRec.recovered > 0 || childRec.broken > 0 ? { childSessions: { recovered: childRec.recovered, broken: childRec.broken } } : {}),
            },
            // 批 B（S-03/S-04）：打开即恢复的句柄同样带快照——新进程内零等待卡、空闲（或 faulted）；
            // 未执行引导在 queue 逐条可见（恢复不自动重跑——与 recovery.pendingAfterRecovery 同源）
            runtime: handle.runtimeState(++runtimeRev),
            ...reasoningLimitsOfHandle(handle),
            policy: handle.policy, // 0.36.1（清单 C14②）：新句柄按安全中心默认值重建——链上旧 session/policy 不代表当前执行策略
          } satisfies SessionOpenResult
        }
        // 只读回放（D-S2-6 保留面）：文件必须存在，无句柄无追加。
        // C8：model/set 扫描恒走全量（元数据派生正确性优先）；events 载荷按 afterSeq 过滤（重放路径为罕见面）
        const events = parseSessionEvents(sessionId, sessionPlanFor(workspaceId, root))
        let model: string | null = null
        let sessionWindow: number | null = null
        for (const e of events) {
          if (e.kind === 'system' && (e.payload as Record<string, unknown> | null)?.['type'] === 'model/set') {
            const m = (e.payload as Record<string, unknown>)['model']
            if (typeof m === 'string') model = m
            const cw = (e.payload as Record<string, unknown>)['contextWindow']
            if (typeof cw === 'number') sessionWindow = cw
          }
        }
        return {
          sessionId,
          workspaceId,
          exists: true,
          eventCount: events.length,
          headSeq: headSeqOf(events),
          // 2026-12-21 会话命名：只读回放同样走有效标题单点（自动标题 / 默认名）
          title: sessionInfo(root, workspaceId, sessionId, plan, idx).title,
          model,
          events: afterSeq != null ? events.filter((e) => e.seq > afterSeq) : events,
          recovery: null,
        } satisfies SessionOpenResult
      }
      case IpcChannel.TurnSend: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        const text = requireString(p.text, 'text')
        // 1.27.4/0.23.0（S-10）：retryOf = 重发为新回合（宿主校验来源回合在链且为 interrupted 态）
        const retryOf = p.retryOf as { turnId?: unknown; seq?: unknown } | undefined
        if (retryOf !== undefined && (typeof retryOf !== 'object' || retryOf === null || typeof retryOf.turnId !== 'string' || typeof retryOf.seq !== 'number')) {
          throw new Error('CAR-E-DESKTOP: retryOf 非法（须为 { turnId: string; seq: number }——重发锚点）')
        }
        let handle = handles.get(key(workspaceId, sessionId))
        if (!handle) {
          // 跨运行续写兜底（T-22 起 session:open 已即建句柄——本分支覆盖未打开直发形态）：
          // 已删除 fail-visible（索引面权威）；验链/重建走公共路径（与 open 同构，禁漂移）。
          assertSafeId('会话', sessionId)
          const root = registry.pathOf(workspaceId)
          const idx = readSessionIndex(root)
          if (idx.sessions[sessionId]?.deleted) {
            throw new Error(`CAR-E-DESKTOP: 会话已删除（${sessionId}）——拒绝续写`)
          }
          // 2026-12-21 会话命名：句柄标题取有效标题单点（与 open / 列表同源）
          handle = await buildResumedHandle(workspaceId, sessionId, sessionInfo(root, workspaceId, sessionId, sessionPlanFor(workspaceId, root), idx).title)
        }
        // 批 C（S-06）：回包自带权威快照（普通回合 = beginActiveTurn 之后；引导 = 入队之后）——
        // 渲染层忙态 / 队列的唯一写权是运行时快照，回包与推送不保序故两路同走新者胜
        // LX-4：进入句柄 sync 装配（prepareTurn → repoWikiBackflow / loadWikiPage）前预热页级新鲜度快照。
        // 仅当状态头（回流）或知识工具（knowledge_read 读页头）至少一项开启时 await——两关全关零 await，
        // 保持 turn:send 空闲路径的同步前缀（回合收口与快速连发的入队顺序不被微任务延迟翻转——ZS-1d 实测踩坑）。
        const rwSet = repoWikiSettingsStoreOf(workspaceId).get()
        if (rwSet.backflowEnabled || rwSet.knowledgeToolEnabled) await primeWikiStale(workspaceId)
        const sent = handle.sendTurn(text, {
          memoryInject: p.memoryInject === true,
          ...(retryOf !== undefined ? { retryOf: retryOf as { turnId: string; seq: number } } : {}),
          // 0.24.0（ZS-1）：「入队并继续」——队列暂停态下发送时解除暂停并按落链序续跑（缺省 = 保持暂停）
          resumeQueue: p.resumeQueue === true,
        })
        // DL-1 登记入口：开关开启（缺省关）= 每次提交为本 Run 显式登记一条桌面通知交付；关 = 无登记零漂移
        if (deliverySettings.get().desktopNotify) {
          delivery.register({ surfaceId: DESKTOP_NOTIFY_SURFACE, chatKey: sessionId, sessionId, workspaceId, runId: sent.turnId })
        }
        return { ...sent, runtime: runtimeSnapshotOf(handle) }
      }
      case IpcChannel.TurnAbort: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        // 0.23.0（S-01/#3）：期望回合锚定（expectedTurnId 给出且与当前活动回合不符 → 不误停新回合）
        const settled = handle.abortTurn(typeof p.expectedTurnId === 'string' && p.expectedTurnId ? p.expectedTurnId : undefined)
        return { ok: true, settled }
      }
      // 0.24.0（ZS-1 / ZS-2）：队列继续 / 排队消息撤回——校验与语义单点在句柄（撤回写入点在内核）
      case IpcChannel.TurnResume: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        return { ok: true, ...handle.resumeQueue() }
      }
      case IpcChannel.TurnRetract: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const turnId = requireString(p.turnId, 'turnId')
        // reason 可选（≤500 字符 trim——审计面附注；非串 / 空串 = 不带）
        const rawReason = typeof p.reason === 'string' ? p.reason.trim().slice(0, 500) : ''
        const seq = handle.retractQueuedTurn(turnId, rawReason || undefined).seq
        // DL-4：/stop（输入已撤回、从未执行）→ 该 Run 的交付条目失效，不再补发
        delivery.expireWhere((e) => e.runId === turnId, '/stop：输入已撤回（从未执行）')
        return { ok: true, retracted: true, seq }
      }
      case IpcChannel.AuthzRespond: {
        const requestId = requireString(p.requestId, 'requestId')
        const decision = requireString(p.decision, 'decision')
        if (decision !== 'once' && decision !== 'session' && decision !== 'deny') {
          throw new Error(`CAR-E-DESKTOP: 非法授权决策（${decision}）——仅 once/session/deny`)
        }
        // 0.12.0（D-V12-3）：附注随决策（≤500 字符 trim——空串/非串 = 不带；内核 1.25.1 落链）
        const rawNote = typeof p.note === 'string' ? p.note.trim().slice(0, 500) : ''
        // 0.23.0（S-02）：settle 单出口 + 迟到响应 fail-safe——已终结（超时/取消/已答）=
        // alreadySettled，不再触发 grant 副作用（waiter 已从注册表原子移除）；全新 id 维持
        // fail-visible（卡片来自 pending 推送，正常流不会盲投）
        if (!settleAuthzWaiter(requestId, { response: decision as AuthzDecisionInput, ...(rawNote ? { note: rawNote } : {}) })) {
          if (!settledAuthz.has(requestId)) throw new Error(`CAR-E-DESKTOP: 授权请求不存在或已决（${requestId}）`)
          return { outcome: 'alreadySettled' }
        }
        return { outcome: decision }
      }
      // v0.20.0 提问窗口作答（ask_user——waiter 在 handle 上：abort/close 收口语义本地化）
      case IpcChannel.QuestionRespond: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const requestId = requireString(p.requestId, 'requestId')
        if (!Array.isArray(p.answers)) throw new Error('CAR-E-DESKTOP: 提问作答缺少 answers（数组——与 questions 按序对齐）')
        handle.respondQuestion(requestId, p.answers as QuestionAnswerInput[])
        return { ok: true as const }
      }
      case IpcChannel.SessionUsage: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        const alive = handles.get(key(workspaceId, sessionId))
        const usage: SessionUsageResult = alive
          ? alive.usage()
          : usageOver(parseSessionEvents(sessionId, sessionPlanFor(workspaceId, registry.pathOf(workspaceId))))
        return usage
      }
      case IpcChannel.SessionRename: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        const title = requireString(p.title, 'title')
        const root = registry.pathOf(workspaceId)
        const alive = handles.get(key(workspaceId, sessionId))
        if (alive) {
          alive.title = title
          alive.appendNarrative('session/rename', { title }) // 链上留痕（resumable）；索引面为权威
        }
        const idx = readSessionIndex(root)
        idx.sessions[sessionId] = { ...idx.sessions[sessionId], title }
        writeSessionIndex(root, idx)
        return sessionInfo(root, workspaceId, sessionId, sessionPlanFor(workspaceId, root))
      }
      case IpcChannel.SessionFork: {
        // Z-1（0.13.0 / D-Z13-1~4）：会话内分叉——内核 forkInSession（断链/越界 fail-visible）
        // → 子链 JSONL 落盘（SessionFileStore 同形态单文件，桌面不另设事实源）→ 索引谱系登记
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        const handle = requireAliveHandle(workspaceId, sessionId)
        const upToSeq = typeof p.upToSeq === 'number' && Number.isInteger(p.upToSeq) ? p.upToSeq : handle.log.events.length
        const root = registry.pathOf(workspaceId)
        const childId = 'S-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex')
        const fork = forkInSession(handle.log, childId, { upToSeq })
        // v0.20 批三：fork 子链 = 新会话 → 落 primary（冻结原地语义：新建会话走改道后主档）
        const forkPlan = sessionPlanFor(workspaceId, root)
        mkdirSync(forkPlan.primary, { recursive: true })
        writeFileSync(join(forkPlan.primary, childId + '.jsonl'), fork.log.exportJSONL(), 'utf8')
        const idx = readSessionIndex(root)
        // 2026-12-21 会话命名：父标题取**有效标题**（索引标题 ?? 自动标题 ?? 默认名）——旧版直接读索引
        // 兜底 `?? '未命名会话'`，把占位符持久化进子链索引（'未命名会话 ⎇…' 且锁死自动标题）
        const parentTitle = sessionInfo(root, workspaceId, sessionId, forkPlan, idx).title
        idx.sessions[childId] = { title: parentTitle + ' ⎇', forkedFrom: sessionId }
        writeSessionIndex(root, idx)
        return { childSessionId: childId, migrated: fork.migrated }
      }
      case IpcChannel.SessionDelete: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        const root = registry.pathOf(workspaceId)
        const alive = handles.get(key(workspaceId, sessionId))
        if (alive) {
          if (alive.busy) throw new Error('CAR-E-DESKTOP: turn 进行中——先停止再删除会话')
          alive.appendNarrative('session/delete') // 链上留痕（resumable）
          cancelSessionAuthz(sessionId)
          alive.close()
          handles.delete(key(workspaceId, sessionId))
        }
        // DL-4：会话解绑 = 该会话的交付条目失效；VB：会话级显式契约随会话清除
        delivery.expireWhere((e) => e.sessionId === sessionId, '会话已删除')
        acceptanceSpecs.set(sessionId, null)
        // 索引面标 deleted（列表过滤）；JSONL 文件保留不销毁（审计红线：日志不可变）
        // T-K2-4：删除级联——子链留痕保留（文件不动）+ 索引随父标记 deleted（Q-K2-3 子链计入配额同面）
        const idx = readSessionIndex(root)
        idx.sessions[sessionId] = { ...idx.sessions[sessionId], deleted: true }
        // v0.20 批三：级联按父冻结目录（子链落父旁——删除级联标记与恢复同口径）
        for (const cid of childSessionIds(sessionPlanFor(workspaceId, root).dirFor(sessionId), sessionId)) {
          idx.sessions[cid] = { ...idx.sessions[cid], deleted: true, deletedWithParent: sessionId }
        }
        writeSessionIndex(root, idx)
        return { ok: true }
      }
      case IpcChannel.SessionSetMeta: {
        // 0.29.0 批 D（ZS-13）：置顶 / 归档 = 索引面端侧元数据（不落链——不是会话事实）；运行中禁归档
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        assertSafeId('会话', sessionId)
        const patch = (p.patch ?? {}) as Record<string, unknown>
        const root = registry.pathOf(workspaceId)
        const idx = readSessionIndex(root)
        const next: SessionIndexEntry = { ...idx.sessions[sessionId] }
        if (patch['pinned'] !== undefined) {
          if (typeof patch['pinned'] !== 'boolean') throw new Error('CAR-E-DESKTOP: session:set-meta pinned 须为 boolean')
          next.pinned = patch['pinned']
        }
        if (patch['archived'] !== undefined) {
          if (typeof patch['archived'] !== 'boolean') throw new Error('CAR-E-DESKTOP: session:set-meta archived 须为 boolean')
          if (patch['archived']) {
            const alive = handles.get(key(workspaceId, sessionId))
            if (alive?.busy) throw new Error('CAR-E-DESKTOP: turn 进行中——先停止再归档会话')
          }
          next.archived = patch['archived']
        }
        idx.sessions[sessionId] = next
        writeSessionIndex(root, idx)
        return sessionInfo(root, workspaceId, sessionId, sessionPlanFor(workspaceId, root), idx)
      }
      case IpcChannel.SessionRestore: {
        // 0.29.0 批 D（ZS-13）：撤销删除——翻回 deleted 标志（自身 + 级联子链），链完整则重建可续写句柄
        // 并落 session/restore 叙事（可审计「删了又恢复」）；断链 = 只读回放口径，索引照常翻回、叙事不伪造
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        assertSafeId('会话', sessionId)
        const root = registry.pathOf(workspaceId)
        const idx = readSessionIndex(root)
        if (idx.sessions[sessionId]?.deleted !== true) throw new Error('CAR-E-DESKTOP: 会话未处于删除态——无可撤销')
        const restored: string[] = [sessionId]
        const self = { ...idx.sessions[sessionId]!, deleted: false }
        delete self.deletedWithParent
        idx.sessions[sessionId] = self
        for (const cid of Object.keys(idx.sessions)) {
          const e = idx.sessions[cid]!
          if (cid !== sessionId && e.deleted === true && e.deletedWithParent === sessionId) {
            const child = { ...e, deleted: false }
            delete child.deletedWithParent
            idx.sessions[cid] = child
            restored.push(cid)
          }
        }
        writeSessionIndex(root, idx)
        const restorePlan = sessionPlanFor(workspaceId, root)
        const file = restorePlan.fileFor(sessionId)
        if (existsSync(file) && loadSessionLog(file).brokenAt === null) {
          // 2026-12-21 会话命名：恢复句柄标题同走有效标题单点（与列表 / open 同源）
          const handle = await buildResumedHandle(workspaceId, sessionId, sessionInfo(root, workspaceId, sessionId, restorePlan, idx).title)
          handle.appendNarrative('session/restore', restored.length > 1 ? { cascaded: restored.length - 1 } : undefined)
        }
        return { ok: true, restored } satisfies SessionRestoreResult
      }
      case IpcChannel.SessionSetModel: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const model = requireString(p.model, 'model')
        const cw = typeof p.contextWindow === 'number' && p.contextWindow > 0 ? p.contextWindow : null
        const re = typeof p.reasoningEffort === 'string' && ['off', 'low', 'medium', 'high'].includes(p.reasoningEffort)
          ? (p.reasoningEffort as 'off' | 'low' | 'medium' | 'high')
          : null
        // 思考档位护栏（2026-12-20）：显式 llm.maxTokens 不大于该档预算 → 落链前拒绝（内核护栏同判——
        // 此前 = 选档成功落链、回合内每请求 CAR-E-LLM-REASONING 必败）
        if (re) {
          const check = checkReasoningLevel(handle.reasoningSource ?? {}, re)
          if (!check.ok) throw new Error(`CAR-E-DESKTOP: ${check.reason}`)
        }
        handle.sessionModel = model
        handle.sessionWindow = cw
        if (re) handle.sessionReasoning = re
        // D-S2-3：既有 system kind + payload.type（payload 加法：窗口声明/思考档随 model/set 落链），EventKind 冻结面不新增
        handle.appendNarrative('model/set', {
          model,
          ...(cw ? { contextWindow: cw } : {}),
          ...(re ? { reasoning: re } : {}),
        })
        return { ok: true, model }
      }
      // —— S5（D-S5-2）：立即压缩（内核 applyCompaction——append-only compact 事件） ——
      case IpcChannel.SessionCompact: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        return handle.compactNow()
      }
      // —— S6：白盒记忆面（K-MEM-1 消费面；写操作落链承载 = 活跃会话 log——D-46 ②/D-S6-1） ——
      case IpcChannel.MemoryList:
        return getMemoryStore(registry.pathOf(requireString(p.workspaceId, 'workspaceId'))).list()
      case IpcChannel.MemoryWrite: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const text = requireString(p.text, 'text')
        const id = typeof p.id === 'string' && p.id.length ? p.id : undefined
        const tags = Array.isArray(p.tags) ? (p.tags as string[]) : undefined
        // 0.12.0（D-V12-8）：type/description/keywords 编辑面（type 走内核 MEMORY_TYPES 校验 fail-visible）
        const memType = typeof p.type === 'string' && p.type.length ? (p.type as never) : undefined
        const description = typeof p.description === 'string' && p.description.length ? p.description : undefined
        const keywords = Array.isArray(p.keywords) ? (p.keywords as string[]) : undefined
        return getMemoryStore(handle.workspaceRoot).write(handle.log, {
          ...(id ? { id } : {}),
          text,
          ...(tags ? { tags } : {}),
          ...(memType ? { type: memType } : {}),
          ...(description ? { description } : {}),
          ...(keywords ? { keywords } : {}),
          sourceSession: handle.sessionId,
        })
      }
      case IpcChannel.MemoryEdit: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        // 0.12.0（D-V12-8）：meta 三键语义（undefined=不变/null·''·[]=清空——内核 edit meta 同构）
        const m = (p.meta ?? {}) as { type?: string | null; description?: string; keywords?: string[] }
        const meta = {
          ...(m.type !== undefined ? { type: (m.type === null ? null : String(m.type)) as never } : {}),
          ...(m.description !== undefined ? { description: String(m.description) } : {}),
          ...(m.keywords !== undefined ? { keywords: Array.isArray(m.keywords) ? m.keywords.map(String) : [] } : {}),
        }
        return getMemoryStore(handle.workspaceRoot).edit(handle.log, requireString(p.id, 'id'), requireString(p.text, 'text'), Array.isArray(p.tags) ? (p.tags as string[]) : undefined, Object.keys(meta).length ? meta : undefined)
      }
      case IpcChannel.MemoryRemove: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        getMemoryStore(handle.workspaceRoot).remove(handle.log, requireString(p.id, 'id'))
        return { ok: true }
      }
      case IpcChannel.MemoryRollback: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        return getMemoryStore(handle.workspaceRoot).rollback(handle.log, requireString(p.id, 'id'))
      }
      // ── T-ME：记忆进化（手动 + auto；LLM 直调核——批准落盘走内核 MemoryStore） ──
      case IpcChannel.MemoryEvolve:
        return memoryEvolve(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          p['auto'] === true,
        )
      case IpcChannel.MemoryEvolveDecide:
        return memoryEvolveDecide(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.runId, 'runId'),
          requireString(p.cid, 'cid'),
          p['approve'] === true,
          typeof p['feedback'] === 'string' ? p['feedback'] : undefined,
        )
      case IpcChannel.MemoryEvolveMode: {
        // 端侧偏好同步（localStorage 权威；workspace 级内存态，不落链）
        const wid = requireString(p.workspaceId, 'workspaceId')
        evolveModes.set(wid, p['mode'] === 'auto' ? 'auto' : 'manual')
        return { ok: true, mode: evolveModes.get(wid) }
      }
      // ── T-MP：个性化设置面（端侧偏好——不落链；应用于新会话快照） ──
      case IpcChannel.PersonalizationGet:
        return personalizationStore.get()
      case IpcChannel.PersonalizationSet:
        return personalizationStore.set(p)
      // ── WB-2：用户级画像面（端侧偏好——不落链；应用于新会话快照） ──
      case IpcChannel.UserProfileGet:
        return userProfileStore.get()
      case IpcChannel.UserProfileSet:
        return userProfileStore.set(p)
      // —— C7（AD-2）：后台完成接回设置（自动唤醒缺省关 deny-by-default——Q-AD3 用户批） ——
      case IpcChannel.BashWakeupGet:
        return bashWakeupStore.get()
      case IpcChannel.BashWakeupSet:
        return bashWakeupStore.set({ autoWakeup: p['autoWakeup'] === true })
      // ── T-RW：RepoWiki（生成 = fire-and-forget 编排——dispatch 20s 超时面禁同步等待） ──
      case IpcChannel.RepoWikiGet:
        return repoWikiGet(requireString(p.workspaceId, 'workspaceId'))
      case IpcChannel.RepoWikiGenerate:
        return repoWikiGenerate(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
        )
      case IpcChannel.RepoWikiStop:
        return repoWikiStop(requireString(p.workspaceId, 'workspaceId'))
      // ── C2（RW-4）：导出（dir 由 main 侧对话框注入——渲染层载荷不含 dir，见 ipc-contract 注记） ──
      case IpcChannel.RepoWikiExport:
        return repoWikiExport(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.dir, 'dir'),
        )
      // ── LX-3（随批 A）：页版本历史 / 修订正文 / 回滚（落链承载 = 活跃会话——版本记录只在当前会话链） ──
      case IpcChannel.RepoWikiHistory:
        return repoWikiHistory(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.pageId, 'pageId'),
        )
      case IpcChannel.RepoWikiRevision:
        return repoWikiRevision(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.pageId, 'pageId'),
          p.seq,
        )
      case IpcChannel.RepoWikiRollback:
        return repoWikiRollback(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.pageId, 'pageId'),
          p.fromSeq,
        )
      // ── LX-4（随批 B）：人工回源核验（TOCTOU 对拍 sha → 链上 repo-wiki/verify 对象叙事 + manifest 页级 verified） ──
      case IpcChannel.RepoWikiVerify:
        return repoWikiVerify(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.pageId, 'pageId'),
          requireString(p.pageSha256, 'pageSha256'),
        )
      // ── T-24（D2-S1 / PRD §2）：能力库条目面（CRUD 落链承载 = 活跃会话——memory CRUD 同款链同源） ──
      // FR-1（2027-01-02，清单 H20 = A）：链即版本库兑现——变更叙事携带全文快照（write.after / edit.before+after /
      // delete.before），capability:rollback = 撤销当前会话链上最近一次变更（LX-3 同判据：盘面须等于链上 after）；
      // 对象 payload 不进模型投影，注入文本逐字节不变。判定纯函数 capabilityHistory.ts。
      case IpcChannel.CapabilityList:
        return listCapabilities(registry.pathOf(requireString(p.workspaceId, 'workspaceId')))
      case IpcChannel.CapabilityWrite: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const entry = writeCapability(handle.workspaceRoot, p['entry'])
        handle.appendNarrative('capability/write', { id: entry.id, kind: entry.kind, name: entry.name, after: entry })
        return entry satisfies CapabilityEntry
      }
      case IpcChannel.CapabilityEdit: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const id = requireString(p.id, 'id')
        const before = loadCapability(handle.workspaceRoot, id) // FR-1：变更前快照（损坏条目 = null → 该次编辑不可回滚）
        const entry = editCapability(handle.workspaceRoot, id, p['patch'])
        handle.appendNarrative('capability/edit', { id, name: entry.name, status: entry.status, before, after: entry })
        return entry satisfies CapabilityEntry
      }
      case IpcChannel.CapabilityDelete: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const id = requireString(p.id, 'id')
        const before = loadCapability(handle.workspaceRoot, id) // FR-1：被删条目全文（同 memory/delete 携带被删正文先例）
        deleteCapability(handle.workspaceRoot, id)
        handle.appendNarrative('capability/delete', { id, before })
        return { ok: true }
      }
      case IpcChannel.CapabilityRollback: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const id = requireString(p.id, 'id')
        const disk = loadCapability(handle.workspaceRoot, id)
        const plan = planCapabilityRollback(handle.log.events as unknown as readonly SessionEventDTO[], id, disk, typeof p['toSeq'] === 'number' ? { toSeq: p['toSeq'] as number } : {})
        if (!plan.ok) throw new Error(`CAR-E-DESKTOP: capability:rollback——${plan.error}`)
        // LX-3 同序：先上链留底（补偿叙事）→ 再落盘；链写失败即中止，盘面不动。after = null = 回退到删除态
        handle.appendNarrative(CAPABILITY_ROLLBACK_TYPE, { id, op: 'rollback', fromSeq: plan.fromSeq, before: plan.before, after: plan.after })
        if (plan.after) {
          const restored = restoreCapability(handle.workspaceRoot, plan.after)
          return { id, fromSeq: plan.fromSeq, entry: restored } satisfies CapabilityRollbackResultDTO
        }
        deleteCapability(handle.workspaceRoot, id)
        return { id, fromSeq: plan.fromSeq, entry: null } satisfies CapabilityRollbackResultDTO
      }
      // FR-1b（2027-01-02 用户令「FR-1 渲染层回滚按钮」）：版本读模型——只读，零写盘零落链零模型调用。
      // 含已删除条目（capability:list 读盘面看不到它们）→ 渲染层 undelete 入口的数据源；
      // canRollback / blockedReason 与 capability:rollback 同源（planCapabilityRollback 单一事实源）。
      case IpcChannel.CapabilityHistory: {
        const wid = requireString(p.workspaceId, 'workspaceId')
        const chain = chainEventsOf(wid, requireString(p.sessionId, 'sessionId'))
        const root = registry.pathOf(wid)
        return {
          writable: chain.writable,
          entries: capabilityHistoryOf(chain.events, (id) => loadCapability(root, id)),
        } satisfies CapabilityHistoryDTO
      }
      case IpcChannel.CapabilityRefAdd: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        handle.capabilityRefAdd(requireString(p.refId, 'refId'))
        return { ok: true }
      }
      case IpcChannel.CapabilityRefRemove: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        handle.capabilityRefRemove(requireString(p.refId, 'refId'))
        return { ok: true }
      }
      // ── RW-2（v0.19 C1）：RepoWiki 知识回流开关 + @页面引用 ——
      case IpcChannel.RepoWikiSettingsGet: {
        const wid = requireString(p.workspaceId, 'workspaceId')
        return { workspaceId: wid, ...repoWikiSettingsStoreOf(wid).get() }
      }
      case IpcChannel.RepoWikiSettingsSet: {
        const wid = requireString(p.workspaceId, 'workspaceId')
        // LX-5：部分更新——仅显式 boolean 键进 patch（未传键保留 current，禁把未传键写成 false）；两键皆非 boolean = 校验错
        const patch: { backflowEnabled?: boolean; knowledgeToolEnabled?: boolean } = {}
        if (typeof p['backflowEnabled'] === 'boolean') patch.backflowEnabled = p['backflowEnabled']
        if (typeof p['knowledgeToolEnabled'] === 'boolean') patch.knowledgeToolEnabled = p['knowledgeToolEnabled']
        if (patch.backflowEnabled === undefined && patch.knowledgeToolEnabled === undefined) {
          throw new Error('CAR-E-DESKTOP: repoWikiSettings:set 缺少可更新开关（backflowEnabled / knowledgeToolEnabled 须为 boolean）')
        }
        const next = repoWikiSettingsStoreOf(wid).set(patch)
        // LX-5：知识工具开关即时生效——同工作区全部存活句柄同步工具面（开 = 挂 knowledge_read；关 = 摘除）
        for (const h of handles.values()) {
          if (h.workspaceId === wid) attachKnowledgeToolFor(wid, h)
        }
        return { workspaceId: wid, ...next }
      }
      case IpcChannel.WikiPageRefAdd: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        // LX-4：add 落链前预热快照（随后的 add 校验 / 下一 turn 引用注入带状态头）
        await primeWikiStale(handle.workspaceId)
        handle.wikiPageRefAdd(requireString(p.pageId, 'pageId'))
        return { ok: true }
      }
      case IpcChannel.WikiPageRefRemove: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        handle.wikiPageRefRemove(requireString(p.pageId, 'pageId'))
        return { ok: true }
      }
      // ── SKILL.md 导入互认（pick = main 侧 dialog 误入守卫；import = 逐文件解析→写盘→叙事） ──
      case IpcChannel.CapabilityImportPick:
        throw new Error('CAR-E-DESKTOP: capability:import-pick 由 main 侧处理（契约通道误入宿主 dispatch）')
      case IpcChannel.CapabilityImport: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        if (!Array.isArray(p.paths) || p.paths.length === 0) {
          throw new Error('CAR-E-DESKTOP: capability:import 缺少 paths（string[]）')
        }
        if (p.paths.length > 50) throw new Error(`CAR-E-DESKTOP: 单次导入上限 50 个文件（当前 ${p.paths.length}）`)
        const results = p.paths.map((raw: unknown): { file: string; ok: boolean; id?: string; name?: string; chars?: number; error?: string } => {
          const file = String(raw)
          try {
            // M-8：宿主纵深门（.md 白名单 + 大小上限 + deny 规则复校——来源信任由 main 侧交接令牌承载）
            const gate = capabilityImportGate(fileSecurity, handle.workspaceRoot, file)
            if (gate) return { file, ok: false, error: gate.error }
            const content = readFileSync(file, 'utf8')
            const cand = skillMdToCapability(content, file.split(/[\\/]/).pop() ?? file)
            if (!cand.ok) return { file, ok: false, error: cand.error }
            // 冲突消解：id 已存在 → -2/-3 后缀（导入不覆盖既有条目——可预测且结果行可见）
            let id = cand.id
            for (let n = 2; loadCapability(handle.workspaceRoot, id) !== null; n++) id = `${cand.id}-${n}`
            const entry = writeCapability(handle.workspaceRoot, { ...cand, id })
            handle.appendNarrative('capability/write', { id: entry.id, kind: entry.kind, name: entry.name, imported: true, source: file, after: entry })
            return { file, ok: true, id: entry.id, name: entry.name, chars: entry.spec.length }
          } catch (err) {
            return { file, ok: false, error: err instanceof Error ? err.message : String(err) }
          }
        })
        return { results }
      }
      // ── C4 导入向导预览（先收集后计划）：只读解析 + id 冲突预测——零写盘零落链（执行走 CapabilityImport；
      //    预览与执行间文件可变 = 以执行时实际消解为准，预览行 conflict 仅作计划呈现） ──
      case IpcChannel.CapabilityImportPreview: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        if (!Array.isArray(p.paths) || p.paths.length === 0) {
          throw new Error('CAR-E-DESKTOP: capability:import-preview 缺少 paths（string[]）')
        }
        if (p.paths.length > 50) throw new Error(`CAR-E-DESKTOP: 单次导入上限 50 个文件（当前 ${p.paths.length}）`)
        const results = p.paths.map((raw: unknown): { file: string; ok: boolean; id?: string; name?: string; chars?: number; predictedId?: string; conflict?: boolean; error?: string } => {
          const file = String(raw)
          try {
            // M-8：与 import 同门（preview 是存在性/大小 oracle——同口径收紧防探测面）
            const gate = capabilityImportGate(fileSecurity, handle.workspaceRoot, file)
            if (gate) return { file, ok: false, error: gate.error }
            const content = readFileSync(file, 'utf8')
            const cand = skillMdToCapability(content, file.split(/[\\/]/).pop() ?? file)
            if (!cand.ok) return { file, ok: false, error: cand.error }
            const conflict = loadCapability(handle.workspaceRoot, cand.id) !== null
            let predictedId = cand.id
            if (conflict) {
              for (let n = 2; loadCapability(handle.workspaceRoot, predictedId) !== null; n++) predictedId = `${cand.id}-${n}`
            }
            return { file, ok: true, id: cand.id, name: cand.name, chars: cand.spec.length, predictedId, conflict }
          } catch (err) {
            return { file, ok: false, error: err instanceof Error ? err.message : String(err) }
          }
        })
        return { results }
      }
      // ── T-25（D2-S2 / PRD §4）：附件面（file/attach 恒落链；选择器属 main 侧能力） ──
      case IpcChannel.AttachmentPick:
        throw new Error('CAR-E-DESKTOP: attachment:pick 由 main 侧处理（契约通道误入宿主 dispatch）')
      case IpcChannel.AttachmentAdd: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        if (!Array.isArray(p.paths) || p.paths.length === 0) {
          throw new Error('CAR-E-DESKTOP: attachment:add 缺少 paths（string[]）')
        }
        return handle.attachmentAdd(p.paths as string[])
      }
      case IpcChannel.AttachmentRemove: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        handle.attachmentRemove(requireString(p.path, 'path'))
        return { ok: true }
      }
      // ── T-FV：文件查看器（file:shell-open 属 main 侧 shell 能力，不入宿主） ──
      case IpcChannel.FilePreview:
        return filePreview(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.path, 'path'),
        )
      case IpcChannel.FileOpen:
        return fileOpenLog(
          requireString(p.workspaceId, 'workspaceId'),
          requireString(p.sessionId, 'sessionId'),
          requireString(p.path, 'path'),
          p.how === 'browser' ? 'browser' : 'system',
        )
      case IpcChannel.FileShellOpen:
        throw new Error('CAR-E-DESKTOP: file:shell-open 由 main 侧处理（契约通道误入宿主 dispatch）')
      // ── 0.30.0 批 E（ZS-16）：文件变更审查（diff 读取 / 安全还原） ──
      case IpcChannel.FileDiff: {
        const seq = p.seq
        if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) throw new Error('CAR-E-DESKTOP: file:diff seq 须为非负整数')
        return fileDiff(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'), seq)
      }
      case IpcChannel.FileRestore: {
        const seq = p.seq
        if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) throw new Error('CAR-E-DESKTOP: file:restore seq 须为非负整数')
        if (p.forced !== undefined && typeof p.forced !== 'boolean') throw new Error('CAR-E-DESKTOP: file:restore forced 须为 boolean')
        return fileRestore(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'), seq, p.forced)
      }
      // ── T-FV-2：任务控制面（subagent:kill / bash:output / bash:kill——宿主动作不过授权门，
      // turn:abort 同口径；落链在 manager 内部——subagent/kill、bash/start|exit|kill） ──
      case IpcChannel.SubagentKill: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        return handle.killSubagent(requireString(p.subagentId, 'subagentId'))
      }
      case IpcChannel.BashOutput: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        return handle.bashOutput(requireString(p.taskId, 'taskId'))
      }
      case IpcChannel.BashKill: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        return handle.bashKill(requireString(p.taskId, 'taskId'))
      }
      case IpcChannel.FileSecurityGet:
        return fileSecurityStore.get()
      case IpcChannel.FileSecuritySet:
        // 全量透传（v2 双轴：rules + networkRules；数组/对象两形态由 store 兼容）
        return fileSecurityStore.set(p)
      case IpcChannel.FileSecurityReset:
        return fileSecurityStore.reset()
      // —— WB-5（v0.19 C2）：命令安全规则面 ——
      case IpcChannel.CommandSecurityGet:
        return commandSecurityStore.get()
      case IpcChannel.CommandSecuritySet:
        // 全量透传（rules 数组/对象两形态由 store 兼容；校验 fail-visible）
        return commandSecurityStore.set(p)
      case IpcChannel.CommandSecurityReset:
        return commandSecurityStore.reset()
      // —— S3-S3：安全中心设置 + 会话策略 ——
      case IpcChannel.SecuritySettingsGet:
        return securitySettings.get()
      case IpcChannel.SecuritySettingsSet:
        return securitySettings.set(p['patch'])
      // —— CR-1：连续执行设置（校验 fail-visible；非法值不静默回缺省） ——
      case IpcChannel.ContinuationSettingsGet:
        return continuationStore.get()
      case IpcChannel.ContinuationSettingsSet: {
        const patch = (p['patch'] ?? {}) as Record<string, unknown>
        if (patch['mode'] !== undefined && patch['mode'] !== 'auto' && patch['mode'] !== 'off') {
          throw new Error(`CAR-E-DESKTOP: 非法连续执行模式（${String(patch['mode'])}）——仅 auto/off`)
        }
        // CR-3：收尾轮开关必须是布尔（字符串 "false" 落到 sanitize 会被当成非法回缺省 true——不 fail-open）
        if (patch['wrapup'] !== undefined && typeof patch['wrapup'] !== 'boolean') {
          throw new Error(`CAR-E-DESKTOP: 收尾轮开关必须是布尔（收到 ${typeof patch['wrapup']}）`)
        }
        // VB 批：验收子设置——enabled 须布尔；retriesMax / holdMaxMs 须正整数且不超硬顶（不 fail-open：字符串 "false" 不回缺省）
        const acc = (patch['acceptance'] ?? {}) as Record<string, unknown>
        if (acc['enabled'] !== undefined && typeof acc['enabled'] !== 'boolean') {
          throw new Error(`CAR-E-DESKTOP: 验收开关必须是布尔（收到 ${typeof acc['enabled']}）`)
        }
        for (const k of ['retriesMax', 'holdMaxMs']) {
          const v = acc[k]
          if (v !== undefined && !(typeof v === 'number' && Number.isInteger(v) && v > 0)) {
            throw new Error(`CAR-E-DESKTOP: 验收设置 ${k} 必须是正整数（收到 ${String(v)}）`)
          }
        }
        if (typeof acc['retriesMax'] === 'number' && acc['retriesMax'] > ACCEPTANCE_RETRIES_HARD_CAP) {
          throw new Error(`CAR-E-DESKTOP: 验收重试上限不得超过 ${ACCEPTANCE_RETRIES_HARD_CAP}（收到 ${String(acc['retriesMax'])}）`)
        }
        const budget = (patch['budget'] ?? {}) as Record<string, unknown>
        const nums: Record<string, unknown> = { ...budget, stallCheckpoints: patch['stallCheckpoints'], denyBudget: patch['denyBudget'], maxRetries: patch['maxRetries'] }
        for (const [k, v] of Object.entries(nums)) {
          if (v !== undefined && !(typeof v === 'number' && Number.isInteger(v) && v > 0)) {
            throw new Error(`CAR-E-DESKTOP: 连续执行设置 ${k} 必须是正整数（收到 ${String(v)}）`)
          }
        }
        return continuationStore.set(patch as Parameters<typeof continuationStore.set>[0])
      }
      // —— VB 批：会话级显式验收契约 + 人工三键 ——
      case IpcChannel.AcceptanceSpecGet:
        return { spec: acceptanceSpecs.get(requireString(p.sessionId, 'sessionId')) }
      case IpcChannel.AcceptanceSpecSet: {
        const sessionId = requireString(p.sessionId, 'sessionId')
        if (p.spec !== null && typeof p.spec !== 'string') throw new Error('CAR-E-DESKTOP: acceptance:spec-set 的 spec 须为字符串或 null')
        const spec = p.spec as string | null
        // 坏形态 fail-visible：不存一份无法验收的契约（受限 YAML 头解析同验收门）
        if (spec !== null && spec.trim()) {
          const parsed = parseAcceptanceSpec(spec)
          if (!parsed.ok) throw new Error(`CAR-E-DESKTOP: 验收契约无法解析：${parsed.error}`)
        }
        return { spec: acceptanceSpecs.set(sessionId, spec) }
      }
      case IpcChannel.AcceptanceRetry: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        return { ok: true, ...handle.acceptanceRetry(requireString(p.runId, 'runId')) }
      }
      case IpcChannel.AcceptanceOverride: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const reason = typeof p.reason === 'string' ? p.reason.trim().slice(0, 500) : undefined
        return { ok: true, ...handle.acceptanceOverride(requireString(p.runId, 'runId'), reason || undefined) }
      }
      // —— VB2 批二：工作区级独立验收开关（文件类契约来源的闸门；会话显式契约不受约束） ——
      case IpcChannel.AcceptanceWsGet:
        return { enabled: workspaceAcceptance.isEnabled(requireString(p.workspaceId, 'workspaceId')) }
      case IpcChannel.AcceptanceWsSet: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        if (typeof p.enabled !== 'boolean') throw new Error('CAR-E-DESKTOP: acceptance:ws-set 的 enabled 须为 boolean')
        assertSafeId('工作区', workspaceId)
        return { enabled: workspaceAcceptance.set(workspaceId, p.enabled) }
      }
      // —— DL 批：交付登记（显式）/ 失效 / 查询 + 交付设置 ——
      case IpcChannel.DeliveryRegister: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const sessionId = requireString(p.sessionId, 'sessionId')
        const runId = requireString(p.runId, 'runId')
        const surfaceId = requireString(p.surfaceId, 'surfaceId')
        const chatKey = requireString(p.chatKey, 'chatKey')
        if (p.turnId !== undefined && typeof p.turnId !== 'string') throw new Error('CAR-E-DESKTOP: delivery:register 的 turnId 须为字符串')
        assertSafeId('会话', sessionId)
        return delivery.register({ workspaceId, sessionId, runId, ...(typeof p.turnId === 'string' && p.turnId ? { turnId: p.turnId } : {}), surfaceId, chatKey })
      }
      case IpcChannel.DeliveryExpire: {
        const note = requireString(p.note, 'note').slice(0, 500)
        const want = (k: string): string | null => (typeof p[k] === 'string' && p[k] ? (p[k] as string) : null)
        const surfaceId = want('surfaceId'),
          chatKey = want('chatKey'),
          sessionId = want('sessionId'),
          runId = want('runId')
        if (!surfaceId && !chatKey && !sessionId && !runId) throw new Error('CAR-E-DESKTOP: delivery:expire 至少给出 surfaceId / chatKey / sessionId / runId 之一')
        return { expired: delivery.expireWhere((e) => (!surfaceId || e.surfaceId === surfaceId) && (!chatKey || e.chatKey === chatKey) && (!sessionId || e.sessionId === sessionId) && (!runId || e.runId === runId), note) }
      }
      case IpcChannel.DeliveryList:
        return deliveryStore.list()
      case IpcChannel.DeliverySettingsGet:
        return deliverySettings.get()
      case IpcChannel.DeliverySettingsSet: {
        if (p.patch !== undefined && (typeof p.patch !== 'object' || p.patch === null)) throw new Error('CAR-E-DESKTOP: deliverySettings:set 的 patch 须为对象')
        const patch = (p.patch ?? {}) as Record<string, unknown>
        if (patch['desktopNotify'] !== undefined && typeof patch['desktopNotify'] !== 'boolean') {
          throw new Error(`CAR-E-DESKTOP: 交付层桌面通知开关必须是布尔（收到 ${typeof patch['desktopNotify']}）`)
        }
        return deliverySettings.set(patch as { desktopNotify?: boolean })
      }
      case IpcChannel.SessionSetPolicy: {
        const handle = requireAliveHandle(requireString(p.workspaceId, 'workspaceId'), requireString(p.sessionId, 'sessionId'))
        const policy = requireString(p.policy, 'policy')
        if (policy !== 'default' && policy !== 'session' && policy !== 'readonly') {
          throw new Error(`CAR-E-DESKTOP: 非法会话策略（${policy}）——仅 default/session/readonly`)
        }
        return { ok: true, policy: handle.setPolicy(policy as SessionPolicy) }
      }
      case IpcChannel.BackupOpenDir:
        // 打开备份目录属 main 侧 shell 能力（host-core 零 Electron）——本通道在 main 内消化
        throw new Error('CAR-E-DESKTOP: backup:open-dir 由 main 侧处理（契约通道误入宿主 dispatch）')
      // —— S3-S4：审计报告 + 取证包导出（链校验单一权威在内核载入面；v0.20 批三 plan 冻结定位） ——
      case IpcChannel.AuditReport: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        return sessionAuditReport(
          requireString(p.sessionId, 'sessionId'),
          sessionPlanFor(workspaceId, registry.pathOf(workspaceId)),
        )
      }
      case IpcChannel.AuditExport: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        return exportSessionForensics(
          requireString(p.sessionId, 'sessionId'),
          opts.userDataDir,
          sessionPlanFor(workspaceId, registry.pathOf(workspaceId)),
        )
      }
      // —— H2-2（清单 C 组 · Harness²）：harness 现态只读投影（内核 dumpHarnessSurface 单一权威；只读、指纹、redact） ——
      case IpcChannel.GovernanceHarness: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const handle = requireAliveHandle(workspaceId, requireString(p.sessionId, 'sessionId'))
        const entries = getMemoryStore(registry.pathOf(workspaceId)).list()
        return harnessSurfaceOf(
          {
            tools: handle.tools.map((t) => ({ name: t.name, declaredSideEffect: t.declaredSideEffect, description: t.description })),
            continuation: continuationStore.get(),
            promptSource: 'session-system-prompt',
          },
          { entryCount: entries.length, budgetChars: 8000 },
          SUBAGENT_TYPES.map((t) => t.id),
          ['fs-read', 'fs-write', 'fs-delete'],
        )
      }
      // —— S3-S5：计量聚合（usage 事实遍历全部会话 JSONL——含已删除，删除仅索引态；scanDirs 聚合） ——
      case IpcChannel.MeteringSummary: {
        const workspaceId = requireString(p.workspaceId, 'workspaceId')
        const root = registry.pathOf(workspaceId)
        return workspaceMeteringSummary(root, priceProvider, sessionPlanFor(workspaceId, root))
      }
      // —— S4-S1：插件/MCP 只读装载面（F-D4；装载在会话创建时发生，此处呈现登记与最近状态） ——
      case IpcChannel.PluginsList:
        return { registrations: pluginRegistry.get(), states: lastPluginLoad ?? [] }
      case IpcChannel.PluginsAdd: {
        const file = requireString(p.file, 'file')
        if (typeof p.manifest !== 'object' || p.manifest === null) {
          throw new Error('CAR-E-DESKTOP: plugins.add 缺少 manifest（{ name, version }）')
        }
        // H-3（安全复核 2026-11-29 P1）：插件源 = 持久代码执行原语，不得置于 agent 可写区——
        // 登记路径必须位于全部已注册工作区之外（建议 userData/plugins）；指纹钉在
        // pluginRegistry.add 内落（装载时指纹不一致 = 拒绝，agent 改写面收口）
        for (const w of registry.list()) {
          const root = registry.pathOf(w.id)
          const rel = relative(resolve(root), resolve(file))
          if (!rel.startsWith('..') && !isAbsolute(rel)) {
            throw new Error(`CAR-E-DESKTOP: 插件须位于工作区外（H-3——${file} 在已注册工作区内；建议 userData/plugins）`)
          }
        }
        pluginRegistry.add({ file, manifest: p.manifest })
        // C1：热更新开启时登记变更即刷新（states 不再陈旧至下次会话创建；关闭态维持原样）
        if (hotStore.get().toolSourcesHot) await hotRefreshAfterRegistryChange()
        return { registrations: pluginRegistry.get(), states: lastPluginLoad ?? [] }
      }
      case IpcChannel.PluginsRemove: {
        pluginRegistry.remove(requireString(p.id, 'id'))
        if (hotStore.get().toolSourcesHot) await hotRefreshAfterRegistryChange()
        return { registrations: pluginRegistry.get(), states: lastPluginLoad ?? [] }
      }
      // —— C1：工具源热更新开关（缺省关——D-V10-2；Set 即时生效 start/stop，状态面呈现 degraded/loadErrors） ——
      case IpcChannel.ToolSourceHotGet:
        return toolSourceHotState()
      case IpcChannel.ToolSourceHotSet: {
        hotStore.set({ toolSourcesHot: p.enabled === true })
        if (hotStore.get().toolSourcesHot) await ensureHotHandle()
        else {
          hotHandle?.stop()
          hotHandle = null
        }
        return toolSourceHotState()
      }
      case IpcChannel.McpList: {
        const wid = requireString(p.workspaceId, 'workspaceId')
        const face = await ensureMcpFace(wid, registry.pathOf(wid))
        return { states: face.states(), tools: face.tools().map((t) => ({ name: t.name, declaredSideEffect: t.declaredSideEffect })) }
      }
      case IpcChannel.WorkspacePick:
        // 系统目录选择器属 main 侧能力（host-core 零 Electron）——本通道在 main 内消化，不入宿主
        throw new Error('CAR-E-DESKTOP: workspace:pick 由 main 侧处理（契约通道误入宿主 dispatch）')
      default:
        throw new Error(`CAR-E-DESKTOP: 未知 IPC 通道（${channel}）——契约面见 src/shared/ipc-contract.ts`)
    }
  }

  return {
    dispatch,
    onPush(handler: (m: PushMessage) => void): void {
      pushHandlers.add(handler)
      reconcileDeliveriesAll() // DL-2 触发点：UI 连接 / 重连 = 批量对账（启动首连接即启动恢复对账；异步不阻塞首帧）
    },
    dispose(): void {
      // 测试/收口面：MCP stdio 子进程收口（不收口 = 存活流钉住事件环）
      for (const [, entry] of mcpFaces) entry.face.close()
      mcpFaces.clear()
      // C1：热更新 watcher 收口（fs.watch 句柄不收口 = 钉住事件环，同 MCP 先例）
      hotHandle?.stop()
      hotHandle = null
      // T-ME：auto 进化复核超时计时器全清（收口后 handle 查无即 no-op，此处防悬挂句柄）
      for (const t of evolveTimers.values()) clearTimeout(t)
      evolveTimers.clear()
    },
  }
}
