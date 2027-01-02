/**
 * IPC 契约单一源（立项书 D-S1-2 / S1 规划 D-S1-2；S2 扩展：turn 链路 + 授权门 + 推送面）
 *
 * 口径：
 *  - 渲染层 ↔ 宿主的唯一类型源：通道白名单枚举制——新增通道 = 本文件一处登记，
 *    preload 仅映射本契约、main 仅 handle 本契约、host-core 仅 dispatch 本契约；
 *  - S2 新增宿主→渲染**推送面**（IpcPushTopic）：会话事件流（attachSink tap，与 JSONL
 *    同源同序——D-S2-1）+ 授权 pending/resolved；推送载荷由 main 经 webContents.send
 *    转发，preload 以订阅回调暴露（ipcRenderer 唯一持有者纪律不变）；
 *  - 双域可用：本文件被 tsconfig.json（NodeNext）与 tsconfig.renderer.json（bundler）
 *    同时消费——只放类型与常量，零运行时依赖、零 Node API；
 *  - SessionEventDTO 为内核 SessionEvent 结构镜像（1.12 实查）：推送载荷 = 落盘行
 *    JSON.parse 产物（零手抄漂移——事实本体在 JSONL）。
 */
import type { FilePreviewKind } from './file-preview.ts'
import type { ReasoningLimitsDTO } from './reasoning-limits.ts'

/** 请求/响应通道白名单（renderer invoke → main → 宿主 dispatch） */
export const IpcChannel = {
  /** seam 版本/符号面探测（doctor 展示位） */
  HostProbe: 'host:probe',
  /** OR-A1：宿主优雅收口（显式退出前——在途回合 turnEnd 先落盘 + 级联 close；有界等待，超时强制收口） */
  HostShutdown: 'host:shutdown',
  /** 系统目录选择器选工作区并注册（main 侧 dialog，选中后转宿主装载校验；用户取消 = null） */
  WorkspacePick: 'workspace:pick',
  /** 按绝对路径注册工作区（manual 输入/测试通道；装载校验 fail-visible） */
  WorkspaceRegister: 'workspace:register',
  WorkspaceList: 'workspace:list',
  SessionCreate: 'session:create',
  SessionList: 'session:list',
  // 0.34.0 P1-6：会话内容搜索（Host 扫 JSONL user/assistant 正文——按会话返回命中片段）
  SessionSearch: 'session:search',
  // 0.34.0 P1-7：工作区文件/目录列举（@ 引用文件/目录候选——只读、相对路径、限深限量）
  WorkspaceListFiles: 'workspace:list-files',
  /** CW-1（清单 H2/H4 = Q-CW1/4）：工作区文件停靠页单层懒加载列举（独立新通道，旧 list-files 与 @ 联想不动） */
  WorkspaceFsList: 'workspace:fs-list',
  /** CW-1（清单 H5 = Q-CW3）：工作区文件搜索——路径子串（缺省）/ 有限内容搜索（contentSearch 显式开关） */
  WorkspaceSearchFiles: 'workspace:search-files',
  /** OR-B3（清单 H16）：git 证据面——只读 status/diff（基线 HEAD），读时纯计算不落链 */
  WorkspaceGitEvidence: 'workspace:git-evidence',
  /** 打开会话 = 常驻句柄 + 全量回放（R-4：回放一次批量，增量走推送） */
  SessionOpen: 'session:open',
  // —— S2：turn 链路 / 授权门 / 会话管理 ——
  /** 发送消息开 turn（立即返回 turnId；事件经推送面流式到达） */
  TurnSend: 'turn:send',
  /** 中断在途 turn（内核 abort 收口 + 未派发调用补记成对事件） */
  TurnAbort: 'turn:abort',
  /** 0.24.0（ZS-1）：继续已暂停的排队队列（停止 / 内核 error 收口后不再自动续跑——显式续跑） */
  TurnResume: 'turn:resume',
  /**
   * 0.24.0（ZS-2）：撤回一条从未派发的排队消息（内核 1.27.6 retractQueuedTurn 唯一写入点——
   * 该输入不执行且不进后续任何模型请求；钉旧内核 = 显式不可用）
   */
  TurnRetract: 'turn:retract',
  /** 授权门响应（once = 批准本次 / session = 会话内始终允许 / deny = 拒绝；0.12.0 note 附注随决策落链） */
  AuthzRespond: 'authz:respond',
  /** v0.20.0 提问窗口作答（ask_user 工具——逐问 selected/other/note 回给模型） */
  QuestionRespond: 'question:respond',
  /** Z-7（D-V12-2）：FileViewer 反向感知上报（渲染层 → main 单向——main 持态写 viewer-state.json 文件交接） */
  FileviewerReport: 'fileviewer:report',
  /** 会话用量聚合（usage 事件真实值，禁估算——D-S2-4） */
  SessionUsage: 'session:usage',
  /** 会话重命名（rename 事件落链留痕） */
  SessionRename: 'session:rename',
  /** Z-1（0.13.0 / D-Z13-1~3）：会话内分叉（消息边界——子链落盘 + 双向 fork 标记 + 索引谱系登记） */
  SessionFork: 'session:fork',
  /** 会话删除（delete 事件落链留痕；JSONL 文件保留不销毁——审计红线） */
  SessionDelete: 'session:delete',
  /**
   * 0.29.0 批 D（ZS-13）：会话 UI 元数据——置顶 / 归档（索引面权威，不落链：纯端侧列表态，不是会话事实）。
   * 运行中的会话禁止归档（宿主按活句柄 busy 裁决，渲染层不得绕过）
   */
  SessionSetMeta: 'session:set-meta',
  /** 0.29.0 批 D（ZS-13）：撤销删除——翻回索引 deleted 标志（含级联子链）+ session/restore 叙事落链 */
  SessionRestore: 'session:restore',
  /**
   * 0.29.0 批 D（ZS-12）：系统通知（main 侧 Notification——渲染层裁决「窗口失焦 / 非当前会话」后调用；
   * 点击通知 → push:navigate-session 回渲染层打开对应会话）
   */
  NotifyShow: 'notify:show',
  /** 会话级模型切换（model/set 事件落链——D-S2-3） */
  SessionSetModel: 'session:set-model',
  /** S5（D-S5-2）：立即压缩（内核 applyCompaction——append-only compact 事件；fail-visible CAR-E-COMPACT-*） */
  SessionCompact: 'session:compact',
  // —— S6：白盒记忆面（K-MEM-1 消费面；内核 1.15.x MemoryStore——落链承载 = 调用时活跃会话，D-46 ②） ——
  /** 记忆列表（只读——无会话也可查看；updatedAt 降序） */
  MemoryList: 'memory:list',
  /** 创建记忆（需活跃会话——无句柄显式拒绝，D-S6-1） */
  MemoryWrite: 'memory:write',
  /** 修改记忆（需活跃会话；链上 before/after 全文 = rollback 数据源） */
  MemoryEdit: 'memory:edit',
  /** 删除记忆（需活跃会话；补偿事件 + 文件移除） */
  MemoryRemove: 'memory:remove',
  /** 回滚记忆（需活跃会话；内核 undo 栈单步回退——返回 null = 已回退到删除态） */
  MemoryRollback: 'memory:rollback',
  // —— T-24（D2-S1）：能力库条目面（PRD C-1 本地目录 .car/capabilities/；CRUD 落链承载 = 活跃会话） ——
  /** 能力条目列表（只读——无会话也可查看；updatedAt 降序 + 损坏条目告警） */
  CapabilityList: 'capability:list',
  /** 新建条目（id 即文件名；重复 = 显式拒绝） */
  CapabilityWrite: 'capability:write',
  /** 编辑条目（patch 合并；spec 超限 fail-visible） */
  CapabilityEdit: 'capability:edit',
  CapabilityDelete: 'capability:delete',
  /** FR-1（2027-01-02）：撤销当前会话链上该条目最近一次变更（链上版本栈单步回退；补偿叙事 capability/rollback）。
   * 范围 = 当前会话链（跨会话历史不承诺）；盘面与链上最近记录不一致默认拒（防吞未入链改动） */
  CapabilityRollback: 'capability:rollback',
  /** FR-1b（2027-01-02）：能力面版本读模型（只读——当前会话链上有过变更的全部 id，含已删除条目）。
   * 零写盘零落链；可回滚判据与拒绝原因与 capability:rollback 同源（capabilityHistory.ts 单一事实源） */
  CapabilityHistory: 'capability:history',
  /** 引用条目（选中即落链 add——meta.injection:'capability'，EventKind 零新增） */
  CapabilityRefAdd: 'capability:ref-add',
  // —— RW-2（v0.19 C1）：RepoWiki 知识回流开关（per-workspace）+ @页面引用 ——
  /** 读回流开关（per-workspace；缺省关 = 零注入零落链） */
  RepoWikiSettingsGet: 'repoWikiSettings:get',
  /** 设回流开关（显式开关——D-46 修订版口径；改设置已开会话下一 turn 生效） */
  RepoWikiSettingsSet: 'repoWikiSettings:set',
  /** 页面引用落链 add（选中即落——显式引用形态，零自动召回） */
  WikiPageRefAdd: 'wikiPageRef:add',
  /** 页面引用撤销（remove 补偿事件落链） */
  WikiPageRefRemove: 'wikiPageRef:remove',
  /** 撤销引用（remove 补偿事件落链） */
  CapabilityRefRemove: 'capability:ref-remove',
  /** SKILL.md 导入：系统文件选择器（多选 .md；用户取消 = null；main 侧 dialog，同 AttachmentPick 先例）。
   * M-8（安全复核 2026-11-29 P0）：返回 dialog 交接令牌 + 文件清单——路径不再经渲染层回传宿主，
   * import/preview 只收令牌（main 侧解析为真实路径），模型面无法指定任意路径读文件 */
  CapabilityImportPick: 'capability:import-pick',
  /** SKILL.md 导入：逐文件解析→写盘→capability/write 叙事（imported:true）；逐文件结果 fail-visible。
   * M-8：paths 参数退役——只收 pick 交接令牌 */
  CapabilityImport: 'capability:import',
  /** C4 导入向导（先收集后计划）：只读预览——解析 + id 冲突预测，零写盘零落链（执行仍走 CapabilityImport）。
   * M-8：paths 参数退役——只收 pick 交接令牌 */
  CapabilityImportPreview: 'capability:import-preview',
  // —— C1：工具源热更新（W-4 last-good 快照——缺省关 D-V10-2；能力库读径即热无需此面） ——
  /** 热更新状态面（enabled/degraded/lastCommitAt/loadErrors/watching） */
  ToolSourceHotGet: 'tool-source-hot:get',
  /** 开关切换（即时生效 start/stop watcher；返回切换后状态） */
  ToolSourceHotSet: 'tool-source-hot:set',
  // —— C3-B1：受控浏览器（main 侧能力——窗口/partition/清除面归 main；缺省关 D-V10-2） ——
  /** 浏览器设置状态（enabled/cdpPortActive/restartRequired） */
  BrowserGet: 'browser:get',
  /** 开关切换（重启宿主生效——CDP 端口启动期开关；返回切换后状态） */
  BrowserSet: 'browser:set',
  /** OR-A1：关窗保活设置状态（main 侧；keepAliveEnabled 缺省关） */
  KeepAliveGet: 'keepAlive:get',
  /** OR-A1：关窗保活开关切换（main 侧；即时生效——创建/销毁托盘，返回切换后状态） */
  KeepAliveSet: 'keepAlive:set',
  /** 清除面（T-B3：清除受控 partition Cookie/缓存——双动作显式） */
  BrowserClearData: 'browser:clear-data',
  /** B-2：前置受控浏览器窗口（HITL 接管卡「去受控窗口」按钮） */
  BrowserFocus: 'browser:focus',
  /** B-2 §4.7 revoke：清除浏览器网络授权记录（宿主 consent 存储单写者） */
  BrowserRevokeGrants: 'browser:revoke-grants',
  /** B-3：清除截图证据（userData/browser-shots 整目录——SecurityView 显式动作，禁静默驱逐） */
  BrowserClearEvidence: 'browser:clear-evidence',
  // —— T-25（D2-S2）：附件面（PRD C-3 双形态；选择器 = main 侧 dialog，同 workspace:pick 先例） ——
  /** 系统文件选择器（多选；用户取消 = null） */
  AttachmentPick: 'attachment:pick',
  /** 附件登记（file/attach 恒落链；工作区外/拒绝规则路径硬拒） */
  AttachmentAdd: 'attachment:add',
  /** 撤销附件（file/attach-remove 补偿事件） */
  AttachmentRemove: 'attachment:remove',
  // —— T-FV（原型 fv-mask 复刻）：文件查看器（预览读取 = fs_read 同管线；打开动作落链） ——
  /** 受限预览读取（text/csv/html 走 fs_read 管线：redact/256KB/二进制拒；binary 仅 stat；alive 会话落 file/preview 叙事） */
  FilePreview: 'file:preview',
  /** 打开动作落链（file/open 叙事——shell 成功后由渲染层调用；宿主只管叙事） */
  FileOpen: 'file:open',
  /** 系统打开（main 侧 shell 能力——同 backup:open-dir 先例，不入宿主 dispatch；可执行文件拒绝面） */
  FileShellOpen: 'file:shell-open',
  /** CW-1（清单 H2 = Q-CW1）：在资源管理器中显示（仅 shell.showItemInFolder，不执行不打开；危险形态拒） */
  FileReveal: 'file:reveal',
  // —— 0.30.0 批 E（ZS-16）：文件变更审查（变更摘要 + diff + 安全还原）——
  /** 变更 diff 读取（只读：写前备份件 ↔ 链上 args.content；评估当前文件可否安全还原；alive 会话落 file/diff 叙事） */
  FileDiff: 'file:diff',
  /** 安全还原（校验当前 hash == 链上 after；不一致默认拒 + 逐项强制；先保后变 + file/restore 叙事落链；只还原文件不回滚链） */
  FileRestore: 'file:restore',
  // —— T-FV-2：任务控制面（任务进程条——用户主动停子代理 / bash 输出尾部 / 停 bash；宿主动作不过授权门） ——
  /** 停止子代理（subagent/kill 落链在 manager 内；settled → fail-visible） */
  SubagentKill: 'subagent:kill',
  /** bash 后台任务输出尾部（读取面过 redact——K-FS-4） */
  BashOutput: 'bash:output',
  /** 停止 bash 后台任务（bash/kill 落链；进程树终止后以 bash/exit(stopped) 收口） */
  BashKill: 'bash:kill',
  // —— T-ME：记忆进化（手动 + auto；LLM 直调核——批准落盘走内核 MemoryStore） ——
  /** 进化运行（全量记忆 → 模型重组候选；落链 memory/evolution + usage 计量；空记忆/无模型 fail-visible） */
  MemoryEvolve: 'memory:evolve',
  /** 候选复核裁决（approve = MemoryStore 落盘 + memory/evolution-apply；reject = evolution-reject + feedback） */
  MemoryEvolveDecide: 'memory:evolve-decide',
  /** 进化模式同步（端侧 localStorage 权威 → 宿主 workspace 级内存态；auto = 回合收口检查压力） */
  MemoryEvolveMode: 'memory:evolve-mode',
  // —— T-MP：个性化设置面（端侧偏好——不落链；实时跟随：改设置后已开会话下一 turn 生效） ——
  /** 读当前个性化（称呼 + toneStyle + customPrompt + 人格设定） */
  PersonalizationGet: 'personalization:get',
  /** 部分更新（toneStyle ∈ 档位表 / customPrompt ≤2000 / addressName ≤50 / personaText ≤2000——校验 fail-visible） */
  PersonalizationSet: 'personalization:set',
  // —— WB-2：用户级画像面（userData 级 = 跨工作区；显式开关出厂关 + 预算 fail-visible——D-46 三件套） ——
  /** 读当前用户级画像（enabled + entries） */
  UserProfileGet: 'user-profile:get',
  /** 部分更新（enabled / entries 全量替换并规范化；预算校验 fail-visible） */
  UserProfileSet: 'user-profile:set',
  // —— C7（AD-2）：后台任务完成接回设置（自动唤醒缺省关 deny-by-default——Q-AD3 用户批） ——
  /** 读接回设置（autoWakeup 缺省 false = 徽标提醒档） */
  BashWakeupGet: 'bashWakeup:get',
  /** 设自动唤醒开关（true = 任务自然退出后自动 append 引导 user 事件——下一 turn 消费） */
  BashWakeupSet: 'bashWakeup:set',
  // —— T-RW：RepoWiki（工作区级本地生成——零上传；落链承载 = 该工作区活跃会话） ——
  /** 读 manifest（无则 null——不需会话） */
  RepoWikiGet: 'repoWiki:get',
  /** 发起生成（即时返回 runId——编排 fire-and-forget，进度经 push:repo-wiki） */
  RepoWikiGenerate: 'repoWiki:generate',
  /** 停止生成（取消旗标——步间检查，随时可停） */
  RepoWikiStop: 'repoWiki:stop',
  /** C2（RW-4）：导出 RepoWiki（main 侧另存目录对话框 → 宿主白名单写盘 + 落链；dir 由 main 注入，渲染层不可指定） */
  RepoWikiExport: 'repoWiki:export',
  /** LX-3（随批 A）：页版本历史（当前会话链上 repo-wiki/revise 记录的元数据——不含正文；需活跃会话） */
  RepoWikiHistory: 'repoWiki:history',
  /** LX-3：取单条修订的 before/after 正文（版本对比视图数据源——链上 payload） */
  RepoWikiRevision: 'repoWiki:revision',
  /** LX-3：页回滚（先上链 rollback 补偿叙事 → 再 tmp+rename 原子写回；记录后被外部改动 = 拒绝覆盖） */
  RepoWikiRollback: 'repoWiki:rollback',
  /** LX-4（随批 B）：人工回源核验（重读盘页算 sha 与 pageSha256 对拍 → 链上 repo-wiki/verify 叙事 + manifest 页级 verified） */
  RepoWikiVerify: 'repoWiki:verify',
  // —— T-DY：部署视图数据面（main 侧能力——同 backup:open-dir 先例不入宿主 dispatch） ——
  /** 本机版本 + GitHub Releases 真拉取（拉取失败 releasesError 单显——禁假数据） */
  DeployInfo: 'deploy:info',
  // —— S3：文件安全设置面（SEC_SETTINGS；host 持久化 + 校验，渲染层接线 S3-S6） ——
  /** 读当前规则表（出厂预设 8 条 / 用户规则） */
  FileSecurityGet: 'fileSecurity:get',
  /** 全量规则表替换（宿主校验 fail-visible） */
  FileSecuritySet: 'fileSecurity:set',
  /** 重置为出厂预设 */
  FileSecurityReset: 'fileSecurity:reset',
  // —— WB-5（v0.19 C2）：命令安全规则面（bash_run 命令内容三档清单） ——
  /** 读当前命令规则表（出厂 deny 6 + ask 18 / 用户规则） */
  CommandSecurityGet: 'commandSecurity:get',
  /** 全量规则表替换（宿主校验 fail-visible；regex 编译失败当场拒绝） */
  CommandSecuritySet: 'commandSecurity:set',
  /** 重置为出厂预设 */
  CommandSecurityReset: 'commandSecurity:reset',
  // —— v0.20 批三：会话/日志存储全局数据根（缺省 null = 各工作区就地 .car/sessions/） ——
  /** 读当前数据根设置（dataRoot null = 缺省档；dataRootHistory = 冻结在册历史根） */
  SessionStorageGet: 'sessionStorage:get',
  /** 设全局数据根（绝对路径校验 fail-visible；null = 恢复默认；改道仅对新会话生效——存量冻结原地） */
  SessionStorageSet: 'sessionStorage:set',
  /** 系统目录选择器选数据根（main 侧 dialog，同 workspace:pick 先例；用户取消 = null） */
  SessionStoragePick: 'sessionStorage:pick',
  // —— S3-S3：安全中心设置 + 会话策略 + 备份目录 ——
  /** 安全中心设置读（默认策略 + 备份开关/上限） */
  SecuritySettingsGet: 'securitySettings:get',
  /** 安全中心设置部分更新（patch 合并；校验 fail-visible） */
  SecuritySettingsSet: 'securitySettings:set',
  /** CR-1：连续执行设置读 / 部分更新（userData——端侧元数据不落链） */
  ContinuationSettingsGet: 'continuationSettings:get',
  ContinuationSettingsSet: 'continuationSettings:set',
  /** VB 批：会话级显式验收契约读 / 写（端侧元数据不落链；进验收门时冻结落链）+ 人工三键之二（重试验收 / 按现状收口） */
  AcceptanceSpecGet: 'acceptance:spec-get',
  AcceptanceSpecSet: 'acceptance:spec-set',
  AcceptanceRetry: 'acceptance:retry',
  AcceptanceOverride: 'acceptance:override',
  /** VB2 批二：工作区级独立验收开关读 / 写（userData——端侧元数据不落链） */
  AcceptanceWsGet: 'acceptance:ws-get',
  AcceptanceWsSet: 'acceptance:ws-set',
  /** DL 批：交付登记（显式）/ 失效 / 查询 + 交付设置 */
  DeliveryRegister: 'delivery:register',
  DeliveryExpire: 'delivery:expire',
  DeliveryList: 'delivery:list',
  DeliverySettingsGet: 'deliverySettings:get',
  DeliverySettingsSet: 'deliverySettings:set',
  /** 会话策略切换（default/session/readonly；session/policy 事件落链——D-S2-3 口径） */
  SessionSetPolicy: 'session:set-policy',
  /** 打开备份目录（main 侧 shell 能力——同 workspace:pick 先例，不入宿主 dispatch） */
  BackupOpenDir: 'backup:open-dir',
  /** H-1（安全复核 2026-11-29 P0）：外链打开（main 侧 shell.openExternal——仅 http/https；主窗口
   *  will-navigate/setWindowOpenHandler 全拦后，渲染层 markdown 链接唯一出口走本通道） */
  OpenExternalUrl: 'app:open-external-url',
  // —— S3-S4：审计报告 + 取证包导出（链校验单一权威在内核载入面——D-S3-6） ——
  /** 审计报告：事件全集 + 链校验状态（断链定位 brokenAt） */
  AuditReport: 'audit:report',
  /** 取证包导出：断链即中止 + 落盘 userData/exports + 读回重验 */
  AuditExport: 'audit:export',
  /** H2-2（清单 C 组 · Harness²）：harness 现态只读投影（内核 dumpHarnessSurface 单一权威；只读、指纹、redact） */
  GovernanceHarness: 'governance:harness',
  // —— S3-S5：计量聚合（usage 事实本体在会话 JSONL——禁估算；R-D5 价目两模式） ——
  /** 工作区计量汇总（四卡/7 日柱/按模型/turn 明细；价目未同步金额 = null 禁 0） */
  MeteringSummary: 'metrics:summary',
  // —— S4-S1：插件/MCP 只读装载面（F-D4；授权门经工具调用留痕） ——
  /** 插件登记清单 + 最近装载状态 */
  PluginsList: 'plugins:list',
  /** H-3（安全复核 2026-11-29 P1）：插件文件选择器（main 侧 dialog——路径源收口为用户显式选取） */
  PluginsPick: 'plugins:pick',
  /** 登记插件（file + manifest；装载在下次会话创建时发生） */
  PluginsAdd: 'plugins:add',
  PluginsRemove: 'plugins:remove',
  /** MCP 双传输状态 + 工具清单（car.config mcp.servers 驱动） */
  McpList: 'mcp:list',
  // —— S4-S2：doctor 全项 + 自定义端点（safeStorage 凭据 main 独占） + 模型元数据 ——
  /** doctor 全项（凭据在位/连通性/seam——值不打印，输出面只有布尔/键名/耗时/错误类别） */
  DoctorRun: 'doctor:run',
  /** 模型元数据（内置静态表 + 端点声明——ctx 百分比真值来源；Key 永不出面） */
  ModelsMeta: 'models:meta',
  /**
   * 端点 Key 内存推送（main safeStorage 解密后独占调用——渲染层不触达；
   * host 内存缓存，不落盘不打印——N-D1）
   */
  CredentialsKeyPush: 'credentials:key-push',
  /** 保存自定义端点（main 侧 safeStorage 加密落盘；测试连通由渲染层先走 doctor 面探测） */
  CredentialsSave: 'credentials:save',
  /** 端点元数据（baseUrl/model/contextWindow——不含 Key） */
  CredentialsMeta: 'credentials:meta',
  CredentialsClear: 'credentials:clear',
  /** K6-ME（多端点）：端点列表（含各槽 id——设置页列表编辑面；不含 Key） */
  CredentialsList: 'credentials:list',
  /** K6-ME（多端点）：删除端点槽；删 active 时装配回退剩余第一项/清空 */
  CredentialsRemove: 'credentials:remove',
  /** K6-ME（多端点）：切换 active 端点（main 推该槽 key-push——新会话生效） */
  CredentialsActivate: 'credentials:activate',
  // —— T-23（D-V03-4）：自动更新（main 侧能力——GitHub Releases 渠道，不入宿主 dispatch） ——
  /** 手动检查更新（dev/未打包形态 = disabled 状态推送，不触网） */
  UpdateCheck: 'update:check',
  /** 下载更新包（available 态后调用；进度经 UpdateStatus 推送） */
  UpdateDownload: 'update:download',
  /** 下载完成后退出并安装（仅 downloaded 态可调） */
  UpdateInstall: 'update:install',
  /** 打开发布页（fail-visible 降级手动下载入口——更新失败禁静默） */
  UpdateOpenReleases: 'update:open-releases',
} as const

export type IpcChannelName = (typeof IpcChannel)[keyof typeof IpcChannel]

/** 宿主→渲染推送主题白名单（main 转发 → preload 订阅） */
export const IpcPushTopic = {
  /** 会话事件流（与 JSONL 落盘行同源同序——D-S2-1） */
  SessionEvent: 'push:session-event',
  /**
   * 会话流式增量（1.19.0 渲染提示面——内核 chatStep onDelta 透传）：发送后不空等的
   * 实时执行呈现。纯渲染提示：不落链不持久（事实本体仍是 JSONL 落盘行），textDelta
   * 已过内核 StreamRedactor（流式遮蔽）；assistant 事件到达即收口清零（增量之和
   * ≡ 落链全文，屏幕无第二事实源）。
   */
  SessionDelta: 'push:session-delta',
  /** 授权门等待用户决策（120s 倒计时展示口径；超时判定真值在内核——D-S2-5） */
  AuthzPending: 'push:authz-pending',
  /** 授权门已决（用户响应 / 内核超时 / 会话关闭取消——横幅生命周期锚点） */
  AuthzResolved: 'push:authz-resolved',
  /**
   * v0.20.0 提问窗口（ask_user 工具——模型主动向用户结构化提问，ZCode AskUserQuestion
   * 全量形借鉴：1~4 问 × 2~4 选项 + multiSelect + 预览对比 + 自由输入恒开）。无限等待
   * （用户裁决 2026-11-28——停止回合 = 兜底逃生）；卡生命周期 = 提交/turnEnd/会话切换。
   */
  QuestionPending: 'push:question-pending',
  /**
   * 批 B（0.23.0 / 2026-12-04 会话交互复核 S-03）：提问卡收口显式推送——不再只依赖提交动作或
   * 任意 turnEnd 清卡（outcome = answered 用户作答 / unanswered 停止·会话关闭）。
   */
  QuestionResolved: 'push:question-resolved',
  /**
   * 批 B（S-03）：会话运行时快照（宿主权威——活动回合 / 队列 / 等待卡 / 故障）。仅在活动回合、
   * 队列、等待卡或故障状态变化时推送；载荷 = SessionRuntimeState（带 hostEpoch + rev，渲染层
   * 新者胜）。不是第二份会话历史——历史仍以 JSONL 为准。
   */
  SessionRuntime: 'push:session-runtime',
  /** 批 B（S-04）：宿主进程状态（main 每次拉起宿主分配新代次：starting → ready → exited）——main 侧产生，不经宿主 */
  HostStatus: 'push:host-status',
  /** T-23：自动更新状态机推送（available/downloading/downloaded/error——fail-visible 横幅数据源） */
  UpdateStatus: 'push:update-status',
  /** RepoWiki 生成进度（workspaceId 过滤——多工作区并行互不阻塞） */
  RepoWiki: 'push:repo-wiki',
  /**
   * B-2（D-B2-4）：HITL 接管卡（detect/resolved/timeout/aborted 四相——检测到登录页/验证码/
   * 扫码确定性特征时推送；用户在受控窗口人工完成后 resolved 收卡）
   */
  BrowserHitl: 'push:browser-hitl',
  /**
   * B-2（D-B2-6）：受控窗口重建触发（宿主 target 发现失败 → main 中继重建窗口）。
   * 渲染层无订阅者（纯 main 侧动作主题——推过中继即被 main 拦截执行）
   */
  BrowserNeedWindow: 'push:browser-need-window',
  /**
   * 0.29.0 批 D（ZS-12）：系统通知点击 → 回渲染层打开对应会话（main 侧产生，不经宿主）。
   * 载荷 = NavigateSessionPush；渲染层按 workspaceId 找工作区后走 openSessionById（同一入口）
   */
  NavigateSession: 'push:navigate-session',
  /**
   * DL 批（DL-5）：交付补发到桌面通知面——宿主对账补发后推给渲染层，渲染层经既有 notify:show 链发出系统
   * 通知（不另起发送通道）。载荷 = DeliveryPush
   */
  Delivery: 'push:delivery',
} as const

export type IpcPushTopicName = (typeof IpcPushTopic)[keyof typeof IpcPushTopic]

// ── DTO ──────────────────────────────────────────────────────────────────

/** seam 探测结果（展示性信息——不冻结内核符号清单副本，见 S1 规划 D-S1-6） */
export interface HostProbeResult {
  seamVersion: string
  nodeVersion: string
  symbolCount: number
  /** dist/seam.d.ts 的 export type 计数（尽力展示；不可得 = null） */
  typeCount: number | null
  symbols: string[]
}

export interface WorkspaceInfo {
  /** 绝对路径 SHA-256 前 8 hex——跨重启稳定、同路径幂等 */
  id: string
  name: string
  path: string
  /** 实际装载的配置文件路径；工作区无 car.config.ts/=.json 为正常态（null） */
  configPath: string | null
  /** 非空 = 装载失败（fail-visible；本字段恒 null——失败在注册时即抛错拒绝，登记语义用） */
  configError: string | null
}

export interface SessionInfo {
  sessionId: string
  workspaceId: string
  /** 文件 birthtime（ms） */
  createdAt: number
  /** JSONL 事件行数 */
  eventCount: number
  /**
   * 展示标题（2026-12-21 会话命名）：索引显式标题（重命名 / 分叉谱系 / 子 Agent）> 自动标题
   * （首条 user 消息前 ~24 字）> 默认名「会话 MM-DD HH:mm:ss」（创建时刻本地时间）——不再一律
   * 「未命名会话」；旧版占位标题读时自愈
   */
  title: string
  /**
   * 0.29.0 批 D（ZS-13）：自动标题标记——标题由首条 user 消息派生（前 ~24 字）且未被手动改名。
   * 手动重命名后恒缺省/false（自动派生不得覆盖用户改的标题）；默认名 / 分叉 / 空白首条不带此标
   */
  titleAuto?: boolean;
  /** 0.29.0 批 D（ZS-13）：置顶（索引面端侧元数据，不落链） */
  pinned?: boolean;
  /** 0.29.0 批 D（ZS-13）：归档（索引面端侧元数据，不落链；列表缺省隐藏，归档区可见） */
  archived?: boolean;
  /** 0.29.0 批 D（ZS-13）：链头 seq（空链 = null）——未读徽标（lastSeenSeq < headSeq）数据源 */
  headSeq?: number | null;
  /** 0.29.0 批 D（ZS-13）：最近事件时刻（ms；空链 = null）——「按最近更新」排序数据源 */
  lastEventAt?: number | null;
  /** K2（1.16 子 Agent）：子链的父会话 id（session-start 载荷；普通会话 = null——列表面「子 Agent」徽标数据源） */
  parentSessionId?: string | null
  /**
   * Z-1 延伸（0.15.0 / D-Z15-2）：分叉谱系（值 = 源会话 id；普通会话 = 缺省——谱系面板构树
   * 数据源）。索引 SessionIndexEntry.forkedFrom 的 DTO 透传；执行拓扑（parentSessionId）与
   * 分叉叙事（forkedFrom）两域不混——本键只服务 Z-1 谱系。
   */
  forkedFrom?: string | null
  /** 上下文窗口（tokens）——模型元数据表/端点声明；无值 = null（渲染层不显示百分比，D-C5） */
  contextWindow?: number | null
  /**
   * 仅 session:create / session:open 响应携带：模型装配失败原因（S2 修补——
   * 失败禁吞进 console，建会话当场 fail-visible）；装配成功 = null/缺省
   */
  modelError?: string | null
  /** 思考档位护栏（仅 session:create 响应携带；生产装配句柄才有——选档面数据源，见 reasoning-limits.ts） */
  reasoningLimits?: ReasoningLimitsDTO
}

/**
 * 内核 SessionEvent 结构镜像（1.12 实查：seq/ts/actor/kind/turnId/payload/meta/prevHash/hash）。
 * 推送载荷 = store 落盘行 JSON.parse——桌面端不手抄内核序列化逻辑（事实本体在 JSONL）。
 */
export interface SessionEventDTO {
  seq: number
  ts: number
  actor: 'user' | 'model' | 'plugin' | 'runtime'
  /** 内核 EventKind 镜像（1.15 实查：+usage/compact/routing/memory；1.21 实查：+thinking——R-TOKENHUB-1 工具环回传面） */
  kind: 'user' | 'assistant' | 'toolCall' | 'toolResult' | 'turnEnd' | 'goalUpdate' | 'hostRaw' | 'fork' | 'system' | 'usage' | 'compact' | 'routing' | 'memory' | 'thinking'
  turnId: string
  payload: unknown
  meta?: Record<string, unknown> | null
  prevHash: string
  hash: string
}

/** 授权决策审计事件（内核 AuthzService #commit 形态：kind='turnEnd' + turnId='authz:*'） */
export function isAuthzAuditEvent(e: SessionEventDTO): boolean {
  return e.kind === 'turnEnd' && typeof e.turnId === 'string' && e.turnId.startsWith('authz:')
}

export interface SessionSearchHit {
  sessionId: string
  seq: number
  kind: 'user' | 'assistant'
  /** 命中片段（前后各 ~36 字符，空白折叠） */
  snippet: string
}

export interface SessionSearchResult {
  query: string
  hits: SessionSearchHit[]
}

export interface WorkspaceFileEntry {
  /** 工作区相对路径（POSIX 分隔符） */
  path: string
  kind: 'file' | 'dir'
}

export interface WorkspaceListFilesResult {
  entries: WorkspaceFileEntry[]
}

/** CW-1：单层目录条目（懒加载树）——name + 工作区相对 POSIX path + kind + 文件元信息 */
export interface FsListEntryDTO {
  name: string
  path: string
  kind: 'file' | 'dir'
  size?: number
  mtimeMs?: number
}
export interface FsListResultDTO {
  entries: FsListEntryDTO[]
  nextCursor: string | null
  truncated: boolean
}
/** CW-1：搜索命中——路径模式不带 lines；内容模式带命中行号（1 起），不出内容 */
export interface FileSearchEntryDTO {
  path: string
  kind: 'file' | 'dir'
  lines?: number[]
}
export interface FileSearchResultDTO {
  entries: FileSearchEntryDTO[]
  truncated: boolean
}

/**
 * OR-B3（清单 H16）：git 证据面文件条目。`path` = 工作区相对路径（工作区是仓库子目录时已剥仓库前缀；
 * 未跟踪目录条目以 `/` 结尾——status 折叠形态，不展开）；`xy` = porcelain 原码（X 索引 / Y 工作树）。
 */
export interface GitEvidenceFileDTO {
  path: string
  xy: string
  kind: 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'unmerged'
  /** 改名 / 复制的原路径（工作区相对） */
  orig?: string
  /** 索引相对 HEAD 有变（已暂存） */
  staged: boolean
}

/**
 * OR-B3：git 证据面（只读 `git status` / `git diff HEAD`，读时纯计算、不落链、不判责）。
 * `not-git` = 非 git 工作区（零 git 调用）；`unavailable` = git 失败 / 超时 / 未安装（fail-visible 带 git 原话）；
 * `ok` = `unborn`（HEAD 未生：无提交可作基线，不出 diff 只列未跟踪）或正常出清单 + 脱敏 diff。
 */
export type GitEvidenceDTO =
  | { state: 'not-git' }
  | { state: 'unavailable'; reason: string }
  | {
      state: 'ok'
      /** 短 sha（unborn = null） */
      head: string | null
      unborn: boolean
      files: GitEvidenceFileDTO[]
      filesTruncated: boolean
      /** 已脱敏的统一 diff（仅工作区子树；未跟踪文件不出内容；includeDiff=false 时为空串） */
      diff: string
      diffTruncated: boolean
      /** 内核 redact() 命中数（命中只计数，原文不出站） */
      redactedCount: number
    }

export interface SessionEventPush {
  workspaceId: string
  sessionId: string
  event: SessionEventDTO
}

/**
 * 流式增量推送载荷（1.19.0）：turnId 对齐 SessionEventDTO.turnId（渲染层按 turn 归组、
 * assistant/turnEnd 事件到达即清零该 turn 的增量缓冲）。textDelta = 内核脱敏后放行段；
 * toolName = 工具名首次可知（一次）；textDelta 与 toolName 互斥。
 * v0.9.0（内核 1.22 / D-SD2）：+thinkingDelta = 思考掩蔽流（内核侧独立 StreamRedactor 已脱敏——
 * D-C1 主面纪律）；与 textDelta 可共存（openai 形 reasoning+content 同 chunk 分流到达）；
 * 可选键向后兼容（内核 ≤1.21.1 不推此键，渲染层零影响）。
 */
export interface SessionDeltaPush {
  workspaceId: string
  sessionId: string
  turnId: string
  textDelta?: string
  toolName?: string
  thinkingDelta?: string
  ts: number
}

/** 授权门等待决策（渲染层倒计时展示；超时判定真值在内核 decideByUser——D-S2-5） */
export interface AuthzPendingPush {
  kind: 'pending'
  workspaceId: string
  sessionId: string
  /** 内核 authorizationId（幂等锚点） */
  requestId: string
  tool: string
  /**
   * 0.25.0（ZS-5）：本次工具调用的链上 id（toolCall.id）——授权卡与聊天流工具卡互锚的数据源
   * （等待授权徽标 ↔ 授权卡回链）。可选 = 加法：旧宿主 / 合成卡缺键时互锚面不出，其余不受影响。
   */
  callId?: string
  capability: string
  resource: string
  /**
   * 0.37.0（清单 F2 d）：「因何问我」——落到人审门前命中的 ask 规则。**只给规则 id 与注记，不带资源
   * 原文**（路径 / 命令 / URL / 参数不进此字段）；可选 = 加法：旧宿主的卡缺键，其余不受影响。
   * 命令安全 ask 的卡另带 `commandRules`（逐条注记在此字段只列 id）。
   */
  reason?: string
  /**
   * 0.36.1（清单 C13 ②）：bash_run 命令安全 ask 命中的**全部**规则（复合命令逐条列出；单条命中同样给出）。
   * granted = 本会话已有该规则的会话级豁免（卡上标明；仍列出——放行须全部有豁免）。可选 = 加法：
   * 旧宿主 / 非 bash_run 的卡缺键，其余不受影响。
   */
  commandRules?: Array<{ id: string; note?: string; granted?: boolean }>
  /** 与内核 AuthzService timeoutMs 同值（展示口径） */
  timeoutMs: number
  ts: number
}

export interface AuthzResolvedPush {
  kind: 'resolved'
  workspaceId: string
  sessionId: string
  requestId: string
  /** approved = 用户批准；denied = 用户拒绝；timeout = 内核 120s 默认拒绝；cancelled = 会话关闭 */
  outcome: 'approved' | 'denied' | 'timeout' | 'cancelled'
  decidedBy: 'user' | 'policy' | 'timeout' | 'host'
  /**
   * 0.36.1（清单 C14②）：复查否决原因——在场 = 用户批准返回后会话策略 / 规则已变（等待期间切成
   * readonly 或规则改 deny），宿主复查后未派发（outcome 仍是用户实答；否决事实另落链）。
   */
  veto?: string
}

// —— v0.20.0 提问窗口（ask_user——ZCode AskUserQuestion 全量形借鉴，2026-11-28 三裁决：
// 无限等待 / 聊天流内联卡 / 全量形） ——

/** 提问选项（label 短文案 + description 说明；preview = 选项预览对比框——仅单选合法） */
export interface AskQuestionOption {
  label: string
  description: string
  preview?: string
}

/** 单个提问（header = 卡上短徽标 ≤12 字符；options 缺席 = 纯自由输入问） */
export interface AskQuestion {
  question: string
  header?: string
  options: AskQuestionOption[]
  multiSelect?: boolean
}

/** 提问等待推送（requestId = 宿主铸造 `q:<sessionId>:<n>`——waiter 配对锚点，非 toolCall id） */
export interface QuestionPendingPush {
  kind: 'pending'
  workspaceId: string
  sessionId: string
  requestId: string
  questions: AskQuestion[]
  ts: number
}

/** 提问卡收口推送（批 B / S-03）：answered = 用户作答交回模型；unanswered = 停止回合 / 会话关闭（禁静默代答） */
export interface QuestionResolvedPush {
  kind: 'resolved'
  workspaceId: string
  sessionId: string
  requestId: string
  outcome: 'answered' | 'unanswered'
}

// —— 批 B（0.23.0 / 2026-12-04 会话交互复核 §3）：SessionRuntimeState 目标合同 ——

export type SessionRuntimePhase = 'idle' | 'running' | 'waiting-authz' | 'waiting-question' | 'faulted'

// —— CR-2（0.26.0 / 设计 §6.10）：Run 进度投影 ——

export type RunBudgetKey = 'rounds' | 'steps' | 'wallClock' | 'requests'

export interface RunBudgetCell {
  used: number
  max: number
}

/**
 * 连续执行（Run）的进度投影——运行时快照的可选项（旧宿主缺省无此键）。计数口径与检查点叙事
 * `turn/continuation.progress` 同源（宿主同一套链上派生）：屏面数字 = 链上数字；重开会话后段头与
 * 检查点行从链上回放得到同一组事实。activity 取自最近一条在途请求或运行中的工具卡，零新增模型调用。
 */
export interface RunProgressState {
  runId: string
  /** 当前轮号：执行中 = 本轮序号；两轮之间（续轮排队 / 退避等待）= 即将执行的轮号 */
  round: number
  /** 本轮第几步（实时；请求在途的那一步计入） */
  step: number
  /** Run 累计步数（已落链的请求——一次请求 = 一步） */
  stepsTotal: number
  /** Run 累计工具调用 */
  toolCalls: number
  /** Run 累计成功写操作 */
  writes: number
  /** 本 Run 最近一次 todo_write 的清单（没写过 = null） */
  todo: { done: number; total: number; current: string } | null
  /** 自 Run 起点起到快照时刻（毫秒） */
  elapsedMs: number
  budget: Record<RunBudgetKey, RunBudgetCell>
  /** 当前活动：运行中的工具卡 / 在途模型请求（含回合内压缩的旁路摘要请求）；两者皆无 = null */
  activity: { kind: 'thinking' | 'tool'; label: string; since: number } | null
  /** 空闲时快照整体不带 progress（不设 idle 值） */
  phase: 'thinking' | 'running-tool' | 'awaiting-authz' | 'awaiting-answer' | 'checkpoint'
}

/**
 * 会话运行时快照——回答「现在正在执行什么、排队什么、等待什么、是否故障」（哈希链回答的是
 * 「历史上发生过什么」，两者互补，不互为副本）。宿主注册表为权威：session:open 随返回，
 * 此后仅状态变化时经 push:session-runtime 推送；不持久化、不落链。
 */
export interface SessionRuntimeState {
  workspaceId: string
  sessionId: string
  /**
   * 宿主代次（S-04）：main 每次拉起宿主 +1，经 env 注入宿主。渲染层按 (hostEpoch, rev) 字典序
   * 新者胜——旧代次快照一律忽略；0 = 未注入（裸宿主 / 测试形态）。
   */
  hostEpoch: number
  /** 运行时修订号（宿主进程内每份快照 +1，单调递增） */
  rev: number
  phase: SessionRuntimePhase
  /** 活动回合（busy 时有值；空闲 = null） */
  activeTurnId: string | null
  /** 活动回合开始时刻（ms；空闲 = null） */
  activeSince: number | null
  /** 引导排队（未执行的已落链 user 消息——FIFO 序） */
  queue: Array<{ turnId: string; seq: number; enqueuedAt: number }>
  /**
   * 0.24.0（ZS-1）：队列暂停位——用户停止或内核 error 收口后置位，排队回合不再自动续跑；
   * 【继续队列】（turn:resume）或「入队并继续」（turn:send resumeQueue）解除；队列为空恒 false。
   * 旧宿主缺省键 = 不暂停（向后兼容）。仅在有排队回合时为真——渲染层横幅显隐直接消费。
   */
  queuePaused?: boolean
  /** 在途授权卡（含子链卡——sessionId 为其展示所在的父会话） */
  pendingAuthz: AuthzPendingPush[]
  /** 在途提问卡 */
  pendingQuestions: QuestionPendingPush[]
  /** 连 turnEnd 都无法落链的回合故障（内核可落链的 error 仍走 turnEnd，不进此处）；下回合开始清除 */
  lastFault?: { turnId?: string; code: string; message: string }
  /**
   * CR-2（设计 §6.10）：连续执行的进度投影——有 Run 在跑（含两轮之间的检查点）时才有；空闲 / 只读
   * 回放无此键（旧宿主亦无——渲染层缺省即不显段头与预算面）。不落链不持久：链上事实本体是各检查点
   * 叙事里的 progress，本项是同一套计数的实时值。
   */
  progress?: RunProgressState
  ts: number
}

/** 宿主进程状态推送（批 B / S-04）：exited 带退出码——渲染层清临时态并显示阻塞性故障条 */
export interface HostStatusPush {
  hostEpoch: number
  status: 'starting' | 'ready' | 'exited'
  /** exited：utilityProcess 退出码（不可得 = null） */
  exitCode: number | null
  ts: number
}

/**
 * 0.29.0 批 D（ZS-12）：系统通知点击 → 渲染层打开对应会话（main 侧 Notification 的 click 事件转成
 * 本主题广播；渲染层经 workspaceId 找工作区后走 openSessionById——与会话列表点开同一入口）
 */
export interface NavigateSessionPush {
  workspaceId: string
  sessionId: string
  reason: 'notification-click'
  ts: number
}

/** 0.29.0 批 D（ZS-12）：系统通知请求（渲染层裁决后发 main；main 只负责创建 Notification 与点击回传） */
export interface NotifyShowRequest {
  /** 通知标题（≤80 字符，main 侧截断） */
  title: string
  /** 通知正文（≤200 字符，main 侧截断；路径值不打印） */
  body: string
  workspaceId: string
  sessionId: string
}

/** 0.29.0 批 D（ZS-13）：会话 UI 元数据补丁（置顶 / 归档；缺省键 = 不改） */
export interface SessionMetaPatch {
  pinned?: boolean
  archived?: boolean
}

/** 0.29.0 批 D（ZS-13）：撤销删除回包——restored = 翻回 deleted 标志的会话 id（自身在前，级联子链在后） */
export interface SessionRestoreResult {
  ok: true
  restored: string[]
}

/** 逐问作答（QuestionRespond 通道载荷——selected 命中选项 label；other = 自由输入；note = 附注） */
export interface QuestionAnswerInput {
  selected?: string[]
  other?: string
  note?: string
}

/**
 * T-23：自动更新状态推送（electron-updater 事件 → 渲染层横幅；error 必显——
 * D-V03-4 更新失败 fail-visible，降级手动下载入口 update:open-releases）
 */
export interface UpdateStatusPush {
  state: 'disabled' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'error'
  /** 目标版本（available/downloading/downloaded/not-available） */
  version?: string
  /** 下载进度 0-100（downloading） */
  percent?: number
  /** 错误摘要（error 态——全文展示禁吞） */
  message?: string
  ts: number
}

/** T-RW：RepoWiki 生成进度推送（step: scan→outline→page*→done；aborted/error 终态） */
export interface RepoWikiPush {
  workspaceId: string
  runId: string
  step: 'scan' | 'outline' | 'page' | 'write' | 'done' | 'aborted' | 'error'
  pct: number
  message: string
  pagesDone?: number
  error?: string
}

export interface SessionOpenResult {
  sessionId: string
  workspaceId: string
  exists: boolean
  eventCount: number
  title: string
  /** 当前会话模型（config llm.model 锚点 / model/set 后为会话覆盖值） */
  model: string | null
  /** 模型装配失败原因（alive 句柄；只读回放恒无模型面 = null） */
  modelError?: string | null
  /** 思考档位护栏（alive 句柄 / 打开即恢复句柄；只读回放与假模型桥缺席——选档面数据源，见 reasoning-limits.ts） */
  reasoningLimits?: ReasoningLimitsDTO
  /** 上下文窗口（元数据表/端点声明；null = 渲染层不显示百分比——D-C5） */
  contextWindow?: number | null
  /** 全量回放（R-4：一次批量；此后增量经 IpcPushTopic.SessionEvent）。C8（AD-3）：请求带 afterSeq 时 = 仅 seq > afterSeq 增量段（eventCount 恒 = 链全长） */
  events: SessionEventDTO[]
  /**
   * 批 D（0.23.0 / S-07）：宿主链头 seq（打开时刻已落的最后一条事件；空链 = null）。渲染层据此
   * 判定本地投影是否对齐宿主——有空洞或缺尾则从缺口游标续拉，禁静默拼成假完整链。
   * 缺省（旧宿主 / 测试桥）= 渲染层只按 eventCount 对齐。
   */
  headSeq?: number | null
  /**
   * T-22（D-S6-7）打开即恢复报告（null = 无恢复动作——alive 句柄 / 只读回放 / 干净链）。
   * interruptedTurns = 补记 turnEnd=interrupted 数；syntheticToolResults = 未配对 toolCall
   * 合成 toolResult 数。
   * 1.27.4/0.23.0（S-10）：pendingSteers 更名 pendingAfterRecovery（打开恢复后仍排队的引导数——
   * 不自动重跑）；+notExecutedTurns（恢复前未闭合的用户输入清单——重发数据源，旧链
   * dispatched='unknown' 不猜）。
   */
  recovery?: {
    interruptedTurns: number
    syntheticToolResults: number
    pendingAfterRecovery: number
    notExecutedTurns?: NotExecutedTurn[]
    /** T-K2-4（1.16 K2）：子链恢复报告（仅在发生恢复/断链跳过时携带） */
    childSessions?: { recovered: number; broken: number }
  } | null
  /**
   * 批 B（S-03）：运行时快照——打开即返回在途等待卡 / 活动回合 / 队列（刷新、切会话再回来
   * 不丢作答入口）。仅在会话有活句柄时携带（alive / 打开即恢复）；只读回放（断链 / 已删除）
   * 无运行时面 = 缺省，渲染层按空闲零卡处理。
   */
  runtime?: SessionRuntimeState
  /**
   * 0.36.1（清单 C14②）：宿主当前实际执行的会话策略（活句柄 / 打开即恢复句柄的现值）——渲染层
   * 以此为准；重启后句柄按安全中心默认值重建，链上旧的 session/policy 不代表当前执行策略。
   * 只读回放 / 旧宿主 = 缺省（渲染层回退链上最近一次 session/policy）。
   */
  policy?: SessionPolicyDTO
}

/** 1.27.4/0.23.0（S-10）：恢复报告的未执行输入行（重发为新回合的数据源；turn/dispatch 叙事分类） */
export interface NotExecutedTurn {
  turnId: string
  /** 未闭合回合首个 user 事件 seq（retryOf 锚点） */
  seq: number
  /** 原始用户输入 */
  text: string
  /** yes = 已派发中断；no = 从未派发（排队引导）；unknown = 旧链无叙事（不猜） */
  dispatched: 'yes' | 'no' | 'unknown'
}

export interface TurnSendResult {
  turnId: string
  /** S6（D-S6-3）：true = 执行中引导发出（消息已落链排队，当前 turn 收口后 FIFO 续跑） */
  steer?: boolean
  /**
   * 批 C（0.23.0 / S-06）：回包自带的权威运行时快照（回合开始 / 入队之后的运行时态）。RPC 回包与
   * push:session-runtime 不保证到达序——渲染层两路同走 (hostEpoch, rev) 新者胜，点击到回包之间
   * 的忙态由发送在途标志保持，无需本地推断。旧宿主 / 测试桥缺省 = 渲染层只认推送。
   */
  runtime?: SessionRuntimeState
}

// ── 白盒记忆面（S6；内核 MemoryEntry 镜像——1.15 实查 id/text/tags/createdAt/updatedAt/sourceSession） ──

export interface MemoryEntryDTO {
  id: string
  text: string
  tags?: string[]
  /** 0.12.0（D-V12-8，内核 1.25 Z-5）：类型标注（user/feedback/project/reference——MEMORY_TYPES 四型可裁剪） */
  type?: string
  /** 钩子句（索引行展示面；缺席 = 正文首行截断 fallback） */
  description?: string
  /** 召回触发词（与 tags 并集 = 匹配键面） */
  keywords?: string[]
  createdAt: number
  updatedAt: number
  sourceSession?: string
}

/** 记忆操作请求载荷（write 可缺省 id = 内核派生 mem-*；edit/remove/rollback 以 id 定位） */
export interface MemoryOpRequest {
  workspaceId: string
  sessionId: string
  id?: string
  text?: string
  tags?: string[]
}

// ── T-24：能力库条目（PRD §2 schema v0.3 收窄——不做平台运营字段） ──

export type CapabilityKindDTO = 'expert' | 'skill' | 'kb'
export type CapabilityStatusDTO = 'active' | 'maintain' | 'retired'

export interface CapabilityEntryDTO {
  id: string
  kind: CapabilityKindDTO
  name: string
  version?: string
  author?: string
  tags?: string[]
  /** 规范正文（注入物）——≤ 20,000 字符（超限 fail-visible） */
  spec: string
  status: CapabilityStatusDTO
  createdAt: number
  updatedAt: number
}

/** FR-1：capability:rollback 结果——被回退的栈顶变更 seq + 恢复后的状态（entry = 链上前一状态快照，updatedAt 保留原值；
 *  null = 回退到删除态〔文件移除〕）。连续回滚逐版本回走（链上版本栈 pop 重放同构） */
export interface CapabilityRollbackResultDTO {
  id: string
  fromSeq: number
  entry: CapabilityEntryDTO | null
}

/** FR-1b：版本行 = 链上版本栈重放后的一个状态（rollback 是 pop，不产生新状态；rollbacks 另计） */
export interface CapabilityVersionRowDTO {
  seq: number
  ts: number
  op: 'write' | 'edit' | 'delete'
  present: boolean
  name: string | null
  chars: number | null
  /** present 状态是否有 after 全文（FR-1 之前的旧形态记录 = false → 不可作回滚目标）；absent 状态恒 true */
  snapshot: boolean
}

/** FR-1b：单个条目在当前会话链上的版本栈与可回滚判据（canRollback=false 时 blockedReason 非空，UI 直接显示） */
export interface CapabilityHistoryEntryDTO {
  id: string
  name: string | null
  depth: number
  topSeq: number | null
  topPresent: boolean
  diskPresent: boolean
  diskMatchesTop: boolean
  canRollback: boolean
  blockedReason: string | null
  rollbacks: number
  /** 旧 → 新（重放序） */
  rows: CapabilityVersionRowDTO[]
}

/** FR-1b：capability:history 结果——writable = 会话可续写（活句柄）；false = 只读回放（历史可看、回滚不可用） */
export interface CapabilityHistoryDTO {
  writable: boolean
  entries: CapabilityHistoryEntryDTO[]
}

/** 能力条目请求载荷（write 全量 / edit patch） */
export interface CapabilityEntryInput {
  id: string
  kind: CapabilityKindDTO
  name: string
  version?: string
  author?: string
  tags?: string[]
  spec: string
  status?: CapabilityStatusDTO
}

export interface CapabilityEditPatch {
  name?: string
  kind?: CapabilityKindDTO
  spec?: string
  status?: CapabilityStatusDTO
  version?: string
  author?: string
  tags?: string[]
}

/** SKILL.md 导入逐文件结果（fail-visible——每文件独立 ok/error，禁静默吞） */
export interface CapabilityImportResultRow {
  file: string
  ok: boolean
  id?: string
  name?: string
  chars?: number
  error?: string
}

export interface CapabilityImportResult {
  results: CapabilityImportResultRow[]
}

/** M-8：dialog 交接令牌（pick 产物——main 侧持有 path↔token 映射；渲染层只见 token + 展示用清单） */
export interface CapabilityImportPickResult {
  token: string
  files: string[]
}

/** C4 导入向导预览行（只读——冲突预测 = 盘上已有 id 时带 suffix，执行时以实际消解为准） */
export interface CapabilityImportPreviewRow {
  file: string
  ok: boolean
  id?: string
  name?: string
  chars?: number
  /** 盘上已存在同 id 条目 → 预测 -2/-3 后缀（计划呈现「将新增为」） */
  predictedId?: string
  conflict?: boolean
  error?: string
}

export interface CapabilityImportPreview {
  results: CapabilityImportPreviewRow[]
}

/** C1 工具源热更新状态面（W-4 last-good 快照——loadErrors 显式暴露禁静默吞） */
export interface ToolSourceHotStateDTO {
  /** 开关（缺省关——D-V10-2） */
  enabled: boolean
  /** watcher 故障降级态（true = 热更新已停，主功能不受影响——W-4 能力可降级语义） */
  degraded: boolean
  /** last-good 快照在位（false = 尚无成功提交，会话创建回退急装载） */
  hasSnapshot: boolean
  lastCommitAt: number | null
  /** 最近重建失败/watcher 故障原因（fail-visible 显式暴露） */
  loadErrors: string[]
  /** 当前监听对象标签（诊断呈现） */
  watching: string[]
}

/** C3-B1 受控浏览器设置状态（缺省关 D-V10-2；CDP 端口 = 启动期开关） */
export interface BrowserSettingsDTO {
  enabled: boolean
  /** 本宿主进程启动时已启用（CDP 端口在位） */
  cdpPortActive: boolean
  /** 已启用但本进程启动时未启用（须重启宿主生效） */
  restartRequired: boolean
  cdpPort: number
  /** B-3：截图证据条数（userData/browser-shots/index.json——SecurityView 证据区计数） */
  evidenceCount: number
}

/** OR-A1：关窗保活设置态（缺省关——关闭态 window-all-closed 与现状逐字节一致、托盘不创建） */
export interface KeepAliveDTO {
  enabled: boolean
}

/** OR-A1：宿主优雅收口报告（drainForShutdown——aborted 发起停止数 / closed 级联关闭数 / idle 是否全收口 / timedOut 超时强制） */
export interface ShutdownReportDTO {
  aborted: number
  closed: number
  idle: boolean
  timedOut: boolean
}

/** v0.20 批三 会话/日志存储全局数据根设置态（缺省 null = 各工作区就地 .car/sessions/） */
export interface SessionStorageDTO {
  /** 全局数据根（绝对路径；null = 缺省档——改道仅对新会话生效，存量冻结原地） */
  dataRoot: string | null
  /** 历史数据根（只读扫描在册——改道前旧档会话仍可读/续写，链不断） */
  dataRootHistory: string[]
}

/** B-2（D-B2-4）：HITL 接管推送（接管卡生命周期——detect 建/其余收卡） */
export interface BrowserHitlPush {
  phase: 'detect' | 'resolved' | 'timeout' | 'aborted'
  url: string
  reason?: string
  /** 接管窗口截止时刻（detect 相携带——倒计时展示口径） */
  deadlineTs?: number
}

/** T-25：附件登记行（mode = fulltext 文本全文 / path-ref 路径登记——PRD C-3 双形态） */
export interface AttachmentRowDTO {
  path: string
  mode: 'fulltext' | 'path-ref'
  size: number
  mime: string
}

/** T-FV：预览读取结果（kind 分支渲染面；content 仅 text/csv/html，binary 只给元信息） */
export interface FilePreviewResultDTO {
  /** 绝对路径（相对入参已按工作区 root 解析——渲染层 shell 打开/展示统一用此值） */
  path: string
  kind: FilePreviewKind
  /** 元信息（binary = stat 真值；text/csv/html = 盘面文件大小） */
  size: number
  /** 修改时间（mtimeMs） */
  mtime: number
  /** 内容（fs_read 同管线：已 redact 脱敏 + 256KB 截断；binary 不带键） */
  content?: string
  /** B-3：图片内嵌预览（kind='image'——≤8MB 栅格类 data URL） */
  dataUrl?: string
  truncated?: boolean
  redactedCount?: number
  /** 动作是否已落链（alive 会话 = true；回放/无句柄 = false——界面注记「未落链」） */
  logged: boolean
  /** 规则面命中上下文（decide('read') informational 随叙事——拦截已由 hardReject 同口径承担） */
  tier?: string
  ruleId?: string
}

/** T-FV：打开动作落链结果 */
export interface FileOpenResultDTO {
  ok: true
  logged: boolean
}

// ──────────────── 0.30.0 批 E（ZS-16）：文件变更审查 ───────────────—

/** 文件变更种类（事实源 = 链上 fs_write / fs_delete 的成功结果：写前有备份 = 覆盖；无备份 = 新建） */
export type FileChangeKind = 'create' | 'modify' | 'delete'

/** 还原安全评估（只读判定——file:restore 执行时宿主重验，不信任渲染层缓存） */
export interface FileRestoreAssessment {
  /** safe = 当前盘面恰为该次变更的 after；unsafe = 其后被外部 / 后续修改（默认拒，须逐项强制）；unavailable = 原件不可得；readonly = 会话只读回放 */
  state: 'safe' | 'unsafe' | 'unavailable' | 'readonly'
  reason?: string
  currentExists: boolean
  /** 当前盘面 sha256（文件存在时；不打印路径值） */
  currentSha256: string | null
}

/** file:diff 入参：seq = 该次变更的 toolResult 链 seq（备份记录所在事件） */
export interface FileDiffRequest {
  workspaceId: string
  sessionId: string
  seq: number
}

export interface FileDiffResultDTO {
  /** 模型给出的路径原样（相对工作区或绝对） */
  path: string
  kind: FileChangeKind
  tool: 'fs_write' | 'fs_delete'
  turnId: string
  seq: number
  /** 写前原件（备份件；fs_read 同管线脱敏 + 截断）——新建 / 备份不可得 = null */
  before: string | null
  /** 写后内容（链上 args.content，同脱敏）——删除 = null */
  after: string | null
  /** none = 新建无写前备份；missing = 备份已被淘汰 / 移除；directory = 目录删除整树备份（不在还原范围）；binary = 原件疑似二进制；unreadable = 读取失败 */
  beforeState: 'available' | 'none' | 'missing' | 'directory' | 'binary' | 'unreadable'
  beforeBytes: number | null
  afterBytes: number | null
  /** after 指纹（写入回执 sha256 / 删除前 deletedSha256；老链缺席时可由 content 现算） */
  afterSha256: string | null
  truncated?: boolean
  redactedCount: number
  restore: FileRestoreAssessment
  /** file/diff 叙事是否已落链（alive = true；只读回放 = false） */
  logged: boolean
}

export interface FileRestoreRequest {
  workspaceId: string
  sessionId: string
  seq: number
  /** 不安全还原须显式 true（逐项强制确认）；其它取值一律按非强制处理 */
  forced?: boolean
}

export interface FileRestoreResultDTO {
  ok: true
  path: string
  fromSeq: number
  forced: boolean
  /** 还原前对当前内容的先保后变备份（目标不存在 = 无可保留内容 → null） */
  backup: { path: string; bytes: number } | null
  /** 还原落盘后校验的 sha256（== 原件） */
  restoredSha256: string
  logged: boolean
}

/** T-FV-2：bash 后台任务输出尾部（tail 已过内核 redact 脱敏；输出内容不落链） */
export interface BashOutputResultDTO {
  taskId: string
  running: boolean
  exitCode: number | null
  durationMs: number | null
  tail: string
  /** 输出总量超过环形缓冲上限 = tail 非全量 */
  truncated: boolean
  outputBytes: number
  stopped: boolean
}

/** T-ME：进化候选（op = add 新增 / update 更新 targetId / delete 删除 targetId） */
export interface EvolutionCandidateDTO {
  cid: string
  op: 'add' | 'update' | 'delete'
  targetId?: string
  text: string
  tags?: string[]
  reason: string
}

/** T-ME：进化运行结果（压力 = 确定性派生；usage = 一次性 log 的 usage 事件事实，无则省键禁估算） */
export interface MemoryEvolveResultDTO {
  runId: string
  auto: boolean
  model: string
  pressure: { chars: number; count: number; pct: number }
  candidates: EvolutionCandidateDTO[]
  /** FR-2：四分量（cacheRead / cacheCreation 无事实不带键——禁估算；SSE 无 usage 帧整个 usage 省键） */
  usage?: { input: number; output: number; cacheRead?: number; cacheCreation?: number }
  logged: boolean
}

/** T-ME：候选裁决结果（approve 时 memoryId = 落盘后的记忆 id；delete = targetId 本身） */
export interface MemoryEvolveDecideResultDTO {
  ok: true
  op: 'add' | 'update' | 'delete'
  memoryId?: string
}

/** C7（AD-2）：后台任务完成接回设置（autoWakeup 缺省 false = 徽标提醒档 deny-by-default） */
export interface BashWakeupSettingsDTO {
  version: 1
  updatedAt: number
  autoWakeup: boolean
}

/** T-RW：RepoWiki 页面（正文按需读盘——manifest 只载体量事实） */
export interface RepoWikiPageDTO {
  id: string
  title: string
  chars: number
  md?: string
  /** LX-1（随批 A）：本页聚焦的语料相对路径（大纲 knownFiles 过滤后的原数组，≤20；存量 manifest 无此键 = 页级来源缺失） */
  files?: string[]
  /** LX-1：本页要点一句话（大纲 focus ≤200 字符） */
  focus?: string
  /** LX-1：来源清单（与 files 按 path 一一对应；稳定键 s1..sn 由宿主程序按路径排序赋号——非 LLM 产出） */
  sources?: WikiPageSourceRefDTO[]
  /** LX-4：人工核验记录（manifest 页级可选键——sha 不符自动失效；链上 repo-wiki/verify 为权威源） */
  verified?: RepoWikiPageVerifiedDTO
  /** LX-4：repoWikiGet 派生键（当前盘页正文 sha256——UI 核验按钮入参；不落盘；页缺失 = 缺席） */
  sha256?: string
}

/** LX-4：页级人工核验记录（绑定 pageSha256——页面任何改动致 sha 不等即自动回落「未人工核验」） */
export interface RepoWikiPageVerifiedDTO {
  pageSha256: string
  /** 固化 ISO 时间（同一次核验的状态头文本恒定不变） */
  at: string
  /** 核验人标识（human:user——借 OKF human: 信任级前缀） */
  by: string
}

/**
 * LX-1：页级来源血缘（借 OKF sources 稳定键——键与文件绑定而非数组下标，重排不错位）。
 * sha256 = 生成时该文件经 fs_read 同管线返回的完整语料（脱敏后）内容指纹，供 LX-2 判断「该源是否发生内容变化」；
 * 只对脱敏后文本负责：被 redact 掉的片段变化不改变指纹（宁可漏报脱敏内容变化，不报假变更）。
 */
export interface WikiPageSourceRefDTO {
  /** 稳定来源键（页内 s1, s2, …——生成一次落盘不再重排） */
  id: string
  /** 工作区相对路径（必为该页 files 之一） */
  path: string
  sha256: string
}

/** RW-2（v0.19 C1）：知识回流开关态（per-workspace；缺省关 = 零注入零落链） */
export interface RepoWikiSettingsDTO {
  workspaceId: string
  version: number
  updatedAt: number
  backflowEnabled: boolean
  /** LX-5：AI 按需只读知识工具开关（缺省关——与回流开关独立） */
  knowledgeToolEnabled: boolean
}

/** T-DY：GitHub Releases 发布行（真拉取规范化——draft 不出表） */
export interface DeployReleaseDTO {
  tag: string
  name: string
  publishedAt: string
  prerelease: boolean
  url: string
}

/** T-DY：部署视图数据（appVersion 真值恒回；releases 拉取失败 = null + releasesError 单显） */
export interface DeployInfoDTO {
  appVersion: string
  releases: DeployReleaseDTO[] | null
  releasesError?: string
}

/** T-RW：RepoWiki manifest（userData/repo-wiki/<workspaceId>/manifest.json；repoWikiGet 返回时 pages 随带 md 正文） */
export interface RepoWikiManifestDTO {
  workspaceId: string
  generatedAt: number
  model: string
  durationMs: number
  pages: RepoWikiPageDTO[]
  usage?: { input: number; output: number }
  /** C1（RW-5）：生成基线（滞后对比源——落盘时随 manifest 记；旧 manifest 无此块 = 不报滞后） */
  baseline?: RepoWikiBaselineDTO
  /** C1（RW-5）：滞后对比（repoWikiGet 读取时现算——不持久化不落链；无 baseline = 不带键） */
  stale?: RepoWikiStaleDTO
  /** LX-2（随批 A）：滞后明细（读取时现算；与 stale 同生同灭——无 baseline 不带键；不持久化） */
  staleDetail?: RepoWikiStaleDetailDTO
}

/** C1（RW-5）：生成基线（语料 stats 快照 + gitHead 快捷判锚；非 git = estimated 估算口径） */
export interface RepoWikiBaselineDTO {
  /** git 仓生成时 HEAD（非 git = 不带键） */
  gitHead?: string
  /** true = 非 git 工作区（size+mtime 摘要为「估算」口径） */
  estimated: boolean
  /** 语料文件 stats 快照（相对路径 → size/mtimeMs） */
  files: Record<string, { size: number; mtimeMs: number }>
}

/** C1（RW-5）：滞后对比结果（确定性零 LLM 零副作用） */
export interface RepoWikiStaleDTO {
  /**
   * 变更文件相对路径清单。LX-2（Q-LX2 裁决「改成真实变更集」）起 = 生成语料面内**真实发生内容变化或已删除**的文件
   * （git 提交间 diff + 未提交修改；sha256 对拍剔除仅时间戳变化）；此前口径为「gitHead 前移 = 全语料列变更」（已不保留）。
   * 生成语料面之外的新增/变更文件不计入本字段——见 staleDetail.unmappedFiles。
   */
  files: string[]
  /** true = 估算口径（非 git 工作区，或 git 不可用回退 size+mtime 对比） */
  estimated: boolean
}

/**
 * LX-2（随批 A）：变更集取数口径。
 * git-diff = git 基线在位且取数成功（提交间 diff + 未提交修改；与语料面 stats 对拍取并集——git 对被忽略文件有盲区）；
 * stat-fallback = 无 git 基线（非 git 工作区，本就是估算口径）或 git 取数失败回退（带 fallback: true）。
 */
export type RepoWikiChangeSource = 'git-diff' | 'stat-fallback'

/** LX-2：受影响页面（页级映射——仅列出来源命中的页，按 manifest 页序） */
export interface RepoWikiPageStaleDTO {
  id: string
  title: string
  /** 内容变更的来源文件（git 坐实，或未被 sha256 对拍澄清的 stat 候选） */
  changedSources: string[]
  /** 已删除（盘上缺失）的来源文件 */
  deletedSources: string[]
  /** true = changedSources 全部经 sha256 对拍坐实为内容变更（非仅时间戳抖动） */
  contentConfirmed: boolean
}

/**
 * LX-2：滞后明细（repoWikiGet 读取时现算——不持久化、不落链、零 LLM；无 baseline 的 manifest 不带键）。
 * 三栏正交：affectedPages[].changedSources ⊆ changedTracked；unmappedFiles 与所有 changedSources 无交集。
 */
export interface RepoWikiStaleDetailDTO {
  source: RepoWikiChangeSource
  /** git 基线在位但 git 不可用 / 超时 / 基线提交不可达 → 回退估算口径（UI 明示「回退口径」） */
  fallback?: true
  /** 相对基线发生内容变化的在册文件（工作区相对路径；盘上缺失的归 deletedFiles）——经 sha256 对拍，仅时间戳抖动已剔除 */
  changedTracked: string[]
  /** 生成时不在语料面、当前存在的文件（scanWorkspace 剪枝口径——.git/node_modules/.car 等排除；生成时被预算 / 规则跳过的不算新增） */
  addedFiles: string[]
  /** 基线语料面中、当前已删除的文件 */
  deletedFiles: string[]
  affectedPages: RepoWikiPageStaleDTO[]
  /**
   * 未归入任何页来源清单的变更 / 新增 / 删除文件——可能是新模块或未建模依赖；**不代表其无影响**。
   * missingPageSources = true 时不出（无法断言「不属于某个无来源清单的页」）。
   */
  unmappedFiles: string[]
  /** 有页无来源清单（LX-1 之前生成的 manifest）→ 页级映射不完整：这些页不参与映射，unmappedFiles 不出 */
  missingPageSources: boolean
  /** 无来源清单的页数 */
  missingPageSourceCount: number
  /** sha256 对拍后剔除的「仅时间戳抖动 / 仅脱敏段变化」来源数 */
  clearedCount: number
  /** 清单可能不完整（fail-visible，禁静默截断）：git 未跟踪目录展开触及上限，或目录扫描触及文件数上限 */
  untrackedTruncated?: true
}

/** LX-3（随批 A）：修订记录（当前会话链上一条 repo-wiki/revise 叙事的元数据——不含正文） */
export interface RepoWikiRevisionRowDTO {
  seq: number
  /** 落链时间 */
  ts: number
  /** initial = 首次写入（盘上无前版）；regenerate = 覆盖已有页（含用户手工改过的盘页）；rollback = 回滚补偿 */
  op: 'initial' | 'regenerate' | 'rollback'
  runId: string
  /** 修订前正文字符数 / sha256（initial 缺席） */
  beforeChars?: number
  beforeSha256?: string
  afterChars: number
  afterSha256: string
}

/** LX-3：页版本历史（仅当前会话链——Q-LX3 裁决；不扫其他会话链文件、不建 versions 目录） */
export interface RepoWikiHistoryDTO {
  pageId: string
  /** 当前盘页正文 sha256（页文件缺失 = null） */
  currentSha256: string | null
  /** 盘页内容仍全部有链上留底（= 最近一条修订的 after 或其 before）→ 可回滚；false = 记录后被外部/手工改过——回滚默认拒绝 */
  pristine: boolean
  /** 会话可续写（本进程内有活句柄）= 可回滚；false = 只读回放（未打开 / 断链）——版本历史可查看、回滚不可用 */
  writable: boolean
  rows: RepoWikiRevisionRowDTO[]
}

/** LX-3：单条修订正文（对比视图数据源；before = 该次修订前的盘页正文 = 「还原到修订前」的目标；initial 的 before = null） */
export interface RepoWikiRevisionDTO {
  pageId: string
  seq: number
  op: 'initial' | 'regenerate' | 'rollback'
  before: string | null
  after: string
  beforeSha256: string | null
  afterSha256: string
}

/** LX-3：回滚结果（append-only——回滚是追加一条 op:'rollback' 叙事，不改写已落链事件） */
export interface RepoWikiRollbackResultDTO {
  ok: true
  pageId: string
  fromSeq: number
  /** 本次落链的 rollback 叙事 seq */
  seq: number
  /** 回滚后页正文字符数 */
  chars: number
  /** 回滚后 manifest 页标题 */
  title: string
}

/** LX-4：人工核验结果（链上 repo-wiki/verify 叙事 seq + 固化核验信息） */
export interface RepoWikiVerifyResultDTO {
  ok: true
  pageId: string
  pageSha256: string
  by: string
  at: string
  seq: number
}

/** C2（RW-4）：导出结果（cancelled = 用户未选目录；失败 fail-visible 走错误通道） */
export interface RepoWikiExportResultDTO {
  ok: boolean
  cancelled?: true
  dir?: string
  fileCount?: number
}

/** 会话用量聚合（usage 事件真实值求和；无 usage 的 turn 计入分母不估算——D-S2-4） */
export interface SessionUsageResult {
  /** turnEnd 事件数（turn 总数） */
  turns: number
  /** usage 事件数（= 已采集请求数） */
  requests: number
  /** 出现 usage 事件的 turn 数 */
  turnsWithUsage: number
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  /** 最近一次请求的真实 prompt/completion tokens（ctx-pop「已用」口径） */
  lastInput: number | null
  lastOutput: number | null
  /**
   * S5（D-S5-3 / K-MP-2b）：分段计量事实（provider 真实输出细分）——
   * 无分段能力 provider / 无事实 = 不带键（禁估算，ctx-pop 色条退化单色）
   */
  segments?: { reasoningTokens: number }
  /** 最近一次请求的分段事实（同上——无事实不带键） */
  lastSegments?: { reasoningTokens: number }
  /** turnsWithUsage / turns（turns=0 时 null——禁伪造 100%） */
  coverage: number | null
  /**
   * FR-2（2027-01-02，清单 H21 = A）：演化侧用量只读分项（执行 / 演化分账观测）——聚合链上
   * memory/evolution 叙事携带的 usage（一次性 log 的 usage 事件不进会话总量，此处单列）；
   * 无带 usage 的演化叙事 = 不带键（会话用量 / 进度 / 回合步数逐字节不变）。
   */
  evolution?: { runs: number; input: number; output: number; cacheRead: number; cacheCreation: number }
}

/** 授权门响应载荷（AuthzRespond 通道） */
export type AuthzDecisionInput = 'once' | 'session' | 'deny'

/** Z-7（D-V12-2）：FileViewer 反向感知态（渲染层上报 → main 持态 → userData/viewer-state.json 交接 → host 工具读） */
export interface ViewerStateDTO {
  viewOpen: boolean
  path?: string
  scrollPercent?: number
  selectionText?: string
  selectionChars?: number
  updatedAt: number
}

// ── 文件安全设置面（S3-S2；设计：桌面端文件安全设计.md §5/§8.2） ──────────

export type FileTierDTO = 'allow' | 'ask' | 'deny'

export interface FileRuleDTO {
  id: string
  /** 白名单变量（%USERPROFILE%/%WORKSPACE%/%APPDATA%）或物化绝对路径；尾分隔符 = 目录规则 */
  path: string
  read: FileTierDTO
  write: FileTierDTO
  delete: FileTierDTO
  preset?: boolean
}

export interface FileSecurityState {
  version: number
  updatedAt: number
  rules: FileRuleDTO[]
  /** S4 网络轴：域名/通配/URL 前缀规则（首条命中；未命中 = ask 落人审门） */
  networkRules: NetworkRuleDTO[]
}
export interface NetworkRuleDTO {
  id: string
  pattern: string
  tier: FileTierDTO
}

export interface FileSecuritySetRequest {
  rules: FileRuleDTO[]
}

// ── WB-5（v0.19 C2）：命令安全规则面（bash_run 命令内容三档清单；fileSecurity 面同构） ──────

export type CommandTierDTO = 'allow' | 'ask' | 'deny'
export type CommandPatternKindDTO = 'prefix' | 'regex'

export interface CommandRuleDTO {
  id: string
  /** prefix = 字面（小写/单空格文本对质）；regex = 无旗标 RegExp 源（haystack 已小写归一） */
  pattern: string
  kind: CommandPatternKindDTO
  tier: CommandTierDTO
  note?: string
  preset?: boolean
}

export interface CommandSecurityState {
  version: number
  updatedAt: number
  rules: CommandRuleDTO[]
}

export interface CommandSecuritySetRequest {
  rules: CommandRuleDTO[]
}

// ── 安全中心设置面（S3-S3；设计：桌面端安全中心设计.md §4/§5） ──────────

export type SessionPolicyDTO = 'default' | 'session' | 'readonly'

export interface SecuritySettings {
  version: 1
  updatedAt: number
  /** 新建会话默认策略（「会话内放行」不作出厂默认——deny-by-default 血统） */
  sessionDefaultPolicy: 'default' | 'readonly'
  autoBackup: {
    enabled: boolean
    maxTotalBytes: number
  }
}

export interface SecuritySettingsPatch {
  sessionDefaultPolicy?: 'default' | 'readonly'
  autoBackup?: {
    enabled?: boolean
    maxTotalBytes?: number
  }
}

/**
 * CR-1（0.26.0）：连续执行设置——Run 预算四维 / 检查点间隔 / 无进展止损 / 拒绝熔断 / 自动重试（端侧元数据，不落链）。
 * CR-3：wrapup = 收尾轮开关（有原因码的自动止损之后追加一轮收尾说明；缺省开）。
 */
export interface ContinuationSettingsDTO {
  mode: 'auto' | 'off'
  budget: {
    maxRounds: number
    maxSteps: number
    maxWallClockMs: number
    maxRequests: number
    checkpointEverySteps: number
  }
  stallCheckpoints: number
  denyBudget: number
  maxRetries: number
  wrapup: boolean
  /** VB 批验收器（缺省关）：enabled 开关 / retriesMax 反馈续轮上限（1~3）/ holdMaxMs 边界 hold 兜底上限 */
  acceptance: { enabled: boolean; retriesMax: number; holdMaxMs: number }
}

export interface ContinuationSettingsPatch {
  mode?: 'auto' | 'off'
  budget?: Partial<ContinuationSettingsDTO['budget']>
  stallCheckpoints?: number
  denyBudget?: number
  maxRetries?: number
  wrapup?: boolean
  acceptance?: Partial<ContinuationSettingsDTO['acceptance']>
}

/** VB 批：会话级显式验收契约（Q-VB-6 第 1 级来源；null = 未设，回落工作区默认 .car/GOALS.md） */
export interface AcceptanceSpecGetRequest {
  workspaceId: string
  sessionId: string
}
export interface AcceptanceSpecSetRequest {
  workspaceId: string
  sessionId: string
  /** 契约原文（轻量 Markdown + 可选 YAML 头）；null / 空白 = 清除 */
  spec: string | null
}
export interface AcceptanceSpecResult {
  spec: string | null
}
/** 人工三键之二（第三键【继续执行（带差距）】走普通发消息——sendText） */
export interface AcceptanceRetryRequest {
  workspaceId: string
  sessionId: string
  runId: string
}
export interface AcceptanceRetryResult {
  ok: true
  /** 本次验收调用的确定性键（未起跑——边界不就绪转 hold 时为空串） */
  acceptanceKey: string
}
export interface AcceptanceOverrideRequest {
  workspaceId: string
  sessionId: string
  runId: string
  reason?: string
}
export interface AcceptanceOverrideResult {
  ok: true
  /** acceptance/overridden 叙事 seq */
  seq: number
}
/** VB2 批二：工作区级独立验收开关（文件类契约来源——技能随附 / 工作区默认 GOALS.md——须该工作区显式开启才生效；会话显式契约不受此开关约束） */
export interface AcceptanceWsGetRequest {
  workspaceId: string
}
export interface AcceptanceWsSetRequest {
  workspaceId: string
  enabled: boolean
}
export interface AcceptanceWsResult {
  enabled: boolean
}

/** DL 批：交付登记条目（DL-1；与 host-core deliveryStore 的 DeliveryEntry 同形） */
export interface DeliveryEntryDTO {
  deliveryId: string
  surfaceId: string
  chatKey: string
  sessionId: string
  workspaceId?: string
  runId: string
  turnId?: string
  createdAt: number
  state: 'pending' | 'delivered' | 'gave-up' | 'expired'
  attempts: number
  lastResult?: 'sent' | 'failed' | 'unknown'
  settledAt?: number
  note?: string
}
export interface DeliveryRegisterRequest {
  workspaceId: string
  sessionId: string
  /** Run id（= 首个回合的 turnId） */
  runId: string
  turnId?: string
  surfaceId: string
  chatKey: string
}
/** 失效：给出的字段全部匹配（AND）的 pending 条目置 expired；至少给一个字段 */
export interface DeliveryExpireRequest {
  surfaceId?: string
  chatKey?: string
  sessionId?: string
  runId?: string
  note: string
}
export interface DeliverySettingsDTO {
  version: 1
  updatedAt: number
  /** Run 结束后把终态文字推到桌面通知（缺省关） */
  desktopNotify: boolean
}
/** push:delivery 载荷 */
export interface DeliveryPush {
  workspaceId?: string
  sessionId: string
  title: string
  body: string
}

export interface SessionSetPolicyRequest {
  workspaceId: string
  sessionId: string
  policy: SessionPolicyDTO
}

// ── 插件/MCP 装载面 + doctor/端点（S4） ──
/** 登记行（H-3 指纹钉：sha256 = 登记时入口文件字节——装载时重算比对，不一致拒绝） */
export interface PluginRegistrationDTO {
  id: string
  file: string
  manifest: unknown
  sha256: string
}
export interface PluginStateDTO {
  id: string
  name: string | null
  version: string | null
  status: 'loaded' | 'failed'
  tools: string[]
  error?: string
  /** C14①（0.36.1）：签名门 warn 档放行的未签名横幅（在场 = 未验签装载——面板与 doctor 透出） */
  warning?: string
}
export interface McpServerStateDTO {
  serverId: string
  transport: 'stdio' | 'http'
  status: 'connected' | 'failed'
  url: string | null
  tools: string[]
  error?: string
}
export interface DoctorRowDTO {
  label: string
  ok: boolean
  detail: string
}
export interface ModelMetaDTO {
  contextWindow: number
  thinking: 'none' | 'model-level'
  label: string
}
/** K5-F：端点模型条目（一 URL 多模型——Claude Code 式；首条 = 装配锚点） */
export interface EndpointModelDTO {
  id: string
  contextWindow: number | null
}
export interface EndpointMetaDTO {
  /** K6-ME：端点槽 id（宿主 models:meta 内存态不带 id——可选） */
  id?: string
  baseUrl: string
  /** K5-D（V2）：适配器族声明；缺省 openai-compat（存量语义——anthropic 网关有了端点路线） */
  adapterId: 'openai-compat' | 'anthropic'
  /** K5-F：模型列表（≥1；首条 = 锚点）。旧端点面（单 model/contextWindow）读侧折叠为单条列表 */
  models: EndpointModelDTO[]
}
/** K6-ME：端点列表项（存储槽必有 id——与宿主 models:meta 内存态的无 id 形态区分） */
export interface EndpointListItemDTO extends EndpointMetaDTO {
  id: string
}
/** K6-ME：端点列表（设置页多端点编辑面——activeId 指向当前装配目标槽） */
export interface EndpointListDTO {
  endpoints: EndpointListItemDTO[]
  activeId: string | null
}
/** S5（D-S5-4）：模型菜单池端点项（car.config modelPool——无池 = 空数组） */
export interface PoolMemberDTO {
  id: string
  baseUrl: string
  model: string
  adapterId: 'openai-compat' | 'anthropic'
}

// ── 审计报告 / 取证包（S3-S4） ────────────────────────────────────────────

export interface AuditChainStatus {
  intact: boolean
  /** 断链定位（内核 verifyChain 单点真值）；intact = null */
  brokenAt: number | null
}

export interface AuditReport {
  sessionId: string
  eventCount: number
  /** 事件全集（载入面读盘——链事实本体，与渲染层推送同构） */
  events: SessionEventDTO[]
  chain: AuditChainStatus
  /** 撕裂尾（崩溃半行被丢弃的显性报告） */
  tornTail: boolean
  encoding: 'plain' | 'zstd'
}

export interface AuditExportResult {
  ok: boolean
  /** 导出目录（userData/exports/<sessionId>-<ts>） */
  dir: string
  files: string[]
  eventCount: number
  /** 读回重验：逐文件 SHA-256 + manifest 对拍 */
  verify: { ok: boolean; brokenFile: string | null }
  /** 读回重验：载入面链校验（恒 true——失败即 throw 隔离导出目录） */
  chainIntact: boolean
}

/** H2-2：harness 现态只读投影 DTO（结构镜像内核 HarnessSurface；shared 零内核依赖）。
 *  装配快照三键恒在；六组 harness 面按需出现（缺席而非 null）；指纹 = 规范化 JSON sha256。 */
export interface HarnessSurfaceDTO {
  plugins: { name: string; inject: string[]; state: string; effects: number; effectLabels: string[]; provides: string[] }[]
  services: { name: string; provider: string }[]
  pending: string[]
  prompt?: { source: string; fingerprint: string; redactedCount: number }
  tools?: { name: string; sideEffect: string; fingerprint: string; redactedCount: number }[]
  authz?: { capabilities: string[]; fingerprint: string }
  memory?: { budgetChars: number; entryCount: number; indexDrift: number }
  subagents?: { types: string[] }
  policy?: { compactionFingerprint: string | null; continuationFingerprint: string | null }
  redactedCount?: number
}

// ── 计量聚合（S3-S5；计量设计 §4.6 口径——金额未同步 = null 禁 0 禁估算） ──────────

export interface MeteringDayBar {
  day: string
  input: number
  output: number
  cacheRead: number
  cost: number | null
}
export interface MeteringModelRow {
  model: string
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  requests: number
  cost: number | null
}
export interface MeteringTurnRow {
  sessionId: string
  ts: number
  turnId: string
  model: string | null
  input: number
  output: number
  cacheRead: number
  cacheCreation: number
  requests: number
  cost: number | null
  /** 关联能力列：turn 内工具集合（关联呈现，不跨能力求和——计量设计 §4.4） */
  tools: string[]
}
export interface MeteringSummary {
  generatedAt: number
  /** false = 渲染层「价目未同步」横幅（禁金额伪造） */
  priceSynced: boolean
  cards: {
    today: { input: number; output: number; cacheRead: number; cost: number | null }
    cacheHitRate: number | null
    usageCoverage: number | null
    turnsWithoutUsage: number
    /** 网关未回执 usage 的 turn（内核 turnEnd.usageMissing 尾键——1.18.2 R-K7-2）；≤ turnsWithoutUsage，差值 = 无模型请求 turn */
    usageMissingTurns: number
  }
  dailyBars: MeteringDayBar[]
  byModel: MeteringModelRow[]
  turns: MeteringTurnRow[]
  /** C5（DB-5）：按会话链细分（bot 维——主链/forkedFrom 子链谱系；仅在宿主提供谱系面时携带） */
  byChain?: MeteringChainRow[]
  /** 解析失败跳过的会话告警（fail-visible 显性化） */
  warnings: string[]
}

/** C5（DB-5）：按会话链计量行（usage 事实按 sessionId 聚合——链级归属天然存在，事件本体无归属字段） */
export interface MeteringChainRow {
  sessionId: string
  /** 谱系（main = 主链 / forked = forkedFrom 子链——session:list 同源索引） */
  lineage: 'main' | 'forked'
  /** 该链出现过的模型（multi-model 链如实并列——禁归一） */
  models: string[]
  input: number
  output: number
  cacheRead: number
  requests: number
  /** 链内任一 fact 缺价目 = null（禁部分现算混算——byModel 同口径） */
  cost: number | null
}

/** 各通道请求载荷（宿主 dispatch 校验面） */
export interface IpcRequestMap {
  [IpcChannel.HostProbe]: undefined
  [IpcChannel.WorkspacePick]: undefined
  [IpcChannel.WorkspaceRegister]: { path: string }
  [IpcChannel.WorkspaceList]: undefined
  [IpcChannel.SessionCreate]: { workspaceId: string }
  [IpcChannel.SessionList]: { workspaceId: string }
  [IpcChannel.SessionSearch]: { workspaceId: string; query: string }
  [IpcChannel.WorkspaceListFiles]: { workspaceId: string; query?: string }
  [IpcChannel.WorkspaceFsList]: { workspaceId: string; dirPath: string; cursor?: string; limit?: number }
  [IpcChannel.WorkspaceSearchFiles]: { workspaceId: string; query: string; limit?: number; contentSearch?: boolean }
  [IpcChannel.WorkspaceGitEvidence]: { workspaceId: string }
  // C8（AD-3）：afterSeq 提供时 = 仅返回 seq > afterSeq 增量段（游标装载——eventCount 恒 = 链全长）
  [IpcChannel.SessionOpen]: { workspaceId: string; sessionId: string; afterSeq?: number }
  [IpcChannel.TurnSend]: { workspaceId: string; sessionId: string; text: string; memoryInject?: boolean; retryOf?: { turnId: string; seq: number } }
  // 0.23.0（S-01/#3）：expectedTurnId = 渲染层推断的运行中回合（宿主锚定校验——不符不误停新回合）
  [IpcChannel.TurnAbort]: { workspaceId: string; sessionId: string; expectedTurnId?: string }
  [IpcChannel.AuthzRespond]: { workspaceId: string; sessionId: string; requestId: string; decision: AuthzDecisionInput; note?: string }
  /** v0.20.0 提问窗口作答（answers 与 pending.questions 按序对齐——逐问 selected/other/note） */
  [IpcChannel.QuestionRespond]: { workspaceId: string; sessionId: string; requestId: string; answers: QuestionAnswerInput[] }
  [IpcChannel.FileviewerReport]: ViewerStateDTO
  [IpcChannel.SessionUsage]: { workspaceId: string; sessionId: string }
  [IpcChannel.SessionRename]: { workspaceId: string; sessionId: string; title: string }
  [IpcChannel.SessionFork]: { workspaceId: string; sessionId: string; upToSeq?: number }
  [IpcChannel.SessionDelete]: { workspaceId: string; sessionId: string }
  [IpcChannel.SessionSetMeta]: { workspaceId: string; sessionId: string; patch: SessionMetaPatch }
  [IpcChannel.SessionRestore]: { workspaceId: string; sessionId: string }
  [IpcChannel.NotifyShow]: NotifyShowRequest
  [IpcChannel.SessionSetModel]: { workspaceId: string; sessionId: string; model: string; contextWindow?: number; reasoningEffort?: 'off' | 'low' | 'medium' | 'high' }
  [IpcChannel.SessionCompact]: { workspaceId: string; sessionId: string }
  [IpcChannel.MemoryList]: { workspaceId: string }
  [IpcChannel.MemoryWrite]: MemoryOpRequest
  [IpcChannel.MemoryEdit]: MemoryOpRequest
  [IpcChannel.MemoryRemove]: MemoryOpRequest
  [IpcChannel.MemoryRollback]: MemoryOpRequest
  [IpcChannel.MemoryEvolve]: { workspaceId: string; sessionId: string; auto?: boolean }
  [IpcChannel.MemoryEvolveDecide]: { workspaceId: string; sessionId: string; runId: string; cid: string; approve: boolean; feedback?: string }
  [IpcChannel.MemoryEvolveMode]: { workspaceId: string; mode: 'manual' | 'auto' }
  [IpcChannel.PersonalizationGet]: undefined
  [IpcChannel.PersonalizationSet]: { toneStyle?: string; customPrompt?: string; addressName?: string; personaText?: string }
  // WB-2：用户级画像（全局 userData 态——无 workspace 维度；entries 全量替换规范化补 id）
  [IpcChannel.UserProfileGet]: undefined
  [IpcChannel.UserProfileSet]: { enabled?: boolean; entries?: Array<{ id?: string; kind: 'profile' | 'convention'; text: string; updatedAt?: number }> }
  // C7（AD-2）：接回设置（全局 userData 态——无 workspace 维度）
  [IpcChannel.BashWakeupGet]: undefined
  [IpcChannel.BashWakeupSet]: { autoWakeup: boolean }
  [IpcChannel.RepoWikiGet]: { workspaceId: string }
  [IpcChannel.RepoWikiGenerate]: { workspaceId: string; sessionId: string }
  [IpcChannel.RepoWikiStop]: { workspaceId: string }
  // C2（RW-4）：dir 由 main 侧对话框注入（渲染层载荷不含 dir——防任意目录写）
  [IpcChannel.RepoWikiExport]: { workspaceId: string; sessionId: string; dir: string }
  /** LX-3（随批 A）：页版本历史 / 单条修订正文 / 回滚——落链承载 = 活跃会话（版本记录只在当前会话链） */
  [IpcChannel.RepoWikiHistory]: { workspaceId: string; sessionId: string; pageId: string }
  [IpcChannel.RepoWikiRevision]: { workspaceId: string; sessionId: string; pageId: string; seq: number }
  [IpcChannel.RepoWikiRollback]: { workspaceId: string; sessionId: string; pageId: string; fromSeq: number }
  /** LX-4（随批 B）：人工回源核验——pageSha256 = 调用方看到的内容 sha（TOCTOU 对拍） */
  [IpcChannel.RepoWikiVerify]: { workspaceId: string; sessionId: string; pageId: string; pageSha256: string }
  [IpcChannel.DeployInfo]: undefined
  [IpcChannel.CapabilityList]: { workspaceId: string }
  [IpcChannel.CapabilityWrite]: { workspaceId: string; sessionId: string; entry: CapabilityEntryInput }
  [IpcChannel.CapabilityEdit]: { workspaceId: string; sessionId: string; id: string; patch: CapabilityEditPatch }
  [IpcChannel.CapabilityDelete]: { workspaceId: string; sessionId: string; id: string }
  /** FR-1b：补齐 FR-1 漏登记的 rollback 请求形（类型面 only，运行时零变化）+ 新增只读版本读模型 */
  [IpcChannel.CapabilityRollback]: { workspaceId: string; sessionId: string; id: string; toSeq?: number }
  [IpcChannel.CapabilityHistory]: { workspaceId: string; sessionId: string }
  [IpcChannel.CapabilityRefAdd]: { workspaceId: string; sessionId: string; refId: string }
  [IpcChannel.CapabilityRefRemove]: { workspaceId: string; sessionId: string; refId: string }
  [IpcChannel.RepoWikiSettingsGet]: { workspaceId: string }
  [IpcChannel.RepoWikiSettingsSet]: { workspaceId: string; backflowEnabled?: boolean; knowledgeToolEnabled?: boolean }
  [IpcChannel.WikiPageRefAdd]: { workspaceId: string; sessionId: string; pageId: string }
  [IpcChannel.WikiPageRefRemove]: { workspaceId: string; sessionId: string; pageId: string }
  [IpcChannel.CapabilityImportPick]: undefined
  [IpcChannel.CapabilityImport]: { workspaceId: string; sessionId: string; token: string }
  [IpcChannel.CapabilityImportPreview]: { workspaceId: string; sessionId: string; token: string }
  [IpcChannel.ToolSourceHotGet]: undefined
  [IpcChannel.ToolSourceHotSet]: { enabled: boolean }
  [IpcChannel.BrowserGet]: undefined
  [IpcChannel.BrowserSet]: { enabled: boolean }
  [IpcChannel.KeepAliveGet]: undefined
  [IpcChannel.KeepAliveSet]: { enabled: boolean }
  [IpcChannel.HostShutdown]: { timeoutMs?: number }
  [IpcChannel.BrowserClearData]: { cookies?: boolean; cache?: boolean }
  [IpcChannel.BrowserFocus]: undefined
  [IpcChannel.BrowserRevokeGrants]: undefined
  [IpcChannel.BrowserClearEvidence]: undefined
  [IpcChannel.AttachmentPick]: undefined
  [IpcChannel.AttachmentAdd]: { workspaceId: string; sessionId: string; paths: string[] }
  [IpcChannel.AttachmentRemove]: { workspaceId: string; sessionId: string; path: string }
  [IpcChannel.FilePreview]: { workspaceId: string; sessionId: string; path: string }
  [IpcChannel.FileOpen]: { workspaceId: string; sessionId: string; path: string; how: 'system' | 'browser' }
  [IpcChannel.FileShellOpen]: { path: string; how: 'system' | 'browser' }
  [IpcChannel.FileReveal]: { path: string }
  [IpcChannel.FileDiff]: FileDiffRequest
  [IpcChannel.FileRestore]: FileRestoreRequest
  [IpcChannel.SubagentKill]: { workspaceId: string; sessionId: string; subagentId: string }
  [IpcChannel.BashOutput]: { workspaceId: string; sessionId: string; taskId: string }
  [IpcChannel.BashKill]: { workspaceId: string; sessionId: string; taskId: string }
  [IpcChannel.FileSecurityGet]: undefined
  [IpcChannel.FileSecuritySet]: FileSecuritySetRequest
  [IpcChannel.FileSecurityReset]: undefined
  [IpcChannel.CommandSecurityGet]: undefined
  [IpcChannel.CommandSecuritySet]: CommandSecuritySetRequest
  [IpcChannel.CommandSecurityReset]: undefined
  [IpcChannel.SessionStorageGet]: undefined
  [IpcChannel.SessionStorageSet]: { dataRoot: string | null }
  [IpcChannel.SessionStoragePick]: undefined
  [IpcChannel.SecuritySettingsGet]: undefined
  [IpcChannel.SecuritySettingsSet]: { patch: SecuritySettingsPatch }
  [IpcChannel.ContinuationSettingsGet]: undefined
  [IpcChannel.ContinuationSettingsSet]: { patch: ContinuationSettingsPatch }
  [IpcChannel.AcceptanceSpecGet]: AcceptanceSpecGetRequest
  [IpcChannel.AcceptanceSpecSet]: AcceptanceSpecSetRequest
  [IpcChannel.AcceptanceRetry]: AcceptanceRetryRequest
  [IpcChannel.AcceptanceOverride]: AcceptanceOverrideRequest
  [IpcChannel.AcceptanceWsGet]: AcceptanceWsGetRequest
  [IpcChannel.AcceptanceWsSet]: AcceptanceWsSetRequest
  [IpcChannel.DeliveryRegister]: DeliveryRegisterRequest
  [IpcChannel.DeliveryExpire]: DeliveryExpireRequest
  [IpcChannel.DeliveryList]: undefined
  [IpcChannel.DeliverySettingsGet]: undefined
  [IpcChannel.DeliverySettingsSet]: { patch: { desktopNotify?: boolean } }
  [IpcChannel.SessionSetPolicy]: SessionSetPolicyRequest
  [IpcChannel.BackupOpenDir]: undefined
  [IpcChannel.OpenExternalUrl]: { url: string }
  [IpcChannel.AuditReport]: { workspaceId: string; sessionId: string }
  [IpcChannel.AuditExport]: { workspaceId: string; sessionId: string }
  [IpcChannel.GovernanceHarness]: { workspaceId: string; sessionId: string }
  [IpcChannel.MeteringSummary]: { workspaceId: string }
  [IpcChannel.PluginsList]: undefined
  [IpcChannel.PluginsPick]: undefined
  [IpcChannel.PluginsAdd]: { file: string; manifest: { name: string; version: string } }
  [IpcChannel.PluginsRemove]: { id: string }
  [IpcChannel.McpList]: { workspaceId: string }
  [IpcChannel.DoctorRun]: { workspaceId?: string }
  [IpcChannel.ModelsMeta]: { workspaceId?: string }
  [IpcChannel.CredentialsKeyPush]: { baseUrl: string; model?: string; key: string; contextWindow?: number } | { clear: true }
  [IpcChannel.CredentialsSave]: { endpointId?: string; baseUrl: string; key?: string; adapterId?: 'openai-compat' | 'anthropic'; models: Array<{ id: string; contextWindow?: number }> }
  [IpcChannel.CredentialsMeta]: undefined
  [IpcChannel.CredentialsClear]: undefined
  [IpcChannel.CredentialsList]: undefined
  [IpcChannel.CredentialsRemove]: { id: string }
  [IpcChannel.CredentialsActivate]: { id: string }
  [IpcChannel.UpdateCheck]: undefined
  [IpcChannel.UpdateDownload]: undefined
  [IpcChannel.UpdateInstall]: undefined
  [IpcChannel.UpdateOpenReleases]: undefined
}

// ── 渲染层可见 API 面（preload 经 contextBridge 暴露为 window.car） ────────

export interface CarBridge {
  probe(): Promise<HostProbeResult>
  /** 打开系统目录选择器；用户取消返回 null */
  pickAndRegisterWorkspace(): Promise<WorkspaceInfo | null>
  registerWorkspaceByPath(path: string): Promise<WorkspaceInfo>
  listWorkspaces(): Promise<WorkspaceInfo[]>
  createSession(workspaceId: string): Promise<SessionInfo>
  listSessions(workspaceId: string): Promise<SessionInfo[]>
  /** 0.34.0 P1-6：会话内容搜索（标题/id 之外的内容命中——Host 扫链上 user/assistant 正文） */
  searchSessionContent(workspaceId: string, query: string): Promise<SessionSearchResult>
  /** 0.34.0 P1-7：@ 文件/目录引用的工作区候选（只读列举，相对路径，限深限量） */
  listWorkspaceFiles(workspaceId: string, query?: string): Promise<WorkspaceListFilesResult>
  workspaceFsList(workspaceId: string, dirPath: string, cursor?: string, limit?: number): Promise<FsListResultDTO>
  workspaceSearchFiles(workspaceId: string, query: string, opts?: { limit?: number; contentSearch?: boolean }): Promise<FileSearchResultDTO>
  /** OR-B3（清单 H16）：git 证据面（只读；非 git 工作区 = not-git，git 失败 = unavailable 带 git 原话） */
  workspaceGitEvidence(workspaceId: string): Promise<GitEvidenceDTO>
  /** C8（AD-3）：afterSeq 提供时 = 仅装载 seq > afterSeq 增量段（渲染层持投影缓存游标——首装全量） */
  openSession(workspaceId: string, sessionId: string, afterSeq?: number): Promise<SessionOpenResult>
  /**
   * 1.27.4/0.23.0（S-10）：retryOf = 重发为新回合（来源回合锚点——宿主校验来源收口态）。
   * 0.24.0（ZS-1）：resumeQueue = 队列处于暂停态时「入队并继续」（解除暂停并按落链序续跑）；
   * 缺省 = 入队后保持暂停（渲染层先给确认——不静默清空、不静默续跑）。
   * 0.24.0（ZS-3）：retryOf 校验扩展——来源回合须为 interrupted / error / max-tokens 收口。
   */
  sendTurn(
    workspaceId: string,
    sessionId: string,
    text: string,
    memoryInject?: boolean,
    retryOf?: { turnId: string; seq: number },
    resumeQueue?: boolean,
  ): Promise<TurnSendResult>
  /** 0.23.0（S-01）：expectedTurnId = 渲染层推断的运行中回合；settled = 宿主锚定裁决（aborted/alreadySettled/activeChanged） */
  abortTurn(workspaceId: string, sessionId: string, expectedTurnId?: string): Promise<{ ok: boolean; settled: 'aborted' | 'alreadySettled' | 'activeChanged' }>
  /** 0.24.0（ZS-1）：继续已暂停的队列——resumed = 本次续跑的排队回合数（执行中调用只解除暂停，收口后自然接续） */
  turnResume(workspaceId: string, sessionId: string): Promise<{ ok: true; resumed: number }>
  /**
   * 0.24.0（ZS-2）：撤回一条从未派发的排队消息（seq = 被撤回 user 事件锚点）。失败 = 内核校验原码透传
   * （CAR-E-RETRACT-NOTFOUND / -CLOSED / -DISPATCHED / -DUPLICATE / -COMPACTED）或钉旧内核不可用。
   */
  turnRetract(workspaceId: string, sessionId: string, turnId: string, reason?: string): Promise<{ ok: true; retracted: true; seq: number }>
  /** Z-7（D-V12-2）：FileViewer 反向感知上报（渲染层 → main 单向；main 持态防抖写 viewer-state.json） */
  fileviewerReport(state: ViewerStateDTO): Promise<{ ok: boolean }>
  respondAuthz(workspaceId: string, sessionId: string, requestId: string, decision: AuthzDecisionInput, note?: string): Promise<{ outcome: string }>
  /** v0.20.0 提问窗口作答（requestId 来自 QuestionPendingPush；成功 = waiter 收答，工具回执落链） */
  questionRespond(workspaceId: string, sessionId: string, requestId: string, answers: QuestionAnswerInput[]): Promise<{ ok: true }>
  sessionUsage(workspaceId: string, sessionId: string): Promise<SessionUsageResult>
  renameSession(workspaceId: string, sessionId: string, title: string): Promise<SessionInfo>
  /** Z-1（0.13.0 / D-Z13-1~3）：会话内分叉——upToSeq 缺省 = 整链（会话头入口）；成功后子会话已落盘 + 索引登记（标题 ⎇ 后缀 + forkedFrom） */
  sessionFork(workspaceId: string, sessionId: string, upToSeq?: number): Promise<{ childSessionId: string; migrated: number }>
  deleteSession(workspaceId: string, sessionId: string): Promise<void>
  /** 0.29.0 批 D（ZS-13）：置顶 / 归档（索引面；运行中归档宿主拒绝 fail-visible） */
  setSessionMeta(workspaceId: string, sessionId: string, patch: SessionMetaPatch): Promise<SessionInfo>
  /** 0.29.0 批 D（ZS-13）：撤销删除（翻回 deleted 标志含级联子链 + session/restore 叙事） */
  restoreSession(workspaceId: string, sessionId: string): Promise<SessionRestoreResult>
  /** 0.29.0 批 D（ZS-12）：系统通知（main 侧 Notification；点击回 push:navigate-session） */
  notifyShow(req: NotifyShowRequest): Promise<{ ok: boolean; error?: string }>
  setSessionModel(workspaceId: string, sessionId: string, model: string, contextWindow?: number, reasoningEffort?: 'off' | 'low' | 'medium' | 'high'): Promise<void>
  /** S5（D-S5-2）：立即压缩（append-only compact 事件；无区间 = CAR-E-COMPACT-NORANGE fail-visible） */
  compactNow(workspaceId: string, sessionId: string): Promise<{ seq: number; compactedUpTo: number; compactedEvents: number }>
  // —— S6：白盒记忆面（K-MEM-1 消费面）——
  /** 记忆列表（只读，无会话可查；updatedAt 降序） */
  memoryList(workspaceId: string): Promise<MemoryEntryDTO[]>
  /** 创建（id 缺省内核派生；需活跃会话——无句柄 = 宿主显式拒绝） */
  memoryWrite(workspaceId: string, sessionId: string, input: { id?: string; text: string; tags?: string[]; type?: string; description?: string; keywords?: string[] }): Promise<MemoryEntryDTO>
  /** 修改（需活跃会话） */
  memoryEdit(workspaceId: string, sessionId: string, id: string, text: string, tags?: string[], meta?: { type?: string | null; description?: string; keywords?: string[] }): Promise<MemoryEntryDTO>
  /** 删除（需活跃会话） */
  memoryRemove(workspaceId: string, sessionId: string, id: string): Promise<void>
  /** 回滚（undo 栈单步；返回 null = 已回退到删除态） */
  memoryRollback(workspaceId: string, sessionId: string, id: string): Promise<MemoryEntryDTO | null>
  /** T-ME：进化运行（LLM 直调——候选落链 + usage 计量） */
  memoryEvolve(workspaceId: string, sessionId: string, auto?: boolean): Promise<MemoryEvolveResultDTO>
  /** T-ME：候选复核裁决（approve = 落盘落链；reject = feedback 留痕） */
  memoryEvolveDecide(workspaceId: string, sessionId: string, runId: string, cid: string, approve: boolean, feedback?: string): Promise<MemoryEvolveDecideResultDTO>
  /** T-ME：进化模式同步（端侧偏好 → 宿主 workspace 内存态） */
  memoryEvolveMode(workspaceId: string, mode: 'manual' | 'auto'): Promise<{ ok: true; mode: 'manual' | 'auto' }>
  /** T-MP：个性化设置（端侧偏好——get 读当前，set 部分更新 fail-visible；实时跟随） */
  personalizationGet(): Promise<{ version: 1; updatedAt: number; toneStyle: string; customPrompt: string; addressName: string; personaText: string }>
  personalizationSet(patch: { toneStyle?: string; customPrompt?: string; addressName?: string; personaText?: string }): Promise<{ version: 1; updatedAt: number; toneStyle: string; customPrompt: string; addressName: string; personaText: string }>
  /** WB-2：长期记忆（userData 级跨工作区——get 读当前，set 部分更新 fail-visible；实时跟随） */
  userProfileGet(): Promise<{ version: 1; updatedAt: number; enabled: boolean; entries: Array<{ id: string; kind: 'profile' | 'convention'; text: string; updatedAt: number }> }>
  userProfileSet(patch: { enabled?: boolean; entries?: Array<{ id?: string; kind: 'profile' | 'convention'; text: string; updatedAt?: number }> }): Promise<{ version: 1; updatedAt: number; enabled: boolean; entries: Array<{ id: string; kind: 'profile' | 'convention'; text: string; updatedAt: number }> }>
  /** T-RW：RepoWiki（get 读 manifest；generate 即时返回 runId；stop 置取消旗标） */
  repoWikiGet(workspaceId: string): Promise<RepoWikiManifestDTO | null>
  repoWikiGenerate(workspaceId: string, sessionId: string): Promise<{ runId: string }>
  repoWikiStop(workspaceId: string): Promise<{ ok: true }>
  /** C2（RW-4）：导出（main 侧目录对话框 → 宿主白名单写盘 + repo-wiki/export 落链；需活跃会话承载） */
  repoWikiExport(workspaceId: string, sessionId: string): Promise<RepoWikiExportResultDTO>
  /** LX-3（随批 A）：页版本历史（当前会话链上的修订记录元数据；pristine=false = 盘页在记录后被外部改过） */
  repoWikiHistory(workspaceId: string, sessionId: string, pageId: string): Promise<RepoWikiHistoryDTO>
  /** LX-3：单条修订的 before/after 正文（「还原到此版」= 恢复该条 before） */
  repoWikiRevision(workspaceId: string, sessionId: string, pageId: string, seq: number): Promise<RepoWikiRevisionDTO>
  /** LX-3：回滚（先上链 rollback 叙事 → 再原子写回 + manifest 同步；盘页被外部改过 = 拒绝覆盖） */
  repoWikiRollback(workspaceId: string, sessionId: string, pageId: string, fromSeq: number): Promise<RepoWikiRollbackResultDTO>
  /** LX-4（随批 B）：人工回源核验（pageSha256 与盘页实际 sha 不一致 = 拒绝并提示刷新重核） */
  repoWikiVerify(workspaceId: string, sessionId: string, pageId: string, pageSha256: string): Promise<RepoWikiVerifyResultDTO>
  // —— C7（AD-2）：后台任务完成接回设置（自动唤醒缺省关 deny-by-default） ——
  bashWakeupGet(): Promise<BashWakeupSettingsDTO>
  bashWakeupSet(autoWakeup: boolean): Promise<BashWakeupSettingsDTO>
  /** T-RW：生成进度订阅（按 workspaceId 过滤——多工作区并行） */
  onRepoWiki(cb: (p: RepoWikiPush) => void): () => void
  /** T-DY：部署视图数据（真拉取——main 侧 https） */
  deployInfo(): Promise<DeployInfoDTO>
  // —— T-24：能力库条目面（能力库视图 + 引用菜单） ——
  /** 条目列表（只读；损坏条目经 warnings 显性化） */
  capabilityList(workspaceId: string): Promise<{ entries: CapabilityEntryDTO[]; warnings: string[] }>
  /** 新建条目（需活跃会话——CRUD 落链承载） */
  capabilityWrite(workspaceId: string, sessionId: string, entry: CapabilityEntryInput): Promise<CapabilityEntryDTO>
  capabilityEdit(workspaceId: string, sessionId: string, id: string, patch: CapabilityEditPatch): Promise<CapabilityEntryDTO>
  capabilityDelete(workspaceId: string, sessionId: string, id: string): Promise<void>
  /** FR-1：撤销当前会话链上最近一次变更（toSeq 可选 = 显式锚定该变更的 seq，防竞态回滚错对象） */
  capabilityRollback(workspaceId: string, sessionId: string, id: string, toSeq?: number): Promise<CapabilityRollbackResultDTO>
  /** FR-1b：版本读模型（只读，零落链）——当前会话链上有过变更的全部 id（含已删除）；writable=false = 只读回放不可回滚 */
  capabilityHistory(workspaceId: string, sessionId: string): Promise<CapabilityHistoryDTO>
  /** 引用/撤销（选中即落链；撤销 = 补偿事件） */
  capabilityRefAdd(workspaceId: string, sessionId: string, refId: string): Promise<void>
  capabilityRefRemove(workspaceId: string, sessionId: string, refId: string): Promise<void>
  // —— RW-2（v0.19 C1）：RepoWiki 知识回流开关 + @页面引用 ——
  /** 读回流开关（per-workspace；缺省关） */
  repoWikiSettingsGet(workspaceId: string): Promise<RepoWikiSettingsDTO>
  /** 设回流 / 知识工具开关（部分更新——未传键保留现值；显式开关；改设置已开会话下一 turn 生效） */
  repoWikiSettingsSet(workspaceId: string, patch: { backflowEnabled?: boolean; knowledgeToolEnabled?: boolean }): Promise<RepoWikiSettingsDTO>
  /** 页面引用/撤销（显式引用形态——选中即落链，零自动召回） */
  wikiPageRefAdd(workspaceId: string, sessionId: string, pageId: string): Promise<void>
  wikiPageRefRemove(workspaceId: string, sessionId: string, pageId: string): Promise<void>
  // —— SKILL.md 导入互认（能力库视图导入入口） ——
  /** 系统文件选择器（多选 .md；用户取消 = null）；M-8：返回 main 侧 dialog 交接令牌 + 展示用清单 */
  capabilityImportPick(): Promise<CapabilityImportPickResult | null>
  /** 逐文件解析→写盘→capability/write 叙事（imported:true）；逐文件结果 fail-visible；M-8：只收 pick 令牌 */
  capabilityImport(workspaceId: string, sessionId: string, token: string): Promise<CapabilityImportResult>
  /** C4 导入向导：只读预览（解析 + id 冲突预测——零写盘零落链；执行走 capabilityImport）；M-8：只收 pick 令牌 */
  capabilityImportPreview(workspaceId: string, sessionId: string, token: string): Promise<CapabilityImportPreview>
  // —— C1：工具源热更新（缺省关 D-V10-2；Set 即时生效） ——
  toolSourceHotGet(): Promise<ToolSourceHotStateDTO>
  toolSourceHotSet(enabled: boolean): Promise<ToolSourceHotStateDTO>
  // —— C3-B1：受控浏览器（main 侧；缺省关；Set 重启宿主生效） ——
  browserGet(): Promise<BrowserSettingsDTO>
  browserSet(enabled: boolean): Promise<BrowserSettingsDTO>
  // —— OR-A1：关窗保活（main 侧；缺省关；Set 即时生效——创建/销毁托盘） ——
  keepAliveGet(): Promise<KeepAliveDTO>
  keepAliveSet(enabled: boolean): Promise<KeepAliveDTO>
  /** OR-A1：宿主优雅收口（main 退出路径独占调用；渲染层不直接调） */
  hostShutdown(timeoutMs?: number): Promise<ShutdownReportDTO>
  browserClearData(cookies: boolean, cache: boolean): Promise<{ ok: boolean; cleared: string[] }>
  // —— v0.20 批三：会话/日志存储全局数据根（Set 即时生效于新会话——存量冻结原地，无需重启） ——
  sessionStorageGet(): Promise<SessionStorageDTO>
  sessionStorageSet(dataRoot: string | null): Promise<SessionStorageDTO>
  /** 系统目录选择器选数据根（用户取消 = null） */
  sessionStoragePick(): Promise<string | null>
  /** B-2：前置受控浏览器窗口（main 侧按 title 找窗——show + focus） */
  browserFocus(): Promise<{ ok: boolean }>
  /** B-2 §4.7：清除浏览器网络授权记录（宿主 revoke——派发前重查即失效） */
  browserRevokeGrants(): Promise<{ ok: boolean }>
  /** B-3：清除截图证据（userData/browser-shots 整目录——返回刷新后浏览器设置态含 evidenceCount） */
  browserClearEvidence(): Promise<BrowserSettingsDTO>
  /** B-2：HITL 接管卡订阅（detect/resolved/timeout/aborted） */
  onBrowserHitl(cb: (p: BrowserHitlPush) => void): () => void
  // —— T-25：附件面（选择器 = main 侧 dialog；登记/撤销落链） ——
  /** 系统文件选择器（多选；用户取消 = null） */
  attachmentPick(): Promise<string[] | null>
  /** 附件登记（工作区外/拒绝规则路径 fail-visible） */
  attachmentAdd(workspaceId: string, sessionId: string, paths: string[]): Promise<AttachmentRowDTO[]>
  attachmentRemove(workspaceId: string, sessionId: string, path: string): Promise<void>
  /**
   * 0.26.0 批 C：拖拽 / 粘贴文件取磁盘路径（webUtils.getPathForFile——Electron 44 已移除 File.path）。
   * 纯桥面、不经 IPC 通道（渲染层零 electron / require，gates.spec 红线）。取不到（非磁盘文件，如剪贴板
   * 截图）= 空串，调用方须显式列出跳过项，禁静默丢。
   */
  pathForFile(file: unknown): string
  /** T-FV：文件查看器——受限预览读取（fs_read 同管线；alive 会话落 file/preview 叙事） */
  filePreview(workspaceId: string, sessionId: string, path: string): Promise<FilePreviewResultDTO>
  /** T-FV：打开动作落链（shell 成功后由渲染层调用——宿主只管叙事） */
  fileOpen(workspaceId: string, sessionId: string, path: string, how: 'system' | 'browser'): Promise<FileOpenResultDTO>
  /** T-FV：系统打开（main 侧 shell；可执行扩展拒绝面） */
  fileShellOpen(path: string, how: 'system' | 'browser'): Promise<{ ok: boolean; error?: string }>
  fileReveal(path: string): Promise<{ ok: boolean; error?: string }>
  /** 0.30.0 批 E（ZS-16）：变更 diff（写前备份件 ↔ 链上 content；含还原安全评估） */
  fileDiff(workspaceId: string, sessionId: string, seq: number): Promise<FileDiffResultDTO>
  /** 0.30.0 批 E（ZS-16）：安全还原（当前 hash == 链上 after；不一致须 forced:true 逐项强制；先保后变 + file/restore 叙事） */
  fileRestore(workspaceId: string, sessionId: string, seq: number, forced?: boolean): Promise<FileRestoreResultDTO>
  /** T-FV-2：停止子代理（manager.kill 自落 subagent/kill 链） */
  killSubagent(workspaceId: string, sessionId: string, subagentId: string): Promise<{ ok: true; subagentId: string; note: string }>
  /** T-FV-2：bash 后台任务输出尾部（读取面已脱敏） */
  bashOutput(workspaceId: string, sessionId: string, taskId: string): Promise<BashOutputResultDTO>
  /** T-FV-2：停止 bash 后台任务 */
  bashKill(workspaceId: string, sessionId: string, taskId: string): Promise<{ ok: true; taskId: string; note: string }>
  // —— S3：文件安全设置面（安全中心页） ——
  fileSecurityGet(): Promise<FileSecurityState>
  fileSecuritySet(payload: { version: number; rules: FileRuleDTO[]; networkRules: NetworkRuleDTO[] }): Promise<FileSecurityState>
  fileSecurityReset(): Promise<FileSecurityState>
  // —— WB-5（v0.19 C2）：命令安全规则面（安全中心页） ——
  commandSecurityGet(): Promise<CommandSecurityState>
  commandSecuritySet(payload: { version: number; rules: CommandRuleDTO[] }): Promise<CommandSecurityState>
  commandSecurityReset(): Promise<CommandSecurityState>
  // —— S3：安全中心设置（默认策略 + 备份开关/上限） ——
  securitySettingsGet(): Promise<SecuritySettings>
  securitySettingsSet(patch: SecuritySettingsPatch): Promise<SecuritySettings>
  // —— CR-1：连续执行设置 ——
  continuationSettingsGet(): Promise<ContinuationSettingsDTO>
  continuationSettingsSet(patch: ContinuationSettingsPatch): Promise<ContinuationSettingsDTO>
  // —— VB 批：会话级显式验收契约 + 人工三键 ——
  acceptanceSpecGet(workspaceId: string, sessionId: string): Promise<AcceptanceSpecResult>
  /** 坏形态（YAML 头无法解析）fail-visible 拒绝——不存一份无法验收的契约 */
  acceptanceSpecSet(workspaceId: string, sessionId: string, spec: string | null): Promise<AcceptanceSpecResult>
  acceptanceRetry(workspaceId: string, sessionId: string, runId: string): Promise<AcceptanceRetryResult>
  acceptanceOverride(workspaceId: string, sessionId: string, runId: string, reason?: string): Promise<AcceptanceOverrideResult>
  // —— VB2 批二：工作区级独立验收开关 ——
  acceptanceWsGet(workspaceId: string): Promise<AcceptanceWsResult>
  acceptanceWsSet(workspaceId: string, enabled: boolean): Promise<AcceptanceWsResult>
  // —— DL 批：交付登记 / 失效 / 查询 + 交付设置 ——
  deliveryRegister(req: DeliveryRegisterRequest): Promise<DeliveryEntryDTO>
  deliveryExpire(req: DeliveryExpireRequest): Promise<{ expired: number }>
  deliveryList(): Promise<DeliveryEntryDTO[]>
  deliverySettingsGet(): Promise<DeliverySettingsDTO>
  deliverySettingsSet(patch: { desktopNotify?: boolean }): Promise<DeliverySettingsDTO>
  onDelivery(cb: (p: DeliveryPush) => void): () => void
  setSessionPolicy(workspaceId: string, sessionId: string, policy: SessionPolicyDTO): Promise<{ ok: boolean; policy: SessionPolicyDTO }>
  openBackupDir(): Promise<{ ok: boolean; error?: string }>
  /** H-1：外链打开（main 侧 shell.openExternal——仅 http/https；主窗口导航全拦后的唯一出口） */
  openExternalUrl(url: string): Promise<{ ok: boolean; error?: string }>
  // —— S4：插件/MCP 装载面（只读呈现）；H-3：pick = main 侧 dialog；登记行带指纹钉 ——
  pluginsPick(): Promise<string | null>
  pluginsList(): Promise<{ registrations: PluginRegistrationDTO[]; states: PluginStateDTO[] }>
  pluginsAdd(file: string, manifest: { name: string; version: string }): Promise<{ registrations: PluginRegistrationDTO[]; states: PluginStateDTO[] }>
  pluginsRemove(id: string): Promise<{ registrations: PluginRegistrationDTO[]; states: PluginStateDTO[] }>
  mcpList(workspaceId: string): Promise<{ states: McpServerStateDTO[]; tools: Array<{ name: string; declaredSideEffect: 'readonly' | 'write' }> }>
  // —— S4-S2：doctor / 模型元数据 / 自定义端点 ——
  doctorRun(workspaceId?: string): Promise<{ rows: DoctorRowDTO[] }>
  modelsMeta(workspaceId?: string): Promise<{ meta: Record<string, ModelMetaDTO>; endpoint: EndpointMetaDTO | null; pool: PoolMemberDTO[] }>
  credentialsSave(payload: { endpointId?: string; baseUrl: string; key?: string; adapterId?: 'openai-compat' | 'anthropic'; models: Array<{ id: string; contextWindow?: number }> }): Promise<EndpointMetaDTO>
  credentialsMeta(): Promise<EndpointMetaDTO | null>
  credentialsClear(): Promise<unknown>
  /** K6-ME（多端点）：列表（各槽 id/baseUrl/adapter/models——不含 Key）+ activeId */
  credentialsList(): Promise<EndpointListDTO>
  /** K6-ME（多端点）：删除槽；删 active 时装配跟随剩余第一项或清空 */
  credentialsRemove(id: string): Promise<{ ok: boolean; activeId: string | null }>
  /** K6-ME（多端点）：切换 active（main 推该槽 key-push——新会话生效）；返回切后 active meta */
  credentialsActivate(id: string): Promise<EndpointMetaDTO>
  // —— S3-S4：审计报告 / 取证导出（审计页） ——
  auditReport(workspaceId: string, sessionId: string): Promise<AuditReport>
  auditExport(workspaceId: string, sessionId: string): Promise<AuditExportResult>
  /** H2-2：harness 现态只读投影（审计页 harness 面） */
  governanceHarness(workspaceId: string, sessionId: string): Promise<HarnessSurfaceDTO>
  // —— S3-S5：计量汇总（仪表盘计量区） ——
  meteringSummary(workspaceId: string): Promise<MeteringSummary>
  // —— 推送订阅（返回退订函数；preload 内持 ipcRenderer，渲染层零逃逸） ——
  onSessionEvent(cb: (p: SessionEventPush) => void): () => void
  /** 流式增量订阅（1.19.0——发送后不空等的实时执行呈现；不落链，assistant 事件到达即收口） */
  onSessionDelta(cb: (p: SessionDeltaPush) => void): () => void
  onAuthzPending(cb: (p: AuthzPendingPush) => void): () => void
  /** v0.20.0 提问窗口等待推送订阅（ask_user 挂起即推——渲染层内联卡数据源） */
  onQuestionPending(cb: (p: QuestionPendingPush) => void): () => void
  onAuthzResolved(cb: (p: AuthzResolvedPush) => void): () => void
  /** 批 B（S-03）：提问卡收口订阅（answered / unanswered——渲染层据此清卡，不再依赖任意 turnEnd） */
  onQuestionResolved(cb: (p: QuestionResolvedPush) => void): () => void
  /** 批 B（S-03）：会话运行时快照订阅（宿主权威——等待卡 / 活动回合 / 队列；按 (hostEpoch, rev) 新者胜） */
  onSessionRuntime(cb: (r: SessionRuntimeState) => void): () => void
  /** 批 B（S-04）：宿主进程状态订阅（starting / ready / exited——exited 清临时态 + 阻塞性故障条） */
  onHostStatus(cb: (p: HostStatusPush) => void): () => void
  // —— T-23：自动更新（main 侧能力；状态经 onUpdateStatus 推送） ——
  checkUpdate(): Promise<void>
  downloadUpdate(): Promise<void>
  installUpdate(): Promise<void>
  openReleases(): Promise<void>
  onUpdateStatus(cb: (p: UpdateStatusPush) => void): () => void
  /** 0.29.0 批 D（ZS-12）：系统通知点击 → 打开对应会话（与会话列表点开同一入口 openSessionById） */
  onNavigateSession(cb: (p: NavigateSessionPush) => void): () => void
  onDelivery(cb: (p: DeliveryPush) => void): () => void
}
