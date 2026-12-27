/**
 * 安全复核 2026-11-29 §5 具名回归面 · toolSources（H-3 P1 / M-13 P2 兑现的装载门）
 *
 * 判据：
 *  - 未验签（签名门 enforce 档）：CAR_SIG_ENFORCE=1 下 unsigned 插件 loadPlugins 拒绝
 *    （warn 档横幅放行 = 对照基线——两档语义分立实证）；
 *  - 指纹变化拒绝：已登记插件文件被改写 → 装载拒绝（agent 改写面收口）；
 *  - M-13 TOFU：曾签名（登记锚 sidecar 在场性）→ sidecar 消失 = 硬拒；
 *  - 存量无指纹登记 fail-visible（要求经新登记面重钉）；
 *  - PluginsAdd 工作区外策略（agent 可写区不放持久代码源）；
 *  - 0.36.1（清单 C14①）未签名告警透出：warn 档横幅进 PluginState.warning（TS-1）；服务级
 *    plugins:list 带警告、doctor「插件签名」红行、会话链留痕随句柄首次派发的 turn/dispatch 载荷
 *    （unsignedPlugins；0.37.0 起装配期不另落叙事，TS-6）。
 * （sec-p1-hardening.spec 承载 P1 批证据面；本文件 = 复核 §5 具名口径的独立回归面。）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSessionLog } from '@lqc123qwe/car-runtime'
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
  // 0.36.1（清单 C14①）：warn 档横幅随状态透出（内核契约「告警放行并留痕」——此前桌面丢弃 warning、静默装载）
  assert.match(String(warn.states[0]!.warning), /^CAR-W-SIG: unsigned plugin/, 'warn 档横幅原文在场')
  assert.ok(
    String(warn.states[0]!.warning).endsWith(`[fp:${pluginFileFingerprint(file).slice(0, 12)}]`),
    '横幅带入口文件指纹前缀（与登记指纹同源）',
  )
  // enforce 档：unsigned = 硬拒（§5「未验签」判据）
  process.env['CAR_SIG_ENFORCE'] = '1'
  try {
    const enforce = await loadPlugins(registry.get())
    assert.equal(enforce.states[0]!.status, 'failed', 'enforce 档 unsigned 必须拒绝')
    assert.match(String(enforce.states[0]!.error), /CAR-E-SIG|签名门/, '拒绝原因 = 签名门')
    assert.equal(enforce.states[0]!.warning, undefined, '硬拒态无横幅字段（error 承载）')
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

test('TS-6 未签名告警透出（0.36.1 · 清单 C14①）：plugins:list 状态带 warning + doctor「插件签名」红行 + 会话链留痕', async () => {
  const userData = tmpDir('ts6-ud')
  const root = tmpDir('ts6-ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'x', secretsRedacted: 0 as const }) })
  const sigRow = (rows: Array<{ label: string; ok: boolean; detail: string }>) => rows.find((r) => r.label === '插件签名')
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    // 未装载：绿行陈述缺席事实（非缺陷）
    const before = sigRow(((await svc.dispatch('doctor:run', { workspaceId: ws.id })) as { rows: Array<{ label: string; ok: boolean; detail: string }> }).rows)
    assert.ok(before && before.ok === true, '未装载 = 绿行')
    const file = join(tmpDir('ts6-out'), 'plugin.js')
    writeFileSync(file, PLUGIN_SRC, 'utf8')
    await svc.dispatch('plugins:add', { file, manifest: { name: 'ts6-unsigned', version: '1.0.0' } })
    const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    // 状态面：warning 透出到 DTO（渲染层插件面板的数据源）
    const list = (await svc.dispatch('plugins:list')) as { states: Array<{ warning?: string; status: string }> }
    assert.equal(list.states.length, 1)
    assert.equal(list.states[0]!.status, 'loaded')
    assert.match(String(list.states[0]!.warning), /^CAR-W-SIG: unsigned plugin/, 'warn 档横幅随 plugins:list 透出')
    assert.ok(String(list.states[0]!.warning).endsWith(`[fp:${pluginFileFingerprint(file).slice(0, 12)}]`))
    // doctor 面：红行如实陈述（计数 + manifest 名；不出路径与指纹）
    const after = sigRow(((await svc.dispatch('doctor:run', { workspaceId: ws.id })) as { rows: Array<{ label: string; ok: boolean; detail: string }> }).rows)
    assert.ok(after && after.ok === false, `未签名装载 = doctor 红行（实际 ${JSON.stringify(after)}）`)
    assert.match(after!.detail, /1 登记插件 · 1 已装载 · 1 未签名（warn 放行）/)
    assert.match(after!.detail, /ts6-unsigned/)
    assert.ok(!after!.detail.includes(file) && !after!.detail.includes('[fp:'), '值不打印：路径与指纹不出 doctor 面')
    // 会话链留痕（0.37.0 改随句柄首次派发的 turn/dispatch 载荷——装配期不落叙事）：建会话链上只有
    // session-start（空会话链长恒 1——未签名插件在位时不多事件）
    const chainFile = join(root, '.car', 'sessions', sess.sessionId + '.jsonl')
    const chain = loadSessionLog(chainFile)
    assert.equal(chain.brokenAt, null)
    assert.deepEqual(chain.log.events.map((e) => e.kind), ['system'], '建会话只落 session-start')
    assert.equal((chain.log.events[0]!.payload as Record<string, unknown>)['type'], 'session-start')
    // 首个回合派发：turn/dispatch 带 unsignedPlugins（内核签名门契约「告警放行并留痕」）
    const sent = (await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: '跑一轮' })) as { turnId: string }
    let trace: Record<string, unknown> | undefined
    for (let i = 0; i < 200 && !trace; i++) {
      const events = loadSessionLog(chainFile).log.events
      if (events.some((e) => e.kind === 'turnEnd' && e.turnId === sent.turnId)) {
        trace = events.find((e) => e.kind === 'system' && e.turnId === sent.turnId && (e.payload as Record<string, unknown>)['type'] === 'turn/dispatch')
          ?.payload as Record<string, unknown> | undefined
      }
      if (!trace) await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(trace, '首个回合的 turn/dispatch 在链（带工具面事实）')
    assert.ok(!JSON.stringify(loadSessionLog(chainFile).log.events).includes('plugin/signature-gate'), '装配期不落 plugin/signature-gate 叙事')
    assert.ok((trace!['face'] as string[]).includes('hello_ts'), '面快照含该插件的工具')
    const unsigned = trace!['unsignedPlugins'] as Array<{ id: string; name: string }>
    assert.equal(unsigned.length, 1)
    assert.equal(unsigned[0]!.name, 'ts6-unsigned', '留痕带 manifest 名')
    assert.equal(typeof unsigned[0]!.id, 'string')
    assert.deepEqual(Object.keys(unsigned[0]!).sort(), ['id', 'name'], '留痕载荷只有 id 与名')
    assert.ok(!JSON.stringify(trace).includes(file), '留痕不出插件路径')
  } finally {
    svc.dispose()
  }
})
