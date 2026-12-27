/**
 * 安全复核 2026-11-29 · L 批桌面面回归（L-1 / L-2 / L-4 / L-5 / L-6 / L-7）
 *
 * 判据：
 *  - L-1 bash 任务：StringDecoder 多字节跨界（大 CJK 输出零替换符）；最长存活时间（超限 =
 *    bash/kill 落链 + stopped）；全局并发帽常量；posix 进程组树杀（静态门）；
 *  - L-2 spawn shell 形态：cmd 引号语义（内部 `"` 不再被 Node 转义——`echo "a && b"` 原样
 *    输出且 && 不被切分执行）；
 *  - L-4：sessionStorageSet 拒 UNC（静态门）；L-7：callHost 响应即 clearTimeout（静态门）；
 *  - L-5：命令规则 ReDoS 启发式——嵌套量词 validate 拒绝 + 引擎 inert + 出厂 preset 全通过；
 *  - L-6：canonicalTarget darwin 折叠（静态门——win32 行为由既有 file-security 套件承接）。
 */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionLog } from '@lqc123qwe/car-runtime'
import {
  BashTaskManager,
  BASH_GLOBAL_MAX_CONCURRENT,
  BASH_TASK_MAX_LIFETIME_MS,
} from '../src/host-core/bashTasks.ts'
import {
  factoryCommandSecuritySettings,
  validateCommandSecuritySettings,
  isRedosSuspicious,
  createCommandSecurityEngine,
} from '../src/host-core/commandSecurity.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-lb-${label}-`))
}

test('L-1 StringDecoder：大 CJK 输出跨 chunk 边界零替换符（逐 chunk toString 切断面收口）', async () => {
  const log = new SessionLog('S-l1')
  const m = new BashTaskManager({ parentLog: log, workspaceRoot: tmpDir('ws') })
  const started = m.run(`node -e "process.stdout.write('中文测试'.repeat(40000))"`)
  assert.equal(started.ok, true)
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 40))
    const out = m.output(started.taskId)
    if (!out.running) {
      assert.ok(!out.tail.includes('\uFFFD'), `多字节跨界零替换符（实际尾部样本：${JSON.stringify(out.tail.slice(-40))}）`)
      assert.ok(out.tail.includes('中文测试'), '完整字符保留')
      return
    }
  }
  assert.fail('任务未在时限内收口')
})

test('L-2 spawn shell 形态：cmd 引号语义——内部引号原样、&& 不被切分执行', async () => {
  const log = new SessionLog('S-l2')
  const m = new BashTaskManager({ parentLog: log, workspaceRoot: tmpDir('ws') })
  const started = m.run('echo "hello && world"')
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 40))
    const out = m.output(started.taskId)
    if (!out.running) {
      assert.equal(out.exitCode, 0, '命令整体执行成功（&& 未被切分为独立命令）')
      assert.equal(out.tail.trim(), '"hello && world"', '引号原样保留（Node \" 转义漂移面收口）')
      return
    }
  }
  assert.fail('任务未在时限内收口')
})

test('L-1 最长存活时间：超限 = bash/kill 落链（max-lifetime）+ stopped 收口', async () => {
  const log = new SessionLog('S-l1-life')
  const m = new BashTaskManager({ parentLog: log, workspaceRoot: tmpDir('ws'), lifetimeMs: 200 })
  const started = m.run('node -e "setTimeout(() => {}, 10000)"')
  // 轮询等 lifetime 收口（全量套件下固定 sleep 会受负载抖动）
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 40))
    const out = m.output(started.taskId)
    if (out.stopped) break
  }
  const out = m.output(started.taskId)
  assert.equal(out.stopped, true, '超限任务 stopped 收口')
  const killEvents = log.events.filter((e) => (e.payload as Record<string, unknown>)['type'] === 'bash/kill')
  assert.ok(killEvents.some((e) => String((e.payload as Record<string, unknown>)['reason']).includes('max-lifetime')), 'bash/kill 落链带 max-lifetime reason')
})

test('L-1 静态/常量门：全局并发帽 + 存活上限缺省 + posix 进程组树杀', () => {
  assert.equal(BASH_GLOBAL_MAX_CONCURRENT, 16)
  assert.equal(BASH_TASK_MAX_LIFETIME_MS, 30 * 60_000)
  const src = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'bashTasks.ts'), 'utf8')
  assert.match(src, /process\.kill\(-t\.child\.pid!/, 'posix 进程组树杀缺失（L-1）')
  assert.match(src, /detached: true/, 'posix detached 前提缺失（L-1 树杀）')
  assert.match(src, /StringDecoder/, '解码头缺失（L-1 多字节跨界）')
})

test('L-5 ReDoS 启发式：嵌套量词 validate 拒绝 + 引擎 inert + 出厂 preset 全通过', () => {
  // 拒绝形态
  assert.throws(
    () => validateCommandSecuritySettings({ version: 1, rules: [{ id: 'x', pattern: '(a+)+$', kind: 'regex', tier: 'deny' }] }),
    /ReDoS/,
  )
  assert.equal(isRedosSuspicious('(?:\\w+)+\\s'), true)
  // 出厂 preset 全通过（启发式不误伤既有清单）
  const factory = validateCommandSecuritySettings(factoryCommandSecuritySettings())
  assert.equal(factory.rules.length, 24, 'deny 6 + ask 18（0.36.1 C13 补 git/npm 全局选项两条）')
  // 盘上手改兜底：引擎对 ReDoS 形态规则 inert（不抛到授权路径）
  const eng = createCommandSecurityEngine({
    get: () => ({ version: 1, updatedAt: 0, rules: [{ id: 'x-redos', pattern: '(a+)+$', kind: 'regex', tier: 'deny' }] }),
  })
  assert.equal(eng.decide('rm -rf x'), null, 'ReDoS 规则 inert（未命中不误拦）')
  assert.equal(eng.hardReject('(a+a+a+)$'), null, 'ReDoS 规则不参与硬拒')
})

test('L-4/L-7 静态门：数据根拒 UNC + 宿主 RPC 响应即 clearTimeout', () => {
  const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main', 'main.ts'), 'utf8')
  assert.match(main, /数据根不支持 UNC\/远程共享路径/, 'UNC 拒绝缺失（L-4）')
  // 批 B（0.23.0 / S-04）：callHost 的在途表与计时器迁入宿主监督器（纯逻辑可测）——门禁目标随代码迁移，
  // 断言强度不变（响应 / 退出路径均清计时器；行为面另见 zb23-2 超时与在途归零用例）
  const supervisor = readFileSync(join(import.meta.dirname, '..', 'src', 'main', 'host-supervisor.ts'), 'utf8')
  assert.match(supervisor, /clearTimeout\(entry\.timer\)/, '宿主 RPC 定时器清理缺失（L-7）')
  assert.match(main, /supervisor\.call<T>\(channel, payload\)/, 'main 须经监督器走宿主 RPC（禁旁路自建在途表）')
  const fsSec = readFileSync(join(import.meta.dirname, '..', 'src', 'host-core', 'fileSecurity.ts'), 'utf8')
  assert.match(fsSec, /process\.platform === 'win32' \|\| process\.platform === 'darwin'/, 'darwin 大小写折叠缺失（L-6）')
})
