#!/usr/bin/env node
// CAR Desktop 一键验收：typecheck → dep-gate → secrets-scan → test → build → smoke（→ e2e，除非 --quick）
// 每步 stdout/stderr 落 .e2e/artifacts/verify-<runId>/<step>.log；任何一步非 0 即停并按该步退出码退出。
// 用法：node scripts/verify.mjs [--quick] [--only <scenario>] [--no-e2e]
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const argv = process.argv.slice(2)
const quick = argv.includes('--quick') || argv.includes('--no-e2e')
const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const dir = join(repo, '.e2e', 'artifacts', `verify-${runId}`)
mkdirSync(dir, { recursive: true })

const steps = [
  { name: 'typecheck', cmd: ['run', 'typecheck'] },
  { name: 'dep-gate', cmd: ['run', 'dep-gate'] }, // DF-N1（清单 H32）：桌面消费内核的分层门禁——内核只经 host-core、禁深导入、产物无反向依赖
  { name: 'secrets-scan', cmd: ['run', 'secrets-scan'] },
  { name: 'test', cmd: ['run', 'test'] },
  { name: 'build', cmd: ['run', 'build'] },
  { name: 'smoke', cmd: ['run', 'smoke'] },
]
if (!quick) steps.push({ name: 'e2e', cmd: ['run', 'e2e', '--', ...(argv.includes('--only') ? ['--only', argv[argv.indexOf('--only') + 1]] : [])] })

const summary = []
for (const s of steps) {
  const t0 = Date.now()
  console.log(`\n[verify] ▶ ${s.name}`)
  const r = spawnSync('npm', s.cmd, { cwd: repo, encoding: 'utf8', shell: true, maxBuffer: 128 * 1024 * 1024 })
  const log = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  writeFileSync(join(dir, `${s.name}.log`), log, 'utf8')
  const ok = r.status === 0
  summary.push({ name: s.name, ok, exit: r.status, ms: Date.now() - t0 })
  console.log(`[verify] ${ok ? 'PASS' : 'FAIL'} ${s.name} (${Date.now() - t0}ms) → ${join(dir, `${s.name}.log`)}`)
  if (!ok) break
}
writeFileSync(join(dir, 'summary.json'), JSON.stringify({ runId, when: new Date().toISOString(), steps: summary }, null, 2), 'utf8')
console.log('\n[verify] summary: ' + summary.map((x) => `${x.ok ? '✔' : '✘'} ${x.name}`).join(' · ') + `\n→ ${dir}`)
process.exit(summary.every((x) => x.ok) && summary.length === steps.length ? 0 : 1)