/**
 * preload 白名单桥（安全基线四件套之一，R-D4）
 *
 * 口径：本文件是 src/ 域内唯一允许出现 ipcRenderer 的位置（CI 门禁断言，
 * test/gates.spec.ts）；暴露面 = ipc-contract.ts 的 CarBridge 逐方法映射
 * （S2 含推送订阅——ipcRenderer.on 封装在 preload 内，渲染层零逃逸），
 * 无自由通道、无远端加载、无 Node 能力透出（sandbox: true 受限集）。
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { IpcChannel, IpcPushTopic, type CarBridge } from '../shared/ipc-contract.ts'

function subscribe<T>(topic: string, cb: (p: T) => void): () => void {
  const listener = (_event: unknown, payload: T): void => cb(payload)
  ipcRenderer.on(topic, listener)
  return () => {
    ipcRenderer.removeListener(topic, listener)
  }
}

const bridge: CarBridge = {
  probe: () => ipcRenderer.invoke(IpcChannel.HostProbe),
  pickAndRegisterWorkspace: () => ipcRenderer.invoke(IpcChannel.WorkspacePick),
  registerWorkspaceByPath: (path) => ipcRenderer.invoke(IpcChannel.WorkspaceRegister, { path }),
  listWorkspaces: () => ipcRenderer.invoke(IpcChannel.WorkspaceList),
  createSession: (workspaceId) => ipcRenderer.invoke(IpcChannel.SessionCreate, { workspaceId }),
  listSessions: (workspaceId) => ipcRenderer.invoke(IpcChannel.SessionList, { workspaceId }),
  searchSessionContent: (workspaceId, query) => ipcRenderer.invoke(IpcChannel.SessionSearch, { workspaceId, query }),
  listWorkspaceFiles: (workspaceId, query) =>
    ipcRenderer.invoke(IpcChannel.WorkspaceListFiles, { workspaceId, ...(query !== undefined ? { query } : {}) }),
  workspaceFsList: (workspaceId, dirPath, cursor, limit) =>
    ipcRenderer.invoke(IpcChannel.WorkspaceFsList, { workspaceId, dirPath, ...(cursor !== undefined ? { cursor } : {}), ...(limit !== undefined ? { limit } : {}) }),
  workspaceSearchFiles: (workspaceId, query, opts) =>
    ipcRenderer.invoke(IpcChannel.WorkspaceSearchFiles, { workspaceId, query, ...(opts?.limit !== undefined ? { limit: opts.limit } : {}), ...(opts?.contentSearch !== undefined ? { contentSearch: opts.contentSearch } : {}) }),
  // OR-B3（清单 H16）：git 证据面（只读；读时纯计算不落链）
  workspaceGitEvidence: (workspaceId) => ipcRenderer.invoke(IpcChannel.WorkspaceGitEvidence, { workspaceId }),
  // C8（AD-3）：afterSeq 提供时 = 游标增量装载（渲染层投影缓存——首装全量）
  openSession: (workspaceId, sessionId, afterSeq) =>
    ipcRenderer.invoke(IpcChannel.SessionOpen, { workspaceId, sessionId, ...(afterSeq != null ? { afterSeq } : {}) }),
  sendTurn: (workspaceId, sessionId, text, memoryInject, retryOf, resumeQueue) =>
    ipcRenderer.invoke(IpcChannel.TurnSend, {
      workspaceId,
      sessionId,
      text,
      ...(memoryInject !== undefined ? { memoryInject } : {}),
      ...(retryOf ? { retryOf } : {}), // 1.27.4/0.23.0（S-10）：重发为新回合（retryOf 锚点）
      ...(resumeQueue ? { resumeQueue: true } : {}), // 0.24.0（ZS-1）：入队并继续
    }),
  abortTurn: (workspaceId, sessionId, expectedTurnId) =>
    ipcRenderer.invoke(IpcChannel.TurnAbort, { workspaceId, sessionId, ...(expectedTurnId ? { expectedTurnId } : {}) }),
  /** 0.24.0（ZS-1）：继续已暂停的排队队列 */
  turnResume: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.TurnResume, { workspaceId, sessionId }),
  /** 0.24.0（ZS-2）：撤回从未派发的排队消息（reason ≤500 字符——审计面可选附注） */
  turnRetract: (workspaceId, sessionId, turnId, reason) =>
    ipcRenderer.invoke(IpcChannel.TurnRetract, {
      workspaceId,
      sessionId,
      turnId,
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.slice(0, 500) } : {}),
    }),
  /** Z-7（D-V12-2）：FileViewer 反向感知上报（渲染层 → main 单向；main 持态防抖写 viewer-state.json） */
  fileviewerReport: (state) => ipcRenderer.invoke(IpcChannel.FileviewerReport, state),
  /** Z-1（0.13.0 / D-Z13-3）：会话内分叉（upToSeq 缺省 = 整链——宿主侧派生） */
  sessionFork: (workspaceId, sessionId, upToSeq) =>
    ipcRenderer.invoke(IpcChannel.SessionFork, { workspaceId, sessionId, ...(typeof upToSeq === 'number' ? { upToSeq } : {}) }),
  respondAuthz: (workspaceId, sessionId, requestId, decision, note) =>
    ipcRenderer.invoke(IpcChannel.AuthzRespond, { workspaceId, sessionId, requestId, decision, ...(typeof note === 'string' && note.trim() ? { note: note.slice(0, 500) } : {}) }),
  sessionUsage: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.SessionUsage, { workspaceId, sessionId }),
  renameSession: (workspaceId, sessionId, title) =>
    ipcRenderer.invoke(IpcChannel.SessionRename, { workspaceId, sessionId, title }),
  deleteSession: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.SessionDelete, { workspaceId, sessionId }),
  /** 0.29.0 批 D（ZS-13）：置顶 / 归档（索引面；运行中归档宿主拒绝）+ 撤销删除 */
  setSessionMeta: (workspaceId, sessionId, patch) => ipcRenderer.invoke(IpcChannel.SessionSetMeta, { workspaceId, sessionId, patch }),
  restoreSession: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.SessionRestore, { workspaceId, sessionId }),
  /** 0.29.0 批 D（ZS-12）：系统通知（main 侧 Notification；点击回 push:navigate-session） */
  notifyShow: (req) => ipcRenderer.invoke(IpcChannel.NotifyShow, req),
  // —— S3：文件安全 / WB-5 命令安全 / 安全中心设置 / 会话策略 / 备份 / 审计 / 计量 ——
  fileSecurityGet: () => ipcRenderer.invoke(IpcChannel.FileSecurityGet),
  fileSecuritySet: (payload) => ipcRenderer.invoke(IpcChannel.FileSecuritySet, payload),
  fileSecurityReset: () => ipcRenderer.invoke(IpcChannel.FileSecurityReset),
  commandSecurityGet: () => ipcRenderer.invoke(IpcChannel.CommandSecurityGet),
  commandSecuritySet: (payload) => ipcRenderer.invoke(IpcChannel.CommandSecuritySet, payload),
  commandSecurityReset: () => ipcRenderer.invoke(IpcChannel.CommandSecurityReset),
  securitySettingsGet: () => ipcRenderer.invoke(IpcChannel.SecuritySettingsGet),
  securitySettingsSet: (patch) => ipcRenderer.invoke(IpcChannel.SecuritySettingsSet, { patch }),
  continuationSettingsGet: () => ipcRenderer.invoke(IpcChannel.ContinuationSettingsGet),
  continuationSettingsSet: (patch) => ipcRenderer.invoke(IpcChannel.ContinuationSettingsSet, { patch }),
  // —— VB 批：会话级显式验收契约 + 人工三键（重试验收 / 按现状收口） ——
  acceptanceSpecGet: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.AcceptanceSpecGet, { workspaceId, sessionId }),
  acceptanceSpecSet: (workspaceId, sessionId, spec) => ipcRenderer.invoke(IpcChannel.AcceptanceSpecSet, { workspaceId, sessionId, spec }),
  acceptanceRetry: (workspaceId, sessionId, runId) => ipcRenderer.invoke(IpcChannel.AcceptanceRetry, { workspaceId, sessionId, runId }),
  acceptanceOverride: (workspaceId, sessionId, runId, reason) =>
    ipcRenderer.invoke(IpcChannel.AcceptanceOverride, { workspaceId, sessionId, runId, reason }),
  // —— VB2 批二：工作区级独立验收开关 ——
  acceptanceWsGet: (workspaceId) => ipcRenderer.invoke(IpcChannel.AcceptanceWsGet, { workspaceId }),
  acceptanceWsSet: (workspaceId, enabled) => ipcRenderer.invoke(IpcChannel.AcceptanceWsSet, { workspaceId, enabled }),
  // —— DL 批：交付登记 / 失效 / 查询 + 交付设置 ——
  deliveryRegister: (req) => ipcRenderer.invoke(IpcChannel.DeliveryRegister, req),
  deliveryExpire: (req) => ipcRenderer.invoke(IpcChannel.DeliveryExpire, req),
  deliveryList: () => ipcRenderer.invoke(IpcChannel.DeliveryList),
  deliverySettingsGet: () => ipcRenderer.invoke(IpcChannel.DeliverySettingsGet),
  deliverySettingsSet: (patch) => ipcRenderer.invoke(IpcChannel.DeliverySettingsSet, { patch }),
  setSessionPolicy: (workspaceId, sessionId, policy) =>
    ipcRenderer.invoke(IpcChannel.SessionSetPolicy, { workspaceId, sessionId, policy }),
  openBackupDir: () => ipcRenderer.invoke(IpcChannel.BackupOpenDir),
  // H-1：外链唯一出口（main 侧仅放行 http/https——主窗口导航全拦后的合法泄压阀）
  openExternalUrl: (url) => ipcRenderer.invoke(IpcChannel.OpenExternalUrl, { url }),
  auditReport: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.AuditReport, { workspaceId, sessionId }),
  auditExport: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.AuditExport, { workspaceId, sessionId }),
  governanceHarness: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.GovernanceHarness, { workspaceId, sessionId }),
  meteringSummary: (workspaceId) => ipcRenderer.invoke(IpcChannel.MeteringSummary, { workspaceId }),
  pluginsList: () => ipcRenderer.invoke(IpcChannel.PluginsList),
  // H-3：插件文件选择器（main 侧 dialog——路径源收口为用户显式选取）
  pluginsPick: () => ipcRenderer.invoke(IpcChannel.PluginsPick),
  pluginsAdd: (file, manifest) => ipcRenderer.invoke(IpcChannel.PluginsAdd, { file, manifest }),
  pluginsRemove: (id) => ipcRenderer.invoke(IpcChannel.PluginsRemove, { id }),
  mcpList: (workspaceId) => ipcRenderer.invoke(IpcChannel.McpList, { workspaceId }),
  doctorRun: (workspaceId) => ipcRenderer.invoke(IpcChannel.DoctorRun, workspaceId ? { workspaceId } : {}),
  modelsMeta: (workspaceId) => ipcRenderer.invoke(IpcChannel.ModelsMeta, workspaceId ? { workspaceId } : {}),
  credentialsSave: (payload) => ipcRenderer.invoke(IpcChannel.CredentialsSave, payload),
  credentialsMeta: () => ipcRenderer.invoke(IpcChannel.CredentialsMeta),
  credentialsClear: () => ipcRenderer.invoke(IpcChannel.CredentialsClear),
  // —— K6-ME（多端点）：列表 / 删槽 / 切换 active ——
  credentialsList: () => ipcRenderer.invoke(IpcChannel.CredentialsList),
  credentialsRemove: (id) => ipcRenderer.invoke(IpcChannel.CredentialsRemove, { id }),
  credentialsActivate: (id) => ipcRenderer.invoke(IpcChannel.CredentialsActivate, { id }),
  setSessionModel: (workspaceId, sessionId, model, contextWindow, reasoningEffort) =>
    ipcRenderer.invoke(IpcChannel.SessionSetModel, {
      workspaceId,
      sessionId,
      model,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
    }),
  // —— S5：立即压缩（append-only compact 事件） ——
  compactNow: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.SessionCompact, { workspaceId, sessionId }),
  // —— S6：白盒记忆面（K-MEM-1 消费面） ——
  memoryList: (workspaceId) => ipcRenderer.invoke(IpcChannel.MemoryList, { workspaceId }),
  memoryWrite: (workspaceId, sessionId, input) => ipcRenderer.invoke(IpcChannel.MemoryWrite, { workspaceId, sessionId, ...input }),
  memoryEdit: (workspaceId, sessionId, id, text, tags, meta) =>
    ipcRenderer.invoke(IpcChannel.MemoryEdit, { workspaceId, sessionId, id, text, ...(tags !== undefined ? { tags } : {}), ...(meta ? { meta } : {}) }),
  memoryRemove: (workspaceId, sessionId, id) => ipcRenderer.invoke(IpcChannel.MemoryRemove, { workspaceId, sessionId, id }),
  memoryRollback: (workspaceId, sessionId, id) => ipcRenderer.invoke(IpcChannel.MemoryRollback, { workspaceId, sessionId, id }),
  // —— T-24：能力库条目面（能力库视图 + 引用菜单） ——
  capabilityList: (workspaceId) => ipcRenderer.invoke(IpcChannel.CapabilityList, { workspaceId }),
  capabilityWrite: (workspaceId, sessionId, entry) => ipcRenderer.invoke(IpcChannel.CapabilityWrite, { workspaceId, sessionId, entry }),
  capabilityEdit: (workspaceId, sessionId, id, patch) => ipcRenderer.invoke(IpcChannel.CapabilityEdit, { workspaceId, sessionId, id, patch }),
  capabilityDelete: (workspaceId, sessionId, id) => ipcRenderer.invoke(IpcChannel.CapabilityDelete, { workspaceId, sessionId, id }),
  capabilityRollback: (workspaceId, sessionId, id, toSeq) => ipcRenderer.invoke(IpcChannel.CapabilityRollback, { workspaceId, sessionId, id, toSeq }),
  capabilityHistory: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.CapabilityHistory, { workspaceId, sessionId }),
  capabilityRefAdd: (workspaceId, sessionId, refId) => ipcRenderer.invoke(IpcChannel.CapabilityRefAdd, { workspaceId, sessionId, refId }),
  // RW-2（v0.19 C1）：RepoWiki 知识回流开关 + @页面引用
  repoWikiSettingsGet: (workspaceId) => ipcRenderer.invoke(IpcChannel.RepoWikiSettingsGet, { workspaceId }),
  // LX-5：部分更新（双开关独立——未传键不放进对象；新键显式进对象防漏传）
  repoWikiSettingsSet: (workspaceId, patch) =>
    ipcRenderer.invoke(IpcChannel.RepoWikiSettingsSet, {
      workspaceId,
      ...(patch?.backflowEnabled !== undefined ? { backflowEnabled: patch.backflowEnabled } : {}),
      ...(patch?.knowledgeToolEnabled !== undefined ? { knowledgeToolEnabled: patch.knowledgeToolEnabled } : {}),
    }),
  wikiPageRefAdd: (workspaceId, sessionId, pageId) => ipcRenderer.invoke(IpcChannel.WikiPageRefAdd, { workspaceId, sessionId, pageId }),
  wikiPageRefRemove: (workspaceId, sessionId, pageId) => ipcRenderer.invoke(IpcChannel.WikiPageRefRemove, { workspaceId, sessionId, pageId }),
  capabilityRefRemove: (workspaceId, sessionId, refId) => ipcRenderer.invoke(IpcChannel.CapabilityRefRemove, { workspaceId, sessionId, refId }),
  // —— SKILL.md 导入互认（M-8：pick = main 侧 dialog 签发交接令牌；import/preview 只收令牌） ——
  capabilityImportPick: () => ipcRenderer.invoke(IpcChannel.CapabilityImportPick),
  capabilityImport: (workspaceId, sessionId, token) => ipcRenderer.invoke(IpcChannel.CapabilityImport, { workspaceId, sessionId, token }),
  capabilityImportPreview: (workspaceId, sessionId, token) => ipcRenderer.invoke(IpcChannel.CapabilityImportPreview, { workspaceId, sessionId, token }),
  // —— C1：工具源热更新开关（缺省关；Set 即时生效） ——
  toolSourceHotGet: () => ipcRenderer.invoke(IpcChannel.ToolSourceHotGet),
  toolSourceHotSet: (enabled) => ipcRenderer.invoke(IpcChannel.ToolSourceHotSet, { enabled }),
  // —— C3-B1：受控浏览器（main 侧；缺省关；Set 重启宿主生效） ——
  browserGet: () => ipcRenderer.invoke(IpcChannel.BrowserGet),
  browserSet: (enabled) => ipcRenderer.invoke(IpcChannel.BrowserSet, { enabled }),
  keepAliveGet: () => ipcRenderer.invoke(IpcChannel.KeepAliveGet),
  keepAliveSet: (enabled) => ipcRenderer.invoke(IpcChannel.KeepAliveSet, { enabled }),
  hostShutdown: (timeoutMs) => ipcRenderer.invoke(IpcChannel.HostShutdown, timeoutMs ? { timeoutMs } : {}),
  browserClearData: (cookies, cache) => ipcRenderer.invoke(IpcChannel.BrowserClearData, { cookies, cache }),
  // —— C3-B2：HITL 接管卡动作（前置受控窗口）+ consent 授权记录清除（宿主 revoke） ——
  browserFocus: () => ipcRenderer.invoke(IpcChannel.BrowserFocus),
  browserRevokeGrants: () => ipcRenderer.invoke(IpcChannel.BrowserRevokeGrants),
  // —— B-3：截图证据清除（main 侧 userData 能力——返回刷新后设置态） ——
  browserClearEvidence: () => ipcRenderer.invoke(IpcChannel.BrowserClearEvidence),
  // —— v0.20 批三：会话/日志存储全局数据根（pick/Set = main 侧 dialog + store；改道仅对新会话生效） ——
  sessionStorageGet: () => ipcRenderer.invoke(IpcChannel.SessionStorageGet),
  sessionStorageSet: (dataRoot) => ipcRenderer.invoke(IpcChannel.SessionStorageSet, { dataRoot }),
  sessionStoragePick: () => ipcRenderer.invoke(IpcChannel.SessionStoragePick),
  // —— T-25：附件面（选择器 = main 侧 dialog；登记/撤销落链） ——
  attachmentPick: () => ipcRenderer.invoke(IpcChannel.AttachmentPick),
  attachmentAdd: (workspaceId, sessionId, paths) => ipcRenderer.invoke(IpcChannel.AttachmentAdd, { workspaceId, sessionId, paths }),
  attachmentRemove: (workspaceId, sessionId, path) => ipcRenderer.invoke(IpcChannel.AttachmentRemove, { workspaceId, sessionId, path }),
  // 0.26.0 批 C：拖拽 / 粘贴取磁盘路径——纯桥面（无 IPC 通道）；取不到 = 空串，由渲染层显式报跳过项
  pathForFile: (file) => {
    try {
      return (webUtils.getPathForFile as (f: unknown) => string)(file)
    } catch {
      return ''
    }
  },
  // —— T-FV：文件查看器（预览/落链 = 宿主；shell 打开 = main 侧，可执行扩展拒绝面） ——
  filePreview: (workspaceId, sessionId, path) => ipcRenderer.invoke(IpcChannel.FilePreview, { workspaceId, sessionId, path }),
  fileOpen: (workspaceId, sessionId, path, how) => ipcRenderer.invoke(IpcChannel.FileOpen, { workspaceId, sessionId, path, how }),
  fileShellOpen: (path, how) => ipcRenderer.invoke(IpcChannel.FileShellOpen, { path, how }),
  fileReveal: (path) => ipcRenderer.invoke(IpcChannel.FileReveal, { path }),
  // —— 0.30.0 批 E（ZS-16）：文件变更审查（diff 读取 / 安全还原 = 宿主） ——
  fileDiff: (workspaceId, sessionId, seq) => ipcRenderer.invoke(IpcChannel.FileDiff, { workspaceId, sessionId, seq }),
  fileRestore: (workspaceId, sessionId, seq, forced) => ipcRenderer.invoke(IpcChannel.FileRestore, { workspaceId, sessionId, seq, forced }),
  // —— T-FV-2：任务控制面（停子代理 / bash 输出尾部 / 停 bash——宿主动作不过授权门） ——
  killSubagent: (workspaceId, sessionId, subagentId) => ipcRenderer.invoke(IpcChannel.SubagentKill, { workspaceId, sessionId, subagentId }),
  bashOutput: (workspaceId, sessionId, taskId) => ipcRenderer.invoke(IpcChannel.BashOutput, { workspaceId, sessionId, taskId }),
  bashKill: (workspaceId, sessionId, taskId) => ipcRenderer.invoke(IpcChannel.BashKill, { workspaceId, sessionId, taskId }),
  // —— T-ME：记忆进化（LLM 直调核——批准落盘走内核 MemoryStore；模式 = 端侧偏好同步） ——
  memoryEvolve: (workspaceId, sessionId, auto) =>
    ipcRenderer.invoke(IpcChannel.MemoryEvolve, { workspaceId, sessionId, ...(auto !== undefined ? { auto } : {}) }),
  memoryEvolveDecide: (workspaceId, sessionId, runId, cid, approve, feedback) =>
    ipcRenderer.invoke(IpcChannel.MemoryEvolveDecide, { workspaceId, sessionId, runId, cid, approve, ...(feedback !== undefined ? { feedback } : {}) }),
  memoryEvolveMode: (workspaceId, mode) => ipcRenderer.invoke(IpcChannel.MemoryEvolveMode, { workspaceId, mode }),
  // —— T-MP：个性化设置（端侧偏好——应用于新会话快照） ——
  personalizationGet: () => ipcRenderer.invoke(IpcChannel.PersonalizationGet),
  personalizationSet: (patch) => ipcRenderer.invoke(IpcChannel.PersonalizationSet, patch),
  // —— WB-2：用户级画像（userData 级跨工作区——显式开关出厂关；应用于新会话快照） ——
  userProfileGet: () => ipcRenderer.invoke(IpcChannel.UserProfileGet),
  userProfileSet: (patch) => ipcRenderer.invoke(IpcChannel.UserProfileSet, patch),
  // —— T-RW：RepoWiki（生成进度经 onRepoWiki 订阅——workspaceId 过滤） ——
  repoWikiGet: (workspaceId) => ipcRenderer.invoke(IpcChannel.RepoWikiGet, { workspaceId }),
  repoWikiGenerate: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.RepoWikiGenerate, { workspaceId, sessionId }),
  repoWikiStop: (workspaceId) => ipcRenderer.invoke(IpcChannel.RepoWikiStop, { workspaceId }),
  // C2（RW-4）：导出（main 侧目录对话框注入 dir——渲染层只传 workspaceId/sessionId）
  repoWikiExport: (workspaceId, sessionId) => ipcRenderer.invoke(IpcChannel.RepoWikiExport, { workspaceId, sessionId }),
  // LX-3（随批 A）：页版本历史 / 单条修订正文 / 回滚（落链承载 = 活跃会话——版本记录只在当前会话链）
  repoWikiHistory: (workspaceId, sessionId, pageId) => ipcRenderer.invoke(IpcChannel.RepoWikiHistory, { workspaceId, sessionId, pageId }),
  repoWikiRevision: (workspaceId, sessionId, pageId, seq) => ipcRenderer.invoke(IpcChannel.RepoWikiRevision, { workspaceId, sessionId, pageId, seq }),
  repoWikiRollback: (workspaceId, sessionId, pageId, fromSeq) => ipcRenderer.invoke(IpcChannel.RepoWikiRollback, { workspaceId, sessionId, pageId, fromSeq }),
  // LX-4（随批 B）：人工回源核验（pageSha256 = 渲染层看到的当前页内容 sha——TOCTOU 对拍入参）
  repoWikiVerify: (workspaceId, sessionId, pageId, pageSha256) => ipcRenderer.invoke(IpcChannel.RepoWikiVerify, { workspaceId, sessionId, pageId, pageSha256 }),
  // —— C7（AD-2）：后台任务完成接回设置（自动唤醒缺省关 deny-by-default） ——
  bashWakeupGet: () => ipcRenderer.invoke(IpcChannel.BashWakeupGet),
  bashWakeupSet: (autoWakeup) => ipcRenderer.invoke(IpcChannel.BashWakeupSet, { autoWakeup }),
  onRepoWiki: (cb) => subscribe(IpcPushTopic.RepoWiki, cb),
  // —— T-DY：部署视图数据（main 侧真拉取） ——
  deployInfo: () => ipcRenderer.invoke(IpcChannel.DeployInfo),
  onSessionEvent: (cb) => subscribe(IpcPushTopic.SessionEvent, cb),
  // 1.19.0：流式增量（渲染提示面——不落链，assistant 事件到达即收口清零）
  onSessionDelta: (cb) => subscribe(IpcPushTopic.SessionDelta, cb),
  onAuthzPending: (cb) => subscribe(IpcPushTopic.AuthzPending, cb),
  onAuthzResolved: (cb) => subscribe(IpcPushTopic.AuthzResolved, cb),
  // v0.20.0 提问窗口：作答通道 + 挂起推送订阅（ask_user——F-P1 教训：preload/main/host 三层必须成对）
  questionRespond: (workspaceId, sessionId, requestId, answers) =>
    ipcRenderer.invoke(IpcChannel.QuestionRespond, { workspaceId, sessionId, requestId, answers }),
  onQuestionPending: (cb) => subscribe(IpcPushTopic.QuestionPending, cb),
  // 批 B（0.23.0 / S-03·S-04）：提问收口 + 运行时快照 + 宿主状态（推送面——无 invoke，不进 zb19 配对门）
  onQuestionResolved: (cb) => subscribe(IpcPushTopic.QuestionResolved, cb),
  onSessionRuntime: (cb) => subscribe(IpcPushTopic.SessionRuntime, cb),
  onHostStatus: (cb) => subscribe(IpcPushTopic.HostStatus, cb),
  // B-2：HITL 接管卡（detect/resolved/timeout/aborted 四相）
  onBrowserHitl: (cb) => subscribe(IpcPushTopic.BrowserHitl, cb),
  // —— T-23：自动更新（main 侧能力；状态经 onUpdateStatus 推送） ——
  checkUpdate: () => ipcRenderer.invoke(IpcChannel.UpdateCheck),
  downloadUpdate: () => ipcRenderer.invoke(IpcChannel.UpdateDownload),
  installUpdate: () => ipcRenderer.invoke(IpcChannel.UpdateInstall),
  openReleases: () => ipcRenderer.invoke(IpcChannel.UpdateOpenReleases),
  onUpdateStatus: (cb) => subscribe(IpcPushTopic.UpdateStatus, cb),
  /** 0.29.0 批 D（ZS-12）：系统通知点击 → 打开对应会话 */
  onNavigateSession: (cb) => subscribe(IpcPushTopic.NavigateSession, cb),
  onDelivery: (cb) => subscribe(IpcPushTopic.Delivery, cb),
}

// H-1 纵深（安全复核 2026-11-29 P0）：桥只注入自家 file: 文档——webContents 导航到远端页面后
// preload 重跑，非 file:（劫持面）不暴露（contextBridge 无「撤销暴露」语义，守卫必须在 expose 之前）。
// 门禁断言见 test/gates.spec.ts（preload file: 协议守卫扫描）。
// sandbox preload 环境有 window.location（渲染上下文）；main tsconfig 无 DOM lib——此处窄声明。
declare const window: { location?: { protocol?: string } } | undefined
if (typeof window === 'undefined' || window.location?.protocol === 'file:') {
  contextBridge.exposeInMainWorld('car', bridge)
}
