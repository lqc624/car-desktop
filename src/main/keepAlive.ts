/**
 * OR-A1 · 关窗保活生命周期纯逻辑（清单 H10 = Q-OR-1 裁「立项最小」；《Orca多Agent开发环境借鉴与CAR立项方案》§4.1.3）
 *
 * 形态裁决（host-supervisor 同款）：生命周期决策与收口编排是纯逻辑、可注入、node:test 可测；
 * main.ts 只做 Electron 接线（Tray / BrowserWindow / app / utilityProcess）。本模块零 electron 依赖。
 *
 * 口径：
 *  - **缺省关 = 空态零漂移**：keepAliveEnabled=false 时 window-all-closed → app.quit（与现状逐字节一致）、
 *    before-quit 不拦截不 drain、托盘不创建；
 *  - **保活态**：keepAliveEnabled=true 且宿主未 exited → 关全部窗不退出、托盘常驻（宿主继续跑长任务）；
 *  - **显式退出走优雅收口**：托盘「退出」/ 保活态应用菜单 Quit → drainHost（在途回合 turnEnd 先落盘）→ app.quit；
 *    quitting 旗标防 before-quit 二次 drain；
 *  - **托盘图标**：running = 有回合在跑（phase 非 idle/faulted），否则 idle；宿主状态 / 会话运行时变化即刷新；
 *  - 重开窗 = 既有 createWindow → session:open 活运行时快照（hostEpoch 同代次）+ 链盘回放（本模块不涉回放）。
 */

export type HostState = 'idle' | 'starting' | 'ready' | 'exited'
export type TrayIcon = 'running' | 'idle'

/** 关全部窗时的裁决：保活态（开关开 + 宿主未 exited）= 不退出托盘常驻；否则 = 退出（现状） */
export function decideWindowAllClosed(opts: { keepAliveEnabled: boolean; hostState: HostState }): 'keep-alive' | 'quit' {
  return opts.keepAliveEnabled && opts.hostState !== 'exited' ? 'keep-alive' : 'quit'
}

/** 托盘图标：宿主 ready 且有回合在跑 = running；其余 = idle */
export function trayIconFor(opts: { hostState: HostState; runInFlight: boolean }): TrayIcon {
  return opts.hostState === 'ready' && opts.runInFlight ? 'running' : 'idle'
}

/** 会话运行时 phase 聚合：任一非 idle/faulted = 有回合在跑（running / waiting-authz / waiting-question） */
export function aggregateRunInFlight(phases: Iterable<string>): boolean {
  for (const p of phases) if (p !== 'idle' && p !== 'faulted') return true
  return false
}

export interface KeepAliveDeps {
  isEnabled(): boolean
  hostState(): HostState
  runInFlight(): boolean
  /** 优雅收口（main 接 callHost('host:shutdown')——在途回合 turnEnd 先落盘 + 级联 close） */
  drainHost(): Promise<unknown>
  quitApp(): void
  ensureTray(icon: TrayIcon): void
  setTrayIcon(icon: TrayIcon): void
  destroyTray(): void
  openMainWindow(): void
  /** 收口异常留痕（main = console.error；不阻断退出） */
  onError?(err: unknown): void
}

export interface KeepAliveController {
  /** app 'window-all-closed' */
  onWindowAllClosed(): void
  /** app 'before-quit'（保活态拦截走优雅收口；关闭态放行 = 零漂移） */
  onBeforeQuit(e: { preventDefault(): void }): void
  /** 托盘「退出」菜单 = 显式优雅退出 */
  onExplicitQuit(): void
  /** 托盘「打开主窗口」菜单 / activate */
  onOpenMainWindow(): void
  /** 宿主状态广播 / 会话运行时变化 → 刷新托盘图标 */
  refreshTray(): void
  /** 设置开关切换 → 创建 / 销毁托盘 */
  onSettingsChanged(): void
  dispose(): void
}

export function createKeepAliveController(deps: KeepAliveDeps): KeepAliveController {
  let quitting = false
  let trayActive = false

  function icon(): TrayIcon {
    return trayIconFor({ hostState: deps.hostState(), runInFlight: deps.runInFlight() })
  }
  function syncTray(): void {
    if (deps.isEnabled()) {
      if (!trayActive) {
        deps.ensureTray(icon())
        trayActive = true
      } else {
        deps.setTrayIcon(icon())
      }
    } else if (trayActive) {
      deps.destroyTray()
      trayActive = false
    }
  }
  function gracefulQuit(): void {
    if (quitting) return
    quitting = true
    deps
      .drainHost()
      .catch((err) => deps.onError?.(err))
      .finally(() => deps.quitApp())
  }

  return {
    onWindowAllClosed() {
      if (decideWindowAllClosed({ keepAliveEnabled: deps.isEnabled(), hostState: deps.hostState() }) === 'keep-alive') {
        syncTray() // 不退出——托盘常驻，宿主继续跑
        return
      }
      deps.quitApp() // 关闭态 / 宿主已 exited = 现状退出（before-quit 关闭态不拦截）
    },
    onBeforeQuit(e) {
      if (quitting || !deps.isEnabled()) return // 已在收口 / 关闭态 = 放行（零漂移）
      e.preventDefault()
      gracefulQuit()
    },
    onExplicitQuit() {
      gracefulQuit()
    },
    onOpenMainWindow() {
      deps.openMainWindow()
    },
    refreshTray() {
      if (trayActive) deps.setTrayIcon(icon())
    },
    onSettingsChanged() {
      syncTray()
    },
    dispose() {
      if (trayActive) {
        deps.destroyTray()
        trayActive = false
      }
    },
  }
}
