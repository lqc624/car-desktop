// CAR Desktop e2e · 账本（每步 {id,name,pass,detail,screenshot?} → ledger.json + 摘要；exit code 非 0 = 有 FAIL）
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function createLedger({ artifactsDir, runId }) {
  mkdirSync(artifactsDir, { recursive: true })
  const entries = []
  const started = Date.now()
  const ledger = {
    runId,
    when: new Date().toISOString(),
    entries,
    rec(id, name, pass, detail, extra) {
      const e = { id, name, pass: !!pass, detail: detail ?? null, ...(extra ? { extra } : {}) }
      entries.push(e)
      const mark = e.pass ? 'PASS' : 'FAIL'
      let d = ''
      try { d = JSON.stringify(detail).slice(0, 300) } catch { d = String(detail) }
      console.log(`${mark} [${id}] ${name} :: ${d}`)
      return e
    },
    get pass() { return entries.filter((e) => e.pass).length },
    get fail() { return entries.filter((e) => !e.pass).length },
    write(meta = {}) {
      const out = { runId, when: new Date().toISOString(), durationMs: Date.now() - started, pass: ledger.pass, fail: ledger.fail, ...meta, ledger: entries }
      writeFileSync(join(artifactsDir, 'ledger.json'), JSON.stringify(out, null, 2), 'utf8')
      return out
    },
  }
  return ledger
}

export function attachArtifacts(artifactsDir, ledger) {
  mkdirSync(join(artifactsDir, 'shots'), { recursive: true })
  return (name) => join(artifactsDir, 'shots', `${name}.png`)
}