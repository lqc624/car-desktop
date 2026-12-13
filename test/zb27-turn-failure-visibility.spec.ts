/**
 * zb27 · 0.23.1 回合失败可见面（2026-12-06 真实使用反馈「会话断掉没反应」）
 *
 * 背景：会话 S-mx31w2if（car-desktop 0.23.0 / 内核 1.27.4）T8/T9 续轮 HTTP 400，T7 max-steps 收口——
 * 三次收口在屏面都只是一行居中小字「turn 收口：error · 失败细类：…」，内核 turnEnd meta.detail
 * （原始报错）/ userHint / retryable 均未上屏；失败行排在一整屏 fs_read 结果之后，用户感知为
 * 「会话断掉没反应」。
 *
 * 判据（shared/failure-kinds.ts turnFailureView / normalizeFailureDetail）：
 *  - 非 error 回合：cause=null（渲染面沿用既有行——零变化）；
 *  - provider 错误：去内核重复前缀（CAR-E-X: CAR-E-X:）+ 抽 HTTP 状态行与 error.message
 *    （内核错误体截 200 字符——闭引号缺席按开引号起截取；网关请求号不占位）；
 *  - max-steps：label「回合中止」+ 可操作提示（发送「继续」接着跑）；
 *  - hint / retryable 透传；detail 缺席或非字符串 → 显式兜底文案（禁静默吞）；
 *  - 超长限长 MAX_CAUSE_CHARS + 省略号；非 provider 形态原文回退。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_CAUSE_CHARS, normalizeFailureDetail, turnFailureView } from '../src/shared/failure-kinds.ts'

/** 链上真实形态（S-mx31w2if seq 397 turnEnd meta.detail 原文——仅错误文本，无用户数据） */
const REAL_400_DETAIL =
  'CAR-E-LLM-UNREACHABLE: CAR-E-LLM-UNREACHABLE: LLM Provider 不可达/重试耗尽：provider HTTP 400：{"error":{"type":"invalid_request_error","message":"The `reasoning_content` in the thinking mode must be passed back to the API. (request_id: 86aeb71e-7cfe-40ce-8390-92579db081a3) (request id: 2026120（B080001）'

test('zb27-1: normalizeFailureDetail——真实 400 detail：去重前缀 + 抽状态行与 message（请求号不占位）', () => {
  assert.equal(
    normalizeFailureDetail(REAL_400_DETAIL),
    'CAR-E-LLM-UNREACHABLE · HTTP 400 · The `reasoning_content` in the thinking mode must be passed back to the API.',
    '错误码 + HTTP 状态 + 网关 message 原文（截断体里的 request_id / request id 尾巴剥除）',
  )
})

test('zb27-2: normalizeFailureDetail——截断体句末标点缺席加省略号 / 非 provider 形态原文回退 / 限长', () => {
  assert.equal(
    normalizeFailureDetail('provider HTTP 400：{"error":{"message":"The context length excee'),
    'HTTP 400 · The context length excee…',
    'message 被内核 200 字符截断（无句末标点）→ 省略号显式标注',
  )
  const reasoning = 'Error: CAR-E-LLM-REASONING: thinking budget_tokens(16384) 必须小于 max_tokens(4096)——请调高 maxTokens'
  assert.equal(normalizeFailureDetail(reasoning), reasoning, '非 provider 形态原文回退（禁改写）')
  const long = 'x'.repeat(MAX_CAUSE_CHARS + 60)
  const capped = normalizeFailureDetail(long)
  assert.equal(capped.length, MAX_CAUSE_CHARS + 1, `限长 ${MAX_CAUSE_CHARS} 字符 + 省略号`)
  assert.ok(capped.endsWith('…'))
})

test('zb27-3: turnFailureView——非 error 回合 cause=null（渲染面零变化）', () => {
  for (const meta of [{ reason: 'completed' }, { reason: 'aborted', abortedAt: 'in-flight' }, { reason: 'blocked' }, {}]) {
    const v = turnFailureView(meta)
    assert.equal(v.cause, null, `reason=${String(meta['reason'])}：非 error 不出失败面`)
    assert.equal(v.label, '回合失败')
  }
})

test('zb27-4: turnFailureView——provider 4xx：标签 + 细类外置成因 + hint / retryable 透传（S-mx31w2if T8 形态）', () => {
  const v = turnFailureView({
    reason: 'error',
    detail: REAL_400_DETAIL,
    code: 'B080001',
    userHint: '模型服务暂时不可用，本轮已停止',
    retryable: true,
    kind: 'transport-4xx',
  })
  assert.equal(v.label, '回合失败')
  assert.equal(v.cause, 'CAR-E-LLM-UNREACHABLE · HTTP 400 · The `reasoning_content` in the thinking mode must be passed back to the API.', '成因 = 去重后的原始报错（屏面可辨真因，不再只有「provider 4xx」细类）')
  assert.equal(v.hint, '模型服务暂时不可用，本轮已停止')
  assert.equal(v.retryable, true, '内核 retryable 透传（屏面标注为内核口径，不作承诺）')
})

test('zb27-5: turnFailureView——max-steps = 回合中止 + 可操作提示（S-mx31w2if T7 形态）', () => {
  const v = turnFailureView({ reason: 'error', detail: 'max-steps', usage: { input: 4396972, output: 3970, requests: 32 } })
  assert.equal(v.label, '回合中止', '步数上限是预算收口而非故障')
  assert.ok(v.cause !== null && v.cause.includes('max-steps') && v.cause.includes('继续'), '成因点明步数上限并给出「继续」可接着跑的提示')
  assert.equal(v.hint, null)
  assert.equal(v.retryable, false)
})

test('zb27-6: turnFailureView——detail 缺席 / 非字符串 / 无 message 的 provider 形态：显式兜底（禁静默吞）', () => {
  const none = turnFailureView({ reason: 'error', kind: 'transport-exhausted' })
  assert.equal(none.cause, '内核未给出错误详情（审计页查 turnEnd）')
  assert.equal(turnFailureView({ reason: 'error', detail: 42 }).cause, '内核未给出错误详情（审计页查 turnEnd）', 'detail 非字符串 → 兜底')
  assert.equal(turnFailureView({ reason: 'error', detail: '  ' }).cause, '内核未给出错误详情（审计页查 turnEnd）', '空白 detail → 兜底')
  assert.equal(
    turnFailureView({ reason: 'error', detail: 'CAR-E-LLM-UNREACHABLE: CAR-E-LLM-UNREACHABLE: LLM Provider 不可达/重试耗尽：provider HTTP 503：{"error":"upstream"}（B080001）' }).cause,
    'CAR-E-LLM-UNREACHABLE · HTTP 503',
    '无 message 字段的 provider 形态 → 错误码 + 状态行',
  )
  const raw = 'kernel exploded in a novel way'
  assert.equal(turnFailureView({ reason: 'error', detail: raw }).cause, raw, '未知 detail 原文回退')
})

test('zb27-7: 1.27.8 时限错误面——CAR-E-LLM-TIMEOUT 正文直出（毫秒折秒、前缀码尾剥除）+ 不再报「不可达」', () => {
  const detail = 'CAR-E-LLM-TIMEOUT: LLM 请求时限到点：单请求整体时限 120000ms 到点——本地中止（上游仍在出流；已收内容保留）（B080001）'
  const v = turnFailureView({
    reason: 'error',
    detail,
    userHint: '单个模型请求超出时限，本轮已停止——可调高时限、关闭思考或换模型',
    retryable: false,
    kind: 'deadline-exceeded',
  })
  assert.equal(v.cause, '单请求整体时限 120s 到点——本地中止（上游仍在出流；已收内容保留）', '只留正文：前缀 / 码尾剥除，毫秒折秒')
  assert.equal(v.hint, '单个模型请求超出时限，本轮已停止——可调高时限、关闭思考或换模型')
  assert.equal(v.retryable, false, '到点不建议原样重试')
  assert.ok(!v.cause.includes('不可达') && !v.cause.includes('重试耗尽'), '不再误归「Provider 不可达 / 重试耗尽」')
  assert.equal(
    normalizeFailureDetail('CAR-E-LLM-TIMEOUT: LLM 请求时限到点：流停顿——连续 120000ms 无数据（本地中止）（B080001）'),
    '流停顿——连续 120s 无数据（本地中止）',
    '停顿形态同口径',
  )
})
