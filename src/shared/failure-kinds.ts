/**
 * C2 · 失败细类中文标签面（内核 1.23.0-W1 turnEnd meta.kind/abortedAt 的桌面消费——W-1c）
 *
 * 口径：
 *  - 标签与内核 LlmErrorKind 注册表一一对应（9 类——missing 表项 = 内核加类而桌面未跟，禁静默）；
 *  - 处置动作随标签（refusal → 换模型/调提示词；context-limit-suspect → 压缩/缩短输入——
 *    与 W-0 审计处置映射一致）；kind 缺失 = 1.22 旧事件（不带键），无标签（向后兼容）；
 *  - abortedAt 两值标签（before-request/in-flight）——F-W0-3 链上区分的消费面。
 *  双域可用：零运行时依赖（App.tsx 渲染面 + service/doctor 扫描面共用——单一真源）。
 */

/** LlmErrorKind 注册表 11 类 → 中文标签 + 处置动作（内核 src/runtime-core/types.ts 对拍；1.23-W1 九类 + 1.27.8 请求时限面 +2） */
export const FAILURE_KIND_LABEL: Record<string, string> = {
  'transport-4xx': '传输失败（provider 4xx）',
  'transport-exhausted': '传输不可达/重试耗尽（可重试）',
  'stream-midbreak': '流中断（已消费内容不重放）',
  'no-finish-reason': '流未正常收口（无 finishReason）',
  refusal: '模型拒答（建议换模型或调整提示词）',
  'proto-invalid-args': '协议违规（工具参数非法 JSON）',
  'context-limit-suspect': '疑似上下文超限（建议压缩或缩短输入）',
  'unmapped-finish': '未识别停止信号（provider 新形态）',
  'provider-stream-error': '网关流错误（overloaded 等）',
  // 1.27.8（请求时限面）：本地计时器中止——上游可达（还在出流 / 连接健在），处置与「不可达」不同
  'deadline-exceeded': '单请求时限到点（上游仍在出流——建议调高时限 / 关闭思考 / 换模型）',
  'stream-stalled': '输出中途停顿（连续无数据——可重试）',
}

/** turnEnd abortedAt 两值 → 中文标签 */
export const ABORTED_AT_LABEL: Record<string, string> = {
  'before-request': '未发出即取消',
  'in-flight': '在途取消',
}

/** 标签查询：未知 kind → null（消费方回退原文呈现，禁静默吞） */
export function failureKindLabel(kind: string | undefined | null): string | null {
  if (!kind) return null
  return FAILURE_KIND_LABEL[kind] ?? null
}

/**
 * 回合失败可见面（0.23.1 · 2026-12-06 真实使用反馈「会话断掉没反应」）
 *
 * 缺口：turnEnd(reason=error) 此前只压成一条居中 12px 的审计行（「turn 收口：error · 失败细类：…」）——
 * 内核 turnEnd meta.detail（原始报错，含 provider HTTP 状态与 error.message）、userHint、retryable 均未
 * 上屏。工具结果动辄整屏（fs_read 全文）时失败行被淹没。实例（S-mx31w2if）：T8/T9 续轮 HTTP 400
 * 「reasoning_content … must be passed back」，用户感知为「会话断掉没反应」；T7 max-steps 收口同因不可辨。
 *
 * 口径：纯函数零运行时依赖（与 FAILURE_KIND_LABEL 同文件——单一真源）；detail 归一 = 去内核重复
 * 前缀（CAR-E-X: CAR-E-X: ）+ 抽 provider 状态行与 error.message（内核错误体截 200 字符——message 尾部
 * 可能被截断，按开引号起截取）+ 限长；max-steps 给可操作提示；未知形态原文回退（禁静默吞）。
 */
export interface TurnFailureView {
  /** 行首标签（max-steps = 中止而非故障） */
  label: '回合失败' | '回合中止'
  /** 一句话成因（error 回合必有；非 error 回合 null） */
  cause: string | null
  /** 内核 userHint（缺席 null） */
  hint: string | null
  /** 内核 retryable */
  retryable: boolean
}

/** 成因限长（字符）——超长截断加省略号 */
export const MAX_CAUSE_CHARS = 240

/** 内核错误 detail 归一（去重复前缀 + 抽 provider 状态行与 error.message + 限长） */
export function normalizeFailureDetail(detail: string): string {
  let s = detail.trim()
  // 1.27.8（请求时限面）：本地时限中止形态 `CAR-E-LLM-TIMEOUT: LLM 请求时限到点：<正文>（B080001）`
  // → 只留正文（毫秒折秒）；hint 由 turnFailureView 的 userHint 面单出
  const tmo = s.match(/^CAR-E-LLM-TIMEOUT: LLM 请求时限到点：([\s\S]*?)（B080001）$/)
  if (tmo) {
    const body = tmo[1]!.replace(/(\d+)ms/g, (_all, n: string) => `${Math.round(Number(n) / 1000)}s`)
    return body.length > MAX_CAUSE_CHARS ? body.slice(0, MAX_CAUSE_CHARS) + '…' : body
  }
  // 内核 providerUnreachable 前缀重复形态：CAR-E-X: CAR-E-X: 文案 —— 去重并抽出错误码
  let code: string | null = null
  s = s.replace(/^(CAR-E-[A-Z0-9-]+): \1: /, (_all, c: string) => {
    code = c
    return ''
  })
  // provider HTTP 状态行 + JSON error.message（内核截 200 字符体——闭引号可能缺席，按开引号起截取）
  const m = s.match(/provider (HTTP \d+)：\{[\s\S]*?"message"\s*:\s*"([^"]*)/)
  if (m) {
    const text = m[2]!
      .replace(/\s*\(request_id:[^)]*\)/g, '') // 网关请求号（审计可凭 request_id 追查——屏面不占位）
      .replace(/\s*\(request id:[\s\S]*$/, '')
      .trim()
    const cut = text && !/[.!?'）)]$/.test(text) // 截断体：句末标点缺席 = 文案被截
    s = [code, text ? `${m[1]} · ${text}${cut ? '…' : ''}` : m[1]].filter(Boolean).join(' · ')
  } else {
    const status = s.match(/provider (HTTP \d+)/)
    if (status) s = [code, status[1]].filter(Boolean).join(' · ') // provider 形态无 message 字段：错误码 + 状态行
    else if (code) s = `${code}: ${s}`
  }
  return s.length > MAX_CAUSE_CHARS ? s.slice(0, MAX_CAUSE_CHARS) + '…' : s
}

/** turnEnd meta → 失败可见面（非 error 回合 cause=null——调用方沿用既有行） */
export function turnFailureView(meta: Record<string, unknown>): TurnFailureView {
  const reason = String(meta['reason'] ?? '')
  if (reason !== 'error') return { label: '回合失败', cause: null, hint: null, retryable: false }
  const detail = typeof meta['detail'] === 'string' ? meta['detail'] : ''
  const hasDetail = detail.trim().length > 0
  const hint = typeof meta['userHint'] === 'string' && meta['userHint'] ? meta['userHint'] : null
  const retryable = meta['retryable'] === true
  if (detail.trim() === 'max-steps') {
    return { label: '回合中止', cause: '已达单回合步数上限（max-steps）——发送「继续」可从当前进度接着跑', hint, retryable }
  }
  return { label: '回合失败', cause: hasDetail ? normalizeFailureDetail(detail) : '内核未给出错误详情（审计页查 turnEnd）', hint, retryable }
}

/**
 * 失败状态条（0.23.1 turnEnd 状态条的单一真源）：error 收口 → 「标签：成因 · 提示」；非 error → null。
 * 文案逐字节 = 0.23.1 在 App 里的内联拼法（zb27 口径不动）——CR-3 修只治「迟滞」，不改字。
 */
export function failureStatusLine(meta: Record<string, unknown>): string | null {
  if (String(meta['reason'] ?? '') !== 'error') return null
  const fv = turnFailureView(meta)
  return `${fv.label}${fv.cause ? `：${fv.cause}` : ''}${fv.hint ? ` · ${fv.hint}` : ''}`
}

/**
 * 失败状态条的提交延迟（毫秒）——CR-3 修「顶部状态条滞后」。
 * 回合 error 收口（max-steps 等）后，驱动器在同一拍的收口回调里就落续段叙事（scheduled / wrapup / stopped…）；
 * 延迟一拍再上状态条，叙事一到即取消（窗口内）或清掉（已上屏）——Run 续轮 / 收尾 / 止损收口后屏顶不再挂
 * 「发送继续」的失败提示；没被驱动器承接的失败（白名单外 error / 单轮故障 / 退避等待中的重试）照 0.23.1 上屏。
 */
export const FAILURE_STATUS_DELAY_MS = 150

/** 内核注册表对拍（9 类全在表——漏项 fail-visible 供测试钉死） */
export const FAILURE_KIND_IDS = Object.keys(FAILURE_KIND_LABEL)
