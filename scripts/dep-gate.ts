/**
 * DF-N1 · 桌面依赖方向门禁（DeerFlow 三处借鉴审计带出的真缺口；清单 H32 = A 立项，2027-01-02 用户令「开工」）
 *
 * 挂靠平台既有手法（car-platform `scripts/dep-gate.ts` + `test/seam-gate.spec.ts`：同一实现双消费——
 * 脚本直跑 + spec 断言），移植到桌面侧，三层各守其界（平台门禁管平台、本门禁管桌面、内核 exports 不动——DF-Q2 = A）。
 *
 * 规则（违例 = fail-closed，列出全部后 exit 1）：
 *  1. `kernel-import-outside-host-core`：`@lqc123qwe/car-runtime` 只允许 `src/host-core/**` 导入
 *     （桌面消费内核的唯一层；main / renderer / shared 一律不得直连内核——走 host-core 的 IPC 契约）；
 *  2. `kernel-deep-import`：任何 `@lqc123qwe/car-runtime/<subpath>` 深导入判违规——seam 根是唯一合法消费面
 *     （exports `"./src/*"` 潜在洞的桌面侧兜底）；唯一例外 `/package.json`（probe.ts 版本探测，非代码）；
 *  3. `kernel-dist-reverse-dependency`：桌面实际消费的内核产物（node_modules 内 dist 下全部 .js）对
 *     `electron` / `car-desktop` 反向依赖零（DF-3.1 同源——按产物查，CI 无内核仓也可跑；源码级反查仍属内核仓）。
 *
 * 扫描形态：.ts / .tsx；静态 import / `import type` / `export … from` / 副作用 import / 动态 import() / require()；
 * 注释先剥离（块 / 整行 / 行尾——禁令 prose 里出现的深导入示例不算违例）。
 * 零行为改动：纯测试面（test/zb77-layer-gate.spec.ts）+ 本脚本；不参与运行时装配。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const KERNEL_PACKAGE = '@lqc123qwe/car-runtime'
/** 规则 1 白名单目录（相对 src，正斜杠形态） */
export const KERNEL_IMPORT_ALLOW_DIRS = ['host-core/'] as const
/** 规则 2 唯一例外：非代码子路径（版本探测） */
export const KERNEL_SUBPATH_ALLOW = ['/package.json'] as const
/** 规则 3 反向依赖探针：electron（整包或子路径）/ 任何形态含 car-desktop 的说明符（包名、子路径、相对路径） */
const REVERSE_SPECIFIER_RE = /^(?:electron(?:\/|$))|car-desktop/

const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g
const LINE_COMMENT_RE = /^[ \t]*\/\/.*$/gm
/** 行尾注释：`//` 前须有空白（`https://` 不受影响） */
const TRAILING_COMMENT_RE = /[ \t]+\/\/.*$/gm
/** 说明符四形态：from / import 'x' / import('x') / require('x') */
const SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"\n]+)['"]/g

export interface GateViolation {
  file: string
  rule: string
  specifier: string
}

const SOURCE_EXT_RE = /\.(ts|tsx|mts|cts)$/
const DIST_EXT_RE = /\.(js|cjs|mjs)$/

function listFiles(root: string, extRe: RegExp, acc: string[] = []): string[] {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      listFiles(full, extRe, acc)
    } else if (extRe.test(entry.name)) acc.push(full)
  }
  return acc
}

export function stripComments(src: string): string {
  return src.replace(BLOCK_COMMENT_RE, '').replace(LINE_COMMENT_RE, '').replace(TRAILING_COMMENT_RE, '')
}

export function importSpecifiers(src: string): string[] {
  const out: string[] = []
  for (const m of stripComments(src).matchAll(SPECIFIER_RE)) out.push(m[1]!)
  return out
}

/** 规则 1 + 2：扫描 src 目录全部源文件；返回违例清单（空数组 = 通过） */
export function scanDesktopImports(srcDir: string): GateViolation[] {
  const violations: GateViolation[] = []
  for (const file of listFiles(srcDir, SOURCE_EXT_RE)) {
    const rel = relative(srcDir, file).split(sep).join('/').replace(/^src\//, '')
    const allowedDir = KERNEL_IMPORT_ALLOW_DIRS.some(d => rel.startsWith(d))
    for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (specifier === KERNEL_PACKAGE) {
        if (!allowedDir) violations.push({ file: rel, rule: 'kernel-import-outside-host-core', specifier })
      } else if (specifier.startsWith(`${KERNEL_PACKAGE}/`)) {
        if (!KERNEL_SUBPATH_ALLOW.includes(specifier.slice(KERNEL_PACKAGE.length) as never)) {
          violations.push({ file: rel, rule: 'kernel-deep-import', specifier })
        }
      }
    }
  }
  return violations
}

/** 规则 3：内核产物 dist 对 electron / car-desktop 的反向依赖（说明符形态；空数组 = 通过） */
export function scanKernelDistReverse(kernelDistDir: string): GateViolation[] {
  const violations: GateViolation[] = []
  if (!existsSync(kernelDistDir)) return violations
  for (const file of listFiles(kernelDistDir, DIST_EXT_RE)) {
    const rel = relative(kernelDistDir, file).split(sep).join('/')
    for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (REVERSE_SPECIFIER_RE.test(specifier)) {
        violations.push({ file: rel, rule: 'kernel-dist-reverse-dependency', specifier })
      }
    }
  }
  return violations
}

export function resolveKernelDistDir(repoRoot: string): string {
  return join(repoRoot, 'node_modules', ...KERNEL_PACKAGE.split('/'), 'dist')
}

function main(): void {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const violations = [...scanDesktopImports(join(repoRoot, 'src')), ...scanKernelDistReverse(resolveKernelDistDir(repoRoot))]
  if (violations.length > 0) {
    for (const v of violations) console.error(`[dep-gate] ${v.rule}: ${v.file} -> ${v.specifier}`)
    console.error(`[dep-gate] DF-N1 桌面依赖方向门禁失败：${violations.length} 处违例`)
    process.exit(1)
  }
  console.log('[dep-gate] DF-N1 桌面依赖方向门禁通过（内核只经 host-core / seam 根唯一面 / 产物零反向依赖）')
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main()
}
