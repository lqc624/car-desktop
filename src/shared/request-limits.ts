/**
 * 1.27.8（请求时限面；2026-12-13 用户裁决「内核四项随 0.25.0 一起发」）：桌面的请求时限缺省与解析。
 *
 * 背景（批 B 真模型演练实证）：内核缺省是「单请求总时限 120s」，glm-5.3-flash low 档一次思考
 * 16K~28K 字、单请求 100s+ 是常态——42 个非受控请求自然撞线 4 次，且到点文案误归「Provider 不可达」。
 * 内核 1.27.8 只做加法（缺省不变：120s / 停顿关）；桌面在这里把缺省换成：
 *  - 总时限 30 分钟 —— 失控上限；持续出流的正常长思考不再被砍；
 *  - 停顿 2 分钟 —— 首个字节之后连续无任何字节才判停顿（不比旧的 120s 总时限更晚发现断流）。
 * car.config llm.timeoutMs / llm.idleMs 键在场 = 显式配置压过桌面缺省（与 compaction「键在场 =
 * 内核语义原样」同规矩）。
 */
export const DESKTOP_LLM_TIMEOUT_MS = 1_800_000
export const DESKTOP_LLM_IDLE_MS = 120_000

/** 请求时限解析：car.config 显式键 > 桌面缺省（纯函数——可直载测试） */
export function resolveRequestLimits(llm: { timeoutMs?: number; idleMs?: number }): { timeoutMs: number; idleMs: number } {
  return { timeoutMs: llm.timeoutMs ?? DESKTOP_LLM_TIMEOUT_MS, idleMs: llm.idleMs ?? DESKTOP_LLM_IDLE_MS }
}
