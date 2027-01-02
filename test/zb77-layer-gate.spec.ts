/**
 * DF-N1 · 桌面依赖方向门禁（zb77；清单 H32 = A 立项，2027-01-02 用户令「开工」）
 *
 * 设计：《DeerFlow三处借鉴-CAR审计方案-2026-12-31》§4 DF-3 净增量 DF-N1 + 《…审计执行报告-2027-01-02》缺口表。
 * 判据：
 *  - 零漂移（核心）：当前 src/** 对内核包零深导入、只在 host-core 导入；桌面消费的内核产物零反向依赖；
 *    门禁本身零运行时行为（纯脚本 + 本 spec，不进 src）；
 *  - 注入用例（核心）：故意写深导入 / 非白名单目录导入 / 反向依赖 → 判违规；白名单目录整包导入与
 *    `/package.json` 版本探测不误报；整行注释里的禁令示例不误报；
 *  - 形态覆盖：.ts / .tsx、静态 / import type / export-from / 副作用 / 动态 import() / require()、多行 import；
 *  - 双消费：scripts/dep-gate.ts 直跑与 spec 同一实现（exit 0 + 通过文案）。
 *
 * 红绿对拍：注入用例在门禁缺席时（HEAD）= 模块装载失败 = 红；零漂移断言在 HEAD 上由 DF-Q4 的 grep 兜底（绿）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KERNEL_IMPORT_ALLOW_DIRS, KERNEL_SUBPATH_ALLOW, importSpecifiers, resolveKernelDistDir, scanDesktopImports, scanKernelDistReverse, stripComments } from '../scripts/dep-gate.ts'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(REPO, 'src')
const SCRIPT = join(REPO, 'scripts', 'dep-gate.ts')

function tempSrc(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'car-desktop-gate-'))
  const src = join(root, 'src')
  for (const [rel, body] of Object.entries(files)) {
    const full = join(src, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, body)
  }
  return src
}

test('DF-N1 零漂移（核心）：当前 src/** 门禁通过——内核只经 host-core、seam 根唯一面', () => {
  const violations = scanDesktopImports(SRC)
  assert.deepEqual(violations, [], `违例: ${JSON.stringify(violations)}`)
  assert.deepEqual([...KERNEL_IMPORT_ALLOW_DIRS], ['host-core/'], '白名单只有 host-core（收紧即改此处并过审）')
  assert.deepEqual([...KERNEL_SUBPATH_ALLOW], ['/package.json'], '子路径唯一例外 = 版本探测')
})

test('DF-N1 零漂移（核心）：桌面消费的内核产物（node_modules dist）对 electron / car-desktop 反向依赖零', () => {
  const dist = resolveKernelDistDir(REPO)
  const violations = scanKernelDistReverse(dist)
  assert.deepEqual(violations, [], `反向依赖: ${JSON.stringify(violations)}`)
})

test('DF-N1 注入用例（核心）：深导入 / 非白名单目录 / 各导入形态一律判违规；白名单与例外不误报', () => {
  const src = tempSrc({
    'host-core/ok.ts': "import { SessionLog, redact } from '@lqc123qwe/car-runtime'\nexport const x = SessionLog\n",
    'host-core/type.ts': "import type { SessionEvent } from '@lqc123qwe/car-runtime'\nexport type T = SessionEvent\n",
    // 子路径例外须有被门禁真实扫到的消费形态（require.resolve 不在说明符四形态内——用 import 形态钉例外）
    'host-core/pkg.ts': "import pkg from '@lqc123qwe/car-runtime/package.json'\nexport const v = pkg\n",
    'host-core/comment.ts': [
      "// 禁 import { x } from '@lqc123qwe/car-runtime/src/session/log.ts'（深导入 = 违规）",
      "/* 例：import('@lqc123qwe/car-runtime/dist/seam.js') 不允许 */",
      "export const y = 1\n",
    ].join('\n'),
    'main/bad.ts': "import { SessionLog } from '@lqc123qwe/car-runtime'\nexport const z = SessionLog\n",
    'shared/dyn.ts': "export const load = () => import('@lqc123qwe/car-runtime/src/session/log.ts')\n",
    'renderer/x.tsx': "import type { RedactionResult } from '@lqc123qwe/car-runtime'\nexport type R = RedactionResult\n",
    'renderer/ml.ts': "import {\n  SessionLog,\n  redact,\n} from '@lqc123qwe/car-runtime'\nexport { SessionLog, redact }\n",
    'host-core/deep.ts': "export { seam } from '@lqc123qwe/car-runtime/dist/seam.js'\n",
    'host-core/side.ts': "import '@lqc123qwe/car-runtime/src/kernel/context.ts'\nexport const q = 1\n",
    'host-core/req.ts': "const m = require('@lqc123qwe/car-runtime/src/mcp/gateway.ts')\nexport const g = m\n",
    'shared/other.ts': "import { ipcMain } from 'electron'\nexport const i = ipcMain\n",
    'renderer/app.tsx': "import React from 'react'\nexport const A = React\n",
  })
  const violations = scanDesktopImports(src)
  const rules = violations.map(v => `${v.rule}:${v.file}`)
  assert.ok(!rules.some(r => r.endsWith('host-core/ok.ts')), `白名单整包导入不误报: ${rules}`)
  assert.ok(!rules.some(r => r.endsWith('host-core/type.ts')), `白名单 import type 不误报: ${rules}`)
  assert.ok(!rules.some(r => r.endsWith('host-core/pkg.ts')), `/package.json 例外不误报: ${rules}`)
  assert.ok(!rules.some(r => r.endsWith('host-core/comment.ts')), `注释示例不误报: ${rules}`)
  assert.ok(!rules.some(r => /shared\/other\.ts|renderer\/app\.tsx/.test(r)), `非内核说明符不在门禁范围: ${rules}`)
  assert.ok(rules.includes('kernel-import-outside-host-core:main/bad.ts'), `非白名单目录整包导入须拦: ${rules}`)
  assert.ok(rules.includes('kernel-import-outside-host-core:renderer/x.tsx'), `.tsx + import type 须拦: ${rules}`)
  assert.ok(rules.includes('kernel-import-outside-host-core:renderer/ml.ts'), `多行 import 须拦: ${rules}`)
  assert.ok(rules.includes('kernel-deep-import:shared/dyn.ts'), `动态 import() 深导入须拦: ${rules}`)
  assert.ok(rules.includes('kernel-deep-import:host-core/deep.ts'), `export-from 深导入须拦（白名单目录内同样拦）: ${rules}`)
  assert.ok(rules.includes('kernel-deep-import:host-core/side.ts'), `副作用 import 深导入须拦: ${rules}`)
  assert.ok(rules.includes('kernel-deep-import:host-core/req.ts'), `require() 深导入须拦: ${rules}`)
  assert.equal(violations.length, 7, `恰好 7 处（无误报无漏报）: ${rules.join('; ')}`)
})

test('DF-N1 注入用例：内核产物反向依赖——import / require electron 判违规；相对导入与缺席目录不误报', () => {
  const dist = tempSrc({
    'a.js': "import { app } from 'electron'\nexport const x = app\n",
    'b.js': "const { BrowserWindow } = require(\"electron\")\nmodule.exports = BrowserWindow\n",
    'c.js': "import { svc } from '../../car-desktop/src/host-core/service.ts'\nexport const s = svc\n",
    'd.js': "import { SessionLog } from './session/log.js'\nexport const L = SessionLog\n",
    'e.d.ts': "import type { App } from 'electron'\n",
  })
  const violations = scanKernelDistReverse(dist)
  const rules = violations.map(v => `${v.rule}:${v.file}`).sort()
  assert.deepEqual(rules, ['kernel-dist-reverse-dependency:a.js', 'kernel-dist-reverse-dependency:b.js', 'kernel-dist-reverse-dependency:c.js'])
  assert.deepEqual(scanKernelDistReverse(join(dist, '..', 'missing-dist')), [], '产物目录缺席 = 空（CI 装包前直跑不假红）')
})

test('DF-N1 纯函数：stripComments 只剥整行注释与块注释；importSpecifiers 四形态全收', () => {
  const src = [
    "// import a from 'nope-1'",
    "/* import b from 'nope-2' */",
    "import x from 'one'",
    "export * from 'two'",
    "import type { T } from 'three'",
    "const m = await import('four')",
    "const r = require('five')",
    "import 'six'",
    "const url = 'https://example.test/x' // 行尾注释含 from 'seven'",
  ].join('\n')
  assert.deepEqual(importSpecifiers(src).sort(), ['five', 'four', 'one', 'six', 'three', 'two'].sort())
  assert.equal(stripComments("// only\nkeep").trim(), 'keep')
})

test('DF-N1 双消费：scripts/dep-gate.ts 直跑 exit 0 + 通过文案（与 spec 同一实现）', () => {
  const r = spawnSync(process.execPath, ['--experimental-transform-types', SCRIPT], { encoding: 'utf8' })
  assert.equal(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stdout ?? '', /DF-N1 桌面依赖方向门禁通过/)
  assert.match(readFileSync(join(REPO, 'package.json'), 'utf8'), /"dep-gate":\s*"node --experimental-transform-types scripts\/dep-gate\.ts"/, 'npm script 在位（CI 直跑入口）')
  // 门禁在位 ≠ 门禁生效：验收链 verify.mjs 必须含 dep-gate 步（否则只是个脚本）
  const verify = readFileSync(join(REPO, 'scripts', 'verify.mjs'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(verify, /\{ name: 'dep-gate', cmd: \['run', 'dep-gate'\] \}/, 'verify 链含 dep-gate 步')
  assert.ok(verify.indexOf("name: 'dep-gate'") > verify.indexOf("name: 'typecheck'") && verify.indexOf("name: 'dep-gate'") < verify.indexOf("name: 'secrets-scan'"), '步序：typecheck → dep-gate → secrets-scan')
})
