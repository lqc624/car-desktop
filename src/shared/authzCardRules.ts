/**
 * 0.36.1（清单 C13 ②）：授权确认卡——命令安全 ask 命中规则的展示文案。
 * 纯函数、零 I/O；宿主推送的 `AuthzPendingPush.commandRules` → 卡上逐条列出（复合命令遮蔽收口：
 * `rm -rf a && git reset --hard` 不再只显示首中规则——命中的 ask 规则须全部有豁免才免卡）。
 * 0.36.1（清单 C14②）：人审等待后复查否决的尾注常量（主链 humanGate 与子链 childAuthorize 共用）。
 * 0.37.0（清单 F2 d）：确认卡「因何问我」——落到人审门前命中的 ask 规则；**只给规则 id 与注记，不带资源
 * 原文**（路径 / 命令 / URL / 参数都不进 reason——那些在卡的「目标」行，由用户自己看）。
 */
export interface AuthzCommandRuleView {
  id: string
  note?: string
  /** 本会话已有该规则的会话级豁免（卡上标明——仍列出） */
  granted?: boolean
}

/** 复查否决原因尾注：批准返回后会话策略 / 规则已变——不派发并补记（链上 APPROVED/user 之后追加 DENIED 复查叙事） */
export const AUTHZ_RECHECK_TAIL = '（人审等待期间策略或规则变更——批准后复查不派发）'

/** 「因何问我」的固定文案（无规则 id 可给的几种落到人审门的成因） */
export const ASK_WHY = {
  /** browser_act 高危子集（提交 / 支付 / 发送 / 删除类）恒走人审 */
  actRisk: '高危动作规则（提交 / 支付 / 发送 / 删除类——恒走人审）',
  /** 文件规则面未命中、目标在工作区内（默认安全 = 白名单外询问） */
  fileFallbackInside: '工作区内未命中文件规则（默认安全：白名单外询问）',
  /** 远程 MCP 工具：server url 未命中网络轴规则 */
  mcpNoRule: '远程 MCP 工具（网络轴未命中规则——首次调用询问）',
  /** browser_open：目标域名不在网络白名单（域名粒度授权记录未命中） */
  browserDomain: '目标域名不在网络白名单（首次访问该域名询问）',
  /** 其余：该工具无自动放行规则 */
  noRule: '默认安全策略：规则外操作（该工具无自动放行规则）',
  /** VB2 批二：独立验收器的契约验证命令——宿主在影子副本里重跑（工作区外副本，不改动工作区） */
  verifyCommand: '独立验收器：契约验证命令在影子副本重跑（工作区外副本——不改动工作区）',
} as const

/** 文件规则 ask（规则表无 note 字段——只给规则 id） */
export function askWhyFileRule(ruleId: string): string {
  return `文件规则 ${ruleId}`
}

/** 命令规则 ask——只列规则 id（注记与豁免状态由卡上的规则清单逐条承载，不在此重复） */
export function askWhyCommandRules(ruleIds: readonly string[]): string {
  return `命令规则 ${ruleIds.join('、')}`
}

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
