#!/usr/bin/env node
// CAR Desktop · LX-6（LiveX-Wiki 随批 A）：离线记忆召回路由评测——一组「需求 query × 记忆库」→ 覆盖分组 + 整数计数 + 派生 P/R/F1
//
// 用法：node --experimental-transform-types scripts/eval-memory-recall.ts [夹具.json] [--json]
//   缺省夹具 = test/fixtures/memory-recall-cases.json（基线集）；--json = 只输出机器可读报告（两次跑逐字节相等）
//
// 口径：零 LLM、零随机、零墙钟——夹具库建在临时目录（单调时钟注入），跑完即删；不读用户记忆库、不碰 .car、
// 不追加任何会话链事件（夹具链为内存链）。被测对象 = 内核 recallMemories（匹配算法零改动，守 D-Z5-2）。
// 退出码：0 = 达标；1 = 低于夹具声明阈值（防召回退化回归，fail-visible）；2 = 夹具 / 用法错误。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import {
  buildRecallEvalStore,
  checkRecallThreshold,
  evalMemoryRecall,
  formatRecallEvalReport,
  openRecallEvalStore,
  parseRecallEvalFixture,
  type MemoryRecallEvalFixture,
} from '../src/host-core/memoryRecallEval.ts'

const USAGE = '用法：node --experimental-transform-types scripts/eval-memory-recall.ts [夹具.json] [--json]'
const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const positional = argv.filter((a) => !a.startsWith('--'))

function main(): number {
  if (positional.length > 1 || argv.some((a) => a.startsWith('--') && a !== '--json')) {
    console.error(USAGE)
    return 2
  }
  const fixturePath =
    positional.length === 1 ? resolve(positional[0]) : resolve(import.meta.dirname, '..', 'test', 'fixtures', 'memory-recall-cases.json')
  let fixture: MemoryRecallEvalFixture
  try {
    fixture = parseRecallEvalFixture(JSON.parse(readFileSync(fixturePath, 'utf8')))
  } catch (e) {
    console.error(`夹具错误：${(e as Error).message}\n  ${fixturePath}`)
    return 2
  }
  const dir = mkdtempSync(join(tmpdir(), 'car-lx6-eval-'))
  const cleanup = (): void => {
    // Node v23.5.0：rmSync 删含非 ASCII 路径段的目录会原生崩溃——临时根含非 ASCII 字符时不删、如实告知路径
    if (/^[\x20-\x7e]+$/.test(dir)) rmSync(dir, { recursive: true, force: true })
    else console.error(`临时记忆库未清理（路径含非 ASCII 字符，rmSync 有原生崩溃风险）：${dir}`)
  }
  const { store, log } = openRecallEvalStore(dir)
  try {
    buildRecallEvalStore(store, log, fixture.memories)
  } catch (e) {
    cleanup()
    console.error(`夹具记忆落库失败：${(e as Error).message}\n  ${fixturePath}`)
    return 2
  }
  const report = evalMemoryRecall(store, fixture.cases)
  const verdict = checkRecallThreshold(report, fixture.threshold)
  cleanup()
  if (asJson) {
    console.log(JSON.stringify({ fixture: basename(fixturePath), threshold: fixture.threshold, verdict, report }, null, 2))
  } else {
    console.log(`夹具：${fixturePath}`)
    console.log(formatRecallEvalReport(report))
    console.log(
      `阈值：coverable F1 ≥ ${fixture.threshold.coverableF1}${fixture.threshold.negativeFpMax !== undefined ? ` · negative fp ≤ ${fixture.threshold.negativeFpMax}` : ''}`,
    )
  }
  if (!verdict.ok) {
    console.error(`未达阈值（${verdict.failures.join('；')}）——召回行为相对基线漂移，或夹具标注需复核`)
    return 1
  }
  if (!asJson) console.log('阈值：达标')
  return 0
}

process.exitCode = main()
