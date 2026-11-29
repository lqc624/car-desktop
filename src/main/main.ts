/**
 * 主进程入口（Electron 胶水薄壳——宿主逻辑全部在 host-core，见 D-S1-1）
 *
 * 安全基线四件套（立项书 R-D4，S1 骨架一次到位）：
 *  1. contextIsolation: true（显式声明，不依赖默认值口径漂移）
 *  2. nodeIntegration: false
 *  3. preload 白名单桥（preload.cjs 仅映射 ipc-contract.ts 契约通道）
 *  4. sandbox: true（preload 受限集：contextBridge + ipcRenderer）
 * CSP 由 renderer index.html meta 承载（file:// 形态）。
 *
 * 宿主进程 = utilityProcess（R-D3）：main.cjs 只做窗口/生命周期/IPC 转发。
 * S2：请求/响应（ipcMain.handle ↔ reqId 映射）+ 推送转发（宿主 push → 全部窗口
 * webContents.send，主题白名单 = IpcPushTopic）。
 */
import { app, BrowserWindow, dialog, ipcMain, shell, session, utilityProcess } from 'electron'
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { activateEndpoint, clearEndpoint, listEndpoints, loadEndpointMeta, removeEndpoint, revealEndpointKey, saveEndpoint } from './credentials.ts'
import { checkForUpdates, downloadUpdate, initUpdater, installUpdate, openReleases } from './updater.ts'
import { IpcChannel, IpcPushTopic, type IpcPushTopicName, type ViewerStateDTO, type WorkspaceInfo } from '../shared/ipc-contract.ts'
import { isExecutableOpenBlocked } from '../shared/file-preview.ts'
import { fetchReleases } from './deployInfo.ts'
import { createBrowserStore } from '../host-core/browserStore.ts'
import { createSessionStorageStore } from '../host-core/sessionStorageStore.ts'
import { BROWSER_CDP_PORT } from '../host-core/browserTasks.ts'
import { clearEvidence, readShotIndex } from '../host-core/evidence.ts'

const HOST_TIMEOUT_MS = 20_000

// 验收缝：CAR_USER_DATA_OVERRIDE = 隔离 userData（终验/多实例并行——正式形态不设置走默认档）
if (process.env.CAR_USER_DATA_OVERRIDE) app.setPath('userData', process.env.CAR_USER_DATA_OVERRIDE)

// ── C3-B1：受控浏览器（提案模块 A——缺省关 D-V10-2；main 进程窗口面） ─────────────
const browserStore = createBrowserStore(app.getPath('userData'))
const browserEnabledAtBoot = browserStore.get().browserEnabled
// CDP 端口 = 启动期开关（Chromium 缺省仅绑 loopback；设置切换后须重启宿主生效——Get 面 restartRequired 标注）
if (browserEnabledAtBoot) app.commandLine.appendSwitch('remote-debugging-port', String(BROWSER_CDP_PORT))

const browserTargetFile = (): string => path.join(app.getPath('userData'), 'browser-target.json')

// ── v0.20 批三：会话/日志存储全局数据根（main 与宿主共读 userData/session-storage.json；Set 即时生效于新会话） ──
const sessionStorageStore = createSessionStorageStore(app.getPath('userData'))

// ── Z-7 反向感知（D-V12-2，0.12.0）：FileViewer 态持面 ─────────────────────────
// main 是唯一写者（browser-target.json 同款文件交接——host=utilityProcess 不能直调 main）：
// 渲染层上报（ipc 单向）→ main 持态 + 防抖 300ms 原子写 userData/viewer-state.json →
// host 工具 fileviewer_get_view 读态（readonly）。文件 = 交接投影非事实源，坏态读侧降级。
const viewerStateFile = (): string => path.join(app.getPath('userData'), 'viewer-state.json')
let viewerState: ViewerStateDTO = { viewOpen: false, updatedAt: 0 }
let viewerWriteTimer: ReturnType<typeof setTimeout> | null = null

function writeViewerStateFile(): void {
  try {
    const file = viewerStateFile()
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(viewerState), 'utf8')
    renameSync(tmp, file)
  } catch (e) {
    console.error('[main] viewer-state 写盘失败（交接投影半态由下次上报自愈）：', e instanceof Error ? e.message : e)
  }
}

/** 受控 BrowserWindow 创建（partition persist:car-browser——Q-B4 单分片；登录态落盘持久复用 T-B2）；
 *  target 发现文件 = debugger.getTargetInfo（targetId 跨导航稳定——host 侧主路径发现源）。
 *  B-2（D-B2-6）：拆出 createControlledWindow 可复用体——need-window 中继重建与启动挂载同源 */
async function createControlledWindow(): Promise<void> {
  const win = new BrowserWindow({
    width: 980,
    height: 760,
    show: true,
    title: 'CAR 受控浏览器',
    webPreferences: {
      partition: 'persist:car-browser',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  const writeTarget = async (): Promise<void> => {
    try {
      win.webContents.debugger.attach()
      const info = (await win.webContents.debugger.sendCommand('Target.getTargetInfo')) as { targetInfo?: { targetId?: string } }
      const targetId = info.targetInfo?.targetId
      if (targetId) {
        writeFileSync(browserTargetFile(), JSON.stringify({ targetId, cdpPort: BROWSER_CDP_PORT, at: Date.now() }, null, 2), 'utf8')
      }
    } catch (e) {
      console.error('[main] browser-target 发现文件写入失败：', e instanceof Error ? e.message : e)
    }
  }
  void writeTarget()
  win.webContents.on('did-navigate', () => void writeTarget())
  win.on('closed', () => {
    try { rmSync(browserTargetFile(), { force: true }) } catch { /* 收口容错 */ }
  })
  await win.loadURL('about:blank')
}

/** B-2（D-B2-6）：受控窗口按 title 查找（focus 重建判定共用——零耦合 title 标记） */
function findControlledWindow(): BrowserWindow | null {
  return BrowserWindow.getAllWindows().find((w) => w.title === 'CAR 受控浏览器') ?? null
}

/**
 * B-2（D-B2-6）：受控窗口按需重建（push:browser-need-window 中继触发——宿主 target 发现失败）。
 * 幂等：在窗即返（并发护栏 §4.3 ≤2——首版单实例）；CDP 端口 = 启动期开关，未启用态重建无意义
 * （重建后仍不可发现——不动作由宿主 findTarget 超时报错 fail-visible）。
 */
function ensureControlledBrowserWindow(): void {
  if (!browserEnabledAtBoot || process.env.CAR_SMOKE === '1') return
  if (findControlledWindow()) return
  console.error('[main] browser 受控窗口重建（need-window 中继——宿主 target 发现失败）')
  void createControlledWindow()
}

/**
 * B-2（D-B2-6）：孤儿收割——上一宿主运行遗留的陈旧发现文件清理（崩溃路径 'closed' 不触发）。
 * 陈旧 targetId 指向已死 ws → host findTarget 主路径反复命中死连接；收割后兜底 /json/list 或
 * 重建路径可接管。控制面无链——console 留痕（D-V10-W1 差异登记）。
 */
function reapOrphanBrowserTarget(): void {
  try {
    if (existsSync(browserTargetFile())) {
      rmSync(browserTargetFile(), { force: true })
      console.error('[main] browser 孤儿收割：陈旧 browser-target.json 已清理（上一运行遗留）')
    }
  } catch (e) {
    console.error('[main] browser 孤儿收割失败：', e instanceof Error ? e.message : e)
  }
}

function browserStateDTO(): { enabled: boolean; cdpPortActive: boolean; restartRequired: boolean; cdpPort: number; evidenceCount: number } {
  return {
    enabled: browserStore.get().browserEnabled,
    cdpPortActive: browserEnabledAtBoot,
    restartRequired: browserStore.get().browserEnabled && !browserEnabledAtBoot,
    cdpPort: BROWSER_CDP_PORT,
    // B-3：截图证据计数（userData/browser-shots/index.json——缺目录 = 0 正常态）
    evidenceCount: readShotIndex(app.getPath('userData')).length,
  }
}

let hostProc: ReturnType<typeof utilityProcess.fork> | null = null
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
let reqSeq = 0

function ensureHost(): ReturnType<typeof utilityProcess.fork> {
  if (hostProc) return hostProc
  hostProc = utilityProcess.fork(path.join(__dirname, 'host-entry.cjs'), [], {
    serviceName: 'car-host',
    // 宿主 stderr/stdout 显式接管：宿主崩溃原因必须可见（此前默认形态下崩溃零线索）
    stdio: 'pipe',
    // D-S1-4：工作区索引/后续加密凭据落 userData；smoke 形态下 main 已重定向到临时目录
    env: { ...process.env, CAR_USER_DATA: app.getPath('userData') },
  })
  hostProc.stdout?.on('data', (d: Buffer) => console.log('[host:out]', String(d).trimEnd()))
  hostProc.stderr?.on('data', (d: Buffer) => console.error('[host:err]', String(d).trimEnd()))
  hostProc.on('message', (raw: unknown) => {
    const msg = raw as { reqId?: number; result?: unknown; error?: string; push?: boolean; topic?: string; payload?: unknown }
    // S2 推送面：宿主 emit → 全部窗口广播（主题白名单校验——非契约主题丢弃）
    if (msg?.push === true) {
      if (typeof msg.topic !== 'string' || !Object.values(IpcPushTopic).includes(msg.topic as IpcPushTopicName)) return
      // B-2（D-B2-6）：受控窗口重建触发——main 侧动作主题（广播前拦截执行，渲染层无订阅者）
      if (msg.topic === IpcPushTopic.BrowserNeedWindow) {
        ensureControlledBrowserWindow()
        return
      }
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(msg.topic, msg.payload)
      }
      return
    }
    if (typeof msg?.reqId !== 'number' || !pending.has(msg.reqId)) return
    const p = pending.get(msg.reqId)!
    pending.delete(msg.reqId)
    if (msg.error) p.reject(new Error(msg.error))
    else p.resolve(msg.result)
  })
  hostProc.on('exit', () => {
    // 宿主进程退出：所有在途请求 fail-visible（禁悬挂）
    hostProc = null
    for (const [, p] of pending) p.reject(new Error('CAR-E-DESKTOP: 宿主进程退出（在途请求中止）'))
    pending.clear()
  })
  return hostProc
}

function callHost<T>(channel: string, payload?: unknown): Promise<T> {
  const hp = ensureHost()
  const reqId = ++reqSeq
  return new Promise<T>((resolve, reject) => {
    pending.set(reqId, { resolve: resolve as (v: unknown) => void, reject })
    hp.postMessage({ reqId, channel, payload })
    setTimeout(() => {
      if (pending.has(reqId)) {
        pending.delete(reqId)
        reject(new Error(`CAR-E-DESKTOP: 宿主响应超时（${channel}，>${HOST_TIMEOUT_MS}ms）`))
      }
    }, HOST_TIMEOUT_MS)
  })
}

function registerIpc(): void {
  ipcMain.handle(IpcChannel.HostProbe, () => callHost(IpcChannel.HostProbe))

  // Z-7（D-V12-2）：FileViewer 反向感知上报——main 持态 + 防抖 300ms 原子写（纯 main 侧面，不经宿主）
  ipcMain.handle(IpcChannel.FileviewerReport, (_event, state: ViewerStateDTO) => {
    if (!state || typeof state !== 'object') return { ok: false }
    viewerState = {
      viewOpen: state.viewOpen === true,
      ...(typeof state.path === 'string' ? { path: state.path } : {}),
      ...(typeof state.scrollPercent === 'number' && Number.isFinite(state.scrollPercent) ? { scrollPercent: state.scrollPercent } : {}),
      ...(typeof state.selectionText === 'string' && state.selectionText.length ? { selectionText: state.selectionText.slice(0, 2000), selectionChars: Math.min(state.selectionText.length, 2000) } : {}),
      updatedAt: typeof state.updatedAt === 'number' ? state.updatedAt : Date.now(),
    }
    if (viewerWriteTimer) clearTimeout(viewerWriteTimer)
    viewerWriteTimer = setTimeout(writeViewerStateFile, 300)
    return { ok: true }
  })

  // 系统目录选择器属 main 侧能力（host-core 零 Electron 纪律）；选中后转宿主装载校验
  ipcMain.handle(IpcChannel.WorkspacePick, async (event): Promise<WorkspaceInfo | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(win!, {
      title: '选择工作区文件夹（将装载/校验 car.config.ts）',
      properties: ['openDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    return callHost<WorkspaceInfo>(IpcChannel.WorkspaceRegister, { path: picked.filePaths[0] })
  })

  ipcMain.handle(IpcChannel.WorkspaceRegister, (_event, payload: { path: string }) =>
    callHost<WorkspaceInfo>(IpcChannel.WorkspaceRegister, payload),
  )
  ipcMain.handle(IpcChannel.WorkspaceList, () => callHost<WorkspaceInfo[]>(IpcChannel.WorkspaceList))
  ipcMain.handle(IpcChannel.SessionCreate, (_event, payload: { workspaceId: string }) =>
    callHost(IpcChannel.SessionCreate, payload),
  )
  ipcMain.handle(IpcChannel.SessionList, (_event, payload: { workspaceId: string }) =>
    callHost(IpcChannel.SessionList, payload),
  )
  ipcMain.handle(IpcChannel.SessionOpen, (_event, payload: { workspaceId: string; sessionId: string }) =>
    callHost(IpcChannel.SessionOpen, payload),
  )
  ipcMain.handle(IpcChannel.TurnSend, (_event, payload: { workspaceId: string; sessionId: string; text: string }) =>
    callHost(IpcChannel.TurnSend, payload),
  )
  ipcMain.handle(IpcChannel.TurnAbort, (_event, payload: { workspaceId: string; sessionId: string }) =>
    callHost(IpcChannel.TurnAbort, payload),
  )
  ipcMain.handle(
    IpcChannel.AuthzRespond,
    (_event, payload: { workspaceId: string; sessionId: string; requestId: string; decision: 'once' | 'session' | 'deny' }) =>
      callHost(IpcChannel.AuthzRespond, payload),
  )
  // v0.20.0 提问窗口作答（ask_user——F-P1 教训：preload/main/host 三层 handler 必须成对注册）
  ipcMain.handle(
    IpcChannel.QuestionRespond,
    (_event, payload: { workspaceId: string; sessionId: string; requestId: string; answers: unknown[] }) =>
      callHost(IpcChannel.QuestionRespond, payload),
  )
  ipcMain.handle(IpcChannel.SessionUsage, (_event, payload: { workspaceId: string; sessionId: string }) =>
    callHost(IpcChannel.SessionUsage, payload),
  )
  ipcMain.handle(IpcChannel.SessionRename, (_event, payload: { workspaceId: string; sessionId: string; title: string }) =>
    callHost(IpcChannel.SessionRename, payload),
  )
  ipcMain.handle(IpcChannel.SessionFork, (_event, payload: { workspaceId: string; sessionId: string; upToSeq?: number }) =>
    callHost(IpcChannel.SessionFork, payload),
  )
  ipcMain.handle(IpcChannel.SessionDelete, (_event, payload: { workspaceId: string; sessionId: string }) =>
    callHost(IpcChannel.SessionDelete, payload),
  )
  ipcMain.handle(IpcChannel.SessionSetModel, (_event, payload: { workspaceId: string; sessionId: string; model: string }) =>
    callHost(IpcChannel.SessionSetModel, payload),
  )
  // —— S5：立即压缩（内核 applyCompaction——append-only compact 事件） ——
  ipcMain.handle(IpcChannel.SessionCompact, (_event, payload: unknown) => callHost(IpcChannel.SessionCompact, payload))
  // —— S6：白盒记忆面（K-MEM-1 消费面——写操作落链承载 = 活跃会话，D-S6-1） ——
  ipcMain.handle(IpcChannel.MemoryList, (_event, payload: unknown) => callHost(IpcChannel.MemoryList, payload))
  ipcMain.handle(IpcChannel.MemoryWrite, (_event, payload: unknown) => callHost(IpcChannel.MemoryWrite, payload))
  ipcMain.handle(IpcChannel.MemoryEdit, (_event, payload: unknown) => callHost(IpcChannel.MemoryEdit, payload))
  ipcMain.handle(IpcChannel.MemoryRemove, (_event, payload: unknown) => callHost(IpcChannel.MemoryRemove, payload))
  ipcMain.handle(IpcChannel.MemoryRollback, (_event, payload: unknown) => callHost(IpcChannel.MemoryRollback, payload))
  // —— T-24/T-25：能力库条目面 + 附件面（宿主通道透传） ——
  ipcMain.handle(IpcChannel.CapabilityList, (_event, payload: unknown) => callHost(IpcChannel.CapabilityList, payload))
  ipcMain.handle(IpcChannel.CapabilityWrite, (_event, payload: unknown) => callHost(IpcChannel.CapabilityWrite, payload))
  ipcMain.handle(IpcChannel.CapabilityEdit, (_event, payload: unknown) => callHost(IpcChannel.CapabilityEdit, payload))
  ipcMain.handle(IpcChannel.CapabilityDelete, (_event, payload: unknown) => callHost(IpcChannel.CapabilityDelete, payload))
  ipcMain.handle(IpcChannel.CapabilityRefAdd, (_event, payload: unknown) => callHost(IpcChannel.CapabilityRefAdd, payload))
  ipcMain.handle(IpcChannel.CapabilityRefRemove, (_event, payload: unknown) => callHost(IpcChannel.CapabilityRefRemove, payload))
  // —— SKILL.md 导入互认（pick = main 侧 dialog；import = 宿主解析写盘落链；preview = C4 向导只读预览） ——
  ipcMain.handle(IpcChannel.CapabilityImport, (_event, payload: unknown) => callHost(IpcChannel.CapabilityImport, payload))
  ipcMain.handle(IpcChannel.CapabilityImportPreview, (_event, payload: unknown) => callHost(IpcChannel.CapabilityImportPreview, payload))
  // —— C1：工具源热更新开关（宿主侧 start/stop watcher——缺省关） ——
  ipcMain.handle(IpcChannel.ToolSourceHotGet, () => callHost(IpcChannel.ToolSourceHotGet))
  ipcMain.handle(IpcChannel.ToolSourceHotSet, (_event, payload: unknown) => callHost(IpcChannel.ToolSourceHotSet, payload))
  ipcMain.handle(IpcChannel.AttachmentAdd, (_event, payload: unknown) => callHost(IpcChannel.AttachmentAdd, payload))
  ipcMain.handle(IpcChannel.AttachmentRemove, (_event, payload: unknown) => callHost(IpcChannel.AttachmentRemove, payload))
  // —— S3：文件安全设置面 / 安全中心设置 / 会话策略（宿主持久化与校验） ——
  ipcMain.handle(IpcChannel.FileSecurityGet, () => callHost(IpcChannel.FileSecurityGet))
  ipcMain.handle(IpcChannel.FileSecuritySet, (_event, payload: unknown) => callHost(IpcChannel.FileSecuritySet, payload))
  ipcMain.handle(IpcChannel.FileSecurityReset, () => callHost(IpcChannel.FileSecurityReset))
  // —— WB-5（v0.19 C2）：命令安全规则面 ——
  ipcMain.handle(IpcChannel.CommandSecurityGet, () => callHost(IpcChannel.CommandSecurityGet))
  ipcMain.handle(IpcChannel.CommandSecuritySet, (_event, payload: unknown) => callHost(IpcChannel.CommandSecuritySet, payload))
  ipcMain.handle(IpcChannel.CommandSecurityReset, () => callHost(IpcChannel.CommandSecurityReset))
  ipcMain.handle(IpcChannel.SecuritySettingsGet, () => callHost(IpcChannel.SecuritySettingsGet))
  ipcMain.handle(IpcChannel.SecuritySettingsSet, (_event, payload: unknown) => callHost(IpcChannel.SecuritySettingsSet, payload))
  ipcMain.handle(IpcChannel.SessionSetPolicy, (_event, payload: unknown) => callHost(IpcChannel.SessionSetPolicy, payload))
  // 打开备份目录：main 侧 shell 能力（同 workspace:pick 先例——host-core 零 Electron）
  ipcMain.handle(IpcChannel.BackupOpenDir, async () => {
    const dir = path.join(app.getPath('userData'), 'backups')
    mkdirSync(dir, { recursive: true })
    const err = await shell.openPath(dir)
    return err ? { ok: false, error: err } : { ok: true }
  })
  // —— T-FV：文件查看器（预览/落链走宿主；shell 打开 = main 侧能力，同 backup:open-dir 先例） ——
  ipcMain.handle(IpcChannel.FilePreview, (_event, payload: unknown) => callHost(IpcChannel.FilePreview, payload))
  ipcMain.handle(IpcChannel.FileOpen, (_event, payload: unknown) => callHost(IpcChannel.FileOpen, payload))
  ipcMain.handle(IpcChannel.FileShellOpen, async (_event, payload: unknown) => {
    const p = (payload ?? {}) as { path?: unknown; how?: unknown }
    const target = typeof p.path === 'string' ? p.path : ''
    if (!target) return { ok: false, error: 'CAR-E-DESKTOP: file:shell-open 缺少 path（string）' }
    if (isExecutableOpenBlocked(target)) {
      return { ok: false, error: `CAR-E-DESKTOP: 可执行/脚本文件不支持打开（仅预览——${target.split(/[\\/]/).pop()}）` }
    }
    if (p.how === 'browser') {
      try {
        await shell.openExternal(pathToFileURL(target).href)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
    const err = await shell.openPath(target)
    return err ? { ok: false, error: err } : { ok: true }
  })
  // —— T-FV-2：任务控制面（宿主动作不过授权门，turn:abort 同口径——宿主 dispatch 直消化） ——
  ipcMain.handle(IpcChannel.SubagentKill, (_event, payload: unknown) => callHost(IpcChannel.SubagentKill, payload))
  ipcMain.handle(IpcChannel.BashOutput, (_event, payload: unknown) => callHost(IpcChannel.BashOutput, payload))
  ipcMain.handle(IpcChannel.BashKill, (_event, payload: unknown) => callHost(IpcChannel.BashKill, payload))
  // —— T-ME：记忆进化（宿主 LLM 直调核——批准落盘走内核 MemoryStore） ——
  ipcMain.handle(IpcChannel.MemoryEvolve, (_event, payload: unknown) => callHost(IpcChannel.MemoryEvolve, payload))
  ipcMain.handle(IpcChannel.MemoryEvolveDecide, (_event, payload: unknown) => callHost(IpcChannel.MemoryEvolveDecide, payload))
  ipcMain.handle(IpcChannel.MemoryEvolveMode, (_event, payload: unknown) => callHost(IpcChannel.MemoryEvolveMode, payload))
  // —— T-MP：个性化设置（宿主 store——端侧偏好不落链） ——
  ipcMain.handle(IpcChannel.PersonalizationGet, () => callHost(IpcChannel.PersonalizationGet))
  ipcMain.handle(IpcChannel.PersonalizationSet, (_event, payload: unknown) => callHost(IpcChannel.PersonalizationSet, payload))
  // —— WB-2：用户级画像（宿主 store——userData 级跨工作区；显式开关出厂关） ——
  ipcMain.handle(IpcChannel.UserProfileGet, () => callHost(IpcChannel.UserProfileGet))
  ipcMain.handle(IpcChannel.UserProfileSet, (_event, payload: unknown) => callHost(IpcChannel.UserProfileSet, payload))
  // —— C7（AD-2）：后台任务完成接回设置（宿主 userData store——main 仅 passthrough） ——
  ipcMain.handle(IpcChannel.BashWakeupGet, () => callHost(IpcChannel.BashWakeupGet))
  ipcMain.handle(IpcChannel.BashWakeupSet, (_event, payload: unknown) => callHost(IpcChannel.BashWakeupSet, payload))
  // —— T-RW：RepoWiki（生成 = 宿主 fire-and-forget 编排；进度经 push:repo-wiki 广播白名单） ——
  ipcMain.handle(IpcChannel.RepoWikiGet, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiGet, payload))
  ipcMain.handle(IpcChannel.RepoWikiGenerate, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiGenerate, payload))
  ipcMain.handle(IpcChannel.RepoWikiStop, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiStop, payload))
  // —— RW-2（v0.19 C1）：知识回流开关 + @页面引用（F-P1：v0.19.0 漏注册补——preload 桥/宿主
  //    dispatch 双在而 main handle 层缺位，渲染层三新 UI 面全死；防回归门 = zb19-gates 配对扫描） ——
  ipcMain.handle(IpcChannel.RepoWikiSettingsGet, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiSettingsGet, payload))
  ipcMain.handle(IpcChannel.RepoWikiSettingsSet, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiSettingsSet, payload))
  ipcMain.handle(IpcChannel.WikiPageRefAdd, (_event, payload: unknown) => callHost(IpcChannel.WikiPageRefAdd, payload))
  ipcMain.handle(IpcChannel.WikiPageRefRemove, (_event, payload: unknown) => callHost(IpcChannel.WikiPageRefRemove, payload))
  // —— C2（RW-4）：导出（main 侧目录对话框注入 dir → 宿主白名单写盘；渲染层载荷不含 dir——防任意目录写） ——
  ipcMain.handle(IpcChannel.RepoWikiExport, async (_event, payload: unknown) => {
    const p = (payload ?? {}) as { workspaceId?: unknown; sessionId?: unknown }
    const workspaceId = typeof p.workspaceId === 'string' ? p.workspaceId : ''
    if (!workspaceId) throw new Error('CAR-E-DESKTOP: repoWiki:export 缺 workspaceId')
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : ''
    if (!sessionId) throw new Error('CAR-E-DESKTOP: repoWiki:export 缺 sessionId（落链承载 = 活跃会话）')
    const picked = await dialog.showOpenDialog({
      title: '选择 RepoWiki 导出目标目录',
      buttonLabel: '导出到此目录',
      message: '导出 pages/*.md 与 manifest 副本（共享 = 自行 push，无自动上传）',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, cancelled: true as const }
    return callHost(IpcChannel.RepoWikiExport, { workspaceId, sessionId, dir: picked.filePaths[0] })
  })
  // —— T-DY：部署视图数据（main 侧 https 真拉取——appVersion 真值恒回，releases 失败单显） ——
  ipcMain.handle(IpcChannel.DeployInfo, async () => {
    try {
      const releases = await fetchReleases('https://api.github.com')
      return { appVersion: app.getVersion(), releases }
    } catch (err) {
      return { appVersion: app.getVersion(), releases: null, releasesError: err instanceof Error ? err.message : String(err) }
    }
  })
  // —— S3-S4：审计报告 / 取证包导出（宿主载入面 + 内核链校验单点） ——
  ipcMain.handle(IpcChannel.AuditReport, (_event, payload: unknown) => callHost(IpcChannel.AuditReport, payload))
  ipcMain.handle(IpcChannel.AuditExport, (_event, payload: unknown) => callHost(IpcChannel.AuditExport, payload))
  // —— S3-S5：计量聚合（价目未同步金额 = null，渲染层「价目未同步」） ——
  ipcMain.handle(IpcChannel.MeteringSummary, (_event, payload: unknown) => callHost(IpcChannel.MeteringSummary, payload))
  // —— S4-S1：插件/MCP 只读装载面 ——
  ipcMain.handle(IpcChannel.PluginsList, () => callHost(IpcChannel.PluginsList))
  ipcMain.handle(IpcChannel.PluginsAdd, (_event, payload: unknown) => callHost(IpcChannel.PluginsAdd, payload))
  ipcMain.handle(IpcChannel.PluginsRemove, (_event, payload: unknown) => callHost(IpcChannel.PluginsRemove, payload))
  ipcMain.handle(IpcChannel.McpList, (_event, payload: unknown) => callHost(IpcChannel.McpList, payload))
  // —— S4-S2：自定义端点凭据（main 侧 safeStorage 独占——Key 解密后推宿主装配，渲染层不触达） ——
  ipcMain.handle(
    IpcChannel.CredentialsSave,
    (_event, payload: { endpointId?: string; baseUrl: string; key?: string; adapterId?: 'openai-compat' | 'anthropic'; models: Array<{ id: string; contextWindow?: number }> }) => {
      // K5-D（V2）：adapterId 枚举校验（fail-visible——非法值拒绝保存，禁静默按缺省落盘）
      if (payload.adapterId !== undefined && payload.adapterId !== 'openai-compat' && payload.adapterId !== 'anthropic') {
        throw new Error(`CAR-E-DESKTOP: adapterId 非法（${String(payload.adapterId)}）——合法值 openai-compat | anthropic`)
      }
      // K6-ME：endpointId 有 = 更新该槽（Key 可留空沿用该槽存量）；无 = 新增槽（Key 必填）。save 即激活。
      const meta = saveEndpoint(app.getPath('userData'), {
        baseUrl: payload.baseUrl,
        adapterId: payload.adapterId ?? 'openai-compat',
        models: payload.models,
        ...(payload.endpointId ? { endpointId: payload.endpointId } : {}),
        ...(payload.key ? { key: payload.key } : {}),
      })
      // Key 内存流转：新 Key 或解密该槽存量（K5-F 更新模型列表不重输 Key）后推宿主装配——不落盘不打印
      const key = payload.key?.trim() || revealEndpointKey(app.getPath('userData'), meta.id)
      if (!key) throw new Error('CAR-E-DESKTOP: 端点 Key 缺席（存量解密失败？）——请重新输入 API Key 保存')
      return callHost(IpcChannel.CredentialsKeyPush, { ...meta, key }).then(() => meta)
    },
  )
  ipcMain.handle(IpcChannel.CredentialsMeta, () => loadEndpointMeta(app.getPath('userData')))
  ipcMain.handle(IpcChannel.CredentialsClear, () => {
    clearEndpoint(app.getPath('userData'))
    return callHost(IpcChannel.CredentialsKeyPush, { clear: true })
  })
  // —— K6-ME（多端点）：列表 / 删槽 / 切换 active（装配目标跟随——key-push 推谁谁生效） ——
  ipcMain.handle(IpcChannel.CredentialsList, () => listEndpoints(app.getPath('userData')))
  ipcMain.handle(IpcChannel.CredentialsRemove, (_event, payload: { id: string }) => {
    const removed = removeEndpoint(app.getPath('userData'), payload.id)
    // activeId 自动迁移：删的是 active → 推新 active 槽装配（或全空回退 clear）
    const list = listEndpoints(app.getPath('userData'))
    if (list.activeId) {
      const key = revealEndpointKey(app.getPath('userData'), list.activeId)
      const active = list.endpoints.find((e) => e.id === list.activeId)
      if (key && active) return callHost(IpcChannel.CredentialsKeyPush, { ...active, key }).then(() => ({ ok: removed, activeId: list.activeId }))
    } else if (removed) {
      return callHost(IpcChannel.CredentialsKeyPush, { clear: true }).then(() => ({ ok: removed, activeId: null }))
    }
    return { ok: removed, activeId: list.activeId }
  })
  ipcMain.handle(IpcChannel.CredentialsActivate, (_event, payload: { id: string }) => {
    const meta = activateEndpoint(app.getPath('userData'), payload.id)
    const key = revealEndpointKey(app.getPath('userData'), meta.id)
    if (!key) throw new Error('CAR-E-DESKTOP: 端点 Key 解密失败（换机/系统凭据变更？）——请编辑该端点重新输入 API Key 保存')
    return callHost(IpcChannel.CredentialsKeyPush, { ...meta, key }).then(() => meta)
  })
  // —— S4-S2：doctor 全项 + 模型元数据（值不打印；元数据表 Key 永不出面——终验红条修补：main 路由漏注册） ——
  ipcMain.handle(IpcChannel.DoctorRun, (_event, payload: unknown) => callHost(IpcChannel.DoctorRun, payload))
  // S5：models:meta 载荷透传（workspaceId → 池成员分组数据面——此前无载荷形态丢弃了 workspaceId）
  ipcMain.handle(IpcChannel.ModelsMeta, (_event, payload: unknown) => callHost(IpcChannel.ModelsMeta, payload))
  // —— T-23：自动更新（main 侧能力——同 workspace:pick 先例，不入宿主 dispatch） ——
  ipcMain.handle(IpcChannel.UpdateCheck, () => checkForUpdates().then(() => ({ ok: true })))
  ipcMain.handle(IpcChannel.UpdateDownload, () => downloadUpdate().then(() => ({ ok: true })))
  ipcMain.handle(IpcChannel.UpdateInstall, () => {
    installUpdate()
    return { ok: true }
  })
  ipcMain.handle(IpcChannel.UpdateOpenReleases, () => openReleases().then(() => ({ ok: true })))
  // —— T-25：附件文件选择器（main 侧 dialog 能力——同 workspace:pick 先例，选中后转宿主登记落链） ——
  ipcMain.handle(IpcChannel.AttachmentPick, async (event): Promise<string[] | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(win!, {
      title: '选择附件（文本类 ≤200KB 全文注入；其余路径登记，模型经 fs_read 按需读取）',
      properties: ['openFile', 'multiSelections'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    return picked.filePaths
  })
  // —— SKILL.md 导入选择器（多选 .md——同 AttachmentPick 先例，选中后转宿主解析写盘落链） ——
  ipcMain.handle(IpcChannel.CapabilityImportPick, async (event): Promise<string[] | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(win!, {
      title: '选择 SKILL.md（frontmatter name/description/tags 自动映射，正文 = 规范 spec）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Markdown 技能文档', extensions: ['md'] }],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    return picked.filePaths
  })
  // —— C3-B1：受控浏览器设置/清除面（main 侧能力——窗口与 partition 归 main；缺省关 D-V10-2） ——
  ipcMain.handle(IpcChannel.BrowserGet, () => browserStateDTO())
  ipcMain.handle(IpcChannel.BrowserSet, (_event, payload: unknown) => {
    const enabled = (payload as { enabled?: unknown } | null)?.['enabled'] === true
    browserStore.set({ browserEnabled: enabled })
    return browserStateDTO() // 切换后 restartRequired 标注（CDP 端口 = 启动期开关，重启宿主生效）
  })
  ipcMain.handle(IpcChannel.BrowserClearData, async (_event, payload: unknown) => {
    const p = (payload ?? {}) as { cookies?: unknown; cache?: unknown }
    const parted = session.fromPartition('persist:car-browser')
    const cleared: string[] = []
    if (p.cookies === true) {
      await parted.clearStorageData({ storages: ['cookies'] })
      cleared.push('cookies')
    }
    if (p.cache === true) {
      await parted.clearCache()
      cleared.push('cache')
    }
    // 控制面审计：桌面无控制面链——main 日志留痕（差异登记 D-V10-W1；平台接入后落控制面审计）
    console.error(`[main] browser 清除面动作：${cleared.join('、') || '无'}（审计留痕）`)
    return { ok: true, cleared }
  })
  // —— C3-B2：HITL「前置受控窗口」+ consent 授权记录清除（宿主 revoke） ——
  ipcMain.handle(IpcChannel.BrowserFocus, () => {
    const win = findControlledWindow()
    if (!win) return { ok: false }
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    return { ok: true }
  })
  ipcMain.handle(IpcChannel.BrowserRevokeGrants, () => callHost(IpcChannel.BrowserRevokeGrants))
  // —— B-3：截图证据清除（main 侧 userData 能力——D-V10-W1 控制面审计留痕同款；显式动作禁静默驱逐） ——
  ipcMain.handle(IpcChannel.BrowserClearEvidence, () => {
    clearEvidence(app.getPath('userData'))
    console.error('[main] browser-shots 证据目录已清除（SecurityView 显式动作——审计留痕）')
    return browserStateDTO()
  })
  // —— v0.20 批三：会话/日志存储全局数据根（改道仅对新会话生效——存量冻结原地，无需重启；宿主读盘直读同文件） ——
  ipcMain.handle(IpcChannel.SessionStorageGet, () => sessionStorageStore.get())
  ipcMain.handle(IpcChannel.SessionStorageSet, (_event, payload: unknown) => {
    const raw = (payload as { dataRoot?: unknown } | null)?.['dataRoot']
    if (raw !== null && typeof raw !== 'string') {
      throw new Error('CAR-E-DESKTOP: 数据根须为绝对路径字符串或 null（恢复默认）')
    }
    if (typeof raw === 'string' && !path.isAbsolute(raw.trim())) {
      throw new Error(`CAR-E-DESKTOP: 数据根必须是绝对路径（收到：${raw.slice(0, 120)}）`)
    }
    const next = sessionStorageStore.set({ dataRoot: raw === null ? null : raw })
    console.error(`[main] 会话/日志数据根已${next.dataRoot === null ? '恢复缺省档（就地 .car/）' : `改道 ${next.dataRoot}`}（存量冻结原地——改道仅对新会话生效）`)
    return next
  })
  ipcMain.handle(IpcChannel.SessionStoragePick, async () => {
    const picked = await dialog.showOpenDialog({
      title: '选择会话/日志存储数据根目录',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    return picked.filePaths[0]
  })
}

async function createWindow(show: boolean): Promise<BrowserWindow> {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    show,
    title: 'CAR Desktop',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  await win.loadFile(path.join(__dirname, '..', 'dist', 'renderer', 'index.html'))
  return win
}

app.whenReady().then(async () => {
  registerIpc()
  // C3-B1/B-2：受控浏览器窗口（缺省关——启用态才创建；窗口可见可并存操作 T-B1，宿主退出销毁/partition 落盘保留）
  if (browserEnabledAtBoot && process.env.CAR_SMOKE !== '1') void createControlledWindow()
  else reapOrphanBrowserTarget() // B-2（D-B2-6）：非启用态启动 = 上一运行孤儿发现文件清理
  // T-23：自动更新初始化 + 启动检查（CAR_SMOKE 无头冒烟跳过——不触网；dev 形态 updater 短路 disabled）
  const smoke = process.env.CAR_SMOKE === '1'
  if (!smoke) {
    initUpdater((s) => {
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send(IpcPushTopic.UpdateStatus, s)
      }
    })
    void checkForUpdates()
  }
  // 启动即推端点 Key（safeStorage 解密 → 宿主内存——跨重启的自定义端点续用）
  const storedKey = revealEndpointKey(app.getPath('userData'))
  if (storedKey) {
    const meta = loadEndpointMeta(app.getPath('userData'))
    if (meta) {
      try {
        await callHost(IpcChannel.CredentialsKeyPush, { ...meta, key: storedKey })
      } catch (err) {
        console.error('[main] 端点 Key 推送失败（宿主未就绪）：', err instanceof Error ? err.message : err)
      }
    }
  }
  const win = await createWindow(!smoke)
  if (smoke) {
    // 无头冒烟（CAR_SMOKE=1，窗口 show:false）：桥在位 + probe 全链
    // （renderer preload 桥 → ipcMain → utilityProcess → host-core → seam 顶层入口）
    try {
      const bridgeOk = await win.webContents.executeJavaScript(
        "!!window.car && typeof window.car.probe === 'function' && typeof window.car.sendTurn === 'function' && typeof window.car.onSessionEvent === 'function' && typeof window.car.auditReport === 'function' && typeof window.car.meteringSummary === 'function' && typeof window.car.fileSecurityGet === 'function' && typeof window.car.commandSecurityGet === 'function' && typeof window.car.repoWikiSettingsGet === 'function' && typeof window.car.filePreview === 'function' && typeof window.car.fileShellOpen === 'function' && typeof window.car.killSubagent === 'function' && typeof window.car.bashOutput === 'function' && typeof window.car.memoryEvolve === 'function' && typeof window.car.personalizationGet === 'function' && typeof window.car.userProfileGet === 'function' && typeof window.car.repoWikiGet === 'function' && typeof window.car.deployInfo === 'function'",
      )
      const probe = (await win.webContents.executeJavaScript('window.car.probe()')) as {
        seamVersion?: string
        symbolCount?: number
      } | null
      const ok = bridgeOk === true && typeof probe?.seamVersion === 'string' && /^\d+\.\d+\.\d+/.test(probe.seamVersion)
      console.log(`CAR_SMOKE_OK ${JSON.stringify({ bridgeOk, seamVersion: probe?.seamVersion, symbolCount: probe?.symbolCount })}`)
      app.exit(ok ? 0 : 1)
    } catch (err) {
      console.error(`CAR_SMOKE_FAIL ${String(err)}`)
      app.exit(1)
    }
    return
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow(true)
  })
})

app.on('window-all-closed', () => {
  app.quit()
})
