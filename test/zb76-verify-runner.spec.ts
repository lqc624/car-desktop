/**
 * zb76：VB2 批二 · 影子副本执行器 verify-runner 单元面 + 工作区验收开关 store + 服务层接线
 * （2027-01-02 用户令「影子副本执行器（批二）」「工作区独立验收开关」「契约来源第 2 级技能 GOALS.md」）。
 *
 *  - 计划护栏 fail-visible（条数 / id / 空命令 / 长度 / 时限）、safeSegment；
 *  - 拷贝集枚举：排除目录任意深度、符号链接 / 联接不跟随、三帽超限抛错；指纹与差异；
 *  - 影子副本：真拷、根 node_modules 联接、失败清残留；清理器不删到联接目标；
 *  - 执行器：passed / failed / timed-out / aborted / partial / error / copy-failed 七态 + 工作区指纹复核；
 *  - verify_read 受管读面（文件名白名单、分页、脱敏、无证据即报错）；manifest 原子落盘；两类清扫；
 *  - 工作区验收开关 store（原子写、坏文件自愈、id 校验）；服务层 IPC + 技能 GOALS.md 真路径端到端。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as vr from '../src/host-core/verify-runner.ts'
import { createWorkspaceAcceptanceStore } from '../src/host-core/workspaceAcceptanceStore.ts'
import { createHostService } from '../src/host-core/service.ts'
import type { PushMessage } from '../src/host-core/service.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import { ASK_WHY } from '../src/shared/authzCardRules.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const tmp = (label: string): string => mkdtempSync(join(tmpdir(), 'car-zb76-' + label + '-'))
const NODE = (js: string): string => 'node -e "' + js + '"'
const OUT = NODE("console.log('hello-verify'); process.exit(0)")
const FAIL = NODE("console.log('boom'); process.exit(2)")
const HANG = NODE('setTimeout(() => {}, 20000)')
const ALLOW = async (): Promise<'allow'> => 'allow'

function wsFixture(): { root: string } {
  const root = tmp('ws')
  mkdirSync(join(root, 'src', 'deep'), { recursive: true })
  writeFileSync(join(root, 'a.txt'), 'alpha', 'utf8')
  writeFileSync(join(root, 'src', 'b.ts'), 'export const b = 1\n', 'utf8')
  writeFileSync(join(root, 'src', 'deep', 'c.md'), '# c\n', 'utf8')
  mkdirSync(join(root, '.git'), { recursive: true })
  writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  mkdirSync(join(root, 'src', 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(root, 'src', 'node_modules', 'pkg', 'index.js'), '', 'utf8')
  mkdirSync(join(root, '.car', 'sessions'), { recursive: true })
  writeFileSync(join(root, '.car', 'sessions', 'x.jsonl'), '{}\n', 'utf8')
  mkdirSync(join(root, 'node_modules', 'left-pad'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'left-pad', 'index.js'), '', 'utf8')
  return { root }
}

test('zb76-1 计划护栏 fail-visible：条数上限 / id 形态与重复 / 空命令 / 超长 / 时限；缺省时限与硬顶；safeSegment', () => {
  const ok = vr.planVerifyCommands([{ id: 'unit', run: 'npm test' }, { id: 'a/b-c.d', run: 'ls', timeoutMs: vr.VERIFY_TIMEOUT_MAX_MS + 999_999 }])
  assert.deepEqual(ok, [{ id: 'unit', command: 'npm test', timeoutMs: vr.VERIFY_TIMEOUT_DEFAULT_MS }, { id: 'a/b-c.d', command: 'ls', timeoutMs: vr.VERIFY_TIMEOUT_MAX_MS }], '缺省 5 分钟；声明超顶 = 压到 10 分钟')
  const many = Array.from({ length: vr.VERIFY_COMMANDS_MAX + 1 }, (_, i) => ({ id: 'c' + i, run: 'ls' }))
  const bad: Array<[Parameters<typeof vr.planVerifyCommands>[0], RegExp]> = [
    [many, /条数超上限/],
    [[{ id: 'x y', run: 'ls' }], /id 非法/],
    [[{ id: '../etc', run: 'ls' }], /id 非法/],
    [[{ id: '', run: 'ls' }], /id 非法/],
    [[{ id: 'a', run: 'ls' }, { id: 'a', run: 'pwd' }], /id 重复/],
    [[{ id: 'a', run: '   ' }], /run 为空/],
    [[{ id: 'a', run: 'x'.repeat(2001) }], /超长/],
    [[{ id: 'a', run: 'ls', timeoutMs: 0 }], /timeoutMs/],
    [[{ id: 'a', run: 'ls', timeoutMs: 1.5 }], /timeoutMs/],
  ]
  for (const [input, re] of bad) {
    assert.throws(() => vr.planVerifyCommands(input), (err: unknown) => err instanceof Error && re.test(err.message) && err.message.startsWith('CAR-E-VERIFY-PLAN'), JSON.stringify(input).slice(0, 60))
  }
  assert.equal(vr.planVerifyCommands([]).length, 0, '空列表合法（不进验证阶段的判定在调用方）')
  assert.deepEqual([vr.safeSegment('R-1/../x'), vr.safeSegment('中文 id'), vr.safeSegment(''), vr.safeSegment('a'.repeat(100)).length], ['R-1____x', '___id', '_', 64], '逐字符替换（不折叠）')
})

test('zb76-2 拷贝集枚举：排除目录任意深度、符号链接 / 联接不跟随；三帽超限 fail-closed；指纹与顺序无关、差异清单', async () => {
  const { root } = wsFixture()
  const outside = tmp('outside')
  writeFileSync(join(outside, 'secret.txt'), 's', 'utf8')
  // 工作区里一条指向外部目录的联接——枚举与拷贝都不得跟随
  await symlink(outside, join(root, 'linked'), 'junction')
  const list = await vr.walkCopySet(root)
  assert.deepEqual(list.map((e) => e.rel), ['a.txt', 'src/b.ts', 'src/deep/c.md'], '排除 .git / node_modules / .car（任意深度）；联接不跟随')
  assert.ok(list.every((e) => e.size > 0 && Number.isFinite(e.mtimeMs)))
  await assert.rejects(vr.walkCopySet(root, { maxFiles: 2 }), /CAR-E-SHADOW-CAP: 工作区文件数超上限/)
  await assert.rejects(vr.walkCopySet(root, { maxBytes: 10 }), /CAR-E-SHADOW-CAP: 工作区体量超上限/)
  await assert.rejects(vr.walkCopySet(root, { deadlineMs: -1 }), /CAR-E-SHADOW-CAP: 枚举超时/)
  const fp = vr.fingerprintOf(list)
  assert.match(fp.hash, /^[0-9a-f]{64}$/)
  assert.deepEqual([fp.files, fp.bytes], [3, list.reduce((n, e) => n + e.size, 0)])
  assert.equal(vr.fingerprintOf([...list].reverse()).hash, fp.hash, '指纹与枚举顺序无关')
  const changed = vr.changedPathsBetween(fp, vr.fingerprintOf([list[0]!, { ...list[1]!, size: 99 }, list[2]!, { rel: 'new.txt', size: 1, mtimeMs: 1 }]))
  assert.deepEqual(changed.sort(), ['new.txt', 'src/b.ts'], '大小变 + 新增；未变的 a.txt 不在清单里')
  assert.deepEqual(vr.changedPathsBetween(fp, vr.fingerprintOf([list[0]!, { ...list[1]!, mtimeMs: list[1]!.mtimeMs + 5000 }, list[2]!])), ['src/b.ts'], '只动 mtime（大小不变）也算改动')
  assert.deepEqual(vr.changedPathsBetween(fp, fp), [], '同指纹零差异')
  assert.equal(vr.changedPathsBetween(fp, vr.fingerprintOf(Array.from({ length: 50 }, (_, i) => ({ rel: 'f' + i, size: 1, mtimeMs: 1 })))).length, 20, '差异清单缺省封顶 20')
  assert.equal(vr.changedPathsBetween(fp, vr.fingerprintOf([]), 2).length, 2, '上限可传更小')
  assert.equal(existsSync(join(outside, 'secret.txt')), true)
})

test('zb76-3 影子副本：真拷（排除目录不进、联接只链根 node_modules）、快照哈希 = 拷贝集指纹；超帽 = 失败且不留残留；清理器不删到联接目标', async () => {
  const { root } = wsFixture()
  const shadowHome = tmp('shadow')
  const dest = join(shadowHome, 'copy')
  const r = await vr.createShadowCopy(root, dest)
  assert.equal(r.ok, true, r.ok ? '' : r.error)
  if (r.ok) {
    assert.equal(readFileSync(join(dest, 'a.txt'), 'utf8'), 'alpha')
    assert.equal(existsSync(join(dest, '.git')), false, '.git 不进副本')
    assert.equal(existsSync(join(dest, 'src', 'node_modules')), false, '深层 node_modules 不进副本')
    assert.equal(existsSync(join(dest, '.car')), false, '.car 不进副本（宿主状态目录）')
    assert.deepEqual(r.linked, ['node_modules'])
    assert.equal(lstatSync(join(dest, 'node_modules')).isSymbolicLink(), true, '根 node_modules 以联接共享')
    assert.equal(existsSync(join(dest, 'node_modules', 'left-pad', 'index.js')), true, '联接后副本里的依赖可见')
    assert.deepEqual([r.files, r.snapshotHash], [3, r.fingerprint.hash])
  }
  const capDest = join(shadowHome, 'cap')
  const cap = await vr.createShadowCopy(root, capDest, { maxFiles: 1 })
  assert.equal(cap.ok, false)
  if (!cap.ok) assert.match(cap.error, /CAR-E-SHADOW-CAP/)
  assert.equal(existsSync(capDest), false, '失败 = 清残留，不留半份副本')
  // 目录已建之后的失败同样清残留：联接目录名与拷贝集里的真实目录撞名 → symlink EEXIST → 走 catch（枚举超帽是在 mkdir 之前失败的，踩不到这条路径）
  const lateDest = join(shadowHome, 'late')
  const late = await vr.createShadowCopy(root, lateDest, { linkDirs: ['src'] })
  assert.equal(late.ok, false)
  if (!late.ok) assert.match(late.error, /EEXIST|file already exists|已存在/i)
  assert.equal(existsSync(lateDest), false, '拷贝中途失败 = 清残留（不留半份副本）')
  // 清理器：联接先解除、不删目标；真实文件与空目录逐层清；幂等
  const victim = join(root, 'node_modules', 'left-pad', 'index.js')
  await vr.removeTree(dest)
  assert.equal(existsSync(dest), false, '副本被清')
  assert.equal(existsSync(victim), true, '联接目标（真实 node_modules）毫发无损')
  await vr.removeTree(dest)
  await vr.removeTree(join(dest, 'never', 'exists'))
})

test('zb76-4 执行器七态：passed / failed / timed-out / aborted / partial / error / copy-failed；授权 skip 与 deny 的区别；命令结果事实', async () => {
  const { root } = wsFixture()
  let n = 0
  const run = (plan: Parameters<typeof vr.runVerifyCommands>[0], opts: Partial<vr.VerifyRunOptions> = {}) => {
    n++
    return vr.runVerifyCommands(plan, { workspaceRoot: root, shadowDir: join(tmp('shadow'), 's' + n), evidenceDir: join(tmp('evidence'), 'e' + n), authorize: ALLOW, signal: vr.verifyAbortController().signal, ...opts })
  }
  const evHome = tmp('evidence')
  const passed = await run(vr.planVerifyCommands([{ id: 'out', run: OUT }, { id: 'selfcheck', run: NODE("process.exit(require('fs').existsSync('a.txt') ? 0 : 1)") }]), { evidenceDir: join(evHome, 'passed') })
  assert.equal(passed.outcome, 'passed')
  assert.deepEqual(passed.commands.map((c) => [c.id, c.outcome, c.exitCode, c.logFile]), [['out', 'passed', 0, '01-out.log'], ['selfcheck', 'passed', 0, '02-selfcheck.log']], '命令在副本里跑（cwd = 副本根——副本里有 a.txt）')
  assert.match(passed.commands[0]!.tail, /hello-verify/)
  assert.equal(passed.workspaceUnchanged, true, '执行前后工作区指纹一致')
  assert.deepEqual(passed.changedPaths, [])
  assert.equal(passed.note, null)
  assert.equal(passed.shadow?.files, 3)
  const logText = readFileSync(join(evHome, 'passed', '01-out.log'), 'utf8')
  assert.match(logText, /^# verify-runner · id=out · outcome=passed · exitCode=0 · durationMs=\d+\n# command: /)
  assert.ok(passed.finishedAt >= passed.startedAt)
  const failed = await run(vr.planVerifyCommands([{ id: 'out', run: OUT }, { id: 'bad', run: FAIL }]))
  assert.deepEqual([failed.outcome, failed.commands[1]!.exitCode, failed.commands[1]!.outcome], ['failed', 2, 'failed'])
  assert.match(failed.commands[1]!.tail, /boom/)
  const timed = await run(vr.planVerifyCommands([{ id: 'hang', run: HANG, timeoutMs: 400 }]))
  assert.deepEqual([timed.outcome, timed.commands[0]!.outcome, timed.commands[0]!.exitCode !== 0], ['timed-out', 'timed-out', true], '树杀后退出码非 0')
  assert.ok(timed.commands[0]!.durationMs < 8000, '超时命令被树杀')
  const preAborted = vr.verifyAbortController()
  preAborted.abort()
  const pre = await run(vr.planVerifyCommands([{ id: 'out', run: OUT }]), { signal: preAborted.signal })
  assert.deepEqual([pre.outcome, pre.commands.length, pre.shadow, pre.note], ['aborted', 0, null, '开始前已被中止'])
  const mid = vr.verifyAbortController()
  const midR = await run(vr.planVerifyCommands([{ id: 'hang', run: HANG }]), { signal: mid.signal, authorize: async () => { setTimeout(() => mid.abort(), 300); return 'allow' as const } })
  assert.deepEqual([midR.outcome, midR.commands.map((c) => c.outcome)], ['aborted', ['aborted']], '中途中止 = 树杀在跑命令')
  const mid2 = vr.verifyAbortController()
  const mid2R = await run(vr.planVerifyCommands([{ id: 'hang', run: HANG }, { id: 'out', run: OUT }]), { signal: mid2.signal, authorize: async (_i, i) => { if (i === 0) setTimeout(() => mid2.abort(), 300); return 'allow' as const } })
  assert.deepEqual([mid2R.outcome, mid2R.commands.map((c) => c.id)], ['aborted', ['hang']], '中止后余下命令不再起跑')
  // 子进程 env 白名单（buildChildEnv——端点 Key 不出进程边界）：宿主进程里的任意变量不进验证命令
  process.env['CAR_ZB76_PROBE'] = 'leak-me'
  try {
    const envR = await run(vr.planVerifyCommands([{ id: 'env', run: NODE("console.log('probe=' + (process.env.CAR_ZB76_PROBE ?? 'none'))") }]))
    assert.deepEqual([envR.outcome, /probe=none/.test(envR.commands[0]!.tail), /leak-me/.test(envR.commands[0]!.tail)], ['passed', true, false], '验证命令拿不到宿主进程的任意环境变量')
  } finally { delete process.env['CAR_ZB76_PROBE'] }
  const denied = await run(vr.planVerifyCommands([{ id: 'a', run: OUT }, { id: 'b', run: OUT }]), { authorize: async (_i, i) => (i === 0 ? 'deny' as const : 'allow' as const) })
  assert.deepEqual([denied.outcome, denied.commands[0]!.outcome, denied.commands[0]!.logFile, denied.commands[0]!.tail], ['partial', 'denied', null, '命令被安全规则或人审拒绝'])
  assert.match(String(denied.note), /未执行：a/)
  const skipped = await run(vr.planVerifyCommands([{ id: 'a', run: OUT }]), { authorize: async () => 'skip' as const })
  assert.deepEqual([skipped.outcome, skipped.commands[0]!.outcome, skipped.commands[0]!.tail], ['error', 'denied', '会话策略「只读」——不执行验证命令'], '一条没跑 = error；只读跳过与拒绝可区分（原因在尾部）')
  const threw = await run(vr.planVerifyCommands([{ id: 'a', run: OUT }]), { authorize: async () => { throw new Error('authz 子系统炸了') } })
  assert.deepEqual([threw.outcome, threw.commands[0]!.outcome, threw.commands[0]!.tail], ['error', 'error', '授权环节异常：authz 子系统炸了'], '授权环节异常不吞——该条 error，整轮 error')
  const spawnErr = await run(vr.planVerifyCommands([{ id: 'nope', run: 'definitely-not-a-command-zb76 --flag' }]))
  assert.equal(spawnErr.outcome, 'failed', '命令不存在 = 非零退出 = failed（shell 报错进日志）')
  const cf = await run(vr.planVerifyCommands([{ id: 'a', run: OUT }]), { shadowDir: join(root, 'a.txt', 'nested') })
  assert.deepEqual([cf.outcome, cf.commands.length, cf.shadow], ['copy-failed', 0, null])
  assert.equal(typeof cf.note, 'string')
})

test('zb76-5 执行前后 diff 校验：验证期间工作区有改动 → workspaceUnchanged=false 且点名路径（命令通过也不算数）', async () => {
  const { root } = wsFixture()
  const r = await vr.runVerifyCommands(vr.planVerifyCommands([{ id: 'out', run: OUT }]), {
    workspaceRoot: root, shadowDir: join(tmp('shadow'), 's'), evidenceDir: join(tmp('evidence'), 'e'), signal: vr.verifyAbortController().signal,
    authorize: async () => { writeFileSync(join(root, 'new.txt'), 'during verify', 'utf8'); return 'allow' as const },
  })
  assert.deepEqual([r.outcome, r.workspaceUnchanged, r.changedPaths], ['passed', false, ['new.txt']], '命令本身通过，但验证期间工作区变了——交由语义校验驳回')
})

test('zb76-6 verify_read 受管读面：只认证据目录下的 *.log 文件名（无路径轴、禁 ..）、分页 offset/max、内容脱敏、无证据目录 / 不存在即报错', async () => {
  const dir = join(tmp('evidence'), 'T1', 'hash')
  mkdirSync(dir, { recursive: true })
  const secret = 'token=sk-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ' // secrets-scan:allow —— 假密钥 fixture（verify_read 脱敏断言的检测靶料，非真实凭据）
  writeFileSync(join(dir, '01-out.log'), '# header\n' + secret + '\n' + 'x'.repeat(9000) + '\nEND', 'utf8')
  writeFileSync(join(dir, 'manifest.json'), '{}', 'utf8')
  const tool = vr.verifyLogReadTool(dir)
  assert.deepEqual([tool.name, tool.declaredSideEffect], ['verify_read', 'readonly'], '只读声明——授权门直通')
  const full = await tool.run!({ file: '01-out.log', maxChars: 20000 }) as Record<string, unknown>
  assert.match(String(full['content']), /# header/)
  assert.match(String(full['content']), /END$/)
  assert.doesNotMatch(String(full['content']), /sk-abcdefghijklmnopqrstuvwxyz0123456789/, '密钥形态脱敏') // secrets-scan:allow —— 与上一处同一假靶料的负向断言，非真实凭据
  assert.ok((full['redactedCount'] as number) >= 1)
  const page = await tool.run!({ file: '01-out.log' }) as Record<string, unknown>
  assert.deepEqual([page['offsetChars'], String(page['content']).length <= vr.VERIFY_READ_CHARS, page['nextOffset'] !== null, page['totalChars']], [0, true, true, full['totalChars']], '缺省页 ≤ 8000 字（脱敏会缩短），未读完 nextOffset 非空')
  const page2 = await tool.run!({ file: '01-out.log', offsetChars: page['nextOffset'] as number }) as Record<string, unknown>
  assert.equal(page2['nextOffset'], null, '读到尾 nextOffset = null')
  for (const bad of [{ file: '../manifest.json' }, { file: 'manifest.json' }, { file: 'sub/01-out.log' }, { file: '09-nope.log' }, { file: '' }, {}]) {
    await assert.rejects(tool.run!(bad), /CAR-E-VERIFY-READ/, JSON.stringify(bad))
  }
  await assert.rejects(vr.verifyLogReadTool(null).run!({ file: '01-out.log' }), /没有影子副本验证证据/)
  const capped = await tool.run!({ file: '01-out.log', maxChars: 999_999, offsetChars: -5 }) as Record<string, unknown>
  assert.deepEqual([capped['offsetChars'], capped['nextOffset'], String(capped['content']).length <= (capped['totalChars'] as number)], [0, null, true], '整份日志 ≤ 20000 字一次读完（脱敏只会变短）；负偏移归 0')
  // 日志长于页上限：声明再大的 maxChars 也被压到 VERIFY_READ_MAX_CHARS（证据全文靠分页，不一次灌进模型上下文）
  writeFileSync(join(dir, '02-long.log'), '# long\n' + 'y'.repeat(vr.VERIFY_READ_MAX_CHARS + 5000), 'utf8')
  const big = await tool.run!({ file: '02-long.log', maxChars: 999_999 }) as Record<string, unknown>
  assert.deepEqual([String(big['content']).length <= vr.VERIFY_READ_MAX_CHARS, big['nextOffset'], big['totalChars']], [true, vr.VERIFY_READ_MAX_CHARS, vr.VERIFY_READ_MAX_CHARS + 5007], '单页上限压到 20000 字，游标指向余下部分')
})

test('zb76-7 manifest 原子落盘 + 两类清扫：副本根按龄清（在龄保留）、证据根按龄清（空 run 目录收掉）', async () => {
  const dir = join(tmp('evidence'), 'T1', 'h')
  await vr.writeVerifyManifest(dir, { a: 1 })
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), { a: 1 })
  assert.deepEqual(readdirSync(dir), ['manifest.json'], 'tmp 文件不残留')
  const old = new Date(Date.now() - 3 * 24 * 3600_000)
  const shadow = tmp('shadow')
  mkdirSync(join(shadow, 'r-old'))
  mkdirSync(join(shadow, 'r-fresh'))
  mkdirSync(join(shadow, 'r-old', 'inner'))
  utimesSync(join(shadow, 'r-old', 'inner'), old, old)
  utimesSync(join(shadow, 'r-old'), old, old)
  assert.equal(await vr.sweepShadowRoot(shadow, 2 * 3600_000), 1)
  assert.deepEqual(readdirSync(shadow), ['r-fresh'], '早于 2h 的整个移除；新近的保留')
  const older = new Date(Date.now() - 15 * 24 * 3600_000) // 早于证据清扫龄（14d）
  const evidence = tmp('evidence-root')
  mkdirSync(join(evidence, 'runA', 'hashOld'), { recursive: true })
  mkdirSync(join(evidence, 'runA', 'hashNew'), { recursive: true })
  mkdirSync(join(evidence, 'runB'), { recursive: true })
  writeFileSync(join(evidence, 'runA', 'hashOld', '01-x.log'), 'x', 'utf8')
  utimesSync(join(evidence, 'runA', 'hashOld'), older, older)
  assert.equal(await vr.sweepEvidenceRoot(evidence, 14 * 24 * 3600_000), 1)
  assert.deepEqual(readdirSync(join(evidence, 'runA')), ['hashNew'], '过期 specHash 目录移除，在龄保留')
  assert.equal(existsSync(join(evidence, 'runB')), false, '空 run 目录收掉')
  assert.equal(await vr.sweepShadowRoot(join(shadow, 'missing'), 1), 0, '根不存在 = 0（启动清扫 best-effort）')
})

test('zb76-8 工作区验收开关 store：缺省关、原子写落盘、按工作区分片、坏文件 / 版本不符自愈、id 校验', () => {
  const ud = tmp('ud')
  const s = createWorkspaceAcceptanceStore(ud)
  assert.deepEqual([s.isEnabled('ws-a'), s.list()], [false, []])
  assert.equal(s.set('ws-a', true), true)
  assert.equal(s.set('ws-b', false), false)
  assert.deepEqual([s.isEnabled('ws-a'), s.isEnabled('ws-b'), s.list()], [true, false, ['ws-a']], 'list 只列开着的')
  const file = join(ud, 'acceptance-workspaces.json')
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
  assert.deepEqual([parsed['version'], parsed['workspaces']], [1, { 'ws-a': true }])
  assert.deepEqual(readdirSync(ud).filter((f) => f.endsWith('.tmp')), [], 'tmp 不残留')
  assert.equal(createWorkspaceAcceptanceStore(ud).isEnabled('ws-a'), true, '跨实例持久')
  assert.equal(s.set('ws-a', false), false)
  assert.equal(s.list().length, 0, '关 = 从清单移除')
  for (const bad of ['../x', 'a/b', '', 'A'.repeat(200)]) assert.throws(() => s.set(bad, true), /工作区 id 非法/, JSON.stringify(bad))
  writeFileSync(file, '{broken json', 'utf8')
  const healed = createWorkspaceAcceptanceStore(ud)
  assert.equal(healed.isEnabled('ws-a'), false, '坏文件 = 当空表')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, updatedAt: (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)['updatedAt'], workspaces: {} }, '坏文件自愈重写')
  writeFileSync(file, JSON.stringify({ version: 99, workspaces: { 'ws-a': true } }), 'utf8')
  assert.equal(createWorkspaceAcceptanceStore(ud).isEnabled('ws-a'), false, '版本不符 = 当空表（不按未知 schema 读）')
  const logs: string[] = []
  const orig = console.error
  console.error = (...a: unknown[]) => { logs.push(a.map(String).join(' ')) }
  try {
    writeFileSync(file, 'nope', 'utf8')
    createWorkspaceAcceptanceStore(ud)
  } finally {
    console.error = orig
  }
  assert.ok(logs.some((l) => l.includes('acceptance-workspaces')), '自愈留痕：' + logs.join(' | '))
})

// ────────────── 服务层：IPC + 技能 GOALS.md 真路径端到端 ──────────────

interface SvcEnv { svc: ReturnType<typeof createHostService>; ws: WorkspaceInfo; sessionId: string; pushes: PushMessage[] }
/** 最近一个服务实例收到的授权卡（requestId / 因何问我） */
const authzCards: Array<{ requestId: string; reason?: string }> = []
async function svcEnv(model: (h: { currentTurnId: () => string; log: { append: (...a: unknown[]) => unknown } }) => () => Promise<HostModelStep>, child: (o: ChildModelFnOpts) => () => Promise<HostModelStep>, label: string): Promise<SvcEnv> {
  const userData = tmp(label + '-ud')
  const root = tmp(label + '-ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: model as never, childModelFnOverride: child })
  authzCards.length = 0
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  // 授权自动应答器（k2 / bash-tasks 同款——回包推迟一个宏任务）：验证命令人审卡批准一次
  svc.onPush((m) => {
    if (m.topic !== 'push:authz-pending') return
    const p = m.payload as { requestId: string; reason?: string }
    authzCards.push(p)
    setTimeout(() => { void svc.dispatch('authz:respond', { requestId: p.requestId, decision: 'once' }).catch(() => { /* 已决 = 噪声 */ }) }, 0)
  })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sessionId: sess.sessionId, pushes }
}
const sysEvents = (e: SvcEnv, type: string): Array<Record<string, unknown>> => e.pushes
  .filter((m) => m.topic === 'push:session-event')
  .map((m) => (m.payload as SessionEventPush).event)
  .filter((x) => x.kind === 'system' && (x.payload as Record<string, unknown> | null)?.['type'] === type)
  .map((x) => x.payload as Record<string, unknown>)

test('zb76-9 服务层 IPC：工作区验收开关读 / 写（坏形态 fail-visible、工作区 id 校验）+ 跨实例持久', async () => {
  const e = await svcEnv(() => async () => ({ stopReason: 'stop', text: 'x' }), () => async () => ({ stopReason: 'stop', text: 'x' }), 'ipc')
  assert.deepEqual(await e.svc.dispatch('acceptance:ws-get', { workspaceId: e.ws.id }), { enabled: false }, '缺省关')
  assert.deepEqual(await e.svc.dispatch('acceptance:ws-set', { workspaceId: e.ws.id, enabled: true }), { enabled: true })
  assert.deepEqual(await e.svc.dispatch('acceptance:ws-get', { workspaceId: e.ws.id }), { enabled: true })
  await assert.rejects(e.svc.dispatch('acceptance:ws-set', { workspaceId: e.ws.id, enabled: 'yes' }), /enabled 须为 boolean/)
  await assert.rejects(e.svc.dispatch('acceptance:ws-set', { workspaceId: '../evil', enabled: true }))
  await assert.rejects(e.svc.dispatch('acceptance:ws-get', {}), /workspaceId/)
  const e2 = await svcEnv(() => async () => ({ stopReason: 'stop', text: 'x' }), () => async () => ({ stopReason: 'stop', text: 'x' }), 'ipc2')
  assert.deepEqual(await e2.svc.dispatch('acceptance:ws-get', { workspaceId: e.ws.id }), { enabled: false }, '另一 userData 实例互不可见（按 userData 分片）')
  await e.svc.dispose()
  await e2.svc.dispose()
})

test('zb76-10 端到端：技能随附 GOALS.md 经服务层真路径生效——capability:ref-add 落链 + 工作区开关开 + 验证命令在影子副本真跑 → acceptance/spec(skill) → acceptance/run(passed) → pass', async () => {
  const PASS = '{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"副本里 check.js 退出 0","evidenceRefs":["file:out.txt","verify:check"]}]}'
  let mainN = 0
  const childCalls: Record<string, number> = {}
  const e = await svcEnv(
    (h) => async () => {
      mainN++
      const step: HostModelStep = mainN % 2 === 1
        ? { stopReason: 'toolUse', toolCalls: [{ id: 'td' + mainN, tool: 'todo_write', args: { todos: [{ content: '交付物：out.txt', status: 'done' }] } }] }
        : { stopReason: 'stop', text: '做完了' }
      if (step.text) h.log.append('model', 'assistant', h.currentTurnId(), step.text)
      return step
    },
    (o) => {
      const k = o.sessionId ?? '?'
      return async () => {
        childCalls[k] = (childCalls[k] ?? 0) + 1
        const step: HostModelStep = childCalls[k] === 1 ? { stopReason: 'toolUse', toolCalls: [{ id: 'r1', tool: 'fs_read', args: { path: 'out.txt' } }] } : { stopReason: 'stop', text: PASS }
        if (step.text) o.log.append('model', 'assistant', 'T1', step.text)
        return step
      }
    },
    'e2e',
  )
  // 工作区里：交付物 + 验证脚本 + 技能条目（单 JSON）与随附 GOALS.md（旁文件）
  const root = e.ws.path
  writeFileSync(join(root, 'out.txt'), '# 交付物\n', 'utf8')
  writeFileSync(join(root, 'check.js'), "process.exit(require('fs').existsSync('out.txt') ? 0 : 3)\n", 'utf8')
  mkdirSync(join(root, '.car', 'capabilities'), { recursive: true })
  await e.svc.dispatch('capability:write', { workspaceId: e.ws.id, sessionId: e.sessionId, entry: { id: 'skill-a', kind: 'skill', name: '交付技能', spec: '交付规范' } })
  const goals = '---\nverify:\n  commands:\n    - id: check\n      run: node check.js\nacceptance:\n  - id: A1\n    text: "out.txt 已生成"\n---\n按技能目标交付。'
  writeFileSync(join(root, '.car', 'capabilities', 'skill-a.GOALS.md'), goals, 'utf8')
  const list = (await e.svc.dispatch('capability:list', { workspaceId: e.ws.id })) as { entries: Array<{ id: string }> }
  assert.deepEqual(list.entries.map((x) => x.id), ['skill-a'], 'GOALS.md 旁文件不被当成条目')
  await e.svc.dispatch('continuationSettings:set', { patch: { acceptance: { enabled: true } } })
  await e.svc.dispatch('capability:ref-add', { workspaceId: e.ws.id, sessionId: e.sessionId, refId: 'skill-a' })
  // 开关关：技能 GOALS.md 不生效
  await e.svc.dispatch('turn:send', { workspaceId: e.ws.id, sessionId: e.sessionId, text: '做任务' })
  await waitFor(() => e.pushes.some((m) => m.topic === 'push:session-event' && (m.payload as SessionEventPush).event.kind === 'turnEnd'), 'turnEnd')
  await sleep(150)
  assert.equal(sysEvents(e, 'acceptance/spec').length, 0, '工作区开关关：技能随附 GOALS.md 不作契约来源')
  assert.equal(sysEvents(e, 'subagent/spawn').length, 0)
  // 开关开：第 2 级来源生效 + 影子副本验证真跑
  await e.svc.dispatch('acceptance:ws-set', { workspaceId: e.ws.id, enabled: true })
  mainN = 0
  await e.svc.dispatch('turn:send', { workspaceId: e.ws.id, sessionId: e.sessionId, text: '再做一次' })
  await waitFor(() => sysEvents(e, 'acceptance/verdict').length > 0, 'acceptance/verdict', 20_000)
  await sleep(200)
  assert.deepEqual(authzCards.map((c) => [c.requestId, c.reason]), [[e.sessionId + ':T2:verify-command:ask:0', ASK_WHY.verifyCommand]], '验证命令人审卡经服务层注册表送达（因何问我 = 验收器影子副本验证）')
  const spec = sysEvents(e, 'acceptance/spec').at(-1)!
  assert.deepEqual([spec['sourceKind'], spec['sourceRef'], spec['content']], ['skill', 'skill-a', goals], '单技能 GOALS.md 原文原样冻结')
  const end = sysEvents(e, 'acceptance/run').find((p) => p['phase'] === 'end')!
  assert.equal(end['outcome'], 'passed', '验证命令经服务层装配的执行器在影子副本里真跑通过：' + JSON.stringify(end['run']))
  assert.equal((end['run'] as Record<string, unknown>)['workspaceUnchanged'], true, '会话链在 .car/sessions 下写入不算工作区改动')
  const verdict = sysEvents(e, 'acceptance/verdict').at(-1)!
  assert.equal(verdict['outcome'], 'pass', JSON.stringify(verdict))
  assert.ok(sysEvents(e, 'turn/continuation').some((p) => p['outcome'] === 'finished'))
  await e.svc.dispose()
})

async function waitFor(pred: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('等待超时：' + what)
    await sleep(20)
  }
}
