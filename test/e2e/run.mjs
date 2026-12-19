#!/usr/bin/env node
// CAR Desktop e2e 编排器（零新依赖）
// 用法（car-desktop 目录下）：npm run e2e ── 全量场景；npm run e2e -- --only C3,C4Q ── 只跑指定阶段；
//                               npm run e2e -- --scenario batch-d ── 只跑某场景文件；--run-id <id> 指定 runId。
// 每次 run：.e2e/run/<runId>（userData/ws/ws2）· .e2e/artifacts/<runId>（ledger.json / app.log / shots/）
// 退出码：0 = 全 PASS；1 = 有 FAIL 或运行错误。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { connect, sleep, waitFor, waitSoft } from './harness/cdp.mjs'
import { prepareEnv } from './harness/fixture.mjs'
import { freePort, launchElectron } from './harness/launch.mjs'
import { createLedger } from './harness/ledger.mjs'
import { startMockGateway } from './harness/mock-gateway.mjs'
import { makePage } from './harness/page.mjs'

const REPO = resolve(import.meta.dirname, '..', '..')
const argv = process.argv.slice(2)
const argOf = (name) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 ? argv[i + 1] : undefined
}
const only = (argOf('only') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const scenarioFilter = argOf('scenario')
const runId = argOf('run-id') ?? new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

const runDir = join(REPO, '.e2e', 'run', runId)
const artifactsDir = join(REPO, '.e2e', 'artifacts', runId)
mkdirSync(runDir, { recursive: true })
mkdirSync(artifactsDir, { recursive: true })

const ledger = createLedger({ artifactsDir, runId })
const shot = (name) => api.shot(join(artifactsDir, 'shots', `${name}.png`)) // 真截图落盘（此前误为只拼路径，shots/ 从未生成）

let mock = null
let electron = null
let api = null
let error = null
try {
  console.log(`[e2e] runId=${runId} artifacts=${artifactsDir}`)
  mock = await startMockGateway({ port: 0, verbose: false })
  console.log(`[e2e] mock gateway: ${mock.baseUrl}`)

  const env = prepareEnv({ envDir: runDir, mockBaseUrl: mock.baseUrl })
  console.log(`[e2e] env ready: ws=${env.wsId} ws2=${env.ws2Id} (${runDir})`)

  const cdpPort = await freePort()
  electron = await launchElectron({ appDir: REPO, userDataDir: env.userData, cdpPort, logPath: join(artifactsDir, 'app.log') })
  console.log(`[e2e] electron pid=${electron.pid} cdp=${cdpPort}`)

  api = await connect({ port: cdpPort })
  await waitFor(api, `!!document.querySelector('.ws-group')`, 25000)
  await sleep(1000)
  const page = makePage(api)

  // 加载场景（按文件名排序；--scenario 子串筛选）
  const scenarioDir = join(import.meta.dirname, 'scenarios')
  const { readdirSync } = await import('node:fs')
  const files = readdirSync(scenarioDir).filter((f) => f.endsWith('.mjs')).sort()
  const chosen = []
  for (const f of files) {
    if (scenarioFilter && !f.includes(scenarioFilter)) continue
    chosen.push({ file: f, mod: await import(pathToFileURL(join(scenarioDir, f)).href) })
  }
  if (chosen.length === 0) throw new Error('没有匹配的场景: ' + (scenarioFilter ?? '(all)'))

  const ctx = {
    api,
    page,
    ledger,
    shot,
    only,
    waitSoft: (a, expr, t, i) => waitSoft(a, expr, t, i),
    ws: env.ws,
    ws2: env.ws2,
    userData: env.userData,
    wsId: env.wsId,
    ws2Id: env.ws2Id,
    runId,
    artifactsDir,
  }
  for (const { file, mod } of chosen) {
    console.log(`\n[e2e] ▶ ${mod.id ?? file} · ${mod.title ?? ''}`)
    await mod.run(ctx)
  }
} catch (e) {
  error = e
  console.error('\n[e2e] ERROR:', e?.stack ?? e)
  ledger.rec('E2E-ERROR', '编排器异常（场景中断）', false, { message: String(e?.message ?? e) })
} finally {
  try { api?.close() } catch { /* ignore */ }
  try { if (electron) await electron.stop() } catch { /* ignore */ }
  try { if (mock) await mock.close() } catch { /* ignore */ }
  const out = ledger.write({ runId, cdpPort: undefined, mockCalls: mock?.calls?.() ?? 0, error: error ? String(error?.message ?? error) : null })
  console.log(`\n== ${out.pass} PASS / ${out.fail} FAIL · ${out.durationMs}ms → ${join(artifactsDir, 'ledger.json')}`)
  process.exitCode = error || out.fail > 0 ? 1 : 0
}