/**
 * 0.34.0 P2-11：渲染层最小扩展点 registry（3 个注册点）——会话内 View / 会话头 action / 右栏 tab kind。
 *
 * 口径：
 *  - 轻量、纯数据 + 可选回调，不依赖 React 运行时（render 仅类型引用 ReactNode）；
 *  - 内置项与扩展项同表登记：后注册同 id 覆盖（保持原顺序与 builtin 标记）；order 升序、同 order 按注册序；
 *  - 订阅通知：App 挂载后可感知运行期追加，无需刷新；
 *  - i18n 后置（P2-11 只铺最小扩展点，不引入 locale 体系）。
 */
import type { ReactNode } from 'react'

export interface ConversationViewRenderContext {
  workspaceId: string
  sessionId: string
  events: readonly unknown[]
}

export interface ConversationViewContribution {
  id: string
  label: string
  hint?: string
  order: number
  builtin?: boolean
  render?: (ctx: ConversationViewRenderContext) => ReactNode
}

export interface HeaderActionContribution {
  id: string
  label: string
  icon?: string
  title?: string
  order: number
  onClick?: () => void
}

export interface DockTabKindContribution {
  kind: string
  label: string
  icon?: string
  order: number
}

interface Entry<T> {
  key: string
  def: T
  seq: number
}

const ID_RE = /^[a-z][a-z0-9-]*$/
const listeners = new Set<() => void>()
let version = 0
let seq = 0

function bump(): void {
  version++
  for (const l of [...listeners]) {
    try {
      l()
    } catch {
      /* 订阅者异常不影响注册表写 */
    }
  }
}

export function uiRegistryVersion(): number {
  return version
}

export function subscribeUiRegistry(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function cleanKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  return ID_RE.test(s) ? s : null
}

function cleanLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  return s.length > 0 ? s.slice(0, 60) : null
}

function cleanOrder(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(n) ? n : 100
}

function sorted<T>(entries: Map<string, Entry<T>>): T[] {
  return [...entries.values()].sort((a, b) => {
    const ao = (a.def as unknown as { order?: number }).order ?? 100
    const bo = (b.def as unknown as { order?: number }).order ?? 100
    if (ao !== bo) return ao - bo
    return a.seq - b.seq
  }).map((e) => e.def)
}

// ────────────── 注册点 1：会话内 View ──────────────

const views = new Map<string, Entry<ConversationViewContribution>>()
const BUILTIN_VIEW_IDS = new Set<string>(['chat', 'trace', 'files', 'subchains'])

export function registerConversationView(def: {
  id: string
  label: string
  hint?: string
  order?: number
  builtin?: boolean
  render?: (ctx: ConversationViewRenderContext) => ReactNode
}): boolean {
  const id = cleanKey(def?.id)
  const label = cleanLabel(def?.label)
  if (!id || !label) return false
  const prev = views.get(id)
  const builtin = BUILTIN_VIEW_IDS.has(id) || prev?.def.builtin === true || def.builtin === true
  const next: ConversationViewContribution = {
    id,
    label,
    ...(typeof def.hint === 'string' && def.hint.trim() ? { hint: def.hint.trim() } : {}),
    order: cleanOrder(def.order ?? prev?.def.order ?? 100),
    builtin,
    ...(typeof def.render === 'function' ? { render: def.render } : prev?.def.render ? { render: prev.def.render } : {}),
  }
  views.set(id, { key: id, def: next, seq: prev?.seq ?? seq++ })
  bump()
  return true
}

export function unregisterConversationView(id: string): boolean {
  if (BUILTIN_VIEW_IDS.has(id)) return false
  const ok = views.delete(id)
  if (ok) bump()
  return ok
}

export function listConversationViews(): ConversationViewContribution[] {
  return sorted(views)
}

/** 内置 View 由 ChatHeader/App 原生渲染；扩展 View 走本列表追加到 tab 行并走通用扩展面板 */
export function listExtraConversationViews(): ConversationViewContribution[] {
  return sorted(views).filter((v) => v.builtin !== true)
}

export function getConversationView(id: string): ConversationViewContribution | null {
  return views.get(id)?.def ?? null
}

export function isRegisteredConversationView(id: string): boolean {
  return views.has(id)
}

// ────────────── 注册点 2：会话头 action ──────────────

const headerActions = new Map<string, Entry<HeaderActionContribution>>()

export function registerHeaderAction(def: {
  id: string
  label: string
  icon?: string
  title?: string
  order?: number
  onClick?: () => void
}): boolean {
  const id = cleanKey(def?.id)
  const label = cleanLabel(def?.label)
  if (!id || !label) return false
  const prev = headerActions.get(id)
  const next: HeaderActionContribution = {
    id,
    label,
    ...(typeof def.icon === 'string' && def.icon.trim() ? { icon: def.icon.trim().slice(0, 4) } : {}),
    ...(typeof def.title === 'string' && def.title.trim() ? { title: def.title.trim() } : {}),
    order: cleanOrder(def.order ?? prev?.def.order ?? 100),
    ...(typeof def.onClick === 'function' ? { onClick: def.onClick } : prev?.def.onClick ? { onClick: prev.def.onClick } : {}),
  }
  headerActions.set(id, { key: id, def: next, seq: prev?.seq ?? seq++ })
  bump()
  return true
}

export function unregisterHeaderAction(id: string): boolean {
  const ok = headerActions.delete(id)
  if (ok) bump()
  return ok
}

export function listHeaderActions(): HeaderActionContribution[] {
  return sorted(headerActions)
}

export function getHeaderAction(id: string): HeaderActionContribution | null {
  return headerActions.get(id)?.def ?? null
}

// ────────────── 注册点 3：右栏 dock tab kind ──────────────

const dockKinds = new Map<string, Entry<DockTabKindContribution>>()

export function registerDockTabKind(def: { kind: string; label: string; icon?: string; order?: number }): boolean {
  const kind = cleanKey(def?.kind)
  const label = cleanLabel(def?.label)
  if (!kind || !label) return false
  const prev = dockKinds.get(kind)
  const next: DockTabKindContribution = {
    kind,
    label,
    ...(typeof def.icon === 'string' && def.icon.trim() ? { icon: def.icon.trim().slice(0, 4) } : {}),
    order: cleanOrder(def.order ?? prev?.def.order ?? 100),
  }
  dockKinds.set(kind, { key: kind, def: next, seq: prev?.seq ?? seq++ })
  bump()
  return true
}

export function unregisterDockTabKind(kind: string): boolean {
  const ok = dockKinds.delete(kind)
  if (ok) bump()
  return ok
}

export function listDockTabKinds(): DockTabKindContribution[] {
  return sorted(dockKinds)
}

export function dockKindLabel(kind: string, fallback?: string): string {
  return dockKinds.get(kind)?.def.label ?? fallback ?? kind
}

export function dockKindIcon(kind: string, fallback = '📎'): string {
  return dockKinds.get(kind)?.def.icon ?? fallback
}

// ────────────── 内置注册（与既有 UI 单源对齐） ──────────────

function registerBuiltins(): void {
  registerConversationView({ id: 'chat', label: '对话', hint: '会话消息流（工具卡 / 思考块 / 变更摘要 / 输入区）', order: 10, builtin: true })
  registerConversationView({ id: 'trace', label: '轨迹', hint: '审计流水（本会话哈希链校验 + 事件表 + 取证包导出）', order: 20, builtin: true })
  registerConversationView({ id: 'files', label: '文件', hint: '本会话产出文件与文件变更（点击预览 / 查看 diff）', order: 30, builtin: true })
  registerConversationView({ id: 'subchains', label: '子链', hint: '本会话派生的子 Agent 子链（点击打开子链对话）', order: 40, builtin: true })

  registerHeaderAction({ id: 'copy-session-id', label: '复制会话 ID', icon: '⧉', title: '复制当前会话 ID', order: 10 })

  registerDockTabKind({ kind: 'produced', label: '产出', icon: '📄', order: 10 })
  registerDockTabKind({ kind: 'changes', label: '变更', icon: '✎', order: 20 })
  registerDockTabKind({ kind: 'lineage', label: '谱系', icon: '⎇', order: 30 })
  registerDockTabKind({ kind: 'file', label: '文件', icon: '📎', order: 40 })
  registerDockTabKind({ kind: 'subchain', label: '子链', icon: '⑂', order: 50 })
  registerDockTabKind({ kind: 'plan', label: '计划', icon: '📎', order: 60 })
}

registerBuiltins()

/** 仅供单测隔离：清空扩展项并恢复内置注册 */
export function resetUiRegistryForTests(): void {
  views.clear()
  headerActions.clear()
  dockKinds.clear()
  seq = 0
  registerBuiltins()
  bump()
}