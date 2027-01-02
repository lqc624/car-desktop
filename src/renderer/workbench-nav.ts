/**
 * CW-5 · 左栏两区纯逻辑（清单 H8 = Q-CW6 批 B；《KnowWork工作台借鉴与CAR工作台设计》§4 CW-5）
 *
 * 左栏导航分两组：**工作台**（工作区 / 会话默认在顶部）与 **管理台**（安全中心 / 记忆 / 能力 / 知识 / 审计 /
 * 仪表盘 / 插件 / MCP / 个性化 / 部署 / 设置）。视图一个不删、id 不改、testid 不改、深链不改；仅分组标题 + 次序 +
 * 可折叠（折叠态端侧 localStorage，坏值回退展开）。默认视图仍 chat。
 *
 * 本模块零渲染依赖——分组标签与折叠态读写是纯函数，node:test 可测；App 只做接线与 CSS order 重排。
 */
import type { KV } from './kv.ts'

export type NavGroupId = 'workbench' | 'manage'

export const NAV_GROUP_LABEL: Record<NavGroupId, string> = {
  workbench: '工作台',
  manage: '管理台',
}

export const NAV_GROUP_COLLAPSED_KEY = 'car-desktop.layout.navGroupCollapsed'

export interface NavGroupCollapsed {
  workbench: boolean
  manage: boolean
}

export const NAV_GROUP_DEFAULT: NavGroupCollapsed = { workbench: false, manage: false }

/** 读折叠态：坏 JSON / 缺字段 / 非布尔一律回退展开（false）——不 fail-open 成收起 */
export function readNavGroupCollapsed(store: KV | null): NavGroupCollapsed {
  if (!store) return { ...NAV_GROUP_DEFAULT }
  try {
    const raw = store.getItem(NAV_GROUP_COLLAPSED_KEY)
    if (!raw) return { ...NAV_GROUP_DEFAULT }
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      workbench: parsed['workbench'] === true,
      manage: parsed['manage'] === true,
    }
  } catch {
    return { ...NAV_GROUP_DEFAULT }
  }
}

export function writeNavGroupCollapsed(store: KV | null, state: NavGroupCollapsed): boolean {
  if (!store) return false
  try {
    store.setItem(NAV_GROUP_COLLAPSED_KEY, JSON.stringify({ workbench: state.workbench === true, manage: state.manage === true }))
    return true
  } catch {
    return false
  }
}

/** 切换某组折叠态（返回新态） */
export function toggleNavGroup(state: NavGroupCollapsed, group: NavGroupId): NavGroupCollapsed {
  return { ...state, [group]: !state[group] }
}
