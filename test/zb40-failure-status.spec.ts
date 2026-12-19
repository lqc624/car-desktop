/**
 * zb40：CR-3 修——顶部失败状态条滞后（2026-12-19 视觉目检观察 ① 的修复；用户令「「顶部状态条滞后」修」）。
 *
 * 观察：回合 error 收口（max-steps）时 0.23.1 的 turnEnd 状态条即写上「回合中止：已达单回合步数上限（max-steps）——
 * 发送「继续」可从当前进度接着跑」；随后驱动器承接（scheduled 续轮 / wrapup 收尾 / stopped 止损收口）不清它——
 * Run 都完成或已收尾了，屏顶还挂着「发送继续」的失败提示。
 * 修法：失败状态条延迟一拍（FAILURE_STATUS_DELAY_MS）提交；延迟内到达 turn/continuation 叙事即取消；已上屏的
 * 失败状态条在 turn/continuation 叙事到达时清掉（仅当内容仍是它，不碰别的提示）；没被驱动器承接的失败（白名单外
 * error、单轮故障、退避等待中的重试）照 0.23.1 原样上状态条。失败块（R4 改判）与 failure-kinds 文案本身不动
 *（zb27 逐字节不变）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { FAILURE_STATUS_DELAY_MS, failureStatusLine, turnFailureView } from '../src/shared/failure-kinds.ts'

test('zb40-1 失败状态条文案（单一真源）：error 收口 → 标签：成因 · 提示（与 0.23.1 的内联拼法逐字节一致）；非 error → null', () => {
  const ms = failureStatusLine({ reason: 'error', detail: 'max-steps' })
  assert.equal(ms, '回合中止：已达单回合步数上限（max-steps）——发送「继续」可从当前进度接着跑')
  const fv = turnFailureView({ reason: 'error', detail: 'max-steps' })
  assert.equal(ms, `${fv.label}${fv.cause ? `：${fv.cause}` : ''}${fv.hint ? ` · ${fv.hint}` : ''}`, '与 0.23.1 的内联拼法逐字节一致')
  assert.equal(
    failureStatusLine({ reason: 'error', detail: 'max-steps', userHint: '可提高步数预算', retryable: true }),
    '回合中止：已达单回合步数上限（max-steps）——发送「继续」可从当前进度接着跑 · 可提高步数预算',
  )
  const f = failureStatusLine({ reason: 'error', detail: 'CAR-E-LLM-TIMEOUT: LLM 请求时限到点：单请求 120 秒（B080001）', userHint: '模型服务暂时不可用，本轮已停止' })
  assert.ok(f !== null && f.startsWith('回合失败：') && f.includes(' · 模型服务暂时不可用，本轮已停止') && f.includes('120 秒'), String(f))
  assert.equal(failureStatusLine({ reason: 'error' }), '回合失败：内核未给出错误详情（审计页查 turnEnd）', 'error 无 detail 也有兜底文案')
  assert.equal(failureStatusLine({ reason: 'completed' }), null, '非 error 不上状态条')
  assert.equal(failureStatusLine({ reason: 'max-tokens' }), null, '截断不是 error')
  assert.equal(failureStatusLine({ reason: 'aborted' }), null)
  assert.equal(failureStatusLine({}), null)
  // 文案本身不动（zb27 逐字节口径）：max-steps 仍带「发送「继续」」提示——本次只治「迟滞」，不改文案
  assert.equal(fv.label, '回合中止')
  assert.equal(fv.cause, '已达单回合步数上限（max-steps）——发送「继续」可从当前进度接着跑')
})

test('zb40-2 延迟口径：FAILURE_STATUS_DELAY_MS 是有限正整数（一拍延迟——让紧随的驱动器叙事来得及取消；不过 500ms）', () => {
  assert.ok(Number.isInteger(FAILURE_STATUS_DELAY_MS) && FAILURE_STATUS_DELAY_MS > 0 && FAILURE_STATUS_DELAY_MS <= 500, String(FAILURE_STATUS_DELAY_MS))
})

test('zb40-3 静态门：App 的失败状态条走延迟提交 + turn/continuation 叙事到达即取消 / 清掉（仅当内容仍是失败文案）；新 error 替换旧条目；卸载清定时器', () => {
  const src = readFileSync(fileURLToPath(new URL('../src/renderer/App.tsx', import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
  assert.match(src, /const failStatusRef = useRef<\{ text: string; key: string; timer: ReturnType<typeof setTimeout> \| null \} \| null>\(null\)/, '失败状态条的在途 / 已上屏登记 ref')
  assert.match(src, /const text = failureStatusLine\(\(p\.event\.meta \?\? \{\}\) as Record<string, unknown>\)/, 'turnEnd error 分支改用单一真源 failureStatusLine')
  assert.match(src, /if \(pending && pending\.timer !== null\) clearTimeout\(pending\.timer\)\s*\n\s*const key = openRef\.current \? openRef\.current\.wsId \+ '::' \+ openRef\.current\.sessionId : ''/, '新的 error 收口替换旧的未提交条目（防旧定时器补上屏）并记下会话 key')
  assert.match(src, /timer: setTimeout\(\(\) => \{\s*\n\s*if \(failStatusRef\.current !== entry\) return\s*\n\s*failStatusRef\.current = null\s*\n\s*const cur2 = openRef\.current\s*\n\s*if \(!cur2 \|\| cur2\.wsId \+ '::' \+ cur2\.sessionId !== key\) return\s*\n\s*setStatus\(text\)\s*\n\s*\}, FAILURE_STATUS_DELAY_MS\)/, '延迟一拍提交（窗口内叙事一到即取消）——切走会话不再补上')
  assert.match(src, /if \(ep\?\.\['type'\] === 'turn\/continuation'\) \{\s*\n\s*\/\/[^\n]*\n\s*const pending = failStatusRef\.current\s*\n\s*if \(pending\) \{\s*\n\s*if \(pending\.timer !== null\) clearTimeout\(pending\.timer\)\s*\n\s*failStatusRef\.current = null\s*\n\s*setStatus\(\(s\) => \(s === pending\.text \? null : s\)\)\s*\n\s*\}\s*\n\s*\}/, 'system 分支：驱动器叙事到达 → 取消未提交的失败状态条 / 清掉仍在屏的那一条（仅当内容仍是失败文案，不碰别的提示）')
  assert.match(src, /if \(failStatusRef\.current\) \{\s*\n\s*if \(failStatusRef\.current\.timer !== null\) clearTimeout\(failStatusRef\.current\.timer\)\s*\n\s*failStatusRef\.current = null\s*\n\s*\}/, '卸载 / 重挂时清掉在途定时器')
  assert.equal(/setStatus\(`\$\{fv\.label\}/.test(src), false, '旧的内联 `${fv.label}…` 直接 setStatus 已移除（失败状态条只有一条路）')
  // 失败块（R4 改判）不走状态条这条路：App 里失败块仍由 turnFailureView + resumedMaxSteps 决定，不在此门范围内（既有 zb37-12 钉住）
})
