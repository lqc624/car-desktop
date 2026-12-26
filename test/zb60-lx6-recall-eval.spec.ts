/**
 * zb60 · 0.35.0 LiveX-Wiki 随批 A（LX-6）· 离线记忆召回路由评测夹具
 *
 * 判据（提案 LX-6 验收 1~3 + 落码补充）：
 *  - 验收 1（核心）：6 条带键记忆 + 1 条有正文无键（m-naked）× 4 case——A 命中 / B 无键（落 uncoverable ·
 *    no-valid-keys，不计入 coverable 组的定位失败）/ C 有键但 query 不含（落 coverable · keys-not-substring-of-query）/
 *    N 负例误召（negative.fp + falseHits 带 matchedKeys 字面）；
 *  - 失分三分类确定性（not-in-store / no-valid-keys / keys-not-substring-of-query）+ 键面判定与内核真实召回逐条对拍
 *    （1 字符键 = 内核不匹配 = no-valid-keys 同判；重复键去重同判；大小写不匹配如实落 keys-not-substring-of-query）；
 *  - 验收 2（零运行时面）：src/ 无任何其它文件引用 memoryRecallEval；模块零 fs / Electron import；评测本身零链上事件 / 零文件落盘；
 *  - 验收 3（确定性复跑）：同夹具两个库、同库连跑两次——报告 JSON.stringify 严格相等；基线夹具阈值门生效（再丢一条正例即红）；
 *  - 派生指标：整数计数为一等事实，P/R/F1 分母为 0 → null → 显示 N/A（不假装 100%）；阈值三态（达标 / 低于阈值 / 无样例 N/A）；
 *  - CLI：--json 两次输出逐字节相等；退出码 0（达标）/ 1（低于阈值）/ 2（夹具或用法错误）；
 *  - 夹具结构 fail-visible：未知键 / 重复 id / 非法阈值 / 非法类型一律显式拒绝。
 *
 * 位置偏差登记：提案稿写 src/shared/，但被测对象须 import 内核包——seam 门禁（N-D2）只许 src/host-core/ 消费内核，
 * 故模块落 src/host-core/memoryRecallEval.ts（纯函数约束不变）。提案验收例的 id「m_naked」含下划线，内核记忆 id 正则
 * （[A-Za-z0-9._-]）不接受——本 spec 与基线夹具用「m-naked」/「mem-naked」。
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { recallMemories } from '@lqc123qwe/car-runtime'
import {
  buildRecallEvalStore,
  checkRecallThreshold,
  declaredKeysOf,
  evalMemoryRecall,
  formatRecallEvalReport,
  MIN_RECALL_KEY_CHARS,
  openRecallEvalStore,
  parseRecallEvalFixture,
  prfOf,
  validRecallKeysOf,
  type MemoryRecallEvalCase,
  type MemoryRecallEvalReport,
  type RecallEvalFixtureMemory,
} from '../src/host-core/memoryRecallEval.ts'

const REPO = join(import.meta.dirname, '..')
const MODULE = join(REPO, 'src', 'host-core', 'memoryRecallEval.ts')
const CLI = join(REPO, 'scripts', 'eval-memory-recall.ts')
const FIXTURE = join(REPO, 'test', 'fixtures', 'memory-recall-cases.json')
const BIG = { budgetChars: Number.MAX_SAFE_INTEGER }

/** 临时目录前缀保持纯 ASCII（Node v23.5.0：rmSync 删含非 ASCII 路径段的目录会原生崩溃——本 spec 不做清理） */
function openStore(memories: readonly RecallEvalFixtureMemory[]) {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb60-store-'))
  const env = openRecallEvalStore(dir)
  buildRecallEvalStore(env.store, env.log, memories)
  return { ...env, dir }
}

/** 提案验收 1 的记忆库：6 条带键 + 1 条有正文无键 */
const TAGGED: RecallEvalFixtureMemory[] = [
  { id: 'm-deploy', type: 'project', tags: ['部署', '发版'], keywords: ['release', '上线'], text: '桌面发版走 verify 六步 + electron-builder。' },
  { id: 'm-gateway', type: 'reference', tags: ['网关', 'LLM'], keywords: ['gateway', 'tokenhub'], text: 'LLM 网关为 Anthropic 兼容端点，401 回退到 tokenhub。' },
  { id: 'm-shell', type: 'feedback', tags: ['终端', 'shell'], keywords: ['cmd', 'powershell'], text: '终端 shell 三态切换——给命令前先判 shell。' },
  { id: 'm-kernel', type: 'project', tags: ['内核', 'seam'], keywords: ['car-runtime'], text: '桌面只经 src/host-core 消费内核 seam。' },
  { id: 'm-ci', type: 'project', tags: ['发版流水线'], keywords: ['CI'], text: '内核 CI 跑 GitHub Actions。' },
  { id: 'm-desktop', type: 'project', tags: ['桌面', 'electron'], keywords: ['car-desktop'], text: '桌面仓 car-desktop。' },
]
const NAKED: RecallEvalFixtureMemory = { id: 'm-naked', tags: [], keywords: [], text: '每次版本发布后先跑冒烟测试再通知用户' }

test('zb60-1 提案验收 1：A 命中 / B 无键 → uncoverable·no-valid-keys / C 有键不对文 → coverable·keys-not-substring-of-query / 负例误召', () => {
  const env = openStore([...TAGGED, NAKED])
  // 空数组键落库即缺席（内核「带键 / 缺键」二义禁令同纪律）——正文在、键面无
  const naked = env.store.get('m-naked')
  assert.ok(naked, 'm-naked 在库')
  assert.equal(naked.text, NAKED.text)
  assert.equal(naked.tags, undefined)
  assert.equal(naked.keywords, undefined)

  const cases: MemoryRecallEvalCase[] = [
    { id: 'A', query: '网关的超时怎么配', gtIds: ['m-gateway'] },
    { id: 'B', query: '版本发布后先跑什么再通知用户', gtIds: ['m-naked'] },
    { id: 'C', query: '代码合并进主干之后下一步是什么', gtIds: ['m-deploy'] },
    { id: 'N', query: '终端里怎么切 PowerShell', gtIds: [] },
  ]
  const r = evalMemoryRecall(env.store, cases)
  assert.deepEqual(r.overall, { cases: 4, tp: 1, fp: 1, fn: 2 })
  // B（语义吻合但无键）落 uncoverable——不算进 coverable 组的定位失败；C 才是 coverable 组的失分
  assert.deepEqual(r.groups.coverable, { cases: 2, tp: 1, fp: 0, fn: 1 })
  assert.deepEqual(r.groups.uncoverable, { cases: 1, tp: 0, fp: 0, fn: 1 })
  assert.deepEqual(r.groups.negative, { cases: 1, fp: 1 })
  assert.deepEqual(r.missingKeyMemoryIds, ['m-naked'])
  assert.equal(r.misses.length, 2)
  assert.deepEqual(r.misses[0], { caseId: 'B', gtId: 'm-naked', reason: 'no-valid-keys', query: cases[1].query, currentKeys: [] })
  assert.deepEqual(r.misses[1], {
    caseId: 'C',
    gtId: 'm-deploy',
    reason: 'keys-not-substring-of-query',
    query: cases[2].query,
    currentKeys: ['部署', '发版', 'release', '上线'],
  })
  // 误召带 matchedKeys 字面（'PowerShell' 含 Shell 但大小写不同——小写键 powershell / shell 不命中，命中键只有「终端」）
  assert.deepEqual(r.falseHits, [{ caseId: 'N', memoryId: 'm-shell', matchedKeys: ['终端'] }])
})

test('zb60-2 失分三分类：not-in-store（声明键空）· GT 混合整案落 uncoverable · 键在库但大小写不对文落 keys-not-substring-of-query', () => {
  const env = openStore([...TAGGED, { id: 'm-ps', tags: ['PowerShell'], keywords: [], text: 'PowerShell 下给命令的写法。' }])
  const r = evalMemoryRecall(env.store, [
    { id: 'X', query: '网关', gtIds: ['m-gateway', 'm-absent'] },
    { id: 'Y', query: 'POWERSHELL 怎么用', gtIds: ['m-ps'] },
  ])
  // X：一条可召（tp=1）+ 一条缺库（fn=1）——GT 含缺口 → 整案 uncoverable
  assert.deepEqual(r.groups.uncoverable, { cases: 1, tp: 1, fp: 0, fn: 1 })
  // Y：m-ps 有键（coverable 组）但大小写不匹配（内核 includes 区分大小写）→ 定位失败如实落本组
  assert.deepEqual(r.groups.coverable, { cases: 1, tp: 0, fp: 0, fn: 1 })
  assert.deepEqual(r.misses, [
    { caseId: 'X', gtId: 'm-absent', reason: 'not-in-store', query: '网关', currentKeys: [] },
    { caseId: 'Y', gtId: 'm-ps', reason: 'keys-not-substring-of-query', query: 'POWERSHELL 怎么用', currentKeys: ['PowerShell'] },
  ])
  assert.deepEqual(r.falseHits, [])
})

test('zb60-3 键面判定镜像内核：1 字符键 = 内核不匹配 = no-valid-keys 同判；tags/keywords 重复键去重同判', () => {
  const env = openStore([
    ...TAGGED,
    { id: 'm-one', tags: ['a'], keywords: ['bc'], text: '一条 1 字符键 + 一条 2 字符键。' },
    { id: 'm-zero', tags: ['a'], keywords: ['b'], text: '只有 1 字符键。' },
    { id: 'm-dup', tags: ['重复键'], keywords: ['重复键', '重复键'], text: 'tags 与 keywords 重复声明同一个键。' },
  ])
  assert.equal(MIN_RECALL_KEY_CHARS, 2)
  assert.deepEqual(validRecallKeysOf(env.store.get('m-one')!), ['bc'])
  assert.deepEqual(validRecallKeysOf(env.store.get('m-zero')!), [])
  assert.deepEqual(declaredKeysOf(env.store.get('m-zero')!), ['a', 'b'], '声明键原值不过滤——报告里能看到那个短键')
  assert.deepEqual(validRecallKeysOf(env.store.get('m-dup')!), ['重复键'])
  assert.deepEqual(declaredKeysOf(env.store.get('m-dup')!), ['重复键', '重复键', '重复键'])
  assert.deepEqual(recallMemories(env.store, '重复键', BIG).hits, [{ id: 'm-dup', matchedKeys: ['重复键'] }])
  // 逐条对拍内核真值：「拿这条的全部声明键拼成 query」能否召回它自己 ⟺ 本模块判定它有有效键
  for (const e of env.store.list()) {
    const hit = recallMemories(env.store, declaredKeysOf(e).join('/'), BIG).hits.some((h) => h.id === e.id)
    assert.equal(hit, validRecallKeysOf(e).length > 0, `${e.id}: 有效键判定须与内核真实召回一致`)
  }
  // 短键条目进失分明细 = no-valid-keys，声明键原值如实列出（短键不过滤——补键时看得到它）；全库清单点名（引导补键，不改算法）
  const r = evalMemoryRecall(env.store, [{ id: 'S', query: 'a b', gtIds: ['m-zero'] }])
  assert.equal(r.misses[0]?.reason, 'no-valid-keys')
  assert.deepEqual(r.misses[0]?.currentKeys, ['a', 'b'])
  assert.deepEqual(r.missingKeyMemoryIds, ['m-zero'], '全库口径：点名所有无有效键的条目')
})

test('zb60-4 确定性复跑：同夹具两个库 / 同库连跑两次——报告 JSON.stringify 严格相等（零 LLM、零随机、零墙钟）', () => {
  const memories = [...TAGGED, NAKED]
  const cases: MemoryRecallEvalCase[] = [
    { id: 'A', query: '网关 tokenhub', gtIds: ['m-gateway'] },
    { id: 'B', query: '版本发布后先跑什么再通知用户', gtIds: ['m-naked'] },
    { id: 'C', query: '代码合并进主干之后下一步是什么', gtIds: ['m-deploy'] },
    { id: 'N', query: '终端 桌面', gtIds: [] },
  ]
  const a = openStore(memories)
  const b = openStore(memories)
  assert.notEqual(a.dir, b.dir)
  assert.equal(JSON.stringify(evalMemoryRecall(a.store, cases)), JSON.stringify(evalMemoryRecall(b.store, cases)))
  assert.equal(JSON.stringify(evalMemoryRecall(a.store, cases)), JSON.stringify(evalMemoryRecall(a.store, cases)))
  // 误召明细按 memoryId 升序——不依赖内核命中序（updatedAt 降序：m-shell 晚于 m-desktop 写入）
  assert.deepEqual(
    evalMemoryRecall(a.store, [cases[3]]).falseHits.map((f) => f.memoryId),
    ['m-desktop', 'm-shell'],
  )
})

test('zb60-5 派生指标与阈值门：整数为一等事实；分母为 0 → null → N/A；阈值三态', () => {
  assert.deepEqual(prfOf({ tp: 0, fp: 0, fn: 0 }), { precision: null, recall: null, f1: null })
  assert.deepEqual(prfOf({ tp: 1, fp: 0, fn: 0 }), { precision: 1, recall: 1, f1: 1 })
  assert.deepEqual(prfOf({ tp: 2, fp: 1, fn: 1 }), { precision: 2 / 3, recall: 2 / 3, f1: 2 / 3 })
  assert.deepEqual(prfOf({ tp: 2, fp: 1, fn: 0 }), { precision: 2 / 3, recall: 1, f1: 0.8 }, 'P 与 R 分母不同（fp / fn 各管一头）')

  const empty = evalMemoryRecall(openStore([]).store, [{ id: 'n', query: '随便问问', gtIds: [] }])
  assert.deepEqual(empty.overall, { cases: 1, tp: 0, fp: 0, fn: 0 })
  assert.match(formatRecallEvalReport(empty), /^overall\s*: cases=1 tp=0 fp=0 fn=0 \| P=N\/A R=N\/A F1=N\/A$/m)

  const baseline: MemoryRecallEvalReport = {
    overall: { cases: 15, tp: 7, fp: 2, fn: 5 },
    groups: {
      coverable: { cases: 9, tp: 7, fp: 0, fn: 2 },
      uncoverable: { cases: 3, tp: 0, fp: 0, fn: 3 },
      negative: { cases: 3, fp: 2 },
    },
    missingKeyMemoryIds: [],
    misses: [],
    falseHits: [],
  }
  assert.deepEqual(checkRecallThreshold(baseline, { coverableF1: 0.87, negativeFpMax: 2 }), { ok: true, failures: [] })
  const below = checkRecallThreshold(baseline, { coverableF1: 0.88 })
  assert.equal(below.ok, false)
  assert.deepEqual(below.failures, ['coverable 组 F1 0.8750 < 阈值 0.88'])
  const over = checkRecallThreshold(baseline, { coverableF1: 0.5, negativeFpMax: 1 })
  assert.deepEqual(over.failures, ['negative 组误召 2 > 上限 1'])
  assert.equal(checkRecallThreshold(baseline, { coverableF1: 0.5 }).ok, true, 'negativeFpMax 缺席 = 不设门')
  // coverable 组无样例 → F1 = N/A → 不假装达标
  const none = checkRecallThreshold({ ...baseline, groups: { ...baseline.groups, coverable: { cases: 0, tp: 0, fp: 0, fn: 0 } } }, { coverableF1: 0 })
  assert.equal(none.ok, false)
  assert.match(none.failures[0]!, /F1 = N\/A/)
})

test('zb60-6 基线夹具：结构校验 + 建库评测读数钉死 + 三组样例齐全 + 阈值门贴着基线（再丢一条正例即红）', () => {
  const fixture = parseRecallEvalFixture(JSON.parse(readFileSync(FIXTURE, 'utf8')))
  assert.equal(fixture.memories.length, 10)
  assert.equal(fixture.cases.length, 15)
  assert.deepEqual(fixture.threshold, { coverableF1: 0.87, negativeFpMax: 2 })

  const env = openStore(fixture.memories)
  // 注入时钟单调递增 → updatedAt 严格降序（最近写入优先）——消除同毫秒排序竞态
  assert.deepEqual(
    env.store.list().map((e) => e.id),
    [...fixture.memories].reverse().map((m) => m.id),
    '库序 = 写入逆序（内核 list() 按 updatedAt 降序；时钟每写一条 +1s）',
  )
  const r = evalMemoryRecall(env.store, fixture.cases)
  assert.deepEqual(r.overall, { cases: 15, tp: 7, fp: 2, fn: 5 })
  assert.deepEqual(r.groups.coverable, { cases: 9, tp: 7, fp: 0, fn: 2 })
  assert.deepEqual(r.groups.uncoverable, { cases: 3, tp: 0, fp: 0, fn: 3 })
  assert.deepEqual(r.groups.negative, { cases: 3, fp: 2 })
  assert.deepEqual(r.missingKeyMemoryIds, ['mem-naked', 'mem-shortkey'])
  assert.deepEqual(new Set(r.misses.map((m) => m.reason)), new Set(['not-in-store', 'no-valid-keys', 'keys-not-substring-of-query']))
  assert.deepEqual(
    r.falseHits.map((f) => `${f.caseId}:${f.memoryId}:${f.matchedKeys.join('|')}`).sort(),
    ['c13:mem-shell:终端', 'c14:mem-desktop:桌面'],
  )
  assert.deepEqual(checkRecallThreshold(r, fixture.threshold), { ok: true, failures: [] })

  // 阈值不是空门：c01 的 query 去掉键面 → coverable 再丢一条 → F1 0.8000 < 0.87
  const dropped = fixture.cases.map((c, i) => (i === 0 ? { ...c, query: '这条 query 一个键都不含' } : c))
  const drift = checkRecallThreshold(evalMemoryRecall(env.store, dropped), fixture.threshold)
  assert.equal(drift.ok, false)
  assert.deepEqual(drift.failures, ['coverable 组 F1 0.8000 < 阈值 0.87'])
})

test('zb60-7 零运行时面（提案验收 2）：src/ 除模块自身外零引用 memoryRecallEval；模块零 fs / Electron import；评测零链上事件 / 零文件落盘', () => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]))
  // 引用方必含模块路径串 memoryRecallEval（模块自身文件里没有这个字面量——函数名是 evalMemoryRecall 等）
  const refsUnder = (root: string): string[] =>
    walk(root)
      .filter((f) => f !== MODULE && readFileSync(f, 'utf8').includes('memoryRecallEval'))
      .map((f) => f.slice(REPO.length + 1).split('\\').join('/'))
      .sort()
  assert.deepEqual(refsUnder(join(REPO, 'src')), [], '生产目录无任何文件引用评测模块')
  // 门禁不是空转：同一扫描须能找到两个合法引用方（本 spec 与 CLI）
  assert.deepEqual(refsUnder(join(REPO, 'test')), ['test/zb60-lx6-recall-eval.spec.ts'])
  assert.deepEqual(refsUnder(join(REPO, 'scripts')), ['scripts/eval-memory-recall.ts'])

  const src = readFileSync(MODULE, 'utf8')
  assert.ok(!/from\s+['"](?:node:fs|electron|node:electron)['"]/.test(src), '模块不得 import fs / electron')
  const cliSrc = readFileSync(CLI, 'utf8')
  assert.ok(!/\b(writeFileSync|appendFileSync|mkdirSync|createWriteStream)\b/.test(cliSrc), 'CLI 自身不得有写路径（落盘只发生在内核 MemoryStore 的临时目录内）')
  assert.ok(!cliSrc.includes(`from '@lqc123qwe/car-runtime'`), '脚本侧不得直接消费内核 seam（经 host-core 取夹具库）')

  const env = openStore([...TAGGED, NAKED])
  const eventsBefore = env.log.events.length
  const filesBefore = readdirSync(env.dir).sort()
  assert.equal(eventsBefore, 7, '建库 = 7 条 memory/write 事件（只进内存链）')
  evalMemoryRecall(env.store, [
    { id: 'A', query: '网关', gtIds: ['m-gateway'] },
    { id: 'B', query: '版本发布之后', gtIds: ['m-naked'] },
    { id: 'N', query: '桌面', gtIds: [] },
  ])
  assert.equal(env.log.events.length, eventsBefore, '评测不追加任何链事件')
  assert.deepEqual(readdirSync(env.dir).sort(), filesBefore, '评测不落任何文件')
})

test('zb60-8 CLI：--json 两次输出逐字节相等且达标（退出 0）；人读模式含分组读数；低于阈值退出 1；夹具 / 用法错误退出 2', () => {
  const run = (...args: string[]) =>
    spawnSync(process.execPath, ['--experimental-transform-types', CLI, ...args], { cwd: REPO, encoding: 'utf8' })

  const a = run('--json')
  assert.equal(a.status, 0, a.stderr)
  const b = run('--json')
  assert.equal(b.status, 0, b.stderr)
  assert.equal(a.stdout, b.stdout)
  const parsed = JSON.parse(a.stdout) as { fixture: string; threshold: unknown; verdict: { ok: boolean }; report: MemoryRecallEvalReport }
  assert.equal(parsed.fixture, 'memory-recall-cases.json')
  assert.deepEqual(parsed.threshold, { coverableF1: 0.87, negativeFpMax: 2 })
  assert.deepEqual(parsed.verdict, { ok: true, failures: [] })
  assert.deepEqual(parsed.report.overall, { cases: 15, tp: 7, fp: 2, fn: 5 })

  const human = run()
  assert.equal(human.status, 0, human.stderr)
  assert.match(human.stdout, /^coverable\s*: cases=9 tp=7 fp=0 fn=2 \| P=1\.0000 R=0\.7778 F1=0\.8750$/m)
  assert.match(human.stdout, /阈值：达标/)

  const dir = mkdtempSync(join(tmpdir(), 'car-zb60-cli-'))
  const base = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>
  const strict = join(dir, 'strict.json')
  writeFileSync(strict, JSON.stringify({ ...base, threshold: { coverableF1: 0.95 } }), 'utf8')
  const failing = run(strict, '--json')
  assert.equal(failing.status, 1)
  assert.match(failing.stderr, /未达阈值（coverable 组 F1 0\.8750 < 阈值 0\.95）/)
  assert.equal(JSON.parse(failing.stdout).verdict.ok, false, '不达标也照常输出报告（读数不因红而藏）')

  const bad = join(dir, 'bad.json')
  writeFileSync(bad, JSON.stringify({ ...base, threshhold: { coverableF1: 1 } }), 'utf8')
  const broken = run(bad)
  assert.equal(broken.status, 2)
  assert.match(broken.stderr, /CAR-E-LX6-FIXTURE: 顶层 含未知键「threshhold」/)

  const missing = run('--bogus')
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /用法：node --experimental-transform-types scripts\/eval-memory-recall\.ts/)

  const custom = run(FIXTURE, '--json')
  assert.equal(custom.status, 0, custom.stderr)
  assert.equal(custom.stdout, a.stdout, '显式夹具路径 = 缺省基线 → 输出逐字节相等')
})

test('zb60-9 夹具结构 fail-visible：未知键 / 重复 id / 非法阈值 / 非法类型 / 非法 gtIds 一律显式拒绝', () => {
  const base = JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, unknown>
  const mem = (base['memories'] as Record<string, unknown>[])[0]!
  const cas = (base['cases'] as Record<string, unknown>[])[0]!
  const minimal = { memories: [mem], cases: [cas], threshold: { coverableF1: 0.5 } }
  const reject = (label: string, raw: unknown): void => {
    assert.throws(() => parseRecallEvalFixture(raw), /CAR-E-LX6-/, label)
  }
  reject('顶层未知键', { ...minimal, extra: 1 })
  reject('version 非法', { ...minimal, version: 2 })
  reject('记忆 id 重复', { ...minimal, memories: [mem, { ...mem, text: '重复 id 的第二条' }] })
  reject('记忆正文为空', { ...minimal, memories: [{ ...mem, text: '   ' }] })
  reject('记忆 type 非法', { ...minimal, memories: [{ ...mem, type: 'note' }] })
  reject('tags 含空串', { ...minimal, memories: [{ ...mem, tags: ['部署', ''] }] })
  reject('条目未知键', { ...minimal, memories: [{ ...mem, tag: [] }] })
  reject('用例 id 重复', { ...minimal, cases: [cas, { ...cas, query: '另一条' }] })
  reject('gtIds 含非字符串', { ...minimal, cases: [{ ...cas, gtIds: [1] }] })
  reject('gtIds 含重复 id', { ...minimal, cases: [{ ...cas, gtIds: ['mem-deploy', 'mem-deploy'] }] })
  reject('用例未知键', { ...minimal, cases: [{ ...cas, gt: [] }] })
  reject('cases 为空', { ...minimal, cases: [] })
  reject('阈值越界', { ...minimal, threshold: { coverableF1: 1.5 } })
  reject('阈值未知键', { ...minimal, threshold: { coverableF1: 0.5, extra: 1 } })
  reject('阈值非数值', { ...minimal, threshold: { coverableF1: '0.9' } })
  reject('误召上限非整数', { ...minimal, threshold: { coverableF1: 0.9, negativeFpMax: 1.5 } })
  reject('夹具非对象', [])
  // 可选键缺席 = 合法（note / version / negativeFpMax / 条目的 tags 等均可不带）
  assert.deepEqual(parseRecallEvalFixture(minimal).threshold, { coverableF1: 0.5 })
  // evalMemoryRecall 自身同样拒绝坏用例（不经过夹具加载直接调用时）
  assert.throws(() => evalMemoryRecall(openStore([]).store, [{ id: 'dup', query: 'a', gtIds: [] }, { id: 'dup', query: 'b', gtIds: [] }]), /CAR-E-LX6-CASE: 用例 id 重复/)
  assert.throws(() => evalMemoryRecall(openStore([]).store, []), /CAR-E-LX6-CASE: cases 须为非空数组/)
  assert.throws(
    () => evalMemoryRecall(openStore([]).store, [{ id: 'u', query: 'a', gtIds: [], extra: 1 }]),
    /CAR-E-LX6-CASE: cases\[0\] 含未知键「extra」/,
    'evalMemoryRecall 直调同样拒用例未知键（与夹具加载同一纪律）',
  )
})
