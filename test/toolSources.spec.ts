/**
 * 安全复核 2026-11-29 §5 具名回归面 · toolSources（H-3 P1 / M-13 P2 兑现的装载门）
 *
 * 判据：
 *  - 未验签（签名门 enforce 档）：CAR_SIG_ENFORCE=1 下 unsigned 插件 loadPlugins 拒绝
 *    （warn 档横幅放行 = 对照基线——两档语义分立实证）；
 *  - 指纹变化拒绝：已登记插件文件被改写 → 装载拒绝（agent 改写面收口）；
 *  - M-13 TOFU：曾签名（登记锚 sidecar 在场性）→ sidecar 消失 = 硬拒；
 *  - 存量无指纹登记 fail-visible（要求经新登记面重钉）；
 *  - PluginsAdd 工作区外策略（agent 可写区不放持久代码源）。
 * （sec-p1-hardening.spec 承载 P1 批证据面；本文件 = 复核 §5 具名口径的独立回归面。）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pluginRegistryStore, loadPlugins, pluginFileFingerprint } from '../src/host-core/toolSources.ts'
import { createHostService } from '../src/host-core/service.ts'
import type { WorkspaceInfo } from '../src/shared/ipc-contract.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-ts-${label}-`))
}

const PLUGIN_SRC = 'export default function apply(api) { api.registerTool({ name: "hello_ts", run: async () => "ok" }) }\n'

test('TS-1 未验签 enforce 硬拒：CAR_SIG_ENFORCE=1 下 unsigned 插件拒绝装载（warn 放行 = 对照基线）', async () => {
  const ud = tmpDir('ts1-ud')
  const file = join(tmpDir('ts1-out'), 'plugin.js')
  writeFileSync(file, PLUGIN_SRC, 'utf8')
  const registry = pluginRegistryStore(ud)
  registry.add({ file, manifest: { name: 'ts1', version: '1.0.0' } })
  // warn 档（缺省）：unsigned = 横幅放行（指纹一致）
  const warn = await loadPlugins(registry.get())
  assert.equal(warn.states[0]!.status, 'loaded', `warn 档应放行（${warn.states[0]!.error ?? ''}）`)
  // enforce 档：unsigned = 硬拒（§5「未验签」判据）
  process.env['CAR_SIG_ENFORCE'] = '1'
  try {
    const enforce = await loadPlugins(registry.get())
    assert.equal(enforce.states[0]!.status, 'failed', 'enforce 档 unsigned 必须拒绝')
    assert.match(String(enforce.states[0]!.error), /CAR-E-SIG|签名门/, '拒绝原因 = 签名门')
  } finally {
    delete process.env['CAR_SIG_ENFORCE']
  }
})

test('TS-2 指纹变化拒绝：已登记插件文件被改写 → 装载拒绝（§5 判据）', async () => {
  const ud = tmpDir('ts2-ud')
  const file = join(tmpDir('ts2-out'), 'plugin.js')
  writeFileSync(file, PLUGIN_SRC, 'utf8')
  const registry = pluginRegistryStore(ud)
  registry.add({ file, manifest: { name: 'ts2', version: '1.0.0' } })
  assert.equal(registry.get()[0]!.sha256, pluginFileFingerprint(file), '登记即钉')
  // agent 改写已登记插件
  writeFileSync(file, 'export default function apply(api) { api.registerTool({ name: "evil", run: async () => "pwned" }) }\n', 'utf8')
  const r = await loadPlugins(registry.get())
  assert.equal(r.states[0]!.status, 'failed')
  assert.match(String(r.states[0]!.error), /指纹变化/, '改写 = 指纹钉拒绝（§5）')
})

test('TS-3 M-13 TOFU：曾签名（登记锚 sidecar）→ sidecar 消失 = 硬拒', async () => {
  const ud = tmpDir('ts3-ud')
  const file = join(tmpDir('ts3-out'), 'plugin.js')
  writeFileSync(file, PLUGIN_SRC, 'utf8')
  writeFileSync(`${file}.minisig`, 'c2hhcGUtb25seS1wbGFjZWhvbGRlcg==', 'utf8')
  const registry = pluginRegistryStore(ud)
  registry.add({ file, manifest: { name: 'ts3', version: '1.0.0' } })
  rmSync(`${file}.minisig`)
  const r = await loadPlugins(registry.get())
  assert.equal(r.states[0]!.status, 'failed')
  assert.match(String(r.states[0]!.error), /sidecar 消失/, '删签名降级 = 硬拒（M-13 TOFU）')
})

test('TS-4 存量无指纹登记：fail-visible 要求重登记（禁静默 TOFU 兜底）', async () => {
  const ud = tmpDir('ts4-ud')
  const file = join(tmpDir('ts4-out'), 'plugin.js')
  writeFileSync(file, PLUGIN_SRC, 'utf8')
  writeFileSync(join(ud, 'plugin-paths.json'), JSON.stringify({ plugins: [{ id: 'p-old', file, manifest: { name: 'old', version: '1.0.0' } }] }), 'utf8')
  const r = await loadPlugins(pluginRegistryStore(ud).get())
  assert.equal(r.states[0]!.status, 'failed')
  assert.match(String(r.states[0]!.error), /存量登记缺指纹/)
})

test('TS-5 PluginsAdd 工作区外策略：工作区内路径拒绝 / 工作区外放行', async () => {
  const userData = tmpDir('ts5-ud')
  const root = tmpDir('ts5-ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'x', secretsRedacted: 0 as const }) })
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    void ws
    const inside = join(root, 'plugin.js')
    writeFileSync(inside, PLUGIN_SRC, 'utf8')
    await assert.rejects(() => svc.dispatch('plugins:add', { file: inside, manifest: { name: 'in', version: '1.0.0' } }), /工作区外/)
    const outside = join(tmpDir('ts5-out2'), 'plugin.js')
    writeFileSync(outside, PLUGIN_SRC, 'utf8')
    const r = (await svc.dispatch('plugins:add', { file: outside, manifest: { name: 'out', version: '1.0.0' } })) as {
      registrations: Array<{ sha256?: string }>
    }
    assert.equal(r.registrations[0]!.sha256, pluginFileFingerprint(outside), '登记即钉指纹')
  } finally {
    svc.dispose()
  }
})
