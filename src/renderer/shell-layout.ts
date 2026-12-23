/**
 * 0.34.0 P2-10：外壳响应式布局纯函数面——侧栏可折叠 / 可调宽、断点（wide / compact / drawer）、
 * 右栏 push / fullscreen 宽度约束（首开 45% 视口、保留用户像素宽度、上限 70%、下限 300、中栏保底 400）。
 *
 * 口径：全部为端侧 UI 偏好（localStorage，读写失败降级不阻塞）；几何策略纯函数可 node 直测。
 */
import type { KV } from './kv.ts'

export const SIDEBAR_MIN_WIDTH = 264
export const SIDEBAR_MAX_WIDTH = 420
export const SIDEBAR_DEFAULT_WIDTH = 280
export const SIDEBAR_RAIL_WIDTH = 56
export const SHELL_DRAWER_BREAKPOINT = 768
export const SHELL_COMPACT_BREAKPOINT = 1024
export const CHAT_MIN_WIDTH = 400
export const DOCK_MIN_WIDTH = 300
export const DOCK_INITIAL_VIEWPORT_RATIO = 0.45
export const DOCK_MAX_VIEWPORT_RATIO = 0.7
/** 主区左右 padding（20/24）与 chat-row gap 的合计预留，用于计算 push 模式可用宽度 */
export const MAIN_HORIZONTAL_RESERVE = 48
export const CHAT_ROW_GAP = 12

export const SIDEBAR_WIDTH_KEY = 'car-desktop.layout.sidebarWidth'
export const SIDEBAR_COLLAPSED_KEY = 'car-desktop.layout.sidebarCollapsed'
export const DOCK_WIDTH_KEY = 'car-desktop.layout.dockWidth'

export type ShellMode = 'wide' | 'compact' | 'drawer'

export function clampSidebarWidth(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return SIDEBAR_DEFAULT_WIDTH
  return Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, n)))
}

export function normalizeDockPreferredWidth(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.round(n)
}

export function shellModeOf(viewportWidth: number): ShellMode {
  const vw = Number.isFinite(viewportWidth) ? viewportWidth : 1280
  if (vw < SHELL_DRAWER_BREAKPOINT) return 'drawer'
  if (vw < SHELL_COMPACT_BREAKPOINT) return 'compact'
  return 'wide'
}

export interface ShellLayoutInput {
  viewportWidth: number
  sidebarWidth: number
  /** 用户显式折叠侧栏（宽屏持久偏好） */
  sidebarCollapsed: boolean
  /** compact 窥视展开 / drawer 打开（内存态） */
  sidebarOpen: boolean
  dockVisible: boolean
  /** 用户拖拽过的右栏像素宽度（null = 尚未拖拽，首次打开按 45% 视口） */
  dockPreferredWidth: number | null
  dockFullscreen: boolean
}

export interface ShellLayoutState {
  mode: ShellMode
  /** 56px 图标轨道态（compact / wide） */
  sidebarRail: boolean
  sidebarDrawer: boolean
  sidebarDrawerOpen: boolean
  /** 侧栏实际占位宽度（px；drawer 关闭 = 0） */
  sidebarWidthPx: number
  /** drawer 打开时的遮罩层 */
  showBackdrop: boolean
  dockMode: 'hidden' | 'push' | 'fullscreen'
  /** push 模式下实际右栏宽度（px） */
  dockWidthPx: number
  /** 中栏 400 保护与右栏 300 下限冲突：先压到 300，再报空间不足 */
  spaceShort: boolean
}

export function computeShellLayout(input: ShellLayoutInput): ShellLayoutState {
  const vw = Number.isFinite(input.viewportWidth) && input.viewportWidth > 0 ? Math.floor(input.viewportWidth) : 1280
  const width = clampSidebarWidth(input.sidebarWidth)
  const mode = shellModeOf(vw)
  if (mode === 'drawer') {
    const open = input.sidebarOpen === true
    const dockMode: ShellLayoutState['dockMode'] = input.dockVisible ? 'fullscreen' : 'hidden'
    return {
      mode,
      sidebarRail: false,
      sidebarDrawer: true,
      sidebarDrawerOpen: open,
      sidebarWidthPx: open ? width : 0,
      showBackdrop: open,
      dockMode,
      dockWidthPx: 0,
      spaceShort: false,
    }
  }
  const rail = input.sidebarCollapsed || (mode === 'compact' && (!input.sidebarOpen || input.dockVisible))
  const sidebarWidthPx = rail ? SIDEBAR_RAIL_WIDTH : width
  let dockMode: ShellLayoutState['dockMode'] = 'hidden'
  let dockWidthPx = 0
  let spaceShort = false
  if (input.dockVisible) {
    if (input.dockFullscreen) {
      dockMode = 'fullscreen'
    } else {
      dockMode = 'push'
      const maxByViewport = Math.floor(vw * DOCK_MAX_VIEWPORT_RATIO)
      const maxForChat = vw - sidebarWidthPx - MAIN_HORIZONTAL_RESERVE - CHAT_ROW_GAP - CHAT_MIN_WIDTH
      const maxAllowed = Math.min(maxByViewport, maxForChat)
      if (maxAllowed < DOCK_MIN_WIDTH) {
        dockWidthPx = DOCK_MIN_WIDTH
        spaceShort = true
      } else {
        let desired = normalizeDockPreferredWidth(input.dockPreferredWidth)
        if (desired === null) {
          const desiredViewport = Math.round(vw * DOCK_INITIAL_VIEWPORT_RATIO)
          // 宽屏且 45% 视口会挤压中栏到 400 以下时，回落既有产出区 42% 会话行几何（0.33.0 P0 回归兼容），
          // 避免首开在 1280 窗口既挤不下 45% 又把产出栏撑到 56% 行宽；1440+ 仍按 DSH 45% 视口。
          const legacyRowWidth = Math.round(Math.max(0, vw - sidebarWidthPx - MAIN_HORIZONTAL_RESERVE) * 0.42)
          desired = mode === 'wide' && desiredViewport > maxForChat ? legacyRowWidth : desiredViewport
        }
        dockWidthPx = Math.max(DOCK_MIN_WIDTH, Math.min(desired, maxAllowed))
      }
    }
  }
  return {
    mode,
    sidebarRail: rail,
    sidebarDrawer: false,
    sidebarDrawerOpen: false,
    sidebarWidthPx,
    showBackdrop: false,
    dockMode,
    dockWidthPx,
    spaceShort,
  }
}

export function readSidebarWidth(store: KV | null): number {
  if (!store) return SIDEBAR_DEFAULT_WIDTH
  try {
    const raw = store.getItem(SIDEBAR_WIDTH_KEY)
    return raw === null ? SIDEBAR_DEFAULT_WIDTH : clampSidebarWidth(raw)
  } catch {
    return SIDEBAR_DEFAULT_WIDTH
  }
}

export function writeSidebarWidth(store: KV | null, value: number): boolean {
  if (!store) return false
  try {
    store.setItem(SIDEBAR_WIDTH_KEY, String(clampSidebarWidth(value)))
    return true
  } catch {
    return false
  }
}

export function readSidebarCollapsed(store: KV | null): boolean {
  if (!store) return false
  try {
    return store.getItem(SIDEBAR_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeSidebarCollapsed(store: KV | null, collapsed: boolean): boolean {
  if (!store) return false
  try {
    if (collapsed) store.setItem(SIDEBAR_COLLAPSED_KEY, '1')
    else store.removeItem(SIDEBAR_COLLAPSED_KEY)
    return true
  } catch {
    return false
  }
}

export function readDockWidth(store: KV | null): number | null {
  if (!store) return null
  try {
    const raw = store.getItem(DOCK_WIDTH_KEY)
    return raw === null ? null : normalizeDockPreferredWidth(raw)
  } catch {
    return null
  }
}

export function writeDockWidth(store: KV | null, value: number): boolean {
  if (!store) return false
  try {
    const w = normalizeDockPreferredWidth(value)
    if (w === null) return false
    store.setItem(DOCK_WIDTH_KEY, String(w))
    return true
  } catch {
    return false
  }
}