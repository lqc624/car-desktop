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
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, shell, session, Tray, utilityProcess } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { activateEndpoint, clearEndpoint, listEndpoints, loadEndpointMeta, removeEndpoint, revealEndpointKey, saveEndpoint } from './credentials.ts'
import { checkForUpdates, downloadUpdate, initUpdater, installUpdate, openReleases } from './updater.ts'
import { IpcChannel, IpcPushTopic, type HostStatusPush, type IpcChannelName, type NavigateSessionPush, type NotifyShowRequest, type ViewerStateDTO, type WorkspaceInfo, type CapabilityImportPickResult } from '../shared/ipc-contract.ts'
import { createHostSupervisor, type HostProcessLike } from './host-supervisor.ts'
import { isOpenableInBrowser, isExecutableOpenBlocked, isDangerousPathShape } from '../shared/file-preview.ts'
import { fetchReleases } from './deployInfo.ts'
import { createBrowserStore } from '../host-core/browserStore.ts'
import { createKeepAliveStore } from '../host-core/keepAliveStore.ts'
import { aggregateRunInFlight, createKeepAliveController, type KeepAliveController, type TrayIcon } from './keepAlive.ts'
import { createSessionStorageStore } from '../host-core/sessionStorageStore.ts'
import { BROWSER_CDP_PORT } from '../host-core/browserTasks.ts'
import { clearEvidence, readShotIndex } from '../host-core/evidence.ts'

const HOST_TIMEOUT_MS = 20_000
// M-14（安全复核 2026-11-29 P2）：慢通道超时覆盖（审计包导出/记忆进化/计量聚合/doctor/
// RepoWiki 导出——20s 全局恒值会丢弃仍在执行的慢结果：用户看到失败但副作用已发生）。
// 注记：超时仅拒收在途响应，宿主侧继续执行至收口（宿主取消协议 = 后续批登记）。
const HOST_TIMEOUT_OVERRIDES: Partial<Record<IpcChannelName, number>> = {
  [IpcChannel.AuditExport]: 120_000,
  [IpcChannel.MemoryEvolve]: 180_000,
  [IpcChannel.MeteringSummary]: 60_000,
  [IpcChannel.DoctorRun]: 120_000,
  [IpcChannel.RepoWikiExport]: 120_000,
}

// 验收缝：CAR_USER_DATA_OVERRIDE = 隔离 userData（终验/多实例并行——正式形态不设置走默认档）
let smokeUserData: string | null = null
if (process.env.CAR_USER_DATA_OVERRIDE) {
  app.setPath('userData', process.env.CAR_USER_DATA_OVERRIDE)
} else if (process.env.CAR_SMOKE === '1') {
  // 无头冒烟自隔离：冒烟会注册临时工作区 / 建会话，禁写入开发态真实 profile（与 ensureHost 注记
  // 「smoke 形态下 main 已重定向到临时目录」对齐——此前只靠环境变量）。残留由下次冒烟启动时清理
  smokeUserData = mkdtempSync(path.join(tmpdir(), 'car-smoke-ud-'))
  app.setPath('userData', smokeUserData)
}

// ── C3-B1：受控浏览器（提案模块 A——缺省关 D-V10-2；main 进程窗口面） ─────────────
const browserStore = createBrowserStore(app.getPath('userData'))
const browserEnabledAtBoot = browserStore.get().browserEnabled
// ── OR-A1：关窗保活（清单 H10 = Q-OR-1 立项最小；缺省关 = 空态零漂移；main 进程生命周期面） ──
const keepAliveStore = createKeepAliveStore(app.getPath('userData'))
// 会话运行时 phase 跟踪（SessionRuntime 推送喂入）→ 托盘 running/idle 图标判据（aggregateRunInFlight）
const sessionPhases = new Map<string, string>()
let tray: Tray | null = null
let keepAlive: KeepAliveController | null = null
// CDP 端口 = 启动期开关（Chromium 缺省仅绑 loopback；设置切换后须重启宿主生效——Get 面 restartRequired 标注）。
// M-5（安全复核 2026-11-29 P2）：**随机端口**（'0' + 启动后读 userData/DevToolsActivePort 得真值——
// 固定 9333 = 本机任意进程可扫面）；CAR_CDP_PORT env = 终验/取证配方固定端口兼容缝（缺省随机）。
// 中期面（复核登记）：受控浏览器拆独立 Chromium 实例——主窗口仍暴露在 CDP 下的问题由端口随机化缓解。
if (browserEnabledAtBoot) {
  app.commandLine.appendSwitch('remote-debugging-port', process.env['CAR_CDP_PORT'] ?? '0')
}
/** M-5：DevToolsActivePort 真值发现（Chromium 启动后写 userData，首行 = 端口；轮询至多 ~5s） */
function resolveCdpPort(): Promise<number> {
  const override = Number(process.env['CAR_CDP_PORT'] ?? 0)
  if (Number.isFinite(override) && override > 0) return Promise.resolve(override)
  return new Promise((resolve) => {
    const file = path.join(app.getPath('userData'), 'DevToolsActivePort')
    let tries = 0
    const tick = (): void => {
      try {
        const port = Number(readFileSync(file, 'utf8').split('\n')[0]?.trim())
        if (Number.isFinite(port) && port > 0) return resolve(port)
      } catch { /* 未写就绪——轮询 */ }
      if (++tries >= 50) return resolve(BROWSER_CDP_PORT) // 兜底：未发现 = target 发现失败 fail-visible（同旧行为）
      setTimeout(tick, 100)
    }
    tick()
  })
}

const browserTargetFile = (): string => path.join(app.getPath('userData'), 'browser-target.json')
/** M-5：DevToolsActivePort 发现后的真值（browserStateDTO 呈现；未发现 = null 回退常量展示） */
let resolvedCdpPort: number | null = null

// ── v0.20 批三：会话/日志存储全局数据根（main 与宿主共读 userData/session-storage.json；Set 即时生效于新会话） ──
const sessionStorageStore = createSessionStorageStore(app.getPath('userData'))

// ── M-8（安全复核 2026-11-29 P0）：capability 导入 dialog 交接令牌 ──────────────
// 路径面收口：导入路径只从 main 侧 dialog 产生，渲染层/模型面仅持令牌（原形态 paths 由渲染层
// 回传宿主 = 任意路径读文件 + 全文写进能力库模型可读）。TTL + 容量上限；单 token 多用
// （C4 向导 preview → import 两跳）。
const IMPORT_TOKEN_TTL_MS = 15 * 60_000
const IMPORT_TOKEN_MAX = 10
const importPickTokens = new Map<string, { files: string[]; at: number }>()

function issueImportToken(files: string[]): string {
  const now = Date.now()
  for (const [k, v] of importPickTokens) {
    if (now - v.at > IMPORT_TOKEN_TTL_MS) importPickTokens.delete(k)
  }
  while (importPickTokens.size >= IMPORT_TOKEN_MAX) {
    importPickTokens.delete(importPickTokens.keys().next().value!)
  }
  const token = randomUUID()
  importPickTokens.set(token, { files, at: now })
  return token
}

function resolveImportToken(token: unknown): string[] {
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('CAR-E-DESKTOP: capability:import 缺少 pick 交接令牌（M-8——paths 直传已退役）')
  }
  const hit = importPickTokens.get(token)
  if (!hit) throw new Error('CAR-E-DESKTOP: 交接令牌无效——请重新选择文件（capability:import-pick）')
  if (Date.now() - hit.at > IMPORT_TOKEN_TTL_MS) {
    importPickTokens.delete(token)
    throw new Error('CAR-E-DESKTOP: 交接令牌已过期——请重新选择文件（capability:import-pick）')
  }
  return hit.files
}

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
  // M-4（安全复核 2026-11-29 P2）：受控窗口显式策略面——该窗口由模型驾驭打开任意站点且带
  // 持久登录态，原形态走 Electron 缺省策略 = 权限弹窗任意批 / 下载静默落盘 / window.open 注入面：
  // ①权限按需放行（fullscreen / clipboard-sanitized-write 之外全拒——request+check 双门）
  // ②下载 = 保存对话框语义显式化（不 setSavePath = Electron 缺省对话框；留痕审计）
  // ③window.open：非用户手势弹窗 deny——Electron 44 HandlerDetails 无 userGesture 字段，
  // 以 disposition 近似：foreground-tab = 用户点击链路（target=_blank / 中键）放行；
  // new-window/default/other = 脚本 window.open 注入面 deny
  win.webContents.setWindowOpenHandler(({ disposition }) => ({ action: disposition === 'foreground-tab' ? 'allow' : 'deny' }))
  const permissionAllowed = (permission: string): boolean => permission === 'fullscreen' || permission === 'clipboard-sanitized-write'
  win.webContents.session.setPermissionRequestHandler((_wc, permission, callback) => callback(permissionAllowed(permission)))
  win.webContents.session.setPermissionCheckHandler((_wc, permission) => permissionAllowed(permission))
  win.webContents.session.on('will-download', (_event, item) => {
    console.error(`[main] browser will-download（保存对话框语义——${item.getFilename()}）`)
  })
  const writeTarget = async (): Promise<void> => {
    try {
      win.webContents.debugger.attach()
      const info = (await win.webContents.debugger.sendCommand('Target.getTargetInfo')) as { targetInfo?: { targetId?: string } }
      const targetId = info.targetInfo?.targetId
      if (targetId) {
        const cdpPort = await resolveCdpPort()
        resolvedCdpPort = cdpPort
        writeFileSync(browserTargetFile(), JSON.stringify({ targetId, cdpPort, at: Date.now() }, null, 2), 'utf8')
      }
    } catch (e) {
      console.error('[main] browser-target 发现文件写入失败：', e instanceof Error ? e.message : String(e))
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
    cdpPort: resolvedCdpPort ?? BROWSER_CDP_PORT,
    // B-3：截图证据计数（userData/browser-shots/index.json——缺目录 = 0 正常态）
    evidenceCount: readShotIndex(app.getPath('userData')).length,
  }
}

/**
 * 宿主状态广播留痕（main 侧权威观测——冒烟断言数据源）。渲染层订阅时序晚于应用自身的首个 RPC
 * （页面挂载即发初始化请求，宿主随之拉起），starting 只能在 main 侧可靠断言。
 */
const hostStatusLog: HostStatusPush[] = []

/**
 * 宿主进程监督器（批 B · 0.23.0 / S-04）：代次 hostEpoch + starting/ready/exited 三态广播 +
 * 旧代次隔离——纯逻辑在 host-supervisor.ts（node:test 可测），此处只做 Electron 接线。
 * 此前形态：exit 仅拒绝在途 RPC，渲染层毫不知情（空闲等待中的会话永久假忙/等待）。
 */
const supervisor = createHostSupervisor({
  fork: (hostEpoch) => {
    const proc = utilityProcess.fork(path.join(__dirname, 'host-entry.cjs'), [], {
      serviceName: 'car-host',
      // 宿主 stderr/stdout 显式接管：宿主崩溃原因必须可见（此前默认形态下崩溃零线索）
      stdio: 'pipe',
      // D-S1-4：工作区索引/后续加密凭据落 userData；smoke 形态下 main 已重定向到临时目录
      // 批 B（S-04）：CAR_HOST_EPOCH = 本次拉起的宿主代次（宿主运行时快照携带）
      env: { ...process.env, CAR_USER_DATA: app.getPath('userData'), CAR_HOST_EPOCH: String(hostEpoch) },
    })
    proc.stdout?.on('data', (d: Buffer) => console.log('[host:out]', String(d).trimEnd()))
    proc.stderr?.on('data', (d: Buffer) => console.error('[host:err]', String(d).trimEnd()))
    // Electron UtilityProcess.on 为重载签名——按事件分别转发到监督器的最小接口
    const like: HostProcessLike = {
      on: (event, cb) => {
        if (event === 'message') return proc.on('message', cb)
        return proc.on('exit', cb)
      },
      postMessage: (msg) => proc.postMessage(msg),
    }
    return like
  },
  onPush: (topic, payload) => {
    // B-2（D-B2-6）：受控窗口重建触发——main 侧动作主题（广播前拦截执行，渲染层无订阅者）
    if (topic === IpcPushTopic.BrowserNeedWindow) {
      ensureControlledBrowserWindow()
      return
    }
    // OR-A1：会话运行时 phase 喂入托盘图标判据（保活态 running/idle；关闭态无托盘 = no-op）
    if (topic === IpcPushTopic.SessionRuntime) {
      const rt = payload as { sessionId?: string; phase?: string } | null
      if (rt && typeof rt.sessionId === 'string' && typeof rt.phase === 'string') {
        sessionPhases.set(rt.sessionId, rt.phase)
        keepAlive?.refreshTray()
      }
    }
    broadcastToMainWindows(topic, payload)
  },
  onStatus: (p) => {
    hostStatusLog.push(p)
    // OR-A1：新代次拉起 = 清旧会话 phase（旧代次快照不再代表当前宿主）；托盘图标随宿主状态刷新
    if (p.status === 'starting') sessionPhases.clear()
    keepAlive?.refreshTray()
    broadcastToMainWindows(IpcPushTopic.HostStatus, p)
  },
  timeoutMsFor: (channel) => HOST_TIMEOUT_OVERRIDES[channel as IpcChannelName] ?? HOST_TIMEOUT_MS,
})

function callHost<T>(channel: string, payload?: unknown): Promise<T> {
  return supervisor.call<T>(channel, payload)
}

// ── OR-A1：托盘图标 + 生命周期控制器接线（纯逻辑在 keepAlive.ts；此处只做 Electron 接线） ──
/** 16×16 圆点托盘图标（BGRA 位图生成——无外部资产依赖）：running = 绿点 / idle = 灰点 */
function trayIconImage(state: TrayIcon): Electron.NativeImage {
  const size = 16
  const buf = Buffer.alloc(size * size * 4)
  const [b, g, r] = state === 'running' ? [80, 170, 60] : [130, 130, 130]
  const cx = (size - 1) / 2
  const cy = (size - 1) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4
      const inside = (x - cx) ** 2 + (y - cy) ** 2 <= 30
      buf[i] = inside ? b : 0
      buf[i + 1] = inside ? g : 0
      buf[i + 2] = inside ? r : 0
      buf[i + 3] = inside ? 255 : 0
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size })
}

function ensureTray(icon: TrayIcon): void {
  if (tray) {
    tray.setImage(trayIconImage(icon))
    return
  }
  tray = new Tray(trayIconImage(icon))
  tray.setToolTip('CAR Desktop（关窗保活中——宿主仍在运行）')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开主窗口', click: () => keepAlive?.onOpenMainWindow() },
      { type: 'separator' },
      { label: '退出', click: () => keepAlive?.onExplicitQuit() },
    ]),
  )
  tray.on('click', () => keepAlive?.onOpenMainWindow())
}

keepAlive = createKeepAliveController({
  isEnabled: () => keepAliveStore.get().keepAliveEnabled,
  hostState: () => supervisor.status().state,
  runInFlight: () => aggregateRunInFlight(sessionPhases.values()),
  // 宿主从未拉起 / 已 exited = 无活句柄，不必为收口拉起宿主（避免退出时 fork 空宿主）
  drainHost: async () => {
    const st = supervisor.status().state
    if (st === 'idle' || st === 'exited') return { aborted: 0, closed: 0, idle: true, timedOut: false }
    return callHost(IpcChannel.HostShutdown, {})
  },
  quitApp: () => app.quit(),
  ensureTray,
  setTrayIcon: (icon) => tray?.setImage(trayIconImage(icon)),
  destroyTray: () => {
    tray?.destroy()
    tray = null
  },
  openMainWindow: () => {
    const wins = BrowserWindow.getAllWindows()
    if (wins.length > 0) {
      wins[0]!.show()
      wins[0]!.focus()
    } else {
      void createWindow(true)
    }
  },
  onError: (err) => console.error('[main] OR-A1 优雅收口异常（仍退出，未收口回合走恢复补记）：', err instanceof Error ? err.message : err),
})

/** M-6（安全复核 2026-11-29 P2）：push 只发带桥主窗口——受控浏览器窗口无 preload（现态无害，
 * 一旦有人加 preload 即会话内容外泄面）；受控窗口按 title 常量排除 */
function broadcastToMainWindows(topic: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.title === 'CAR 受控浏览器') continue
    win.webContents.send(topic, payload)
  }
}

function registerIpc(): void {
  ipcMain.handle(IpcChannel.HostProbe, () => callHost(IpcChannel.HostProbe))
  // OR-A1：宿主优雅收口（main 退出路径独占——渲染层桥虽在但正常流不调；在途回合 turnEnd 先落盘）
  ipcMain.handle(IpcChannel.HostShutdown, (_event, payload: { timeoutMs?: number }) =>
    callHost(IpcChannel.HostShutdown, typeof payload?.timeoutMs === 'number' ? { timeoutMs: payload.timeoutMs } : {}),
  )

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
  ipcMain.handle(IpcChannel.SessionSearch, (_event, payload: { workspaceId: string; query: string }) =>
    callHost(IpcChannel.SessionSearch, payload),
  )
  ipcMain.handle(IpcChannel.WorkspaceListFiles, (_event, payload: { workspaceId: string; query?: string }) =>
    callHost(IpcChannel.WorkspaceListFiles, payload),
  )
  // CW-1（清单 H2/H4/H5）：文件停靠页列举 / 搜索（宿主侧只读；列举不入链）
  ipcMain.handle(IpcChannel.WorkspaceFsList, (_event, payload: { workspaceId: string; dirPath: string; cursor?: string; limit?: number }) =>
    callHost(IpcChannel.WorkspaceFsList, payload),
  )
  ipcMain.handle(IpcChannel.WorkspaceSearchFiles, (_event, payload: { workspaceId: string; query: string; limit?: number; contentSearch?: boolean }) =>
    callHost(IpcChannel.WorkspaceSearchFiles, payload),
  )
  // OR-B3（清单 H16）：git 证据面（只读 status / diff 基线 HEAD；读时纯计算不落链）
  ipcMain.handle(IpcChannel.WorkspaceGitEvidence, (_event, payload: { workspaceId: string }) =>
    callHost(IpcChannel.WorkspaceGitEvidence, payload),
  )
  ipcMain.handle(IpcChannel.SessionOpen, (_event, payload: { workspaceId: string; sessionId: string }) =>
    callHost(IpcChannel.SessionOpen, payload),
  )
  ipcMain.handle(IpcChannel.TurnSend, (_event, payload: { workspaceId: string; sessionId: string; text: string }) =>
    callHost(IpcChannel.TurnSend, payload),
  )
  ipcMain.handle(IpcChannel.TurnAbort, (_event, payload: { workspaceId: string; sessionId: string; expectedTurnId?: string }) =>
    callHost(IpcChannel.TurnAbort, payload),
  )
  // 0.24.0（ZS-1 / ZS-2）：队列继续 / 排队消息撤回——载荷原样转宿主（校验在宿主单点）
  ipcMain.handle(IpcChannel.TurnResume, (_event, payload: { workspaceId: string; sessionId: string }) =>
    callHost(IpcChannel.TurnResume, payload),
  )
  ipcMain.handle(IpcChannel.TurnRetract, (_event, payload: { workspaceId: string; sessionId: string; turnId: string; reason?: string }) =>
    callHost(IpcChannel.TurnRetract, payload),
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
  // 0.29.0 批 D（ZS-13）：会话 UI 元数据（置顶 / 归档）+ 撤销删除——纯宿主通道（索引面）
  ipcMain.handle(IpcChannel.SessionSetMeta, (_event, payload: unknown) => callHost(IpcChannel.SessionSetMeta, payload))
  ipcMain.handle(IpcChannel.SessionRestore, (_event, payload: unknown) => callHost(IpcChannel.SessionRestore, payload))
  // 0.29.0 批 D（ZS-12）：系统通知——main 侧 Electron 能力（渲染层零 Electron）。渲染层已裁决
  // 「窗口失焦 / 非当前会话 + 去重限频」，main 只校验载荷形状、创建 Notification；点击 → 聚焦主窗口
  // + push:navigate-session 回渲染层（与会话列表点开同一入口）
  ipcMain.handle(IpcChannel.NotifyShow, async (_event, payload: unknown): Promise<{ ok: boolean; error?: string }> => {
    const p = (payload ?? {}) as Partial<NotifyShowRequest>
    if (typeof p.title !== 'string' || !p.title.trim()) return { ok: false, error: 'CAR-E-DESKTOP: notify:show 缺少 title' }
    if (typeof p.workspaceId !== 'string' || !p.workspaceId || typeof p.sessionId !== 'string' || !p.sessionId) {
      return { ok: false, error: 'CAR-E-DESKTOP: notify:show 缺少 workspaceId / sessionId' }
    }
    if (!Notification.isSupported) return { ok: false, error: 'CAR-E-DESKTOP: 当前系统不支持系统通知' }
    try {
      const n = new Notification({
        title: p.title.trim().slice(0, 80),
        body: typeof p.body === 'string' ? p.body.trim().slice(0, 200) : '',
      })
      const target: NavigateSessionPush = { workspaceId: p.workspaceId, sessionId: p.sessionId, reason: 'notification-click', ts: Date.now() }
      n.on('click', () => {
        const win = BrowserWindow.getAllWindows().find((w) => w.title !== 'CAR 受控浏览器') ?? null
        if (win) {
          if (win.isMinimized()) win.restore()
          win.focus()
        }
        broadcastToMainWindows(IpcPushTopic.NavigateSession, target)
      })
      n.show()
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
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
  ipcMain.handle(IpcChannel.CapabilityRollback, (_event, payload: unknown) => callHost(IpcChannel.CapabilityRollback, payload)) // FR-1（清单 H20）：链即版本库回滚
  ipcMain.handle(IpcChannel.CapabilityHistory, (_event, payload: unknown) => callHost(IpcChannel.CapabilityHistory, payload)) // FR-1b：版本读模型（只读，含已删除条目）
  ipcMain.handle(IpcChannel.CapabilityRefAdd, (_event, payload: unknown) => callHost(IpcChannel.CapabilityRefAdd, payload))
  ipcMain.handle(IpcChannel.CapabilityRefRemove, (_event, payload: unknown) => callHost(IpcChannel.CapabilityRefRemove, payload))
  // —— SKILL.md 导入互认（M-8：pick 签发交接令牌；import/preview 只收令牌——main 解析为真实路径后转发宿主） ——
  ipcMain.handle(IpcChannel.CapabilityImport, (_event, payload: unknown) => {
    const p = (payload ?? {}) as Record<string, unknown>
    const paths = resolveImportToken(p['token'])
    return callHost(IpcChannel.CapabilityImport, { workspaceId: p['workspaceId'], sessionId: p['sessionId'], paths })
  })
  ipcMain.handle(IpcChannel.CapabilityImportPreview, (_event, payload: unknown) => {
    const p = (payload ?? {}) as Record<string, unknown>
    const paths = resolveImportToken(p['token'])
    return callHost(IpcChannel.CapabilityImportPreview, { workspaceId: p['workspaceId'], sessionId: p['sessionId'], paths })
  })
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
  ipcMain.handle(IpcChannel.ContinuationSettingsGet, () => callHost(IpcChannel.ContinuationSettingsGet))
  ipcMain.handle(IpcChannel.ContinuationSettingsSet, (_event, payload: unknown) => callHost(IpcChannel.ContinuationSettingsSet, payload))
  // VB / DL 批：验收契约 + 人工三键 + 交付层（纯 passthrough——语义全在宿主）
  ipcMain.handle(IpcChannel.AcceptanceSpecGet, (_event, payload: unknown) => callHost(IpcChannel.AcceptanceSpecGet, payload))
  ipcMain.handle(IpcChannel.AcceptanceSpecSet, (_event, payload: unknown) => callHost(IpcChannel.AcceptanceSpecSet, payload))
  ipcMain.handle(IpcChannel.AcceptanceRetry, (_event, payload: unknown) => callHost(IpcChannel.AcceptanceRetry, payload))
  ipcMain.handle(IpcChannel.AcceptanceOverride, (_event, payload: unknown) => callHost(IpcChannel.AcceptanceOverride, payload))
  // VB2 批二：工作区级独立验收开关（纯 passthrough）
  ipcMain.handle(IpcChannel.AcceptanceWsGet, (_event, payload: unknown) => callHost(IpcChannel.AcceptanceWsGet, payload))
  ipcMain.handle(IpcChannel.AcceptanceWsSet, (_event, payload: unknown) => callHost(IpcChannel.AcceptanceWsSet, payload))
  ipcMain.handle(IpcChannel.DeliveryRegister, (_event, payload: unknown) => callHost(IpcChannel.DeliveryRegister, payload))
  ipcMain.handle(IpcChannel.DeliveryExpire, (_event, payload: unknown) => callHost(IpcChannel.DeliveryExpire, payload))
  ipcMain.handle(IpcChannel.DeliveryList, (_event, payload: unknown) => callHost(IpcChannel.DeliveryList, payload))
  ipcMain.handle(IpcChannel.DeliverySettingsGet, (_event, payload: unknown) => callHost(IpcChannel.DeliverySettingsGet, payload))
  ipcMain.handle(IpcChannel.DeliverySettingsSet, (_event, payload: unknown) => callHost(IpcChannel.DeliverySettingsSet, payload))
  ipcMain.handle(IpcChannel.SessionSetPolicy, (_event, payload: unknown) => callHost(IpcChannel.SessionSetPolicy, payload))
  // 打开备份目录：main 侧 shell 能力（同 workspace:pick 先例——host-core 零 Electron）
  ipcMain.handle(IpcChannel.BackupOpenDir, async () => {
    const dir = path.join(app.getPath('userData'), 'backups')
    mkdirSync(dir, { recursive: true })
    const err = await shell.openPath(dir)
    return err ? { ok: false, error: err } : { ok: true }
  })
  // —— H-1：外链唯一出口（will-navigate/setWindowOpenHandler 全拦后的合法泄压阀——仅 http/https，
  //    file:/javascript:/自定义协议串全拒；markdown 链接经渲染层 MdBody 链接门走本通道） ——
  ipcMain.handle(IpcChannel.OpenExternalUrl, async (_event, payload: unknown): Promise<{ ok: boolean; error?: string }> => {
    const raw = (payload as { url?: unknown } | null)?.['url']
    if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'CAR-E-DESKTOP: open-external-url 缺少 url' }
    let u: URL
    try {
      u = new URL(raw.trim())
    } catch {
      return { ok: false, error: 'CAR-E-DESKTOP: 非法 URL' }
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return { ok: false, error: `CAR-E-DESKTOP: 仅允许 http/https 外链（收到 ${u.protocol}）` }
    }
    try {
      await shell.openExternal(u.href)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
  // —— T-FV：文件查看器（预览/落链走宿主；shell 打开 = main 侧能力，同 backup:open-dir 先例） ——
  ipcMain.handle(IpcChannel.FilePreview, (_event, payload: unknown) => callHost(IpcChannel.FilePreview, payload))
  ipcMain.handle(IpcChannel.FileOpen, (_event, payload: unknown) => callHost(IpcChannel.FileOpen, payload))
  // 0.30.0 批 E（ZS-16）：文件变更审查——diff 读取 / 安全还原均走宿主（备份区读取与先保后变在宿主，main 只转发）
  ipcMain.handle(IpcChannel.FileDiff, (_event, payload: unknown) => callHost(IpcChannel.FileDiff, payload))
  ipcMain.handle(IpcChannel.FileRestore, (_event, payload: unknown) => callHost(IpcChannel.FileRestore, payload))
  ipcMain.handle(IpcChannel.FileShellOpen, async (_event, payload: unknown) => {
    const p = (payload ?? {}) as { path?: unknown; how?: unknown }
    const target = typeof p.path === 'string' ? p.path : ''
    if (!target) return { ok: false, error: 'CAR-E-DESKTOP: file:shell-open 缺少 path（string）' }
    // H-2（安全复核 2026-11-29 P0）：双闸在 main 侧执行面收口——白名单扩展 + 危险形态
    // （尾点/尾空格/UNC/ADS/协议串）deny-by-default（预览照常，仅系统打开受限）
    if (isExecutableOpenBlocked(target)) {
      return { ok: false, error: `CAR-E-DESKTOP: 文件不在系统打开白名单（仅预览——${target.split(/[\\/]/).pop()}）` }
    }
    if (p.how === 'browser') {
      // H-2：how:'browser' 服务端复校验——浏览器打开仅 HTML 报表（原 IPC 层零校验 = 任意路径 openExternal）
      if (!isOpenableInBrowser(target)) {
        return { ok: false, error: `CAR-E-DESKTOP: 浏览器打开仅支持 .html/.htm（${target.split(/[\\/]/).pop()}）` }
      }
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
  // CW-1（清单 H2 = Q-CW1）：在资源管理器中显示——仅展示位置（shell.showItemInFolder），不执行不打开；
  // 仅绝对路径 + 危险形态拒（复用 isDangerousPathShape）+ 存在性校验。H-2 系统打开白名单一行不动（reveal 不打开文件）。
  ipcMain.handle(IpcChannel.FileReveal, (_event, payload: unknown) => {
    const p = (payload ?? {}) as { path?: unknown }
    const target = typeof p.path === 'string' ? p.path : ''
    if (!target) return { ok: false, error: 'CAR-E-DESKTOP: file:reveal 缺少 path（string）' }
    if (!path.isAbsolute(target)) return { ok: false, error: 'CAR-E-DESKTOP: file:reveal 仅绝对路径' }
    if (isDangerousPathShape(target)) return { ok: false, error: 'CAR-E-DESKTOP: file:reveal 危险路径形态拒（尾点/UNC/ADS/协议串）' }
    if (!existsSync(target)) return { ok: false, error: `CAR-E-DESKTOP: file:reveal 路径不存在（${target.split(/[\\/]/).pop()}）` }
    try {
      shell.showItemInFolder(target)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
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
  // —— LX-3（随批 A）：页版本历史 / 修订正文 / 回滚（纯透传——落链承载与安全判定在宿主；防回归门 = zb19-gates 配对扫描） ——
  ipcMain.handle(IpcChannel.RepoWikiHistory, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiHistory, payload))
  ipcMain.handle(IpcChannel.RepoWikiRevision, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiRevision, payload))
  ipcMain.handle(IpcChannel.RepoWikiRollback, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiRollback, payload))
  // LX-4（随批 B）：人工回源核验（重读盘页 sha 对拍 → 链上 repo-wiki/verify 叙事 + manifest 页级 verified）
  ipcMain.handle(IpcChannel.RepoWikiVerify, (_event, payload: unknown) => callHost(IpcChannel.RepoWikiVerify, payload))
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
  // —— H2-2（清单 C 组 · Harness²）：harness 现态只读投影（审计页 harness 面） ——
  ipcMain.handle(IpcChannel.GovernanceHarness, (_event, payload: unknown) => callHost(IpcChannel.GovernanceHarness, payload))
  // —— S3-S5：计量聚合（价目未同步金额 = null，渲染层「价目未同步」） ——
  ipcMain.handle(IpcChannel.MeteringSummary, (_event, payload: unknown) => callHost(IpcChannel.MeteringSummary, payload))
  // —— S4-S1：插件/MCP 只读装载面 ——
  ipcMain.handle(IpcChannel.PluginsList, () => callHost(IpcChannel.PluginsList))
  // H-3（安全复核 2026-11-29 P1）：插件文件选择器（main 侧 dialog——同 capability:import-pick
  // 先例；路径源收口为用户显式选取，登记与指纹钉在宿主侧执行）
  ipcMain.handle(IpcChannel.PluginsPick, async (event): Promise<string | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(win!, {
      title: '选择插件模块文件（须位于工作区外——建议 userData/plugins）',
      properties: ['openFile'],
      filters: [{ name: '插件模块', extensions: ['js', 'mjs', 'cjs', 'ts'] }],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    return picked.filePaths[0] ?? null
  })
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
  // —— SKILL.md 导入选择器（M-8：dialog 是唯一路径源——返回交接令牌 + 展示用清单） ——
  ipcMain.handle(IpcChannel.CapabilityImportPick, async (event): Promise<CapabilityImportPickResult | null> => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = await dialog.showOpenDialog(win!, {
      title: '选择 SKILL.md（frontmatter name/description/tags 自动映射，正文 = 规范 spec）',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Markdown 技能文档', extensions: ['md'] }],
    })
    if (picked.canceled || picked.filePaths.length === 0) return null
    return { token: issueImportToken(picked.filePaths), files: picked.filePaths }
  })
  // —— C3-B1：受控浏览器设置/清除面（main 侧能力——窗口与 partition 归 main；缺省关 D-V10-2） ——
  ipcMain.handle(IpcChannel.BrowserGet, () => browserStateDTO())
  ipcMain.handle(IpcChannel.BrowserSet, (_event, payload: unknown) => {
    const enabled = (payload as { enabled?: unknown } | null)?.['enabled'] === true
    browserStore.set({ browserEnabled: enabled })
    return browserStateDTO() // 切换后 restartRequired 标注（CDP 端口 = 启动期开关，重启宿主生效）
  })
  // —— OR-A1：关窗保活设置（main 侧；缺省关；Set 即时生效——创建/销毁托盘） ——
  ipcMain.handle(IpcChannel.KeepAliveGet, () => ({ enabled: keepAliveStore.get().keepAliveEnabled }))
  ipcMain.handle(IpcChannel.KeepAliveSet, (_event, payload: unknown) => {
    const enabled = (payload as { enabled?: unknown } | null)?.['enabled'] === true
    keepAliveStore.set({ keepAliveEnabled: enabled })
    keepAlive?.onSettingsChanged() // 开 = 创建托盘常驻；关 = 销毁托盘（window-all-closed 恢复现状退出）
    return { enabled: keepAliveStore.get().keepAliveEnabled }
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
    // L-4（安全复核 2026-11-29 低危）：拒 UNC/设备路径——桥失守时可把会话日志写到远程共享
    if (typeof raw === 'string' && /^(\\\\|\/\/)/u.test(raw.trim())) {
      throw new Error('CAR-E-DESKTOP: 数据根不支持 UNC/远程共享路径（L-4——会话日志远程外写面收口）')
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
  // H-1（安全复核 2026-11-29 P0）：主窗口导航/新窗口全拦——preload 桥挂在 webContents 上，
  // 导航到远端页面 = 桥整面移交（sendTurn/fileShellOpen/credentialsSave…）。「一次 markdown
  // 链接点击」放大成宿主任意代码执行的链路入口在此收口。
  const ownIndexUrl = pathToFileURL(path.join(__dirname, '..', 'dist', 'renderer', 'index.html')).href
  win.webContents.on('will-navigate', (details) => {
    if (details.url === ownIndexUrl) return // 仅放行自家 file:// index（loadFile 形态）
    details.preventDefault()
    console.error(`[main] will-navigate 已拦截（H-1 导航守卫——${details.url.slice(0, 120)}）`)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    console.error(`[main] window-open 已拒绝（H-1 新窗口守卫——${url.slice(0, 120)}）`)
    return { action: 'deny' }
  })
  await win.loadFile(path.join(__dirname, '..', 'dist', 'renderer', 'index.html'))
  return win
}

app.whenReady().then(async () => {
  registerIpc()
  // OR-A1：保活开关在 boot 已开 = 立即创建托盘常驻（冒烟形态不创建——无头自隔离，app.exit 退出）
  if (process.env.CAR_SMOKE !== '1') keepAlive?.onSettingsChanged()
  // C3-B1/B-2：受控浏览器窗口（缺省关——启用态才创建；窗口可见可并存操作 T-B1，宿主退出销毁/partition 落盘保留）
  if (browserEnabledAtBoot && process.env.CAR_SMOKE !== '1') void createControlledWindow()
  else reapOrphanBrowserTarget() // B-2（D-B2-6）：非启用态启动 = 上一运行孤儿发现文件清理
  // T-23：自动更新初始化 + 启动检查（CAR_SMOKE 无头冒烟跳过——不触网；dev 形态 updater 短路 disabled）
  const smoke = process.env.CAR_SMOKE === '1'
  if (!smoke) {
    initUpdater((s) => {
      broadcastToMainWindows(IpcPushTopic.UpdateStatus, s)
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
    // 上次冒烟的残留：宿主进程持工作区目录句柄（监视线程）、Chromium 持 profile 文件锁——存活期间
    // Windows 不允许删；进程已退出，本次启动时清（每跑一次清上一次的，不累积；并发冒烟占用 = 跳过）
    for (const name of readdirSync(tmpdir())) {
      const isWsLeftover = name.startsWith('car-smoke-ws-')
      const isUdLeftover = name.startsWith('car-smoke-ud-') && name !== smokeUserData // 本次自隔离 profile 在用，不删
      if (!isWsLeftover && !isUdLeftover) continue
      try {
        rmSync(path.join(tmpdir(), name), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
      } catch { /* 被占用 = 跳过 */ }
    }
    const smokeWs = mkdtempSync(path.join(tmpdir(), 'car-smoke-ws-'))
    // 宿主进程仍在写/持有工作区——带重试删除，失败只告警不判红（残留由下次冒烟启动时清理；
    // 自隔离 profile 在进程存活期间恒被 Chromium 锁住，不在退出路径做无用功，同由下次启动时清理）
    const cleanupSmokeWs = (): void => {
      try {
        rmSync(smokeWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
      } catch (err) {
        console.error(`[main] 冒烟临时工作区清理失败（下次冒烟启动时清理）：${smokeWs}`, err instanceof Error ? err.message : err)
      }
    }
    try {
      const bridgeOk = await win.webContents.executeJavaScript(
        "!!window.car && typeof window.car.probe === 'function' && typeof window.car.sendTurn === 'function' && typeof window.car.onSessionEvent === 'function' && typeof window.car.auditReport === 'function' && typeof window.car.meteringSummary === 'function' && typeof window.car.fileSecurityGet === 'function' && typeof window.car.commandSecurityGet === 'function' && typeof window.car.repoWikiSettingsGet === 'function' && typeof window.car.filePreview === 'function' && typeof window.car.fileShellOpen === 'function' && typeof window.car.killSubagent === 'function' && typeof window.car.bashOutput === 'function' && typeof window.car.memoryEvolve === 'function' && typeof window.car.personalizationGet === 'function' && typeof window.car.userProfileGet === 'function' && typeof window.car.repoWikiGet === 'function' && typeof window.car.deployInfo === 'function' && typeof window.car.onSessionRuntime === 'function' && typeof window.car.onQuestionResolved === 'function' && typeof window.car.onHostStatus === 'function'",
      )
      // 批 B（S-04）真链：宿主状态推送——渲染层侧订阅（晚于应用自身的首个 RPC，starting 不保证可见，
      // 只断言「收到过同代次的状态推送」= main → 渲染层推送链通）；starting → ready 全序以 main 侧广播留痕为准
      await win.webContents.executeJavaScript('window.__carHostStatus = []; window.car.onHostStatus((p) => window.__carHostStatus.push(p)); true')
      const probe = (await win.webContents.executeJavaScript('window.car.probe()')) as {
        seamVersion?: string
        symbolCount?: number
      } | null
      const rendererHostStatus = (await win.webContents.executeJavaScript('window.__carHostStatus')) as Array<{ hostEpoch: number; status: string }>
      // 批 B（S-03/S-04）真链：代次注入（main → fork env → host-entry → 宿主）——临时工作区建会话并打开，
      // 打开结果必带运行时快照且 hostEpoch 与广播代次一致
      const runtimeCheck = (await win.webContents.executeJavaScript(
        `(async () => {
          const ws = await window.car.registerWorkspaceByPath(${JSON.stringify(smokeWs)})
          const sess = await window.car.createSession(ws.id)
          const opened = await window.car.openSession(ws.id, sess.sessionId)
          return { hasRuntime: !!opened.runtime, hostEpoch: opened.runtime ? opened.runtime.hostEpoch : null, phase: opened.runtime ? opened.runtime.phase : null, activeTurnId: opened.runtime ? opened.runtime.activeTurnId : null }
        })()`,
      )) as { hasRuntime: boolean; hostEpoch: number | null; phase: string | null; activeTurnId: string | null }
      const epoch = hostStatusLog[0]?.hostEpoch ?? null
      const hostOk =
        hostStatusLog.map((s) => s.status).join(',') === 'starting,ready' && hostStatusLog.every((s) => s.hostEpoch === epoch) &&
        rendererHostStatus.length > 0 && rendererHostStatus.every((s) => s.hostEpoch === epoch) &&
        runtimeCheck.hasRuntime && runtimeCheck.hostEpoch === epoch && runtimeCheck.phase === 'idle' && runtimeCheck.activeTurnId === null
      const ok = bridgeOk === true && typeof probe?.seamVersion === 'string' && /^\d+\.\d+\.\d+/.test(probe.seamVersion) && hostOk
      cleanupSmokeWs()
      console.log(`CAR_SMOKE_OK ${JSON.stringify({ bridgeOk, seamVersion: probe?.seamVersion, symbolCount: probe?.symbolCount, hostStatus: hostStatusLog, rendererHostStatus, runtimeCheck })}`)
      app.exit(ok ? 0 : 1)
    } catch (err) {
      console.error(`CAR_SMOKE_FAIL ${String(err)}`)
      cleanupSmokeWs()
      app.exit(1)
    }
    return
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow(true)
  })
})

app.on('window-all-closed', () => {
  // OR-A1：保活态（开关开 + 宿主未 exited）= 不退出托盘常驻；否则 = 现状退出（缺省关零漂移）
  keepAlive?.onWindowAllClosed()
})

// OR-A1：保活态显式退出（应用菜单 Quit）走优雅收口——拦截一次，drain 后再 quit；关闭态放行（零漂移）
app.on('before-quit', (e) => {
  keepAlive?.onBeforeQuit(e)
})
