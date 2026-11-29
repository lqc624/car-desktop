/**
 * 安全复核 2026-11-29 · P2 批桌面面回归（M-13 / M-15 / M-16 + M-4/M-5/M-6/M-14 静态门）
 *
 * 判据：
 *  - M-15：fs_read 已知 st.size 限量读（大文件 truncated 语义不变、totalBytes = stat 真值、
 *    不再整读 OOM 面——静态门 + 行为判据）；fs_delete 工作区根硬拒（ask 批准即整树删的面收口）；
 *  - M-13：TOFU——登记时 sidecar 在场 = wasSigned；装载时 sidecar 消失 = 硬拒（删签名降级
 *    warn 放行路径收口）；
 *  - M-4/M-5/M-6/M-14 静态门：受控窗口权限/下载/disposition 弹窗门在位；CDP 随机端口 +
 *    DevToolsActivePort 发现 + CAR_CDP_PORT 终验兼容缝；push 广播排除受控窗口；慢通道超时覆盖表；
 *  - M-16：electron-builder publisherName 配置位（签名证书资产缺口登记——配置先就位）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fsReadTool, fsDeleteTool } from '../src/host-core/tools.ts'
import { pluginRegistryStore, loadPlugins } from '../src/host-core/toolSources.ts'
import { FS_READ_MAX_BYTES } from '../src/host-core/tools.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-p2-${label}-`))
}

const PLUGIN_SRC = 'export default function apply(api) { api.registerTool({ name: "hello_p2", run: async () => "ok" }) }\n'

// ── M-15：fs_read 限量读 / fs_delete 根硬拒 ──────────────────────────────

test('M-15 fs_read：大文件限量读——truncated 语义不变 + totalBytes = stat 真值', async () => {
  const ws = tmpDir('m15-ws')
  const big = join(ws, 'big.log')
  const chunk = 'x'.repeat(4096)
  writeFileSync(big, chunk.repeat((FS_READ_MAX_BYTES / 4096 | 0) + 4), 'utf8') // ~256KB+16KB
  const tool = fsReadTool(ws)
  const r = (await tool.run({ path: 'big.log' })) as { truncated?: boolean; totalBytes: number; content: string; bytes: number }
  assert.equal(r.truncated, true, '超限截断标注（语义不变）')
  const st = (await import('node:fs')).statSync(big)
  assert.equal(r.totalBytes, st.size, 'totalBytes = stat 真值（限量读后不再以 buf.length 冒充）')
  assert.ok(r.content.length <= FS_READ_MAX_BYTES, 'content 封顶')
  // 小文件不变
  writeFileSync(join(ws, 'small.txt'), 'ok', 'utf8')
  const small = (await tool.run({ path: 'small.txt' })) as { truncated?: boolean; content: string }
  assert.equal(small.truncated, undefined)
  assert.equal(small.content, 'ok')
})

test('M-15 fs_delete：工作区根硬拒（ask 批准即整树删的面收口）', async () => {
  const ws = tmpDir('m15-del')
  writeFileSync(join(ws, 'f.txt'), 'data', 'utf8')
  const tool = fsDeleteTool(ws)
  await assert.rejects(
    () => tool.run({ path: '.', recursive: true }),
    /工作区根.*硬拒|硬拒/,
    '工作区根 = fail-visible 硬拒（不是 ask 人审兜底）',
  )
  assert.ok(readFileSync(join(ws, 'f.txt'), 'utf8') === 'data', '工作区内容原样')
})

// ── M-13：签名 sidecar TOFU ───────────────────────────────────────────────

test('M-13 TOFU：登记时 sidecar 在场 = wasSigned；消失 = 硬拒；假签名 sidecar = 门硬拒（双层语义）', async () => {
  const ud = tmpDir('m13-ud')
  const out = tmpDir('m13-out')
  const file = join(out, 'plugin.js')
  writeFileSync(file, PLUGIN_SRC, 'utf8')
  writeFileSync(`${file}.minisig`, 'UnRzYWlnbmF0dXJlLXNoYXBlLW9ubHktY29udGVudA==', 'utf8') // 形状占位（TOFU 只看在场性）
  const registry = pluginRegistryStore(ud)
  registry.add({ file, manifest: { name: 'p13', version: '1.0.0' } })
  assert.equal(registry.get()[0]!.wasSigned, true, '登记锚定 wasSigned')
  // 假签名 sidecar 在场：内核签名门硬拒（有签名但验签失败 = 不可配置放行——内核 DEC-1 语义）
  const gateRejected = await loadPlugins(registry.get())
  assert.equal(gateRejected.states[0]!.status, 'failed')
  assert.match(String(gateRejected.states[0]!.error), /signature verification FAILED/)
  // 删 sidecar（签名门 warn 模式的降级攻击形态）→ M-13 TOFU 硬拒（先于签名门）
  rmSync(`${file}.minisig`)
  const downgraded = await loadPlugins(registry.get())
  assert.equal(downgraded.states[0]!.status, 'failed')
  assert.match(String(downgraded.states[0]!.error), /sidecar 消失/, '删签名 = 硬拒（M-13 TOFU）')
})

// ── M-4/M-5/M-6/M-14/M-16 静态门 ──────────────────────────────────────────

test('P2 静态门：受控窗口策略 / CDP 随机端口 / 广播收窄 / 通道超时 / publisherName', () => {
  const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main', 'main.ts'), 'utf8')
  // M-4：受控窗口权限 request+check 双门 + will-download + disposition 弹窗门
  assert.match(main, /setPermissionRequestHandler/, '受控窗口权限 request 门缺失（M-4）')
  assert.match(main, /setPermissionCheckHandler/, '受控窗口权限 check 门缺失（M-4）')
  assert.match(main, /will-download/, '受控窗口下载语义缺失（M-4）')
  assert.match(main, /disposition === 'foreground-tab'/, '弹窗 disposition 门缺失（M-4——userGesture 缺席的近似面）')
  // M-5：CDP 随机端口 + DevToolsActivePort 发现 + CAR_CDP_PORT 终验兼容缝
  assert.match(main, /appendSwitch\('remote-debugging-port', process\.env\['CAR_CDP_PORT'\] \?\? '0'\)/, 'CDP 随机端口缺省（M-5）')
  assert.match(main, /DevToolsActivePort/, '端口真值发现缺失（M-5）')
  // M-6：push 广播排除受控窗口
  assert.match(main, /broadcastToMainWindows/, '广播收窄助手缺失（M-6）')
  assert.match(main, /win\.title === 'CAR 受控浏览器'[\s\S]*?continue/, '受控窗口排除缺失（M-6）')
  // M-14：慢通道超时覆盖表
  assert.match(main, /HOST_TIMEOUT_OVERRIDES/, '通道超时覆盖表缺失（M-14）')
  assert.match(main, /\[IpcChannel\.AuditExport\]: 120_000/, '审计导出慢通道覆盖缺失（M-14）')
  // M-16 定案（builder 26 实证）：publisherName 配置位在 electron-builder 26 schema 已移除
  // （顶层/win 均非法——仅 azureSignOptions 持有；dist validate 实锤）——断言「无非法配置位残留」
  // + 签名证书资产缺口维持登记（updater 二道防线 = 证书到位时的 azureSignOptions.publisherName）
  const pkgRaw = readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')
  const pkg = JSON.parse(pkgRaw) as { build?: Record<string, unknown> }
  assert.equal(pkg.build?.['publisherName'], undefined, 'publisherName 顶层残留（builder 26 schema 非法）')
  assert.equal((pkg.build?.['win'] as Record<string, unknown> | undefined)?.['publisherName'], undefined, 'publisherName win 段残留（builder 26 schema 非法）')
  // M-15：fs_read 限量读静态门（不再整读）
  const tools = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'tools.ts'), 'utf8')
  assert.match(tools, /readSync\(fd, buf/, 'fs_read 限量读缺失（M-15）')
  assert.ok(!/const buf = readFileSync\(target\)\n/.test(tools), 'fs_read 整读残留（M-15 违规）')
})
