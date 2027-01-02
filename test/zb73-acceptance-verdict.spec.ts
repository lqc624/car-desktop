/**
 * zb73：VB 批 · 验收契约 / 证据组装 / verdict 契约与语义硬校验（《桌面端独立验收器与续轮边界守卫-详细设计》§5）
 *
 * 覆盖设计 §8 的 P0-7（防偷懒判 pass）与 §5.1~§5.3 的纯函数面：
 *  - 受限 YAML 头解析：只认已知形态，坏形态 = 契约无效（fail-closed）；
 *  - 判据先行：specHash 规范化、acceptanceKey 全由链上事实决定；
 *  - 确定性跳过：只由链上硬事实判（模型 verdict 枚举里没有 BYPASS）；
 *  - EvidencePack：testRuns 的 afterLastWrite / outputTail / noIndependentVerification / unreadDeliverable / 验证声明句；
 *  - verdict 解析宽松取子串 + 严格形状；语义硬校验把「模型偷懒判 pass」的全部形态驳回为 unparsed / rejected-pass。
 *  - VB2 批二（2027-01-02）：活跃技能引用集 / 多技能契约合并往返、影子副本验证事实与证据包 verify 三态、
 *    命令失败 / 超时 / 验证期间工作区改动三种确定性驳回、verify: 锚只认 passed 命令、提示词批二（zb73-8~12）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as av from '../src/host-core/acceptance-verdict.ts'
import * as run from '../src/host-core/continuation-run.ts'
import type { RunFact } from '../src/host-core/continuation-run.ts'

interface E { seq: number; ts: number; kind: string; turnId: string; payload: unknown; meta?: Record<string, unknown> }
const BASE_TS = 1_700_000_000_000
class Chain {
  events: E[] = []
  add(kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>): E {
    const e: E = { seq: this.events.length + 1, ts: BASE_TS + this.events.length, kind, turnId, payload, ...(meta ? { meta } : {}) }
    this.events.push(e)
    return e
  }
}
const user = (c: Chain, t: string, text = '实现 X 并测试') => c.add('user', t, text)
const end = (c: Chain, t: string) => c.add('turnEnd', t, null, { reason: 'completed' })
const call = (c: Chain, t: string, id: string, tool: string, args: Record<string, unknown>) => c.add('toolCall', t, { id, tool, args })
const result = (c: Chain, t: string, id: string, r: unknown) => c.add('toolResult', t, { id, result: r })
const say = (c: Chain, t: string, text: string) => c.add('assistant', t, text)
const sys = (c: Chain, t: string, type: string, extra: Record<string, unknown>) => c.add('system', t, { type, ...extra })

const SPEC = `---
verify:
  commands:
    - id: unit
      run: "npm test"
  requireAfterLastWrite: true
acceptance:
  - id: A1
    text: "交付物已生成并包含规定的全部字段"
---
# 目标
把 X 做出来。
`

test('zb73-1 契约解析：无头 = 自由文本；受限 YAML 头认 verify.commands / requireAfterLastWrite / acceptance / detachTasks；坏形态 = 契约无效', () => {
  const plain = av.parseAcceptanceSpec('# 只要 FreeMarker 模板能渲染\n别动 pom.xml')
  assert.ok(plain.ok)
  if (plain.ok) {
    assert.equal(plain.spec.body, '# 只要 FreeMarker 模板能渲染\n别动 pom.xml')
    assert.deepEqual([plain.spec.verify.commands.length, plain.spec.verify.requireAfterLastWrite, plain.spec.acceptance.length, plain.spec.detachTasks], [0, false, 0, false])
  }
  const full = av.parseAcceptanceSpec(SPEC.replace('\r\n', '\n'))
  assert.ok(full.ok)
  if (full.ok) {
    assert.deepEqual(full.spec.verify.commands, [{ id: 'unit', run: 'npm test' }])
    assert.equal(full.spec.verify.requireAfterLastWrite, true)
    assert.deepEqual(full.spec.acceptance, [{ id: 'A1', text: '交付物已生成并包含规定的全部字段' }])
    assert.equal(full.spec.body, '# 目标\n把 X 做出来。')
    assert.equal(full.spec.content, SPEC)
  }
  const cmdTimeout = av.parseAcceptanceSpec('---\nverify:\n  commands:\n    - id: t\n      run: npm test\n      timeoutMs: 120000\n---\n正文')
  assert.deepEqual(cmdTimeout.ok && cmdTimeout.spec.verify.commands, [{ id: 't', run: 'npm test', timeoutMs: 120_000 }])
  assert.equal(av.parseAcceptanceSpec('---\ndetachTasks: true\n---\n').ok && av.parseAcceptanceSpec('---\ndetachTasks: true\n---\n').spec.detachTasks, true)
  // 坏形态：列表项出现在非列表键下 / detachTasks 非布尔 / 条目缺字段 / 头部行无法归属 / 已知键写错层级
  for (const bad of [
    '---\nfoo:\n  - id: A1\n---\nx', // 未知键下跟列表（受限语法只认 verify.commands / acceptance 列表形态）
    '---\nacceptance:\n  - text: 缺 id\n---\nx',
    '---\ndetachTasks: yes\n---\nx',
    '---\nverify:\n  commands:\n    - run: npm test\n---\nx',
    '---\n  缩进行: x\n---\nx',
    '---\nverify:\n  commands: 不是列表\n---\nx',
    '---\nrequireAfterLastWrite: true\n---\nx', // 已知键写在顶层 = 静默失效的硬指标 → 契约无效
    '---\ncommands:\n  - id: u\n    run: npm test\n---\nx',
  ]) {
    const r = av.parseAcceptanceSpec(bad)
    assert.equal(r.ok, false, `应判契约无效：${bad}`)
    if (!r.ok) assert.ok(r.error.length > 0)
  }
  // 设计 §5.1 示例形态：acceptance 直接跟列表项；未知顶层键向前兼容忽略
  const example = av.parseAcceptanceSpec('---\nacceptance:\n  - id: A1\n    text: 条款一\n  - id: A2\n    text: 条款二\ndetachTasks: true\nfutureKey: 1\n---\n正文')
  assert.ok(example.ok, example.ok ? '' : example.error)
  if (example.ok) {
    assert.deepEqual(example.spec.acceptance, [{ id: 'A1', text: '条款一' }, { id: 'A2', text: '条款二' }])
    assert.equal(example.spec.detachTasks, true)
    assert.equal(example.spec.body, '正文')
  }
})

test('zb73-2 判据先行：specHash 规范化（CRLF→LF、去首尾空白）、acceptanceKey 全由链上事实决定；确定性跳过只看链上硬事实', () => {
  const a = av.specHashOf('# A\n验收：测试通过\n')
  const b = av.specHashOf('# A\r\n验收：测试通过\r\n\r\n')
  assert.equal(a, b, '行尾与首尾空白不改变哈希')
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.notEqual(a, av.specHashOf('# A\n验收：测试未通过\n'), '内容变了哈希就变')
  assert.equal(av.acceptanceKeyOf('T1', 'T3', 'abc', 2), 'T1:T3:abc:2', '键 = runId:closeTurnId:specHash:attempt，不含随机数 / 墙钟')
  const base: RunFact = { runId: 'T1', round: 1, rounds: ['T1'], startSeq: 1, startTs: BASE_TS, stepsTotal: 1, requests: 1, toolCalls: 0, writes: 0, denies: 0, retries: 0, todo: null, deliverable: { state: 'none', path: null }, stall: 0, stale: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0, requests: 0 }, summary: { byTool: {}, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 } }
  const free = av.parseAcceptanceSpec('自由文本契约').spec
  assert.deepEqual(av.acceptanceSkipOf(base, free), { reason: 'no-deliverable' }, '纯问答（零写入 + 未声明交付物 + 契约不要求测试证据）→ 跳过')
  assert.equal(av.acceptanceSkipOf({ ...base, writes: 2 }, free), null, '有写入不跳')
  assert.equal(av.acceptanceSkipOf({ ...base, deliverable: { state: 'pending', path: 'out.md' } }, free), null, '声明了交付物不跳')
  assert.equal(av.acceptanceSkipOf({ ...base, deliverable: { state: 'written', path: 'out.md' } }, free), null)
  const strict = av.parseAcceptanceSpec(SPEC).spec
  assert.equal(av.acceptanceSkipOf(base, strict), null, '契约声明了硬指标（verify）→ 不得 skip，哪怕零写入')
  assert.equal(av.specRequiresVerification(strict), true)
  assert.equal(av.specRequiresVerification(free), false)
})

test('zb73-3 EvidencePack：changedFiles / testRuns（afterLastWrite、exit、outputTail 截尾）/ 风险标志 / 验证声明句 / 视觉验收结论', () => {
  const c = new Chain()
  user(c, 'T1')
  call(c, 'T1', 'c1', 'bash_run', { command: 'npm test' })
  result(c, 'T1', 'c1', { taskId: 'BT-1' })
  sys(c, 'T1', 'bash/exit', { taskId: 'BT-1', exitCode: 0 })
  call(c, 'T1', 'c2', 'fs_write', { path: 'src/a.ts', content: 'x' })
  result(c, 'T1', 'c2', { ok: true })
  call(c, 'T1', 'c3', 'bash_run', { command: 'npm test' })
  result(c, 'T1', 'c3', { taskId: 'BT-2' })
  sys(c, 'T1', 'bash/exit', { taskId: 'BT-2', exitCode: 0 })
  call(c, 'T1', 'c4', 'bash_output', { taskId: 'BT-2' })
  result(c, 'T1', 'c4', { tail: 'Tests: 12 passed, 12 total' })
  say(c, 'T1', '已实现并通过全部测试。')
  end(c, 'T1')
  const spec = av.parseAcceptanceSpec(SPEC).ok ? av.parseAcceptanceSpec(SPEC).spec : av.parseAcceptanceSpec('x').spec
  const pack = av.buildEvidencePack(c.events, { turnId: 'T1', seq: c.events.at(-1)!.seq }, spec)
  assert.deepEqual(pack.changedFiles, ['src/a.ts'])
  assert.equal(pack.testRuns.length, 2)
  assert.deepEqual([pack.testRuns[0]!.afterLastWrite, pack.testRuns[0]!.outputTail], [false, null], 'BT-1 在最后一次写入之前，且没读回输出')
  assert.deepEqual([pack.testRuns[1]!.afterLastWrite, pack.testRuns[1]!.exitCode, pack.testRuns[1]!.outputTail], [true, 0, 'Tests: 12 passed, 12 total'])
  assert.equal(pack.noIndependentVerification, false, '最后一次写入之后有成功测试退出')
  assert.equal(pack.unreadDeliverable, false)
  assert.deepEqual(pack.verificationClaims, ['已实现并通过全部测试。'])
  assert.deepEqual(pack.browserVerdicts, [])
  assert.deepEqual([pack.anchor.startSeq, pack.anchor.closeSeq], [1, c.events.at(-1)!.seq])
  assert.ok(pack.notes.some((n) => n.includes('以你当前读到的文件为准')), '显式限制声明：以当前文件为准')
  // 写入之后没有测试 → 无独立验证；声明了交付物但没写出 → unreadDeliverable
  const d = new Chain()
  user(d, 'T1')
  call(d, 'T1', 'c1', 'todo_write', { todos: [{ content: '交付物：out.md', status: 'in_progress' }] })
  result(d, 'T1', 'c1', { ok: true })
  call(d, 'T1', 'c2', 'fs_write', { path: 'src/a.ts', content: 'x' })
  result(d, 'T1', 'c2', { ok: true })
  say(d, 'T1', '测试全过。')
  end(d, 'T1')
  const pack2 = av.buildEvidencePack(d.events, { turnId: 'T1', seq: d.events.at(-1)!.seq }, spec)
  assert.deepEqual([pack2.noIndependentVerification, pack2.unreadDeliverable], [true, true])
  // 只有「写入之前」的成功测试、写入之后没有重测 → 无独立验证（afterLastWrite 口径不可省——退出码 0 不等于改完又测过）
  const w = new Chain()
  user(w, 'T1')
  call(w, 'T1', 'c1', 'bash_run', { command: 'npm test' })
  result(w, 'T1', 'c1', { taskId: 'BT-W' })
  sys(w, 'T1', 'bash/exit', { taskId: 'BT-W', exitCode: 0 })
  call(w, 'T1', 'c2', 'fs_write', { path: 'src/a.ts', content: 'x' })
  result(w, 'T1', 'c2', { ok: true })
  end(w, 'T1')
  const packW = av.buildEvidencePack(w.events, { turnId: 'T1', seq: w.events.at(-1)!.seq }, spec)
  assert.deepEqual([packW.testRuns[0]!.afterLastWrite, packW.noIndependentVerification], [false, true], '写入前的成功测试不算独立验证')
  // 视觉验收结论（browser/verdict）进证据包
  const v = new Chain()
  user(v, 'T1')
  sys(v, 'T1', 'browser/verdict', { subagentId: 'SA-v', passCount: 1, failCount: 2 })
  end(v, 'T1')
  assert.deepEqual(av.buildEvidencePack(v.events, { turnId: 'T1', seq: 3 }, spec).browserVerdicts, [{ seq: 2, passCount: 1, failCount: 2 }])
})

test('zb73-4 verdict 解析：宽松取 JSON 子串（前后带说明 / 代码围栏都认），形状违规整体 null（不做部分采纳）', () => {
  const good = '{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"读到 out.md 第 3 节字段齐全","evidenceRefs":["file:out.md"]}],"summary":"ok"}'
  const around = `验收结论如下：\n${good}\n以上。`
  const p = av.parseAcceptanceVerdict(around)
  assert.ok(p)
  assert.deepEqual(p, { verdict: 'pass', checks: [{ id: 'A1', status: 'met', evidence: '读到 out.md 第 3 节字段齐全', evidenceRefs: ['file:out.md'] }], summary: 'ok' })
  assert.ok(av.parseAcceptanceVerdict('```json\n' + good + '\n```'), '代码围栏外的 JSON 子串也认（宽松取子串）')
  for (const bad of [
    '', '没有 JSON', '{', '{"verdict":"maybe","checks":[]}', '{"verdict":"pass"}', '{"verdict":"pass","checks":"x"}',
    '{"verdict":"pass","checks":[{"id":"","status":"met","evidence":"x","evidenceRefs":[]}]}',
    '{"verdict":"pass","checks":[{"id":"A1","status":"done","evidence":"x","evidenceRefs":["file:a"]}]}',
    '{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"  ","evidenceRefs":["file:a"]}]}',
    '{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"x","evidenceRefs":["file:a",7]}]}',
    '{"verdict":"pass","checks":[],"feedback":5}',
    '[]',
    null,
  ]) {
    assert.equal(av.parseAcceptanceVerdict(bad as string | null), null, `形状违规须整体 null：${String(bad)}`)
  }
  // evidenceRefs 为空数组形状上合法（语义硬校验再驳回 pass——见 zb73-5）
  const emptyRefs = av.parseAcceptanceVerdict('{"verdict":"pass","checks":[{"id":"A1","status":"met","evidence":"x","evidenceRefs":[]}]}')
  assert.ok(emptyRefs)
})

test('zb73-5 语义硬校验：pass 的全部偷懒形态 → unparsed / rejected-pass（原输出与驳回理由都留痕）', () => {
  const c = new Chain()
  user(c, 'T1')                                   // seq 1
  call(c, 'T1', 'c1', 'fs_write', { path: 'src/a.ts', content: 'x' }) // 2
  result(c, 'T1', 'c1', { ok: true })             // 3
  call(c, 'T1', 'c3', 'bash_run', { command: 'npm test' })            // 4
  result(c, 'T1', 'c3', { taskId: 'BT-2' })      // 5
  sys(c, 'T1', 'bash/exit', { taskId: 'BT-2', exitCode: 0 })          // 6
  call(c, 'T1', 'c9', 'bash_run', { command: 'npm test' })            // 7（BT-3：失败退出——不是可引用的成功测试）
  result(c, 'T1', 'c9', { taskId: 'BT-3' })                          // 8
  end(c, 'T1')                                    // 9
  sys(c, 'T1', 'bash/exit', { taskId: 'BT-3', exitCode: 1 })          // 10
  const spec = av.parseAcceptanceSpec(SPEC).spec
  const pack = av.buildEvidencePack(c.events, { turnId: 'T1', seq: 9 }, spec)
  assert.equal(pack.noIndependentVerification, false, '夹具前提：最后一次写入之后有成功测试退出')
  const v = (s: string | null, read: string[] = [], p: av.EvidencePack = pack) =>
    av.validateAcceptanceVerdict(av.parseAcceptanceVerdict(s), { pack: p, spec, readFiles: new Set(read) }, c.events)
  const pass = (id: string, status: string, refs: string[], evidence = 'out.md 第 3 节字段齐全') =>
    // 注意：嵌套模板字面量（内层 `"${r}"`）在 Node 23.5 的 --experimental-transform-types 下会被剥类型器改写
    // 成 `"${r})"`——夹具里拼接引号一律用字符串相加（2027-01-02 实测）
    '{"verdict":"pass","checks":[{"id":"' + id + '","status":"' + status + '","evidence":"' + evidence + '","evidenceRefs":[' + refs.map((r) => '"' + r + '"').join(',') + ']}]}'
  // 可解析的 pass：锚点真实存在（区间内的 seq / 成功退出的测试任务 / changedFiles 里的文件 / 验收器真读过的文件）
  for (const [refs, read] of [
    [['seq:3'], []], [['seq:9'], []], [['task:BT-2'], []], [['file:src/a.ts'], []], [['file:out.md'], ['out.md']],
  ] as Array<[string[], string[]]>) {
    const r = v(pass('A1', 'met', refs), read)
    assert.equal(r.ok, true, `合法 pass 被误驳回：${refs.join(',')} → ${JSON.stringify(r)}`)
  }
  // 偷懒 / 伪造形态：一律 unparsed（视同解析失败，不做部分采纳）
  const unparsed: Array<[string | null, string, string[]?]> = [
    [null, '解析失败', []],
    ['{"verdict":"pass","checks":[]}', 'pass 带空 checks'],
    [pass('A1', 'unmet', ['file:src/a.ts']), 'pass 但有 unmet'],
    [pass('A1', 'unverifiable', ['file:src/a.ts']), 'pass 但有 unverifiable'],
    [pass('A1', 'met', []), 'pass 但 evidenceRefs 为空'],
    [pass('Z9', 'met', ['file:src/a.ts']), 'pass 但未覆盖契约条款 A1'],
    [pass('A1', 'met', ['seq:999999']), '伪造锚区间外的 seq'],
    [pass('A1', 'met', ['seq:0']), '锚区间起点之前的 seq'],
    [pass('A1', 'met', ['seq:10']), 'seq:10 是 turnEnd 之后的退出叙事——在区间之外（closeSeq=9）'],
    [pass('A1', 'met', ['task:BT-9']), '不存在的 task'],
    [pass('A1', 'met', ['task:BT-1']), 'task 不在 testRuns'],
    [pass('A1', 'met', ['task:BT-3']), 'task 在 testRuns 但退出码非 0——不是可引用的成功测试'],
    [pass('A1', 'met', ['file:nope.txt']), 'file 既不在 changedFiles 也未被验收器读取'],
    [pass('A1', 'met', ['blob:x']), '未知锚点形态'],
  ]
  for (const [s, why, read] of unparsed) {
    const r = v(s, read)
    assert.equal(r.ok, false, `${why}：不该放行`)
    if (!r.ok) {
      assert.equal(r.kind, 'unparsed', `${why}：应视同解析失败，收到 ${r.kind}`)
      assert.ok(r.detail.length > 0, `${why}：驳回理由须非空（留痕）`)
    }
  }
  // 契约要求测试证据而链上没有 → 模型即便给了合法形态的 pass 也驳回为 rejected-pass
  const d = new Chain()
  user(d, 'T1')
  call(d, 'T1', 'c1', 'fs_write', { path: 'src/a.ts', content: 'x' })
  result(d, 'T1', 'c1', { ok: true })
  end(d, 'T1')
  const noTest = av.buildEvidencePack(d.events, { turnId: 'T1', seq: 4 }, spec)
  assert.equal(noTest.noIndependentVerification, true)
  const rejected = v(pass('A1', 'met', ['file:src/a.ts']), [], noTest)
  assert.equal(rejected.ok, false)
  if (!rejected.ok) {
    assert.equal(rejected.kind, 'rejected-pass')
    assert.equal(rejected.rejectedPassReason, 'no-independent-verification')
    assert.match(rejected.detail, /没有最后一次写入之后的成功测试退出/)
  }
})

test('zb73-6 fail / unverifiable：fail 须有 unmet 且 feedback 非空（截 2000 字）；unverifiable 原样放行（交人）', () => {
  const spec = av.parseAcceptanceSpec(SPEC).spec
  const facts: av.VerdictFacts = { pack: { anchor: { startSeq: 1, closeSeq: 9 }, goalText: '', summary: { byTool: {}, failed: { total: 0, byTool: {} }, denied: 0, files: 0, retries: 0, verified: 0 }, deliverable: { state: 'none', path: null }, changedFiles: [], testRuns: [], noIndependentVerification: false, unreadDeliverable: false, verificationClaims: [], browserVerdicts: [], verify: null, notes: [] }, spec, readFiles: new Set() }
  const events: E[] = []
  const v = (s: string) => av.validateAcceptanceVerdict(av.parseAcceptanceVerdict(s), facts, events)
  const failNoUnmet = v('{"verdict":"fail","checks":[{"id":"A1","status":"unverifiable","evidence":"读不到","evidenceRefs":[]}],"feedback":"请补字段"}')
  assert.equal(failNoUnmet.ok === false && failNoUnmet.kind === 'unparsed', true, 'fail 但没有 unmet 的 check')
  const failNoFeedback = v('{"verdict":"fail","checks":[{"id":"A1","status":"unmet","evidence":"缺第 3 节","evidenceRefs":[]}]}')
  assert.equal(failNoFeedback.ok === false && failNoFeedback.kind === 'unparsed', true, 'fail 但 feedback 缺席')
  assert.equal(v('{"verdict":"fail","checks":[{"id":"A1","status":"unmet","evidence":"x","evidenceRefs":[]}],"feedback":"   "}').ok, false, 'fail 但 feedback 全空白')
  const long = '修'.repeat(av.FEEDBACK_MAX_CHARS + 500)
  const ok = v(`{"verdict":"fail","checks":[{"id":"A1","status":"unmet","evidence":"缺第 3 节","evidenceRefs":[]}],"feedback":"${long}"}`)
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.verdict.feedback!.length, av.FEEDBACK_MAX_CHARS, 'feedback 截到上限')
  // fail 不要求 evidenceRefs 可解析（差距说明是人话；锚点硬校验只卡 pass）
  assert.equal(v('{"verdict":"fail","checks":[{"id":"A1","status":"unmet","evidence":"x","evidenceRefs":["seq:999"]}],"feedback":"修"}]').ok, true)
  const unverifiable = v('{"verdict":"unverifiable","checks":[{"id":"A1","status":"unverifiable","evidence":"环境受限读不到","evidenceRefs":[]}],"summary":"需要你本地核对"}')
  assert.equal(unverifiable.ok, true, 'unverifiable 原样放行——交人，不扣重试名额')
  if (unverifiable.ok) assert.equal(unverifiable.verdict.summary, '需要你本地核对')
})

test('zb73-7 提示词：验收器任务带 specId / specHash / 契约原文 / 证据包与锚点规则；反馈续轮前缀 [验收未通过 · 第 k/N 次]', () => {
  const spec = av.parseAcceptanceSpec(SPEC).spec
  const pack = av.buildEvidencePack([].concat([] as E[]), { turnId: 'T1', seq: 0 }, spec)
  const prompt = av.verifierPrompt(spec, 'AS-T1', 'deadbeef', pack)
  for (const must of ['AS-T1', 'deadbeef', SPEC, '<<<EVIDENCE', '"anchor"', 'fs_read', 'seq:<链事件 seq>', 'task:<testRuns 的 taskId', 'file:', 'unverifiable', '可能已被改动的 GOALS.md', '"verdict":"pass|fail|unverifiable"']) {
    assert.ok(prompt.includes(must), `验收提示词缺：${must}`)
  }
  assert.ok(prompt.indexOf('<<<CONTRACT') < prompt.indexOf('<<<EVIDENCE'), '契约在证据之前（判据先行）')
  assert.ok(!prompt.includes('BYPASS'), '验收器枚举里没有 BYPASS')
  const retry = av.acceptanceRetryPrompt('补第 3 节', ['A1：缺第 3 节'], 'deadbeefcafe', 1, 2)
  assert.ok(retry.startsWith('[验收未通过 · 第 1/2 次]'), retry)
  for (const must of ['deadbeef', 'A1：缺第 3 节', '补第 3 节', '不要修改验收契约文件', '重新自测']) assert.ok(retry.includes(must), `反馈提示词缺：${must}`)
  assert.ok(av.GOAL_TEXT_MAX_CHARS > 0 && av.OUTPUT_TAIL_MAX_CHARS === 4096)
})
// ────────────── VB2 批二扩展（2027-01-02 用户令：契约来源第 2 级技能 GOALS.md / 影子副本执行器批二）──────────────

const mustSpec = (content: string): av.AcceptanceSpec => {
  const r = av.parseAcceptanceSpec(content)
  if (!r.ok) throw new Error(r.error)
  return r.spec
}
/** 能力引用落链叙事（session-handle.capabilityRefAdd / Remove 同形态：kind=system + meta.injection=capability） */
const capRef = (c: Chain, kind: string, op: string, refId: unknown, meta: Record<string, unknown> = {}): void => {
  c.add(kind, 'system', { type: 'capability', refId, op }, { injection: 'capability', op, refId, ...meta })
}

test('zb73-8 活跃技能引用集 activeSkillRefsOf：kind=system + meta.injection=capability 的 add / remove 按链序收敛；坏形态叙事不进集合', () => {
  const c = new Chain()
  capRef(c, 'system', 'add', 'skill-b')
  capRef(c, 'system', 'add', 'skill-a')
  capRef(c, 'system', 'remove', 'skill-b')
  capRef(c, 'system', 'add', 'skill-b')
  assert.deepEqual(av.activeSkillRefsOf(c.events), ['skill-b', 'skill-a'], '移除后再加回原位（首条 add 的链序即输出序）')
  capRef(c, 'system', 'remove', 'skill-a')
  assert.deepEqual(av.activeSkillRefsOf(c.events), ['skill-b'], '已移除的技能不在活跃集')
  const n = new Chain()
  capRef(n, 'user', 'add', 'skill-x')                                 // kind 不对（执行者可写的 user 事件）
  capRef(n, 'system', 'add', 'skill-y', { injection: 'other' })        // 注入类型不对
  capRef(n, 'system', 'grant', 'skill-z')                              // op 不是 add / remove
  capRef(n, 'system', 'add', 7)                                        // refId 非字符串
  capRef(n, 'system', 'add', '')                                       // refId 空
  n.add('system', 'system', { type: 'capability' }, { injection: 'capability' }) // 缺 op / refId
  assert.deepEqual(av.activeSkillRefsOf(n.events), [], '只有宿主写入的规范叙事才算技能引用')
  const g = new Chain()
  capRef(g, 'system', 'add', 'skill-z')
  capRef(g, 'system', 'grant', 'skill-z')
  capRef(g, 'system', 'remove', '')
  assert.deepEqual(av.activeSkillRefsOf(g.events), ['skill-z'], '非 add / remove 的 op 与坏形态 remove 都是噪声——不当作 remove')
  assert.deepEqual(av.activeSkillRefsOf([]), [])
})

const GOALS_A = '---\nverify:\n  requireAfterLastWrite: true\n  commands:\n    - id: check\n      run: "node check.js"\n      timeoutMs: 5000\nacceptance:\n  - id: A1\n    text: "out.txt 已生成"\ndetachTasks: true\n---\n按技能 a 的目标交付。'
const GOALS_B = '---\nverify:\n  commands:\n    - id: lint\n      run: npm run lint\nacceptance:\n  - id: B1\n    text: "lint 零告警"\n---\n按技能 b 的目标交付。'

test('zb73-9 多技能契约合并 composeSkillSpec：条目 id 加技能前缀、requireAfterLastWrite 取或、detachTasks 取与、正文带技能标题；输出被受限解析器解析回同一并集；坏件 fail-closed', () => {
  const composed = av.composeSkillSpec([{ skillId: 'skill-a', content: GOALS_A }, { skillId: 'skill-b', content: GOALS_B }])
  assert.ok(composed.startsWith('---\nverify:\n  requireAfterLastWrite: true\n  commands:\n'), composed)
  const back = mustSpec(composed)
  assert.deepEqual(back.verify.commands, [{ id: 'skill-a/check', run: 'node check.js', timeoutMs: 5000 }, { id: 'skill-b/lint', run: 'npm run lint' }], '命令 id 加技能前缀（防撞名），run / timeoutMs 往返无损')
  assert.equal(back.verify.requireAfterLastWrite, true, '取或：任一技能要求写入后测试即要求')
  assert.equal(back.detachTasks, false, '取与：任一技能未声明 detach 即阻断')
  assert.deepEqual(back.acceptance, [{ id: 'skill-a/A1', text: 'out.txt 已生成' }, { id: 'skill-b/B1', text: 'lint 零告警' }], '条款并集，id 加技能前缀')
  assert.equal(back.body, '## 技能 skill-a\n\n按技能 a 的目标交付。\n\n## 技能 skill-b\n\n按技能 b 的目标交付。', '自由文本逐技能带标题拼接')
  assert.ok(!back.body.includes('\n---\n'), '正文里不再出现 front matter 分隔（标题行不会被当成第二个头）')
  // 取与：两份都声明 detach 才 detach
  const both = mustSpec(av.composeSkillSpec([{ skillId: 'a', content: GOALS_A }, { skillId: 'b', content: GOALS_B.replace('\n---\n', '\ndetachTasks: true\n---\n') }]))
  assert.equal(both.detachTasks, true)
  // 无头技能：没有可发射的头 = 只拼正文（不凭空造 front matter）
  const bare = av.composeSkillSpec([{ skillId: 'a', content: '只做 a' }, { skillId: 'b', content: '只做 b' }])
  assert.equal(bare, '## 技能 a\n\n只做 a\n\n## 技能 b\n\n只做 b')
  const bareSpec = mustSpec(bare)
  assert.deepEqual([bareSpec.verify.commands.length, bareSpec.acceptance.length, bareSpec.detachTasks], [0, 0, false])
  // 受限 YAML 标量往返：值自身首尾成对引号 → 换另一种引号包裹，读回即原值
  const quoted = mustSpec(av.composeSkillSpec([{ skillId: 'a', content: '---\nacceptance:\n  - id: Q1\n    text: \'"引号条款"\'\n  - id: Q2\n    text: "\'单引号\'"\n  - id: Q3\n    text: "半截"引号"\n---\n正文' }]))
  assert.deepEqual(quoted.acceptance, [{ id: 'a/Q1', text: '"引号条款"' }, { id: 'a/Q2', text: "'单引号'" }, { id: 'a/Q3', text: '半截"引号' }], '引号形态往返无损')
  // 值首尾为两种不同引号 = 受限头无法无损表示 → 抛错（不静默改值）
  assert.throws(() => av.composeSkillSpec([{ skillId: 'a', content: '---\nacceptance:\n  - id: Q4\n    text: "\'a\\""\n---\n正文' }]), /首尾为引号且两种引号并存——受限 YAML 头无法无损表示/)
  // 任一技能契约坏形态 → 抛错点名技能（fail-closed 交人）；空集抛错
  assert.throws(() => av.composeSkillSpec([{ skillId: 'a', content: GOALS_A }, { skillId: 'b', content: '---\nverify:\n  commands:\n    - id: x\n---\n正文' }]), /技能 b 的 GOALS\.md 无法解析：verify\.commands 条目缺 id \/ run/)
  assert.throws(() => av.composeSkillSpec([]), /无技能契约可合并/)
})

const RUN_KEY = 'T1:T1:cafe:0'
const KEY = { runId: 'T1', acceptanceKey: RUN_KEY }
/** 链上的影子副本验证终态叙事（session-handle.onVerifyDone 落链形态） */
const runEnd = (c: Chain, outcome: string, commands: Array<Record<string, unknown>>, unchanged = true): void => {
  sys(c, 'T1', 'acceptance/run', {
    phase: 'end', runId: 'T1', acceptanceKey: RUN_KEY, outcome,
    run: { outcome, shadow: { files: 3, bytes: 100, snapshotHash: 'snap1' }, workspaceUnchanged: unchanged, changedPaths: unchanged ? [] : ['src/a.ts'], commands, note: null },
  })
}
const CMD = (id: string, outcome: string, exit: number | null = 0): Record<string, unknown> => ({ id, command: 'node ' + id + '.js', outcome, exitCode: exit, durationMs: 12, outputTail: 'tail of ' + id, logFile: id + '.log' })
const vchain = (): Chain => {
  const c = new Chain()
  user(c, 'T1')
  call(c, 'T1', 'c1', 'fs_write', { path: 'src/a.ts', content: 'x' })
  result(c, 'T1', 'c1', { ok: true })
  end(c, 'T1')
  return c
}
const packOf = (c: Chain, spec: av.AcceptanceSpec, key?: { runId: string; acceptanceKey: string }): av.EvidencePack => av.buildEvidencePack(c.events, { turnId: 'T1', seq: 4 }, spec, key)

test('zb73-10 影子副本验证事实 verifyRunOf / 证据包 verify 视图：只认带本轮 acceptanceKey 的终态叙事；无 key / 无产出 / 契约无命令三态；宿主验证通过计入独立验证', () => {
  const spec = mustSpec(SPEC)
  const c = vchain()
  sys(c, 'T1', 'acceptance/run', { phase: 'start', runId: 'T1', acceptanceKey: RUN_KEY, commands: [{ id: 'unit', command: 'npm test' }] })
  runEnd(c, 'passed', [CMD('unit', 'passed')])
  assert.deepEqual(av.verifyRunOf(c.events, 'T1', RUN_KEY), {
    outcome: 'passed', snapshotHash: 'snap1', shadowFiles: 3, workspaceUnchanged: true, changedPaths: [], note: null,
    commands: [{ id: 'unit', command: 'node unit.js', outcome: 'passed', exitCode: 0, durationMs: 12, outputTail: 'tail of unit', logFile: 'unit.log' }],
  }, 'start 叙事不算事实；终态叙事的字段如实读取')
  assert.equal(av.verifyRunOf(c.events, 'T1', 'T1:T1:other:0'), null, 'acceptanceKey 不符 = 不是本轮')
  assert.equal(av.verifyRunOf(c.events, 'T2', RUN_KEY), null, 'runId 不符')
  assert.equal(av.verifyRunOf(vchain().events, 'T1', RUN_KEY), null, '没有终态叙事')
  // 坏形态字段如实降级（不猜）：未知 run / 命令 outcome → error；exitCode 非数字 → null；workspaceUnchanged 只认真 true；同一 key 后一条覆盖前一条
  const d = vchain()
  runEnd(d, 'passed', [CMD('unit', 'passed')])
  sys(d, 'T1', 'acceptance/run', { phase: 'end', runId: 'T1', acceptanceKey: RUN_KEY, outcome: 'weird', run: { outcome: 'weird', shadow: null, workspaceUnchanged: 'yes', changedPaths: ['a', 7, ...Array.from({ length: 30 }, (_, i) => 'p' + i)], commands: [{ id: 'x', outcome: 'exploded', exitCode: '0' }, null] } })
  const degraded = av.verifyRunOf(d.events, 'T1', RUN_KEY)!
  assert.deepEqual([degraded.outcome, degraded.snapshotHash, degraded.shadowFiles, degraded.workspaceUnchanged, degraded.changedPaths.length], ['error', null, null, false, 20], '差异清单封顶 20（与执行器同口径）')
  assert.deepEqual(degraded.commands, [
    { id: 'x', command: '', outcome: 'error', exitCode: null, durationMs: 0, outputTail: null, logFile: null },
    { id: '', command: '', outcome: 'error', exitCode: null, durationMs: 0, outputTail: null, logFile: null },
  ])
  // 证据包 verify 视图
  const ok = vchain()
  runEnd(ok, 'passed', [CMD('unit', 'passed')])
  const pack = packOf(ok, spec, KEY)
  assert.deepEqual([pack.verify?.ran, pack.verify?.ran && pack.verify.run.outcome, pack.noIndependentVerification], [true, 'passed', false], '宿主影子副本验证通过且工作区未改 = 独立验证成立（执行者没自跑测试也算）')
  assert.ok(pack.notes.some((n) => n.includes('verify_read')), '证据包注明 verify 的来源与读全文的方式')
  assert.deepEqual([packOf(ok, spec).verify, packOf(ok, spec).noIndependentVerification], [{ ran: false, reason: '本次验收未启用影子副本验证' }, true], '未给 key = 批一口径（只有执行者自跑的测试证据）')
  const missing = packOf(vchain(), spec, KEY)
  assert.deepEqual([missing.verify?.ran, missing.verify && !missing.verify.ran ? missing.verify.reason : ''], [false, '契约声明了 verify.commands，但宿主影子副本验证没有产出记录'], '给了 key 却没有终态叙事 = 如实说明原因（不静默当作没这回事）')
  const changed = vchain()
  runEnd(changed, 'passed', [CMD('unit', 'passed')], false)
  const cp = packOf(changed, spec, KEY)
  assert.deepEqual([cp.noIndependentVerification, cp.verify?.ran && cp.verify.run.changedPaths], [true, ['src/a.ts']], '命令通过但验证期间工作区有改动 = 不算独立验证，差异路径随事实带给验收器')
  assert.equal(packOf(ok, mustSpec('# 无头契约'), KEY).verify, null, '契约没有 verify.commands = verify 视图为 null（没有可重跑的东西）')
})

const passJson = (id: string, refs: string[]): string =>
  '{"verdict":"pass","checks":[{"id":"' + id + '","status":"met","evidence":"副本里 check 退出 0","evidenceRefs":[' + refs.map((r) => '"' + r + '"').join(',') + ']}]}'
const validate = (c: Chain, refs: string[], spec: av.AcceptanceSpec = mustSpec(SPEC)): av.VerdictValidation => {
  const pack = packOf(c, spec, KEY)
  return av.validateAcceptanceVerdict(av.parseAcceptanceVerdict(passJson('A1', refs)), { pack, spec, readFiles: new Set() }, c.events)
}

test('zb73-11 批二硬校验：影子副本命令失败 / 超时 / 验证期间工作区有改动 → pass 驳回为 rejected-pass（先于锚点检查，事实码优先）；verify: 锚只认 passed 的命令', () => {
  const ok = vchain()
  runEnd(ok, 'passed', [CMD('unit', 'passed')])
  assert.equal(validate(ok, ['verify:unit']).ok, true, '宿主验证通过的命令可作证据锚')
  const unknown = validate(ok, ['verify:nope'])
  assert.equal(unknown.ok === false && unknown.kind, 'unparsed', '不在本轮验证里的命令 id 不可解析')
  // 命令失败：即便模型给的锚点本身合法也驳回；引用 verify:<失败命令> 时事实码是「命令失败」而不是「锚点不可解析」
  const failed = vchain()
  runEnd(failed, 'failed', [CMD('unit', 'failed', 1)])
  for (const refs of [['file:src/a.ts'], ['verify:unit']]) {
    const r = validate(failed, refs)
    assert.equal(r.ok, false)
    if (!r.ok) {
      assert.equal(r.kind, 'rejected-pass', `refs=${refs.join(',')}：应为 rejected-pass`)
      assert.equal(r.rejectedPassReason, 'verify-command-failed')
      assert.match(r.detail, /unit/)
    }
  }
  const timed = vchain()
  runEnd(timed, 'timed-out', [CMD('unit', 'timed-out', null)])
  assert.equal(validate(timed, ['file:src/a.ts']).ok === false && (validate(timed, ['file:src/a.ts']) as { rejectedPassReason: string }).rejectedPassReason, 'verify-command-timeout')
  const changed = vchain()
  runEnd(changed, 'passed', [CMD('unit', 'passed')], false)
  const cr = validate(changed, ['verify:unit'])
  assert.equal(cr.ok === false && cr.rejectedPassReason, 'workspace-changed-during-verify', '命令全过但验证期间工作区有改动 = 快照证据不可信')
  // verify: 锚只认 passed 的命令（直接问锚点解析器）
  const mixed = vchain()
  runEnd(mixed, 'failed', [CMD('c1', 'passed'), CMD('c2', 'failed', 1)])
  const facts: av.VerdictFacts = { pack: packOf(mixed, mustSpec(SPEC), KEY), spec: mustSpec(SPEC), readFiles: new Set() }
  assert.deepEqual([av.evidenceRefResolves('verify:c1', facts, mixed.events), av.evidenceRefResolves('verify:c2', facts, mixed.events), av.evidenceRefResolves('verify:c9', facts, mixed.events)], [{ ok: true }, { ok: false, why: 'verify 命令不在本轮影子副本验证里或未 passed' }, { ok: false, why: 'verify 命令不在本轮影子副本验证里或未 passed' }])
  const noVerify: av.VerdictFacts = { pack: packOf(mixed, mustSpec(SPEC)), spec: mustSpec(SPEC), readFiles: new Set() }
  assert.equal(av.evidenceRefResolves('verify:c1', noVerify, mixed.events).ok, false, '没有影子副本验证时 verify: 锚一律不可解析')
  // partial（有命令被人审拒绝 / 未执行）不是确定性反面事实——不做硬驳回，但也不算独立验证：回到批一口径
  const partial = vchain()
  runEnd(partial, 'partial', [CMD('c1', 'denied', null), CMD('c2', 'passed')])
  const pr = validate(partial, ['verify:c2'])
  assert.equal(pr.ok === false && pr.kind, 'rejected-pass')
  assert.equal(pr.ok === false && pr.rejectedPassReason, 'no-independent-verification', '未执行的命令没有独立证据——模型只引用已通过的那条也不够')
  // fail 不受影响（锚点硬校验只卡 pass；fail 的差距说明是人话）
  const fv = av.validateAcceptanceVerdict(av.parseAcceptanceVerdict('{"verdict":"fail","checks":[{"id":"A1","status":"unmet","evidence":"unit 退出 1","evidenceRefs":["verify:unit"]}],"feedback":"修 check"}'), facts, failed.events)
  assert.equal(fv.ok, true)
})

test('zb73-12 提示词批二：验收器可用工具含 verify_read；锚点规则含 verify:<passed 命令 id>；规则 4 以影子副本结果为准；证据包带命令事实', () => {
  const c = vchain()
  runEnd(c, 'failed', [CMD('unit', 'failed', 1)])
  const prompt = av.verifierPrompt(mustSpec(SPEC), 'AS-T1', 'cafe', packOf(c, mustSpec(SPEC), KEY))
  for (const must of ['fs_read / shot_read / verify_read', 'verify:<证据包 verify.commands 里 outcome 为 passed 的命令 id>', 'workspaceUnchanged', '以它为准', '"ran": true', '"logFile": "unit.log"', '"outputTail": "tail of unit"', 'denied / 未执行 / 环境原因判 unverifiable']) {
    assert.ok(prompt.includes(must), '验收提示词缺：' + must)
  }
})
