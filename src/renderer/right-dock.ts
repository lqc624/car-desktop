/**
 * 0.33.0 会话窗口 P0-3：右栏统一停靠面（dock）——状态模型 + 纯函数 + 端侧持久化。
 *
 * 口径：
 *  - 右栏不再只属于「产出区」：产出 / 变更 / 文件预览 / diff / 谱系 / 子链（ChainView）都登记为 dock tab；
 *  - tab 身份 = 稳定 id（produced / changes / lineage / file:<abs> / subchain:<childId>）；同 id 去重聚焦；
 *  - 子链视图单活动（chain-live 归并器单例）——打开新子链会替换旧 subchain tab；
 *  - 状态按会话隔离持久化：`car-desktop.rightdock.v1::<wsId>::<sid>`（localStorage 端侧元数据，不落链）；
 *    存储不可用 / JSON 坏 = 降级空 dock，不阻塞；
 *  - 纯函数面（node 可测）零 React / 零 window 依赖。
 */
import type { KV } from './kv.ts'
import { dockKindLabel } from './ui-registry.ts'

export const DOCK_KEY_PREFIX = 'car-desktop.rightdock.v1'

export const DOCK_PRODUCED_ID = 'produced'
export const DOCK_CHANGES_ID = 'changes'
export const DOCK_LINEAGE_ID = 'lineage'
// 0.34.0 P1-9：Plan 模式计划审阅（右栏 dock tab）
export const DOCK_PLAN_ID = 'plan'
// CW-1（清单 H2 = Q-CW1）：工作区文件停靠页（右栏 dock tab；不默认打开，按会话持久）
export const DOCK_FILES_ID = 'files'

export type DockTab =
  | { id: typeof DOCK_PRODUCED_ID; kind: 'produced' }
  | { id: typeof DOCK_CHANGES_ID; kind: 'changes' }
  | { id: typeof DOCK_LINEAGE_ID; kind: 'lineage' }
  | { id: typeof DOCK_PLAN_ID; kind: 'plan' }
  | { id: typeof DOCK_FILES_ID; kind: 'files' }
  | {
      id: string
      kind: 'file'
      /** 绝对路径（按工作区 root 词法解析后的 ViewerTarget.path） */
      path: string
      source: 'produced' | 'attach'
      changeSeq?: number
      openDiffTab?: boolean
    }
  | { id: string; kind: 'subchain'; childId: string; parentSessionId: string }

export type DockTabKind = DockTab['kind']

export interface DockState {
  tabs: DockTab[]
  activeId: string | null
  fullscreen: boolean
  /** 右栏临时收起（保留 tabs；重新打开任一 tab / 点头部右栏开关恢复） */
  collapsed: boolean
}

export const EMPTY_DOCK: DockState = { tabs: [], activeId: null, fullscreen: false, collapsed: false }

const baseName = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p

export function producedTab(): DockTab {
  return { id: DOCK_PRODUCED_ID, kind: 'produced' }
}
export function changesTab(): DockTab {
  return { id: DOCK_CHANGES_ID, kind: 'changes' }
}
export function lineageTab(): DockTab {
  return { id: DOCK_LINEAGE_ID, kind: 'lineage' }
}
export function planTab(): DockTab {
  return { id: DOCK_PLAN_ID, kind: 'plan' }
}
export function filesTab(): DockTab {
  return { id: DOCK_FILES_ID, kind: 'files' }
}
export function fileTab(params: { path: string; source: 'produced' | 'attach'; changeSeq?: number; openDiffTab?: boolean }): DockTab {
  return {
    id: `file:${params.path}`,
    kind: 'file',
    path: params.path,
    source: params.source,
    ...(params.changeSeq !== undefined ? { changeSeq: params.changeSeq } : {}),
    ...(params.openDiffTab ? { openDiffTab: true } : {}),
  }
}
export function subchainTab(childId: string, parentSessionId: string): DockTab {
  return { id: `subchain:${childId}`, kind: 'subchain', childId, parentSessionId }
}

export function dockTabId(tab: DockTab): string {
  return tab.id
}

export function dockTabTitle(tab: DockTab): string {
  switch (tab.kind) {
    case 'produced':
      return dockKindLabel('produced', '产出')
    case 'changes':
      return dockKindLabel('changes', '变更')
    case 'lineage':
      return dockKindLabel('lineage', '谱系')
    case 'plan':
      return dockKindLabel('plan', '计划')
    case 'files':
      return dockKindLabel('files', '文件')
    case 'file': {
      const name = baseName(tab.path)
      return tab.openDiffTab ? `${name} · 变更` : name
    }
    case 'subchain':
      return `子链 ${tab.childId}`
  }
}

/** 0.34.0 P2-11：扩展 dock kind 的标题读取口（注册表缺省回退 kind 本身） */
export function dockTabKindTitle(kind: string): string {
  return dockKindLabel(kind)
}

export function findDockTab(state: DockState, id: string): DockTab | null {
  return state.tabs.find((t) => t.id === id) ?? null
}

export function isDockTabOpen(state: DockState, id: string): boolean {
  return state.tabs.some((t) => t.id === id)
}

/** 当前活动 tab（activeId 失效时回退第一枚——读盘/关 tab 后的确定性口径） */
export function activeDockTabOf(state: DockState): DockTab | null {
  if (state.tabs.length === 0) return null
  return state.tabs.find((t) => t.id === state.activeId) ?? state.tabs[0] ?? null
}

/** 右栏当前是否可见（有 tab 且未被收起） */
export function isDockVisible(state: DockState): boolean {
  return state.tabs.length > 0 && !state.collapsed
}

/** 指定 tab 是否处于打开且可见状态（toolbar pill 的 on 态 / 渲染判定） */
export function isDockTabShown(state: DockState, id: string): boolean {
  return !state.collapsed && state.tabs.some((t) => t.id === id)
}

/** 打开 / 聚焦 tab：同 id 去重（file tab 以新参数覆盖并聚焦）；新 subchain 替换旧 subchain（单活动约束） */
export function openDockTab(state: DockState, tab: DockTab): DockState {
  const base = tab.kind === 'subchain' && state.tabs.some((t) => t.kind === 'subchain' && t.id !== tab.id)
    ? state.tabs.filter((t) => t.kind !== 'subchain' || t.id === tab.id)
    : state.tabs
  const idx = base.findIndex((t) => t.id === tab.id)
  const tabs = idx >= 0 ? base.map((t, i) => (i === idx ? tab : t)) : [...base, tab]
  return { ...state, tabs, activeId: tab.id, collapsed: false }
}

export function closeDockTab(state: DockState, id: string): DockState {
  const idx = state.tabs.findIndex((t) => t.id === id)
  if (idx < 0) return state
  const tabs = state.tabs.filter((t) => t.id !== id)
  const activeId = state.activeId === id || state.activeId === null
    ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null)
    : state.activeId
  return { ...state, tabs, activeId, fullscreen: tabs.length > 0 ? state.fullscreen : false, collapsed: tabs.length > 0 ? state.collapsed : false }
}

export function activateDockTab(state: DockState, id: string): DockState {
  if (!state.tabs.some((t) => t.id === id)) return state
  if (state.activeId === id && !state.collapsed) return state
  return { ...state, activeId: id, collapsed: false }
}

export function toggleDockFullscreen(state: DockState): DockState {
  if (state.tabs.length === 0) return state
  return { ...state, fullscreen: !state.fullscreen, collapsed: false }
}

export function toggleDockCollapsed(state: DockState): DockState {
  if (state.tabs.length === 0) return state
  const collapsed = !state.collapsed
  return { ...state, collapsed, fullscreen: collapsed ? false : state.fullscreen }
}

/** 收起整栏（tabs 保留，便于再展开）——「右栏开关」用 */
export function collapseDock(state: DockState): DockState {
  if (state.tabs.length === 0 || state.collapsed) return state
  return { ...state, collapsed: true, fullscreen: false }
}

export function dockStorageKey(wsId: string, sid: string): string {
  return `${DOCK_KEY_PREFIX}::${wsId}::${sid}`
}

function normalizeTab(raw: unknown): DockTab | null {
  if (raw === null || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r['id'] === 'string' ? r['id'] : null
  if (!id) return null
  switch (r['kind']) {
    case 'produced':
      return { id: DOCK_PRODUCED_ID, kind: 'produced' }
    case 'changes':
      return { id: DOCK_CHANGES_ID, kind: 'changes' }
    case 'lineage':
      return { id: DOCK_LINEAGE_ID, kind: 'lineage' }
    case 'plan':
      return { id: DOCK_PLAN_ID, kind: 'plan' }
    case 'files':
      return { id: DOCK_FILES_ID, kind: 'files' }
    case 'file': {
      const path = r['path']
      if (typeof path !== 'string' || path === '') return null
      const source = r['source'] === 'attach' ? 'attach' : 'produced'
      const changeSeq = typeof r['changeSeq'] === 'number' && Number.isFinite(r['changeSeq']) ? r['changeSeq'] : undefined
      return {
        id: `file:${path}`,
        kind: 'file',
        path,
        source,
        ...(changeSeq !== undefined ? { changeSeq } : {}),
        ...(r['openDiffTab'] === true ? { openDiffTab: true } : {}),
      }
    }
    case 'subchain': {
      const childId = r['childId']
      const parentSessionId = r['parentSessionId']
      if (typeof childId !== 'string' || childId === '' || typeof parentSessionId !== 'string') return null
      return { id: `subchain:${childId}`, kind: 'subchain', childId, parentSessionId }
    }
    default:
      return null
  }
}

/** 读盘校验：坏 JSON / 缺字段 / 重复 id 一律丢弃该条，保证 dock 状态自洽（不抛异常） */
export function normalizeDock(raw: unknown): DockState {
  if (raw === null || typeof raw !== 'object') return { ...EMPTY_DOCK, tabs: [] }
  const r = raw as Record<string, unknown>
  const rawTabs = Array.isArray(r['tabs']) ? r['tabs'] : []
  const seen = new Set<string>()
  const tabs: DockTab[] = []
  for (const t of rawTabs) {
    const tab = normalizeTab(t)
    if (!tab || seen.has(tab.id)) continue
    seen.add(tab.id)
    tabs.push(tab)
  }
  const rawActive = typeof r['activeId'] === 'string' ? r['activeId'] : null
  const activeId = rawActive !== null && tabs.some((t) => t.id === rawActive) ? rawActive : (tabs[0]?.id ?? null)
  const fullscreen = tabs.length > 0 && r['fullscreen'] === true
  return { tabs, activeId, fullscreen, collapsed: tabs.length > 0 && !fullscreen && r['collapsed'] === true }
}

export function readDock(store: KV | null, wsId: string, sid: string): DockState {
  if (!store) return { ...EMPTY_DOCK, tabs: [] }
  try {
    const raw = store.getItem(dockStorageKey(wsId, sid))
    if (!raw) return { ...EMPTY_DOCK, tabs: [] }
    return normalizeDock(JSON.parse(raw))
  } catch {
    return { ...EMPTY_DOCK, tabs: [] }
  }
}

export function writeDock(store: KV | null, wsId: string, sid: string, state: DockState): boolean {
  if (!store) return false
  try {
    store.setItem(dockStorageKey(wsId, sid), JSON.stringify({ tabs: state.tabs, activeId: state.activeId, fullscreen: state.fullscreen, collapsed: state.collapsed }))
    return true
  } catch {
    return false
  }
}