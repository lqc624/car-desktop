/**
 * 自动压缩触发线（单一事实源）。
 *
 * 2026-12-19 用户裁决：上下文超过模型窗口的 80% 即触发（《桌面端连续执行与可读进度-详细设计-2026-12-18》
 * §13.3，采 DSH 方案；此前 K5-C 为窗口 × 0.78、对齐 ctx-pop 黄线）。
 *
 * 比例可调（Q-CR11 默认建议「开放」）：car.config `llm.compaction.thresholdRatio`（0 与 1 之间的小数；
 * 内核 1.29 登记校验）压过缺省 0.8——用于需要提前压缩的场景（小窗口等）。
 *
 * 消费点：宿主 armedCompactionCfg（缺省 token 阈值装配——回合开始前与回合内共用）、doctor「压缩武装」行、
 * 端点向导、上下文面板文案——四处同读本模块，禁各写各的比例。
 * car.config 显式 llm.compaction.thresholdTokens 仍压过比例线（单一事实源不变）。
 */
export const COMPACTION_THRESHOLD_RATIO = 0.8
export const COMPACTION_THRESHOLD_PCT = Math.round(COMPACTION_THRESHOLD_RATIO * 100)

/** 生效比例：配置里的合法比例（0 与 1 之间的小数）压过缺省；非法 / 缺席 = 缺省 */
export function effectiveThresholdRatio(configured: unknown): number {
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0 && configured < 1
    ? configured
    : COMPACTION_THRESHOLD_RATIO
}

/** token 阈值 = floor(窗口 × 生效比例)；窗口缺失 / 非法 → null（禁估算，D-C5 同口径） */
export function defaultCompactionThreshold(windowTokens: number | null | undefined, configuredRatio?: unknown): number | null {
  return typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0
    ? Math.floor(windowTokens * effectiveThresholdRatio(configuredRatio))
    : null
}
