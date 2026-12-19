/**
 * 0.26.0 批 C（C5）：斜杠命令菜单——`/` 开头弹出既有动作映射，零新语义（方案 §4 ZS-10 可选小项，2026-12-13
 * 裁决本批一并做）。
 *
 * 触发形态与 @ 提及尾触发不同源：斜杠只在输入**以 `/` 开头且无空格**时武装（句中 / 是正文）。
 */

export interface SlashCommand {
  id: string
  label: string
  hint: string
}

/** 六项既有动作（全部复用现成面：compactNow / sessionFork / 模型菜单 / 策略菜单 / auditExport / createSession） */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { id: 'compact', label: '压缩历史', hint: '立即压缩会话历史（context/compact 落链）' },
  { id: 'fork', label: '分叉会话', hint: '整链复制为新会话——回到起点重新问，原链不动' },
  { id: 'model', label: '切换模型', hint: '打开模型菜单（model/set 落链）' },
  { id: 'policy', label: '会话策略', hint: '打开授权策略菜单（session/policy 落链）' },
  { id: 'export', label: '导出取证包', hint: '导出本会话审计取证包（读回重验）' },
  { id: 'new', label: '新建会话', hint: '在当前工作区新建会话' },
]

const SLASH_RE = /^\/([a-zA-Z]*)$/

/** 输入以 `/` 开头且无空格 → 返回 `/` 之后的查询串（含空串）；否则 null */
export function slashQuery(input: string): string | null {
  const m = SLASH_RE.exec(input)
  return m ? m[1]! : null
}

export function filterSlashCommands(query: string): SlashCommand[] {
  const q = query.trim().toLowerCase()
  return SLASH_COMMANDS.filter((c) => c.id.startsWith(q))
}
