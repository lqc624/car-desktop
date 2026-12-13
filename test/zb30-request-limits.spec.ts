/**
 * zb30 · 0.25.0 请求时限面（2026-12-13 用户裁决「内核四项随 0.25.0 一起发」——批 B 真模型演练四发现）
 *
 * 判据：
 *  - resolveRequestLimits：桌面缺省 30 分钟总时限 / 2 分钟停顿；car.config llm.timeoutMs / llm.idleMs
 *    键在场 = 显式配置压过（内核 1.27.8 只做加法、缺省不变——桌面在这里换缺省）；
 *  - model.ts 三个装配点（池 1 + 两族单端点 2）全透传——缺一处 = 该路径回退内核 120s 缺省；
 *  - 背景口径（真模型演练）：glm-5.3-flash low 档一次思考 16K~28K 字 / 单请求 100s+ 是常态，
 *    120s 总时限直接把思考砍断（42 个非受控请求自然撞线 4 次）；停顿取 2 分钟 = 不比旧语义更晚
 *    发现断流（首字节之后连续无任何字节才判）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DESKTOP_LLM_IDLE_MS, DESKTOP_LLM_TIMEOUT_MS, resolveRequestLimits } from '../src/shared/request-limits.ts'

const SRC = join(import.meta.dirname, '..', 'src')
const read = (...p: string[]): string => readFileSync(join(SRC, ...p), 'utf8')

test('zb30-1 桌面缺省：总时限 30 分钟 / 停顿 2 分钟；car.config 键在场压过缺省', () => {
  assert.equal(DESKTOP_LLM_TIMEOUT_MS, 1_800_000, '30 分钟失控上限')
  assert.equal(DESKTOP_LLM_IDLE_MS, 120_000, '停顿 2 分钟（不比旧 120s 总时限更晚发现断流）')
  assert.deepEqual(resolveRequestLimits({}), { timeoutMs: 1_800_000, idleMs: 120_000 }, '无 car.config 键 = 桌面缺省')
  assert.deepEqual(resolveRequestLimits({ timeoutMs: 600_000 }), { timeoutMs: 600_000, idleMs: 120_000 }, '只覆盖一处，另一处仍缺省')
  assert.deepEqual(resolveRequestLimits({ timeoutMs: 600_000, idleMs: 30_000 }), { timeoutMs: 600_000, idleMs: 30_000 }, '显式键全压过')
})

test('zb30-2 装配接线：池 1 + 两族单端点 2 三个装配点全透传（缺一处 = 该路径回退内核 120s 缺省）', () => {
  const model = read('host-core', 'model.ts')
  assert.match(model, /resolveRequestLimits\(llm\)/, '时限取自 mergeLlmConfig 结果（car.config 压过缺省）')
  assert.equal((model.match(/timeoutMs: requestLimits\.timeoutMs/g) ?? []).length, 3, '三个装配点全透传 timeoutMs（池 1 + anthropic 1 + openai 1）')
  assert.equal((model.match(/idleMs: requestLimits\.idleMs/g) ?? []).length, 3, '三个装配点全透传 idleMs')
})
