/**
 * 0.38.0 · 清单 C 组 · Harness² H2-2（zb69）：harness 现态只读投影桌面消费
 *
 * 判据：
 *  - 助手 harnessSurfaceOf：从活句柄事实收集六组面，交内核 dumpHarnessSurface 投影（指纹稳定 / redact / 只读）；
 *  - IPC governance:harness：经 createHostService 真实路径返回投影（工具面 / 记忆 / 子代理 / 策略 / 授权）；
 *  - 空态零漂移：无提示来源时 prompt 组缺席；指纹 = 64 位 hex。
 *  注：本 spec 依赖内核 1.31.0 新符号 dumpHarnessSurface——须 dist 覆盖联调（发布内核 1.30.2 无此符号）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { harnessSurfaceOf } from '../src/host-core/harnessSurface.ts'
import { createHostService } from '../src/host-core/service.ts'
import type { WorkspaceInfo } from '../src/shared/ipc-contract.ts'

test('H2-2d-1 助手：六组面投影 + 指纹稳定 + 只读', () => {
  const facts = {
    tools: [{ name: 'fs_read', declaredSideEffect: 'readonly', description: '读取文件' }, { name: 'fs_write', declaredSideEffect: 'write' }],
    continuation: { mode: 'auto', budget: { maxRounds: 16 } },
    compaction: { enabled: true },
    promptSource: 'session-system-prompt',
  }
  const mem = { entryCount: 3, budgetChars: 8000, indexDrift: 0 }
  const s1 = harnessSurfaceOf(facts, mem, ['explore', 'general'], ['fs-read', 'fs-write'])
  const s2 = harnessSurfaceOf(facts, mem, ['explore', 'general'], ['fs-read', 'fs-write'])
  assert.equal(s1.tools!.length, 2)
  assert.equal(s1.tools![0]!.sideEffect, 'readonly')
  assert.deepEqual(s1.memory, { budgetChars: 8000, entryCount: 3, indexDrift: 0 })
  assert.deepEqual(s1.subagents!.types, ['explore', 'general'])
  assert.deepEqual(s1.authz!.capabilities, ['fs-read', 'fs-write'])
  assert.match(s1.authz!.fingerprint, /^[0-9a-f]{64}$/)
  assert.ok(s1.policy!.continuationFingerprint)
  assert.equal(s1.authz!.fingerprint, s2.authz!.fingerprint, '同配置指纹稳定')
  assert.equal(s1.policy!.continuationFingerprint, s2.policy!.continuationFingerprint)
  assert.ok(s1.prompt, '有提示来源 → prompt 组在场')
})

test('H2-2d-2 助手空态：无提示来源 → prompt 组缺席（缺席而非 null）', () => {
  const s = harnessSurfaceOf({ tools: [] }, { entryCount: 0, budgetChars: 8000 }, [], [])
  assert.equal('prompt' in s, false)
  assert.deepEqual(s.tools, [])
  assert.deepEqual(s.subagents!.types, [])
})

test('H2-2d-3 IPC governance:harness：真实路径返回投影', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'zb69-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'zb69-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'x', secretsRedacted: 0 as const }) })
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    const s = (await svc.dispatch('governance:harness', { workspaceId: ws.id, sessionId: sess.sessionId })) as ReturnType<typeof harnessSurfaceOf>
    assert.ok(Array.isArray(s.tools) && s.tools.length > 0, '工具面非空')
    assert.ok(s.tools.some((t) => t.name === 'fs_read'))
    assert.deepEqual(s.subagents!.types.length > 0, true)
    assert.ok(s.memory && typeof s.memory.budgetChars === 'number')
    assert.match(s.authz!.fingerprint, /^[0-9a-f]{64}$/)
  } finally {
    svc.dispose()
  }
})