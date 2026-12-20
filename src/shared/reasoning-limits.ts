/**
 * 思考档位 × max_tokens（2026-12-20；spider-douyin 长任务实战暴露的回合失败形态）。
 *
 * 背景：内核 anthropic 适配器把思考档位映射成 thinking.budget_tokens（登记表 low 2048 / medium 8192 /
 * high 16384），并要求 budget_tokens < max_tokens——否则 CAR-E-LLM-REASONING（内核红线：禁静默改写
 * 请求参数）。maxTokens 缺省 4096 → medium/high 在 Anthropic 兼容端点上「选了必败」，且选档面无护栏。
 *
 * 桌面侧裁决（2026-12-20 用户裁决「缺省随档 + 选档护栏」；内核零改动）：
 *  - 缺省随档：car.config llm.maxTokens 键缺席时按档位给够用的缺省——low 档维持内核缺省（2048 < 4096，
 *    桌面不下发 = 请求字节面零变化）；medium/high = 预算 + 正文余量 THINKING_BODY_HEADROOM（12288 / 20480）；
 *  - 选档护栏：显式配置不大于该档预算 → 选档即拒（session:set-model 在落链前拒绝；选档按钮 disabled +
 *    指路 car.config.ts），不再等到回合里每请求必败；
 *  - 显式配置原样透传（桌面不碰用户给的数）；openai-compat（reasoning_effort 字符串，无数值约束）与
 *    模型池（内核按成员改写 maxTokens——数值约束是成员级的）不介入 = 请求字节面零变化。
 *
 * ANTHROPIC_THINKING_BUDGET / KERNEL_DEFAULT_MAX_TOKENS 是内核登记表的桌面镜像（test/zb41 对发布 dist
 * 钉契约——内核改表这里必红）。
 */
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high'
export type ThinkingLevel = Exclude<ReasoningEffort, 'off'>

/** 内核 anthropic 适配器思考预算登记表（car-runtime src/runtime-core/llm.ts ANTHROPIC_THINKING_BUDGET） */
export const ANTHROPIC_THINKING_BUDGET: Readonly<Record<ThinkingLevel, number>> = Object.freeze({ low: 2048, medium: 8192, high: 16384 })
/** 内核 anthropic 适配器 max_tokens 缺省（req.maxTokens ?? 4096） */
export const KERNEL_DEFAULT_MAX_TOKENS = 4096
/** 缺省随档的正文余量：预算之外再留给回答的 token */
export const THINKING_BODY_HEADROOM = 4096
export const THINKING_LEVELS: readonly ThinkingLevel[] = ['low', 'medium', 'high']

/** 护栏与缺省随档的输入——装配后的适配器 id + car.config llm.maxTokens 显式值（键缺席 = undefined/null） */
export interface ReasoningLimitsSource {
  adapterId?: string | null
  maxTokens?: number | null
}

export interface ReasoningLevelDTO {
  effort: ThinkingLevel
  /** 该档思考预算 budget_tokens（anthropic 登记表；非 anthropic = null——无数值约束） */
  budgetTokens: number | null
  /** 该档请求实际下发的 max_tokens（anthropic：显式值 / 缺省随档值 / low 档内核缺省；非 anthropic = 显式值或 null） */
  maxTokens: number | null
  ok: boolean
  /** ok=false 的原因（用户可读——指路 car.config.ts）；ok=true 缺席 */
  reason?: string
}

/** session:create / session:open 响应携带（渲染层选档面数据源；modelFnOverride / 无模型装配 = 缺席） */
export interface ReasoningLimitsDTO {
  adapterId: string
  /** car.config llm.maxTokens 显式值；键缺席 = null（缺省随档生效） */
  configuredMaxTokens: number | null
  levels: ReasoningLevelDTO[]
}

export function isAnthropicAdapter(adapterId?: string | null): boolean {
  return adapterId === 'anthropic'
}

export function effortLabel(effort: ReasoningEffort): string {
  return effort === 'off' ? '关' : effort
}

/**
 * 该档请求应下发的 maxTokens（undefined = 桌面不下发：显式值缺席时 low/off 走内核缺省，非 anthropic 零变化）。
 * 显式配置原样透传——含不合法的显式值（由内核护栏 fail-visible，桌面不改写）。
 */
export function effectiveMaxTokens(src: ReasoningLimitsSource, effort: ReasoningEffort | null | undefined): number | undefined {
  if (typeof src.maxTokens === 'number') return src.maxTokens
  if (!isAnthropicAdapter(src.adapterId)) return undefined
  const budget = effort && effort !== 'off' ? ANTHROPIC_THINKING_BUDGET[effort] : undefined
  if (budget === undefined) return undefined
  // 缺省随档：内核缺省已够用的档（low）维持不下发；其余 = 预算 + 正文余量
  return budget < KERNEL_DEFAULT_MAX_TOKENS ? undefined : budget + THINKING_BODY_HEADROOM
}

/** 该档实际到线的 max_tokens（anthropic：桌面下发值或内核缺省；非 anthropic = 显式值或不下发） */
function wireMaxTokens(src: ReasoningLimitsSource, effort: ReasoningEffort): number | null {
  const sent = effectiveMaxTokens(src, effort)
  return sent !== undefined ? sent : isAnthropicAdapter(src.adapterId) ? KERNEL_DEFAULT_MAX_TOKENS : null
}

/** 选档护栏判据（纯谓词——文案层不得回调本层以外的判档函数，防互递归）：
 *  仅「anthropic + 显式 maxTokens 不大于该档预算」拦截（内核护栏 budget_tokens < max_tokens 的同判） */
function levelBlocked(src: ReasoningLimitsSource, effort: ReasoningEffort): effort is ThinkingLevel {
  if (effort === 'off' || !isAnthropicAdapter(src.adapterId)) return false
  const maxTokens = wireMaxTokens(src, effort)
  return maxTokens !== null && maxTokens <= ANTHROPIC_THINKING_BUDGET[effort]
}

export function checkReasoningLevel(src: ReasoningLimitsSource, effort: ReasoningEffort): { ok: true } | { ok: false; reason: string } {
  if (!levelBlocked(src, effort)) return { ok: true }
  const budget = ANTHROPIC_THINKING_BUDGET[effort]
  const maxTokens = wireMaxTokens(src, effort)
  const others = (['off', ...THINKING_LEVELS] as ReasoningEffort[]).filter((e) => e !== effort && !levelBlocked(src, e))
  return {
    ok: false,
    reason:
      `思考程度 ${effort} 不可用：car.config.ts 的 llm.maxTokens=${maxTokens} 不大于该档思考预算 ${budget}` +
      `（内核要求 budget_tokens < max_tokens，禁静默改写）——请在工作区 car.config.ts 调高 llm.maxTokens（> ${budget}）后重启应用，或改选 ${others.map(effortLabel).join(' / ')}`,
  }
}

/** 渲染层判档（limits 缺席 = 旧宿主 / 假模型桥 → 全放行；未知档位放行） */
export function isReasoningLevelAllowed(limits: ReasoningLimitsDTO | null | undefined, effort: ReasoningEffort | null | undefined): boolean {
  if (!limits || !effort || effort === 'off') return true
  return limits.levels.find((l) => l.effort === effort)?.ok ?? true
}

/** 选档面提示行：有被拦的档 = 指路一句；否则 null */
export function blockedHint(limits: ReasoningLimitsDTO | null | undefined): string | null {
  if (!limits) return null
  const blocked = limits.levels.filter((l) => !l.ok)
  if (blocked.length === 0) return null
  const allowed = (['off', ...THINKING_LEVELS] as ReasoningEffort[]).filter((e) => isReasoningLevelAllowed(limits, e))
  const budget = Math.min(...blocked.map((l) => l.budgetTokens ?? Infinity))
  return (
    `思考程度 ${blocked.map((l) => l.effort).join(' / ')} 不可用——请在工作区 car.config.ts 调高 llm.maxTokens（> ${budget}）后重启应用` +
    (allowed.length ? `，或改选 ${allowed.map(effortLabel).join(' / ')}` : '')
  )
}

/** session:create / session:open 响应载荷 */
export function reasoningLimitsOf(src: ReasoningLimitsSource): ReasoningLimitsDTO {
  const anthropic = isAnthropicAdapter(src.adapterId)
  return {
    adapterId: src.adapterId ?? '',
    configuredMaxTokens: typeof src.maxTokens === 'number' ? src.maxTokens : null,
    levels: THINKING_LEVELS.map((effort) => {
      const check = checkReasoningLevel(src, effort)
      return {
        effort,
        budgetTokens: anthropic ? ANTHROPIC_THINKING_BUDGET[effort] : null,
        maxTokens: wireMaxTokens(src, effort),
        ...(check.ok ? { ok: true } : check),
      } satisfies ReasoningLevelDTO
    }),
  }
}
