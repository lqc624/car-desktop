#!/usr/bin/env node
// CAR Desktop 变异验证（常驻版，由 .tmp-batchB-evidence/scripts/mutate.mjs 迁入）
// 逐个施加单点变异 → 跑定向测试 → 断言目标测试变红（controls 保持绿）→ 还原 → sha256 核对还原无误。
// 用法：node scripts/mutate.mjs <batch-b|scripts/mutants/batch-b.json> [out.tap]
// 退出码：0 = 全部 KILLED；1 = 有 SURVIVED / SKIP-SETUP（锚点失效）。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const HERE = import.meta.dirname
const repo = resolve(HERE, '..')
const argv = process.argv.slice(2)
const nameOrPath = argv[0]
if (!nameOrPath) {
  console.error('用法: node scripts/mutate.mjs <batch-b|scripts/mutants/batch-b.json> [out.tap]')
  process.exit(2)
}
const mutantsPath = nameOrPath.endsWith('.json') ? resolve(repo, nameOrPath) : join(HERE, 'mutants', `${nameOrPath}.json`)
if (!existsSync(mutantsPath)) {
  console.error('找不到变异清单: ' + mutantsPath)
  process.exit(2)
}
const outPath = argv[1]
  ? resolve(repo, argv[1])
  : join(repo, '.e2e', 'artifacts', `mutate-${nameOrPath.replace(/\.json$/, '')}-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.tap`)
mkdirSync(dirname(outPath), { recursive: true })

const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const mutants = JSON.parse(readFileSync(mutantsPath, 'utf8'))
const out = []
let failed = 0

for (const m of mutants) {
  const file = join(repo, m.file)
  const before = readFileSync(file, 'utf8')
  const shaBefore = sha(file)
  const hits = before.split(m.find).length - 1
  if (hits !== m.count) {
    out.push(`MUTANT ${m.id} SKIP-SETUP: find 命中 ${hits} 次（期望 ${m.count}）——变异锚点失效，需修清单`)
    failed++
    continue
  }
  let mutated = before
  if (m.count === 1) mutated = before.replace(m.find, () => m.replace)
  else mutated = before.split(m.find).join(m.replace)
  writeFileSync(file, mutated)
  let tap = ''
  let exit = -1
  // 时限保护：变异体让定向用例挂住（如「超时不生效」）时不得卡死整批——挂住按变红计（目标用例没有通过）
  let hung = false
  try {
    const args = [
      '--experimental-transform-types', '--test', '--test-reporter=tap', '--test-force-exit',
      `--test-name-pattern=${m.pattern}`, ...m.specs.map((s) => `test/${s}`),
    ]
    const r = spawnSync(process.execPath, args, {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, CAR_ALLOW_ENV_CREDENTIALS: undefined },
      maxBuffer: 64 * 1024 * 1024,
      timeout: 90_000,
    })
    exit = r.status
    tap = (r.stdout ?? '') + (r.stderr ?? '')
    hung = r.signal !== null || r.error?.code === 'ETIMDEOUT'
  } finally {
    writeFileSync(file, before)
  }
  const restored = sha(file) === shaBefore
  const verdicts = m.targets.map((t) => {
    const line = tap.split('\n').find((l) => /^(not )?ok \d+ - /.test(l) && l.includes(t)) ?? null
    return { t, line, killed: hung || (line !== null && line.startsWith('not ok')) }
  })
  const controls = (m.controls ?? []).map((t) => {
    const line = tap.split('\n').find((l) => /^(not )?ok \d+ - /.test(l) && l.includes(t)) ?? null
    return { t, line, held: !hung && line !== null && line.startsWith('ok') }
  })
  const killed = verdicts.every((v) => v.killed) && controls.every((c) => c.held)
  if (!killed) failed++
  out.push(
    `MUTANT ${m.id} ${killed && restored ? 'KILLED' : 'SURVIVED'} | ${m.file} | ${m.desc ?? ''}`,
    ...(hung ? ['    HUNG（90 秒内未结束——定向用例挂住，按变红计）'] : []),
    ...verdicts.map((v) => `    ${v.killed ? 'red ' : 'ALIVE'} ${(v.line ?? (hung ? '(挂住前无输出)' : '(未找到该测试行)')).slice(0, 150)}`),
    ...controls.map((c) => `    ${c.held ? 'control-green' : 'CONTROL-RED'} ${(c.line ?? '(未找到该测试行)').slice(0, 150)}`),
    `    exit=${exit} restored=${restored ? 'YES' : 'NO'} sha256=${shaBefore.slice(0, 16)}`,
  )
}
out.push(`# mutants ${mutants.length} killed ${mutants.length - failed} failed ${failed}`)
writeFileSync(outPath, out.join('\n') + '\n')
console.log(out.join('\n'))
console.log(`\n→ ${outPath}`)
process.exit(failed === 0 ? 0 : 1)