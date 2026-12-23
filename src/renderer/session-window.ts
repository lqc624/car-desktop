/**
 * 0.33.0 会话窗口 P0-2 / P0-5：会话 View tabs + 阅读偏好（过程折叠档位 / 收起时机）——纯函数面 + 端侧偏好存储。
 *
 * 口径：
 *  - 4 个会话内视图：对话 / 轨迹（审计流水）/ 文件（产出 + 变更）/ 子链；
 *  - 12 个全局治理视图仍在侧栏（本模块只接管会话窗口内部的主区切换）；
 *  - 全部是端侧元数据（localStorage，按 ws::sid 隔离），不落链；存储不可用 = 降级默认值，不阻塞。
 */
import type { KV } from './kv.ts'
import { DEFAULT_COLLAPSE_TIMING, DEFAULT_FOLD_MODE, normalizeCollapseTiming, normalizeFoldMode, type CollapseTiming, type FoldMode } from './chat-fold.ts'
import { isRegisteredConversationView } from './ui-registry.ts'

export const SESSION_VIEWS = [
  { id: 'chat', label: '对话', hint: '会话消息流（工具卡 / 思考块 / 变更摘要 / 输入区）' },
  { id: 'trace', label: '轨迹', hint: '审计流水（本会话哈希链校验 + 事件表 + 取证包导出）' },
  { id: 'files', label: '文件', hint: '本会话产出文件与文件变更（点击预览 / 查看 diff）' },
  { id: 'subchains', label: '子链', hint: '本会话派生的子 Agent 子链（点击打开子链对话）' },
] as const

export type BuiltinSessionView = (typeof SESSION_VIEWS)[number]['id']
/** 0.34.0 P2-11：内置 4 视图 + 经 ui-registry 注册的扩展 View id */
export type SessionView = BuiltinSessionView | (string & {})
export const SESSION_VIEW_IDS: readonly SessionView[] = SESSION_VIEWS.map((v) => v.id)

export const SESSION_WINDOW_KEY_PREFIX = 'car-desktop.sessionwindow.v1'

export interface SessionWindowPrefs {
  view: SessionView
  foldMode: FoldMode
  collapseTiming: CollapseTiming
}

export const DEFAULT_SESSION_WINDOW_PREFS: SessionWindowPrefs = {
  view: 'chat',
  foldMode: DEFAULT_FOLD_MODE,
  collapseTiming: DEFAULT_COLLAPSE_TIMING,
}

export function sessionWindowKey(wsId: string, sid: string): string {
  return `${SESSION_WINDOW_KEY_PREFIX}::${wsId}::${sid}`
}

export function normalizeSessionView(v: unknown): SessionView {
  if (typeof v !== 'string') return 'chat'
  if ((SESSION_VIEW_IDS as readonly string[]).includes(v)) return v as SessionView
  if (isRegisteredConversationView(v)) return v as SessionView
  return 'chat'
}

export function normalizeSessionWindowPrefs(raw: unknown): SessionWindowPrefs {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_SESSION_WINDOW_PREFS }
  const r = raw as Record<string, unknown>
  return {
    view: normalizeSessionView(r['view']),
    foldMode: normalizeFoldMode(r['foldMode']),
    collapseTiming: normalizeCollapseTiming(r['collapseTiming']),
  }
}

export function readSessionWindowPrefs(store: KV | null, wsId: string, sid: string): SessionWindowPrefs {
  if (!store) return { ...DEFAULT_SESSION_WINDOW_PREFS }
  try {
    const raw = store.getItem(sessionWindowKey(wsId, sid))
    if (!raw) return { ...DEFAULT_SESSION_WINDOW_PREFS }
    return normalizeSessionWindowPrefs(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_SESSION_WINDOW_PREFS }
  }
}

export function writeSessionWindowPrefs(store: KV | null, wsId: string, sid: string, prefs: SessionWindowPrefs): boolean {
  if (!store) return false
  try {
    store.setItem(sessionWindowKey(wsId, sid), JSON.stringify(prefs))
    return true
  } catch {
    return false
  }
}

/** 仅改 view（其余偏好保留）——View tab 点击的纯度入口 */
export function withSessionView(prefs: SessionWindowPrefs, view: SessionView): SessionWindowPrefs {
  return { ...prefs, view: normalizeSessionView(view) }
}