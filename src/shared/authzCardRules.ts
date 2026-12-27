/**
 * 0.36.1（清单 C13 ②）：授权确认卡——命令安全 ask 命中规则的展示文案。
 * 纯函数、零 I/O；宿主推送的 `AuthzPendingPush.commandRules` → 卡上逐条列出（复合命令遮蔽收口：
 * `rm -rf a && git reset --hard` 不再只显示首中规则——命中的 ask 规则须全部有豁免才免卡）。
 * 0.36.1（清单 C14②）：人审等待后复查否决的尾注常量（主链 humanGate 与子链 childAuthorize 共用）。
 */
export interface AuthzCommandRuleView {
  id: string
  note?: string
  /** 本会话已有该规则的会话级豁免（卡上标明——仍列出） */
  granted?: boolean
}

/** 复查否决原因尾注：批准返回后会话策略 / 规则已变——不派发并补记（链上 APPROVED/user 之后追加 DENIED 复查叙事） */
export const AUTHZ_RECHECK_TAIL = '（人审等待期间策略或规则变更——批准后复查不派发）'

/** 规则条目文案：`preset-ask-rm-rf（递归强删）`，已豁免的追加标注 */
export function formatCommandRule(rule: AuthzCommandRuleView): string {
  const head = rule.note ? `${rule.id}（${rule.note}）` : rule.id
  return rule.granted ? `${head}——本会话已豁免` : head
}

/** 标题行：单条命中 = 「命中命令规则」；多条 = 带条数与「须全部有豁免才免卡」 */
export function formatCommandRulesHeading(rules: readonly AuthzCommandRuleView[]): string {
  return rules.length > 1
    ? `命中命令规则（${rules.length} 条——复合命令逐条对质，须全部有豁免才免卡）`
    : '命中命令规则'
}
