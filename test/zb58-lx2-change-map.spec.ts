/**
 * zb58 · LX-2（随批 A · Q-LX2「改成真实变更集」）真实变更映射与地图外覆盖缺口报告
 *
 * 判据（提案 LX-2 验收 1~3）：
 *  - 修「gitHead 前移 = 全语料报变更」：提交间只报真实变更文件（git 只读 diff），HEAD 未动的未提交修改 /
 *    未跟踪文件与目录 / 删除 / 改名分列；中文与空格路径原样（-z 解析）；工作区是仓库子目录时剥前缀、子目录外丢弃；
 *  - 修「touch 误报」：候选来源有生成时指纹的做 sha256 两阶段对拍——内容相同即澄清（clearedCount），不同才坐实；
 *    无指纹 / 读不了 / 超预算 = 保留候选判定（不保守漏报）；
 *  - 修「生成后新增永不报」：新增文件进 addedFiles + unmappedFiles（覆盖缺口如实报告，不推断无影响）；
 *  - 三栏正交：affectedPages[].changedSources ⊆ changedTracked；unmappedFiles 与所有页来源命中无交集；
 *  - 失败可见：git 抛错 / 超时 / 基线提交不可达 → 回退 stats 口径并带 fallback: true；展开上限 untrackedTruncated；
 *    存量 manifest（页无来源清单）→ missingPageSources 如实标注、不伪造映射；
 *  - 只读取数：发出的子命令仅 rev-parse / diff / status 三类白名单；
 *  - 经服务面（repoWiki:get）：零 LLM、零写盘（manifest.json 字节不变）、零落链。
 *
 * 本文件的真 git 用例在独立临时仓库里跑（ASCII 目录名、不做清理）；进程级隔离用户全局 git 配置
 * （autocrlf / hooks / gpg）以保证确定性——生产默认执行面继承的正是本进程环境。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { buildBaseline, buildPageSources, corpusSha256, staleBaseline, type WikiBaseline } from '../src/host-core/repoWiki.ts'
import {
  CONFIRM_BUDGET_CHARS,
  UNTRACKED_EXPAND_CAP,
  computeWikiStale,
  gitReadOnlyArgs,
  isSafeRelPath,
  mapChangesToPages,
  parseNameStatusZ,
  parsePorcelainZ,
  readGitChangeCandidates,
  toWorkspaceRel,
  type GitExec,
  type StaleComputeInput,
} from '../src/host-core/repoWikiChangeMap.ts'
import { createHostService, type PushMessage } from '../src/host-core/service.ts'
import type { RepoWikiManifestDTO, RepoWikiPageDTO, RepoWikiPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GIT_CONFIG_GLOBAL = join(tmpdir(), 'car-zb58-no-such-gitconfig')
process.env.GIT_AUTHOR_NAME = 'zb58'
process.env.GIT_AUTHOR_EMAIL = 'zb58@example.invalid'
process.env.GIT_COMMITTER_NAME = 'zb58'
process.env.GIT_COMMITTER_EMAIL = 'zb58@example.invalid'
process.env.GIT_TERMINAL_PROMPT = '0'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb58-${label}-`))
}

function write(root: string, rel: string, content: string): void {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const readText = (root: string, rel: string): string => readFileSync(join(root, rel), 'utf8')

function srcsOf(paths: readonly string[], contentOf: (rel: string) => string): RepoWikiPageDTO['sources'] {
  return buildPageSources(paths, corpusSha256(paths.map((p) => ({ path: p, content: contentOf(p) }))))
}

function pageOf(root: string, id: string, files: readonly string[]): RepoWikiPageDTO {
  return { id, title: `页 ${id}`, chars: 1, files: [...files], focus: '', sources: srcsOf(files, (p) => readText(root, p)) }
}

const statsOf = (root: string, paths: readonly string[]): WikiBaseline['files'] =>
  Object.fromEntries(
    paths.map((p) => {
      const st = statSync(join(root, p))
      return [p, { size: st.size, mtimeMs: st.mtimeMs }]
    }),
  )

const reader =
  (root: string): StaleComputeInput['readContent'] =>
  async (rel) => {
    try {
      return readText(root, rel)
    } catch {
      return null
    }
  }

const touch = (root: string, rel: string): void => {
  const abs = join(root, rel)
  const st = statSync(abs)
  utimesSync(abs, (st.atimeMs + 10_000) / 1000, (st.mtimeMs + 10_000) / 1000)
}

// ==================== 纯函数：解析 / 路径安全面 ====================

test('zb58-1 -z 输出解析：name-status 交替 token / porcelain 改名双 token / 未跟踪目录项 / 中文空格原样 / 畸形与空输入', () => {
  assert.deepEqual(parseNameStatusZ('M\0src/a.ts\0A\0文档/中文 说明.md\0D\0old.ts\0'), [
    { status: 'M', path: 'src/a.ts' },
    { status: 'A', path: '文档/中文 说明.md' },
    { status: 'D', path: 'old.ts' },
  ])
  assert.deepEqual(parseNameStatusZ('M\0x\0\0'), [{ status: 'M', path: 'x' }], '末尾空 token 跳过')
  assert.deepEqual(parseNameStatusZ(''), [])
  assert.deepEqual(parseNameStatusZ('M'), [], '半截 token 不出幻影行')

  assert.deepEqual(parsePorcelainZ(' M src/a.ts\0?? new dir/b.ts\0MM src/c.ts\0R  新名.ts\0旧名.ts\0?? docs/\0'), [
    { xy: ' M', path: 'src/a.ts' },
    { xy: '??', path: 'new dir/b.ts' },
    { xy: 'MM', path: 'src/c.ts' },
    { xy: 'R ', path: '新名.ts', orig: '旧名.ts' },
    { xy: '??', path: 'docs/' },
  ])
  assert.deepEqual(parsePorcelainZ(''), [])
  assert.deepEqual(parsePorcelainZ('\0ab\0'), [], '空 token 与长度不足的畸形 token 跳过')

  assert.equal(toWorkspaceRel('sub/dir/a.ts', 'sub/dir/'), 'a.ts')
  assert.equal(toWorkspaceRel('a.ts', ''), 'a.ts')
  assert.equal(toWorkspaceRel('other/x.ts', 'sub/dir/'), null, '工作区（子目录）外的变更丢弃')
  assert.equal(toWorkspaceRel('sub/dir/../x.ts', 'sub/dir/'), null, '剥前缀后含 .. = 不安全')
  assert.equal(toWorkspaceRel('sub/dir2/x.ts', 'sub/dir/'), null, '前缀须整段匹配')
  assert.equal(toWorkspaceRel('node_modules/p/x.ts', ''), null, '排除目录不进报告')
  assert.equal(toWorkspaceRel('sub/dir/dist/x.js', 'sub/dir/'), null, '排除目录（带前缀）不进报告')
  for (const bad of ['/abs/x.ts', 'C:/x.ts', 'a//b.ts', './x.ts', '', '.']) {
    assert.equal(isSafeRelPath(bad), false, `不安全路径被拒：${JSON.stringify(bad)}`)
  }
  assert.equal(isSafeRelPath('a/b/c.ts'), true)
  assert.equal(isSafeRelPath('..hidden/x.ts'), true, '以 .. 开头的正常目录名不算穿越')
})

// ==================== 纯函数：页级映射与三栏正交 ====================

test('zb58-2 页级映射：来源命中按页序 / 共享文件命中多页 / 未归入清单与页命中无交集 / contentConfirmed 逐页判定', () => {
  const pages = [
    { id: '00', title: '总览', files: ['f0.ts', 'shared.ts'] },
    { id: '01', title: '模块', files: ['f1.ts', 'shared.ts'] },
    { id: '02', title: '无变化页', files: ['z9.ts'] },
  ]
  const cs = { changedTracked: ['f0.ts', 'shared.ts', 'orphan.ts'], addedFiles: ['new/a.ts'], deletedFiles: ['f1.ts'] }
  const m = mapChangesToPages(pages, cs)
  assert.deepEqual(m.affectedPages, [
    { id: '00', title: '总览', changedSources: ['f0.ts', 'shared.ts'], deletedSources: [], contentConfirmed: false },
    { id: '01', title: '模块', changedSources: ['shared.ts'], deletedSources: ['f1.ts'], contentConfirmed: false },
  ])
  assert.deepEqual(m.unmappedFiles, ['new/a.ts', 'orphan.ts'], '未归入 = 变更/新增/删除中不属于任何页来源的文件')
  assert.equal(m.missingPageSources, false)
  assert.equal(m.missingPageSourceCount, 0)
  const all = [...cs.changedTracked, ...cs.addedFiles, ...cs.deletedFiles]
  const claimed = new Set(m.affectedPages.flatMap((p) => [...p.changedSources, ...p.deletedSources]))
  for (const f of m.unmappedFiles) assert.equal(claimed.has(f), false, `三栏正交：${f} 不应同时出现在两侧`)
  for (const f of claimed) assert.equal(all.includes(f), true, `页来源命中必须来自变更集：${f}`)
  for (const p of m.affectedPages) assert.equal(p.deletedSources.some((f) => p.changedSources.includes(f)), false)

  assert.deepEqual(
    mapChangesToPages(pages, cs, new Set(['f0.ts'])).affectedPages.map((p) => p.contentConfirmed),
    [false, false],
    '页内任一变更来源未经内容坐实 = 该页不标 contentConfirmed',
  )
  assert.deepEqual(
    mapChangesToPages(pages, cs, new Set(['f0.ts', 'shared.ts'])).affectedPages.map((p) => p.contentConfirmed),
    [true, true],
  )
  assert.deepEqual(
    mapChangesToPages(
      pages.map((p) => ({ id: p.id, title: p.title, files: p.id === '01' ? undefined : p.files })),
      cs,
    ),
    {
      affectedPages: [{ id: '00', title: '总览', changedSources: ['f0.ts', 'shared.ts'], deletedSources: [], contentConfirmed: false }],
      unmappedFiles: [],
      missingPageSources: true,
      missingPageSourceCount: 1,
    },
    '存量页无来源清单：不参与映射；unmappedFiles 不出（不把「未知」伪装成「无归属」）',
  )
  assert.deepEqual(mapChangesToPages([], cs).unmappedFiles, ['f0.ts', 'f1.ts', 'new/a.ts', 'orphan.ts', 'shared.ts'], '无页 = 全部未归入')
})

test('zb58-3 git 只读取数：候选集分类正确 / 剥前缀与排除 / 只发白名单子命令 / 抛错返回 null', () => {
  const calls: Array<readonly string[]> = []
  const exec: GitExec = (args) => {
    calls.push(args)
    const a = args.join(' ')
    if (a.startsWith('rev-parse')) return 'pkg/\n'
    if (a.startsWith('diff')) return 'M\0pkg/a.ts\0A\0pkg/b.ts\0D\0pkg/gone.ts\0T\0pkg/t.ts\0'
    if (a.startsWith('status')) return ' M pkg/c.ts\0A  pkg/d.ts\0 D pkg/e.ts\0RM pkg/f.ts\0pkg/fold.ts\0?? outside/x.ts\0'
    throw new Error('unexpected')
  }
  const cs = readGitChangeCandidates('/ws', 'base1', 'head9', exec)!
  assert.deepEqual(cs, {
    changed: ['a.ts', 'c.ts', 'f.ts', 't.ts'],
    added: ['b.ts', 'd.ts'],
    deleted: ['e.ts', 'fold.ts', 'gone.ts'],
    untrackedTruncated: false,
  })
  assert.deepEqual(
    calls.map((c) => [...c]),
    [
      ['rev-parse', '--show-prefix'],
      ['diff', '--name-status', '-z', '--no-renames', 'base1', 'head9'],
      ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    ],
    '只发三类只读子命令（diff --name-status / status --porcelain 均无写语义）',
  )
  assert.deepEqual(
    gitReadOnlyArgs(['status', '--porcelain=v1', '-z', '--untracked-files=normal']),
    ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    '全局 --no-optional-locks 恒在最前（status 不回写 index——桌面零 git 写操作）',
  )
  assert.equal(readGitChangeCandidates('/ws', 'base1', 'head9', () => { throw new Error('timeout') }), null, '抛错 = null（调用方回退）')
  readGitChangeCandidates('/ws', 'same', 'same', exec)
  assert.deepEqual(
    calls.slice(3).map((c) => c[0]),
    ['rev-parse', 'status'],
    '基线 = 当前 HEAD 时跳过提交间 diff（status 仍查未提交面）',
  )
})

// ==================== computeWikiStale：注入执行面 ====================

test('zb58-4 注入执行面：真实变更坐实 / touch 澄清 / 新增与删除分列 / 未归入清单 / 排除目录剪枝 / 确定性', async () => {
  const root = tmpDir('ws')
  write(root, 'a.ts', 'export const a = 2\n') // 已改（≠ 生成时指纹）
  write(root, 'b.ts', 'export const b = 1\n') // 仅时间戳变（内容 = 指纹）
  write(root, 'c.ts', 'export const c = 1\n')
  write(root, 'dir/1.ts', '1')
  write(root, 'dir/2.ts', '2')
  write(root, 'dir/node_modules/x.js', 'x') // 排除目录——展开时剪枝
  write(root, 'x/new.ts', 'new')
  const baseline: WikiBaseline = { estimated: false, gitHead: 'base000', files: statsOf(root, ['a.ts', 'b.ts', 'c.ts']) }
  const sha = corpusSha256([
    { path: 'a.ts', content: 'export const a = 1\n' }, // 生成时旧内容
    { path: 'b.ts', content: 'export const b = 1\n' },
    { path: 'c.ts', content: 'export const c = 1\n' },
  ])
  const pages: RepoWikiPageDTO[] = [
    { id: '00', title: '总览', chars: 1, files: ['a.ts', 'b.ts'], focus: '', sources: buildPageSources(['a.ts', 'b.ts'], sha) },
    { id: '01', title: '模块', chars: 1, files: ['c.ts'], focus: '', sources: buildPageSources(['c.ts'], sha) },
  ]
  const calls: Array<readonly string[]> = []
  const exec: GitExec = (args, cwd) => {
    calls.push(args)
    assert.equal(cwd, root)
    const a = args.join(' ')
    if (a.startsWith('rev-parse')) return '\n'
    if (a.startsWith('diff')) return 'M\0a.ts\0M\0b.ts\0D\0gone.ts\0'
    if (a.startsWith('status')) return '?? dir/\0?? x/new.ts\0'
    throw new Error('unexpected')
  }
  const input: StaleComputeInput = { root, manifest: { baseline, pages }, currentGitHead: 'head999', readContent: reader(root), exec }
  const r1 = await computeWikiStale(input)
  assert.deepEqual(r1.stale, { files: ['a.ts'], estimated: false }, 'stale.files = 语料面内真实变更/删除（gone.ts 不在生成语料面）')
  assert.equal('fallback' in r1.detail, false, 'git 口径不带 fallback 键')
  assert.equal('untrackedTruncated' in r1.detail, false, '未触及展开上限不带 untrackedTruncated 键')
  assert.deepEqual(r1.detail, {
    source: 'git-diff',
    changedTracked: ['a.ts'],
    addedFiles: ['dir/1.ts', 'dir/2.ts', 'x/new.ts'],
    deletedFiles: ['gone.ts'],
    unmappedFiles: ['dir/1.ts', 'dir/2.ts', 'gone.ts', 'x/new.ts'],
    affectedPages: [{ id: '00', title: '总览', changedSources: ['a.ts'], deletedSources: [], contentConfirmed: true }],
    missingPageSources: false,
    missingPageSourceCount: 0,
    clearedCount: 1,
  })
  assert.deepEqual(
    calls.map((c) => [...c]),
    [
      ['rev-parse', '--show-prefix'],
      ['diff', '--name-status', '-z', '--no-renames', 'base000', 'head999'],
      ['status', '--porcelain=v1', '-z', '--untracked-files=normal'],
    ],
    '只发白名单只读子命令',
  )
  assert.deepEqual(await computeWikiStale(input), r1, '同输入两次计算逐字段相等（读取时确定性）')
})

test('zb58-5 stats 回退口径（非 git）：touch 经 sha256 澄清 / 无指纹保留候选 / 读不了不坐实 / 新增进未归入 / 删除分列', async () => {
  const root = tmpDir('ws')
  write(root, 'f1.ts', 'f1\n')
  write(root, 'f2.ts', 'f2\n')
  write(root, 'g.ts', 'g\n')
  const baseline = buildBaseline(root, ['f1.ts', 'f2.ts', 'g.ts'])
  assert.equal('gitHead' in baseline, false, '非 git 工作区基线不带 gitHead')
  assert.equal(baseline.estimated, true)
  const pages: RepoWikiPageDTO[] = [
    pageOf(root, '00', ['f1.ts', 'f2.ts']),
    { id: '01', title: '页 01', chars: 1, files: ['g.ts'], focus: '', sources: [] }, // 无指纹（防御形态）
  ]
  const compute = (readContent: StaleComputeInput['readContent'] = reader(root)) =>
    computeWikiStale({ root, manifest: { baseline, pages }, currentGitHead: null, readContent })

  // 空态：零变更
  const r0 = await compute()
  assert.deepEqual(r0.stale, { files: [], estimated: true })
  assert.equal(r0.detail.source, 'stat-fallback')
  assert.equal('fallback' in r0.detail, false, '非 git 工作区 = 估算口径本就如此，不算「回退」')

  // touch（仅 mtime）：stats 判变 → sha256 相同 → 澄清
  touch(root, 'f1.ts')
  const r1 = await compute()
  assert.deepEqual(r1.stale.files, [], 'touch 不报变更')
  assert.equal(r1.detail.clearedCount, 1)

  // 真实内容变更：坐实
  write(root, 'f2.ts', 'f2 changed\n')
  const r2 = await compute()
  assert.deepEqual(r2.detail.changedTracked, ['f2.ts'])
  assert.deepEqual(r2.detail.affectedPages, [{ id: '00', title: '页 00', changedSources: ['f2.ts'], deletedSources: [], contentConfirmed: true }])

  // 无指纹文件被 touch：无法澄清 → 保留候选判定（保守报变，不标 contentConfirmed）
  touch(root, 'g.ts')
  const r3 = await compute()
  assert.deepEqual(r3.detail.changedTracked, ['f2.ts', 'g.ts'])
  assert.deepEqual(r3.detail.affectedPages[1], { id: '01', title: '页 01', changedSources: ['g.ts'], deletedSources: [], contentConfirmed: false })

  // 读不了（二进制 / 规则拒绝）= 不坐实也不澄清
  const r4 = await compute(async () => null)
  assert.deepEqual(r4.detail.changedTracked, ['f1.ts', 'f2.ts', 'g.ts'])
  assert.equal(r4.detail.affectedPages.every((p) => !p.contentConfirmed), true)

  // 生成后新增文件：进 addedFiles + 未归入清单，不计入 stale.files（滞后数）
  write(root, 'brand-new.ts', 'new\n')
  const r5 = await compute()
  assert.deepEqual(r5.detail.addedFiles, ['brand-new.ts'])
  assert.deepEqual(r5.detail.unmappedFiles, ['brand-new.ts'])
  assert.deepEqual(r5.stale.files, ['f2.ts', 'g.ts'], '新增文件不计入 stale.files')

  // 删除：进 deletedFiles + 页 deletedSources，计入 stale.files
  rmSync(join(root, 'f2.ts'))
  const r6 = await compute()
  assert.deepEqual(r6.detail.changedTracked, ['g.ts'])
  assert.deepEqual(r6.detail.deletedFiles, ['f2.ts'])
  assert.deepEqual(r6.detail.affectedPages[0]!.deletedSources, ['f2.ts'])
  assert.deepEqual(r6.stale.files, ['f2.ts', 'g.ts'])
  assert.equal(r6.detail.clearedCount, 1)
})

test('zb58-6 确认预算与展开上限（fail-visible）：超预算的候选不澄清 / 未跟踪目录超限标 untrackedTruncated 且截断确定', async () => {
  const root = tmpDir('ws')
  const BIG = Math.floor(CONFIRM_BUDGET_CHARS / 2)
  for (const n of [1, 2, 3]) write(root, `big${n}.ts`, String(n).repeat(BIG))
  const baseline: WikiBaseline = { ...buildBaseline(root, ['big1.ts', 'big2.ts', 'big3.ts']), gitHead: 'base000', estimated: false }
  const pages = [pageOf(root, '00', ['big1.ts', 'big2.ts', 'big3.ts'])]
  for (const n of [1, 2, 3]) touch(root, `big${n}.ts`) // 内容均未变
  const r = await computeWikiStale({ root, manifest: { baseline, pages }, currentGitHead: null, readContent: reader(root) })
  assert.deepEqual(r.detail.changedTracked, ['big3.ts'], '前两个读盘澄清（各占预算一半），第三个超预算保留候选判定')
  assert.equal(r.detail.clearedCount, 2)
  assert.deepEqual(r.detail.affectedPages, [{ id: '00', title: '页 00', changedSources: ['big3.ts'], deletedSources: [], contentConfirmed: false }])

  for (let i = 0; i <= UNTRACKED_EXPAND_CAP; i++) write(root, `dir/f${String(i).padStart(4, '0')}.ts`, 'x')
  const capped: GitExec = (args) => {
    const a = args.join(' ')
    if (a.startsWith('rev-parse')) return '\n'
    if (a.startsWith('diff')) return ''
    return '?? dir/\0'
  }
  const r2 = await computeWikiStale({ root, manifest: { baseline, pages }, currentGitHead: 'head1', readContent: reader(root), exec: capped })
  assert.equal(r2.detail.untrackedTruncated, true, '清单可能不完整（fail-visible）：git 展开触顶 / scan 返回清单触顶')
  assert.equal(r2.detail.addedFiles.length, UNTRACKED_EXPAND_CAP, 'git 展开截断在第 500 个；scan 返回清单至多 200 条（排序后前 N）补不出更多')
  assert.deepEqual(r2.detail.addedFiles[0], 'dir/f0000.ts')
  assert.deepEqual(r2.detail.addedFiles.at(-1), `dir/f${String(UNTRACKED_EXPAND_CAP - 1).padStart(4, '0')}.ts`, '截断口径确定性（按名排序取前 N）')
  assert.deepEqual(r2.detail.changedTracked, ['big3.ts'], '并集口径：git 取数成功时语料面 stats 候选仍在（只增不减）')
  assert.deepEqual(r2.stale.files, ['big3.ts'], '未跟踪目录不属生成语料面——不计入滞后数')

  // 目录扫描返回清单自身触顶（至多 200 条）——非 git 口径同样标注清单可能不完整
  for (let i = 0; i < 800; i++) write(root, `many/f${String(i).padStart(4, '0')}.ts`, 'x')
  const r3 = await computeWikiStale({ root, manifest: { baseline: { ...baseline, gitHead: undefined }, pages }, currentGitHead: null, readContent: reader(root) })
  assert.equal(r3.detail.source, 'stat-fallback')
  assert.equal(r3.detail.untrackedTruncated, true, 'scan 触顶——如实标注')
  assert.equal(r3.detail.addedFiles.length, 200 - 3, 'scan 返回 200 条 = 3 个基线文件 + 197 个新增（其余不在清单——已标注可能不完整）')
})

test('zb58-7 回退口径与失败可见：git 抛错（HEAD 未动 / 已前移）/ 存量 manifest 无来源清单', async () => {
  const root = tmpDir('ws')
  write(root, 'a.ts', 'A2\n')
  write(root, 'b.ts', 'B1\n')
  const sha = corpusSha256([
    { path: 'a.ts', content: 'A1\n' },
    { path: 'b.ts', content: 'B1\n' },
  ])
  const baseline: WikiBaseline = { estimated: false, gitHead: 'base000', files: statsOf(root, ['a.ts', 'b.ts']) }
  const pages: RepoWikiPageDTO[] = [
    { id: '00', title: '总览', chars: 1, files: ['a.ts', 'b.ts'], focus: '', sources: buildPageSources(['a.ts', 'b.ts'], sha) },
  ]
  const boom: GitExec = () => {
    throw new Error('spawn git ETIMEDOUT')
  }

  // git 现在不可用（取不到当前 HEAD）：stats 口径 + fallback 标注
  const r1 = await computeWikiStale({ root, manifest: { baseline, pages }, currentGitHead: null, readContent: reader(root), exec: boom })
  assert.equal(r1.detail.source, 'stat-fallback')
  assert.equal(r1.detail.fallback, true)
  assert.equal(r1.stale.estimated, true, '回退口径 = 估算')
  assert.deepEqual(r1.stale.files, [])

  // HEAD 已前移但 diff 不可得（基线提交不可达 / 超时）：全语料列候选，sha256 澄清未改动的
  const r2 = await computeWikiStale({ root, manifest: { baseline, pages }, currentGitHead: 'head999', readContent: reader(root), exec: boom })
  assert.equal(r2.detail.fallback, true)
  assert.deepEqual(r2.detail.changedTracked, ['a.ts'], 'b.ts 内容未变被澄清——不漏报也不全量误报')
  assert.equal(r2.detail.clearedCount, 1)
  assert.deepEqual(r2.detail.affectedPages, [{ id: '00', title: '总览', changedSources: ['a.ts'], deletedSources: [], contentConfirmed: true }])
  assert.deepEqual(r2.stale, { files: ['a.ts'], estimated: true })

  // 存量 manifest（页无来源清单）：不伪造页级映射；stale.files 仍给真实变更集
  const legacy: RepoWikiPageDTO[] = [{ id: '00', title: '总览', chars: 1 }]
  const diffOnly: GitExec = (args) => {
    const a = args.join(' ')
    if (a.startsWith('rev-parse')) return '\n'
    if (a.startsWith('diff')) return 'M\0a.ts\0M\0b.ts\0'
    return ''
  }
  const r4 = await computeWikiStale({ root, manifest: { baseline, pages: legacy }, currentGitHead: 'head999', readContent: reader(root), exec: diffOnly })
  assert.equal(r4.detail.source, 'git-diff')
  assert.deepEqual(r4.detail.affectedPages, [])
  assert.deepEqual(r4.detail.unmappedFiles, [])
  assert.equal(r4.detail.missingPageSources, true)
  assert.equal(r4.detail.missingPageSourceCount, 1)
  assert.deepEqual(r4.detail.changedTracked, ['a.ts', 'b.ts'], '无指纹可对拍 = 保留候选判定')
  assert.deepEqual(r4.stale.files, ['a.ts', 'b.ts'])
})

// ==================== 真 git 仓 ====================

test('zb58-8 真 git 仓（中文 / 空格路径）：提交前移只报真实变更 / 基线不可达回退并标注 / 未提交·未跟踪·删除·改名分列', async () => {
  const repo = tmpDir('repo')
  write(repo, 'README.md', '# r\n')
  write(repo, 'f0.ts', 'export const f0 = 0\n')
  write(repo, 'f1.ts', 'export const f1 = 0\n')
  write(repo, 'f2.ts', 'export const f2 = 0\n')
  write(repo, 'f3.ts', 'export const f3 = 0\n')
  write(repo, '文档/中文 说明.md', '# 中文文档\n')
  write(repo, 'other.txt', 'other\n')
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'c1')
  const head1 = git(repo, 'rev-parse', 'HEAD')
  const paths = ['README.md', 'f0.ts', 'f1.ts', 'f2.ts', 'f3.ts', '文档/中文 说明.md', 'other.txt']
  const baseline = buildBaseline(repo, paths)
  assert.equal(baseline.gitHead, head1, '基线记录生成时 HEAD')
  assert.equal(baseline.estimated, false)
  const pages = [pageOf(repo, '00', ['README.md', 'f0.ts']), pageOf(repo, '01', ['f1.ts', 'f2.ts', 'f3.ts']), pageOf(repo, '02', ['文档/中文 说明.md'])]

  // ① 提交前移：只改 f0.ts 与中文文档
  write(repo, 'f0.ts', 'export const f0 = 1\n')
  write(repo, '文档/中文 说明.md', '# 中文文档（已更新）\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'c2')
  const head2 = git(repo, 'rev-parse', 'HEAD')
  const r1 = await computeWikiStale({ root: repo, manifest: { baseline, pages }, currentGitHead: head2, readContent: reader(repo) })
  assert.equal(r1.detail.source, 'git-diff')
  assert.deepEqual(r1.detail.changedTracked, ['f0.ts', '文档/中文 说明.md'], '中文与空格路径原样（不转八进制转义）')
  assert.deepEqual(r1.stale, { files: ['f0.ts', '文档/中文 说明.md'], estimated: false })
  assert.deepEqual(
    r1.detail.affectedPages.map((p) => [p.id, p.changedSources, p.contentConfirmed]),
    [
      ['00', ['f0.ts'], true],
      ['02', ['文档/中文 说明.md'], true],
    ],
  )
  assert.deepEqual(r1.detail.unmappedFiles, [])
  assert.deepEqual([r1.detail.addedFiles, r1.detail.deletedFiles, r1.detail.clearedCount], [[], [], 0])
  assert.equal(staleBaseline(baseline, head2, repo).files.length, paths.length, '对照：旧口径「HEAD 前移 = 全语料列变更」会把 7 个全报')

  // ①-b 基线提交不可达（改写历史 / 浅克隆）：回退 stats 口径并标注；未改动的经 sha256 澄清
  const r1b = await computeWikiStale({
    root: repo,
    manifest: { baseline: { ...baseline, gitHead: 'deadbeef'.repeat(5) }, pages },
    currentGitHead: head2,
    readContent: reader(repo),
  })
  assert.equal(r1b.detail.source, 'stat-fallback')
  assert.equal(r1b.detail.fallback, true)
  assert.deepEqual(
    r1b.detail.changedTracked,
    ['f0.ts', 'other.txt', '文档/中文 说明.md'],
    '真变更坐实；未改动的页来源经 sha256 澄清；other.txt 不属于任何页（无指纹）= 保留候选判定',
  )
  assert.equal(r1b.detail.clearedCount, paths.length - 3, 'README / f1 / f2 / f3 澄清')
  assert.deepEqual(r1b.detail.unmappedFiles, ['other.txt'])
  assert.equal(r1b.stale.estimated, true)

  // ② HEAD 不动：未提交修改 / 删除 / 改名 / 未跟踪文件与目录
  write(repo, 'f1.ts', 'export const f1 = 1\n')
  rmSync(join(repo, 'f2.ts'))
  renameSync(join(repo, 'f3.ts'), join(repo, 'f3renamed.ts'))
  write(repo, 'src/newFeature.ts', 'export const nf = 1\n')
  write(repo, 'docs2/a.md', 'a\n')
  write(repo, 'docs2/b.md', 'b\n')
  const r2 = await computeWikiStale({ root: repo, manifest: { baseline, pages }, currentGitHead: head2, readContent: reader(repo) })
  assert.equal(r2.detail.source, 'git-diff')
  assert.deepEqual(r2.detail.changedTracked, ['f0.ts', 'f1.ts', '文档/中文 说明.md'])
  assert.deepEqual(r2.detail.addedFiles, ['docs2/a.md', 'docs2/b.md', 'f3renamed.ts', 'src/newFeature.ts'], '改名的新路径 + 未跟踪目录展开为文件清单')
  assert.deepEqual(r2.detail.deletedFiles, ['f2.ts', 'f3.ts'], '删除与改名的旧路径分列')
  assert.deepEqual(r2.detail.affectedPages[1], { id: '01', title: '页 01', changedSources: ['f1.ts'], deletedSources: ['f2.ts', 'f3.ts'], contentConfirmed: true })
  assert.deepEqual(r2.detail.unmappedFiles, ['docs2/a.md', 'docs2/b.md', 'f3renamed.ts', 'src/newFeature.ts'], '新模块 / 未建模依赖进未归入清单')
  assert.deepEqual(r2.stale.files, ['f0.ts', 'f1.ts', 'f2.ts', 'f3.ts', '文档/中文 说明.md'])
})

test('zb58-9 工作区是仓库子目录：剥前缀取工作区相对路径，子目录外变更不进报告', async () => {
  const repo = tmpDir('repo')
  write(repo, 'root.txt', 'root\n')
  write(repo, 'sub/dir/a.ts', 'a\n')
  write(repo, 'sub/dir/f0.ts', 'f0 v1\n')
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'c1')
  const ws = join(repo, 'sub', 'dir')
  assert.equal(git(ws, 'rev-parse', '--show-prefix'), 'sub/dir/', '实测口径：子目录下 --show-prefix 给出工作区前缀')
  const baseline = buildBaseline(ws, ['a.ts', 'f0.ts'])
  const pages = [pageOf(ws, '00', ['a.ts', 'f0.ts'])]
  write(ws, 'f0.ts', 'f0 v2\n')
  write(repo, 'root.txt', 'root changed\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'c2')
  write(repo, 'outside_new.ts', 'new\n')
  const r = await computeWikiStale({ root: ws, manifest: { baseline, pages }, currentGitHead: git(ws, 'rev-parse', 'HEAD'), readContent: reader(ws) })
  assert.equal(r.detail.source, 'git-diff')
  assert.deepEqual(r.detail.changedTracked, ['f0.ts'])
  assert.deepEqual([r.detail.addedFiles, r.detail.deletedFiles, r.detail.unmappedFiles], [[], [], []])
  assert.deepEqual(r.stale, { files: ['f0.ts'], estimated: false })
})

// ==================== 经服务面（repoWiki:get） ====================

/** 顺序脚本 SSE：请求 1 = 大纲 JSON、后续 = 页面 md（脚本尽 = 重复末项）；计数供「零 LLM」断言 */
async function startScriptedSse(scripts: string[]): Promise<{ server: Server; port: number; requests: () => number }> {
  let count = 0
  const server: Server = createServer((req, res) => {
    let idx = 0
    req.on('data', () => undefined)
    req.on('end', () => {
      idx = Math.min(count, scripts.length - 1)
      count++
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: scripts[idx] } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
          `data: [DONE]\n\n`,
      )
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: (server.address() as { port: number }).port, requests: () => count }
}

async function waitForRepoWikiDone(pushes: PushMessage[], runId: string): Promise<RepoWikiPush> {
  const deadline = Date.now() + 15_000
  for (;;) {
    const p = pushes
      .filter((m) => m.topic === 'push:repo-wiki')
      .map((m) => m.payload as RepoWikiPush)
      .filter((x) => x.runId === runId && (x.step === 'done' || x.step === 'error' || x.step === 'aborted'))
      .at(-1)
    if (p) {
      if (p.step !== 'done') throw new Error(`RepoWiki 生成未完成：${p.step} ${p.error ?? p.message}`)
      return p
    }
    if (Date.now() > deadline) throw new Error('等待 RepoWiki done 超时')
    await new Promise((r) => setTimeout(r, 25))
  }
}

const CONFIG = (port: number): string =>
  `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' }, modelPool: { endpoints: [{ id: 'live-ep', baseUrl: 'http://127.0.0.1:${port}', model: 'm-live', keyEnv: 'CAR_ZB58_KEY' }], probe: { enabled: false } } }\n`

const OUTLINE = JSON.stringify([
  { id: '00', title: '总览', files: ['README.md', 'car.config.ts'], focus: '' },
  { id: '01', title: '实现', files: ['src/app.ts'], focus: '' },
])
const PAGE_MD = '# 页面\n\n（生成内容）\n'

function withKey<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.CAR_ZB58_KEY
  process.env.CAR_ZB58_KEY = 'sk-zb58-loopback-test' // secrets-scan:allow dummy loopback endpoint credential (fixture, not a real key)
  return fn().finally(() => {
    if (prev === undefined) delete process.env.CAR_ZB58_KEY
    else process.env.CAR_ZB58_KEY = prev
  })
}

test('zb58-10 经服务面（非 git 工作区）：真实变更 / touch 澄清 / 新增进未归入 / 删除分列；零 LLM · 零写盘 · 零落链', () =>
  withKey(async () => {
    const sse = await startScriptedSse([OUTLINE, PAGE_MD])
    const userData = tmpDir('ud')
    const root = tmpDir('ws')
    write(root, 'car.config.ts', CONFIG(sse.port))
    write(root, 'README.md', '# demo\n')
    write(root, 'src/app.ts', 'export const app = 1\n')
    const svc = createHostService({ userDataDir: userData })
    const pushes: PushMessage[] = []
    svc.onPush((m) => pushes.push(m))
    try {
      const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
      const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
      const g = (await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId: sess.sessionId })) as { runId: string }
      await waitForRepoWikiDone(pushes, g.runId)
      const manifestFile = join(userData, 'repo-wiki', ws.id, 'manifest.json')
      const manifestBytes = readFileSync(manifestFile)
      const raw = JSON.parse(manifestBytes.toString('utf8')) as RepoWikiManifestDTO
      assert.equal(raw.stale, undefined, 'stale 不持久化')
      assert.equal(raw.staleDetail, undefined, 'staleDetail 不持久化')
      const llmCalls = sse.requests()
      const chainEvents = () => pushes.filter((m) => m.topic === 'push:session-event').length
      const get = async (): Promise<RepoWikiManifestDTO> => {
        const before = chainEvents()
        const m = (await svc.dispatch('repoWiki:get', { workspaceId: ws.id })) as RepoWikiManifestDTO
        assert.equal(chainEvents(), before, 'repoWiki:get 零落链')
        return m
      }

      const m0 = await get()
      assert.deepEqual(m0.stale, { files: [], estimated: true }, '刚生成 = 零滞后（估算口径标记与非 git 基线一致）')
      assert.deepEqual(m0.staleDetail, {
        source: 'stat-fallback',
        changedTracked: [],
        addedFiles: [],
        deletedFiles: [],
        affectedPages: [],
        unmappedFiles: [],
        missingPageSources: false,
        missingPageSourceCount: 0,
        clearedCount: 0,
      })

      write(root, 'README.md', '# demo changed\n')
      touch(root, 'car.config.ts')
      const m1 = await get()
      assert.deepEqual(m1.stale?.files, ['README.md'], 'touch 不报、真实变更才报')
      assert.deepEqual(m1.staleDetail?.changedTracked, ['README.md'])
      assert.equal(m1.staleDetail?.clearedCount, 1, 'car.config.ts 仅 mtime 变——sha256 澄清')
      assert.deepEqual(m1.staleDetail?.affectedPages, [{ id: '00', title: '总览', changedSources: ['README.md'], deletedSources: [], contentConfirmed: true }])

      write(root, 'newfile.ts', 'export const nf = 1\n')
      const m2 = await get()
      assert.deepEqual(m2.staleDetail?.addedFiles, ['newfile.ts'])
      assert.deepEqual(m2.staleDetail?.unmappedFiles, ['newfile.ts'], '新增文件 = 地图外覆盖缺口')
      assert.deepEqual(m2.stale?.files, ['README.md'], '新增文件不计入滞后数')

      rmSync(join(root, 'src', 'app.ts'))
      const m3 = await get()
      assert.deepEqual(m3.staleDetail?.deletedFiles, ['src/app.ts'])
      assert.deepEqual(m3.staleDetail?.affectedPages, [
        { id: '00', title: '总览', changedSources: ['README.md'], deletedSources: [], contentConfirmed: true },
        { id: '01', title: '实现', changedSources: [], deletedSources: ['src/app.ts'], contentConfirmed: false },
      ])
      assert.deepEqual(m3.stale?.files, ['README.md', 'src/app.ts'], '删除也是滞后事实')

      assert.equal(sse.requests(), llmCalls, '全程零 LLM 请求')
      assert.deepEqual(readFileSync(manifestFile), manifestBytes, 'manifest.json 字节不变（零写盘）')
    } finally {
      svc.dispose()
      await new Promise<void>((r) => serverClose(sse.server, r))
    }
  }))

function serverClose(server: Server, cb: () => void): void {
  server.close(() => cb())
}

test('zb58-11 经服务面（git 工作区）：提交前移后只报真实变更文件，口径标 git-diff', () =>
  withKey(async () => {
    const sse = await startScriptedSse([OUTLINE, PAGE_MD])
    const userData = tmpDir('ud')
    const repo = tmpDir('repo')
    write(repo, 'car.config.ts', CONFIG(sse.port))
    write(repo, 'README.md', '# demo\n')
    write(repo, 'src/app.ts', 'export const app = 1\n')
    git(repo, 'init', '-q')
    git(repo, 'add', '-A')
    git(repo, 'commit', '-q', '-m', 'c1')
    const head1 = git(repo, 'rev-parse', 'HEAD')
    const svc = createHostService({ userDataDir: userData })
    const pushes: PushMessage[] = []
    svc.onPush((m) => pushes.push(m))
    try {
      const ws = (await svc.dispatch('workspace:register', { path: repo })) as WorkspaceInfo
      const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
      const g = (await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId: sess.sessionId })) as { runId: string }
      await waitForRepoWikiDone(pushes, g.runId)
      const raw = JSON.parse(readFileSync(join(userData, 'repo-wiki', ws.id, 'manifest.json'), 'utf8')) as RepoWikiManifestDTO
      assert.equal(raw.baseline?.gitHead, head1, 'git 仓生成时基线记录 HEAD')
      assert.equal(raw.baseline?.estimated, false)

      const m0 = (await svc.dispatch('repoWiki:get', { workspaceId: ws.id })) as RepoWikiManifestDTO
      assert.equal(m0.staleDetail?.source, 'git-diff')
      assert.deepEqual(m0.stale, { files: [], estimated: false })

      write(repo, 'README.md', '# demo changed\n')
      git(repo, 'add', '-A')
      git(repo, 'commit', '-q', '-m', 'c2')
      const m1 = (await svc.dispatch('repoWiki:get', { workspaceId: ws.id })) as RepoWikiManifestDTO
      assert.equal(m1.staleDetail?.source, 'git-diff')
      assert.deepEqual(m1.stale?.files, ['README.md'], '提交前移后只报真实变更（旧口径报全语料 3 个）')
      assert.equal(staleBaseline(raw.baseline!, git(repo, 'rev-parse', 'HEAD'), repo).files.length, 3, '对照：旧口径会把 3 个语料文件全报')
      assert.deepEqual(m1.staleDetail?.changedTracked, ['README.md'])
      assert.deepEqual(m1.staleDetail?.unmappedFiles, [])
      assert.deepEqual(m1.staleDetail?.affectedPages, [{ id: '00', title: '总览', changedSources: ['README.md'], deletedSources: [], contentConfirmed: true }])
    } finally {
      svc.dispose()
      await new Promise<void>((r) => serverClose(sse.server, r))
    }
  }))

// ==================== 语料面兜底（git 盲区 / 未入语料清单） ====================

test('zb58-12 生成时未入语料的文件（baseline.skipped）不算新增：预算跳过 / 规则拒绝的文件不会一生成就被报成「地图外新增」', async () => {
  const root = tmpDir('ws')
  write(root, 'f1.ts', 'f1\n')
  write(root, 'skipped-old.txt', '预算跳过\n')
  write(root, 'denied-old.log', '规则拒绝\n')
  // 传入顺序刻意乱序——skipped 落基线须排序（确定性）
  const baseline = buildBaseline(root, ['f1.ts'], ['skipped-old.txt', 'denied-old.log'])
  assert.deepEqual(baseline.skipped, ['denied-old.log', 'skipped-old.txt'], 'skipped 排序落基线')
  assert.equal('skipped' in buildBaseline(root, ['f1.ts']), false, '无此类文件 = 键缺席（不带空数组——存量 manifest 形态不变）')
  const pages = [pageOf(root, '00', ['f1.ts'])]
  const compute = () => computeWikiStale({ root, manifest: { baseline, pages }, currentGitHead: null, readContent: reader(root) })
  const r0 = await compute()
  assert.deepEqual([r0.detail.addedFiles, r0.detail.unmappedFiles, r0.stale.files], [[], [], []], '刚生成 = 零滞后零新增')

  write(root, 'skipped-old.txt', '预算跳过（已改）\n')
  assert.deepEqual((await compute()).detail.changedTracked, [], '未入语料的文件不参与滞后对比（它本来就没进 wiki）')

  // git 路径同口径：暂存新增（A ）与未跟踪（??）指向生成时已在盘的文件（基线键 / skipped）→ 不算新增
  const staged: GitExec = (args) => {
    const a = args.join(' ')
    if (a.startsWith('rev-parse')) return '\n'
    if (a.startsWith('diff')) return ''
    return 'A  f1.ts\0?? skipped-old.txt\0A  denied-old.log\0'
  }
  const rGit = await computeWikiStale({
    root,
    manifest: { baseline: { ...baseline, gitHead: 'base000', estimated: false }, pages },
    currentGitHead: 'head999',
    readContent: reader(root),
    exec: staged,
  })
  assert.deepEqual(
    [rGit.detail.source, rGit.detail.addedFiles, rGit.detail.unmappedFiles],
    ['git-diff', [], []],
    'git 报「新增」但生成时已在盘 → 不是新增（known = 基线键 ∪ skipped）',
  )

  write(root, 'brand-new.ts', 'new\n')
  const r2 = await compute()
  assert.deepEqual(r2.detail.addedFiles, ['brand-new.ts'], '生成之后才出现的文件才是新增')
  assert.deepEqual(r2.detail.unmappedFiles, ['brand-new.ts'])
})

test('zb58-13 工作区是上层仓库里被 .gitignore 忽略的目录：git 全盲也不漏报（语料面对拍兜底；口径仍标 git-diff）', async () => {
  const repo = tmpDir('repo')
  write(repo, '.gitignore', 'ws/\n')
  write(repo, 'root.txt', 'root\n')
  const ws = join(repo, 'ws')
  write(ws, 'f1.ts', 'f1 v1\n')
  write(ws, 'g.ts', 'g\n')
  git(repo, 'init', '-q')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'c1')
  const head1 = git(ws, 'rev-parse', 'HEAD')
  const baseline = buildBaseline(ws, ['f1.ts', 'g.ts'])
  assert.equal(baseline.gitHead, head1, '上层仓库的 HEAD 成为该工作区的 git 基线')
  assert.equal(git(ws, 'status', '--porcelain=v1', '-z', '--untracked-files=normal'), '', '前提：git 对被忽略的工作区全盲')
  const pages: RepoWikiPageDTO[] = [pageOf(ws, '00', ['f1.ts']), { id: '01', title: '页 01', chars: 1, files: ['g.ts'], focus: '', sources: [] }]
  write(ws, 'f1.ts', 'f1 v2\n') // 有指纹 → sha256 坐实
  write(ws, 'g.ts', 'g changed\n') // 无指纹 → stats 候选保留
  write(ws, 'new.txt', 'new\n')
  const r = await computeWikiStale({ root: ws, manifest: { baseline, pages }, currentGitHead: head1, readContent: reader(ws) })
  assert.equal(r.detail.source, 'git-diff')
  assert.deepEqual(r.detail.changedTracked, ['f1.ts', 'g.ts'], 'git 一个都看不到——靠语料面 stats 对拍报出')
  assert.deepEqual(r.detail.addedFiles, ['new.txt'], '新增文件同样来自 scan 面')
  assert.deepEqual(
    r.detail.affectedPages.map((p) => [p.id, p.changedSources, p.contentConfirmed]),
    [
      ['00', ['f1.ts'], true],
      ['01', ['g.ts'], false],
    ],
  )
  assert.deepEqual(r.stale, { files: ['f1.ts', 'g.ts'], estimated: false })
})

test('zb58-14 经服务面：生成时超字符预算被跳过的文件随基线记 skipped——刚生成不报假新增', () =>
  withKey(async () => {
    const sse = await startScriptedSse([OUTLINE, PAGE_MD])
    const userData = tmpDir('ud')
    const root = tmpDir('ws')
    write(root, 'car.config.ts', CONFIG(sse.port))
    write(root, 'README.md', '# demo\n')
    write(root, 'aaa-big.txt', 'x'.repeat(61_000)) // 排在 car.config.ts 之前——读完后字符预算用尽
    const svc = createHostService({ userDataDir: userData })
    const pushes: PushMessage[] = []
    svc.onPush((m) => pushes.push(m))
    try {
      const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
      const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
      const g = (await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId: sess.sessionId })) as { runId: string }
      await waitForRepoWikiDone(pushes, g.runId)
      const scanNarrative = pushes
        .filter((m) => m.topic === 'push:session-event')
        .map((m) => (m.payload as { event: { kind: string; payload: unknown } }).event)
        .find((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'repo-wiki/scan')
      assert.equal((scanNarrative!.payload as { budgetSkipped: number }).budgetSkipped, 1, '前提：car.config.ts 因字符预算被跳过')
      const m0 = (await svc.dispatch('repoWiki:get', { workspaceId: ws.id })) as RepoWikiManifestDTO
      assert.deepEqual(m0.baseline?.skipped, ['car.config.ts'], '被跳过的文件随基线记录')
      assert.deepEqual(m0.stale?.files, [])
      assert.deepEqual(m0.staleDetail?.addedFiles, [], '刚生成不报假新增')
      assert.deepEqual(m0.staleDetail?.unmappedFiles, [])
      write(root, 'newfile.ts', 'new\n')
      const m1 = (await svc.dispatch('repoWiki:get', { workspaceId: ws.id })) as RepoWikiManifestDTO
      assert.deepEqual(m1.staleDetail?.addedFiles, ['newfile.ts'], '生成之后新增的照报')
    } finally {
      svc.dispose()
      await new Promise<void>((r) => serverClose(sse.server, r))
    }
  }))
