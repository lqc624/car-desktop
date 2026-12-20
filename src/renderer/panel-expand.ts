/**
 * 状态面板展开态（纯函数——渲染接线 App.tsx 同款判据的单测锚点）。
 *
 * 0.28 起「待办和状态默认缩起」（2026-12-20 用户令）：auto 策略不再随忙态自动展开——
 * 缺省收起，跟随用户本会话的手动开合（null = 从未点过）。此前 auto = 有回合在跑 / 有后台任务 /
 * 有 Run 进度即自动展开（0.26 CR-2 引入），长任务里状态面板常驻吃掉消息区高度。
 *  - always / collapsed：策略即真值（手动点击不改变它——面板头按钮循环切换策略）。
 */

export type PanelExpandPolicy = 'auto' | 'always' | 'collapsed'

/** 展开态：always 恒开、collapsed 恒收、auto = 手动开合（缺省收起） */
export function taskPanelExpandedOf(policy: PanelExpandPolicy, open: boolean | null): boolean {
  if (policy === 'always') return true
  if (policy === 'collapsed') return false
  return open ?? false
}
