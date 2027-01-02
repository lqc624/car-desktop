/**
 * OR-B3 · git 证据面（zb81；清单 H16 = Q-OR-7 裁「立项最小」——基线 HEAD / 读时纯计算不落链；2027-01-02 用户令「开工」）
 *
 * 设计：《Orca多Agent开发环境借鉴与CAR立项方案-2026-12-30》§5 OR-B3 设计契约 + 验收 1~6 + §8.1 裁决。
 * 修的盲区：链盘对账只盖 fs_write / fs_delete，bash / 浏览器 / 进程外写的改动不可见。
 *
 * 四层判据：
 *  - 纯函数（无 git）：最终 argv 纪律 / env 白名单 / porcelain → 条目映射 / diff 拆段 / doctor 行文案；
 *  - 注入 runner（有 .git 目录、不跑真 git）：调用纪律（子命令白名单、加固旗标、status / diff 跑在 index 临时副本上、
 *    副本用完即删）/ 脱敏 / 封顶 / git 失败 fail-visible / HEAD 未生 / 坏 HEAD / status 截断拒半份 / includeDiff=false /
 *    filter 驱动在场即拒（status / diff 会执行 clean filter——一次会执行命令的调用都不发）；
 *  - 真 git（独立临时仓库，ASCII 目录、不清理；git 缺席则 skip——本机 2.36.1.windows.1 在位）：核心注入用例
 *    （bash 式直写不入 fs 账本但入 git 面）/ 范围 = 工作区子树 + 路径剥前缀 + 非 ASCII 原样 / **仓库 `.git/` 零写入**
 *    （实测 `git --no-optional-locks diff HEAD` 仍回写 index——本面靠临时副本兜住）/ 未生仓 / 真 diff 脱敏 /
 *    **filter 向量实证**（对照：裸 `git status` 真会执行本地配置的 clean filter；本面拒绝且命令未跑）；
 *  - 宿主接线：doctor:run 出行（非 git 工作区不出行 = 空态零漂移）+ workspace:git-evidence IPC + 静态门。
 *
 * 红绿对拍：HEAD 上 gitEvidence.ts / shared/git-evidence.ts 不存在 → 整文件 ERR_MODULE_NOT_FOUND（纯红）；
 * 抽取 findGitDir 的回归由既有 zb58（LX-2）与 lxB（peekGitHead）承担——它们必须仍绿。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { summarizeChainDiskRecon, summarizeGitEvidence } from '../src/host-core/doctor.ts'
import {
  GIT_DIFF_READ_MAX_BYTES,
  GIT_EVIDENCE_SUBCOMMANDS,
  GIT_LOCAL_FILTER_REASON,
  GIT_SMALL_MAX_BYTES,
  GIT_STATUS_MAX_BYTES,
  GitCommandError,
  collectGitEvidence,
  defaultGitRun,
  gitEnv,
  gitEvidenceArgs,
  gitFileKind,
  gitFilesFromPorcelain,
  gitStaged,
  hasLocalFilterDriver,
  type GitRun,
  type GitRunOutcome,
} from '../src/host-core/gitEvidence.ts'
import { collectChainDiskRecon } from '../src/host-core/reconciliation.ts'
import { findGitDir, peekGitHead } from '../src/host-core/repoWikiChangeMap.ts'
import { createHostService, type HostService } from '../src/host-core/service.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import { GIT_DIFF_MAX_CHARS, GIT_FILES_MAX, GIT_EVIDENCE_KIND_LABEL, sortGitEvidenceFiles, splitUnifiedDiff } from '../src/shared/git-evidence.ts'
import type { GitEvidenceDTO, GitEvidenceFileDTO, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const tmp = (label: string): string => mkdtempSync(join(tmpdir(), `car-zb81-${label}-`))

/** 假密钥靶料：拼接构造（扫描器不按单字面量命中）；本行带 allow 标记双保险 */
const FAKE_KEY = ['AKIA', 'IOSFODNN7', 'EXAMPLE'].join('') // secrets-scan:allow
const FAKE_KEY_MASKED = ['AKIA', '****', 'MPLE'].join('')

const out = (s: string, truncated = false): GitRunOutcome => ({ stdout: Buffer.from(s, 'utf8'), truncated })

interface Recorded {
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  maxBytes: number
}

type Responder = (call: Recorded) => GitRunOutcome | Promise<GitRunOutcome>

const subOf = (args: readonly string[]): string => args.find((a) => GIT_EVIDENCE_SUBCOMMANDS.includes(a)) ?? ''

/** 注入 runner：按「子命令 + 关键参数」路由；未路由 = 测试 bug（抛错让用例红） */
function makeRun(routes: Array<{ match: (c: Recorded) => boolean; respond: Responder }>): { run: GitRun; calls: Recorded[] } {
  const calls: Recorded[] = []
  const run: GitRun = async (args, cwd, env, maxBytes) => {
    const call = { args: [...args], cwd, env, maxBytes }
    calls.push(call)
    const r = routes.find((x) => x.match(call))
    if (!r) throw new Error(`未路由的调用：${args.join(' ')}`)
    return r.respond(call)
  }
  return { run, calls }
}

const isMeta = (c: Recorded): boolean => subOf(c.args) === 'rev-parse' && c.args.includes('--show-prefix')
const isHead = (c: Recorded): boolean => subOf(c.args) === 'rev-parse' && c.args.includes('HEAD')
const isSym = (c: Recorded): boolean => subOf(c.args) === 'symbolic-ref'
const isStatus = (c: Recorded): boolean => subOf(c.args) === 'status'
const isDiff = (c: Recorded): boolean => subOf(c.args) === 'diff'
const isConfig = (c: Recorded): boolean => subOf(c.args) === 'config'

/** 有 `.git` 目录（含一份假 index）的临时工作区——findGitDir 只看存在性，不需要真 git；prefix = 仓库内子目录作工作区 */
function fakeRepo(prefix = ''): string {
  const root = tmp('fake')
  mkdirSync(join(root, '.git'), { recursive: true })
  writeFileSync(join(root, '.git', 'index'), 'IDX-CONTENT', 'utf8')
  writeFileSync(join(root, 'a.txt'), 'a\n', 'utf8')
  if (!prefix) return root
  const sub = join(root, prefix)
  mkdirSync(sub, { recursive: true })
  return sub
}

function standardRoutes(overrides: Partial<Record<'meta' | 'head' | 'sym' | 'config' | 'status' | 'diff', Responder>> = {}): Array<{ match: (c: Recorded) => boolean; respond: Responder }> {
  const o = {
    meta: () => out('\n.git/index\n'),
    head: () => out('a5dc980e03bf\n'),
    sym: () => {
      throw new Error('symbolic-ref 不应被调用')
    },
    // 仓库本地配置键名：含 filter 子节但无命令键（required 无害）——缺省夹具 = 无 filter 驱动
    config: () => out('core.repositoryformatversion\0filter.lfs.required\0'),
    status: () => out(' M a.txt\0?? notes/\0'),
    diff: () => out('diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n'),
    ...overrides,
  }
  return [
    { match: isMeta, respond: o.meta },
    { match: isHead, respond: o.head },
    { match: isSym, respond: o.sym },
    { match: isConfig, respond: o.config },
    { match: isStatus, respond: o.status },
    { match: isDiff, respond: o.diff },
  ]
}

const gitAvailable = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
const gitTest = gitAvailable ? test : test.skip

/** 真 git 夹具（zb58 同款隔离：进程外用户全局 / 系统配置不参与） */
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(tmpdir(), 'car-zb81-no-such-gitconfig'),
  GIT_AUTHOR_NAME: 'zb81',
  GIT_AUTHOR_EMAIL: 'zb81@example.invalid',
  GIT_COMMITTER_NAME: 'zb81',
  GIT_COMMITTER_EMAIL: 'zb81@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
}
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}
function put(root: string, rel: string, content: string): void {
  const abs = join(root, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf8')
}
/** `.git/` 全树指纹（文件名 + 内容 sha256）——「仓库零写入」判据 */
function gitDirFingerprint(root: string): string {
  const lines: string[] = []
  const walk = (abs: string): void => {
    for (const e of readdirSync(abs, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(abs, e.name)
      if (e.isDirectory()) walk(p)
      else lines.push(`${relative(root, p)}:${createHash('sha256').update(readFileSync(p)).digest('hex')}`)
    }
  }
  walk(join(root, '.git'))
  return lines.join('\n')
}

// ———————— 纯函数 ————————

test('B3-1 gitEvidenceArgs：--no-optional-locks 恒最前 → 加固旗标（关 fsmonitor / 路径不转义）→ 子命令', () => {
  assert.deepEqual(gitEvidenceArgs(['status', '--porcelain=v1']), [
    '--no-optional-locks',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.quotepath=false',
    'status',
    '--porcelain=v1',
  ])
  assert.equal(gitEvidenceArgs(['diff', 'HEAD'])[0], '--no-optional-locks')
})

test('B3-2 gitEnv：继承 env 剥全部 GIT_*（环境改道一律不认），只注 GIT_OPTIONAL_LOCKS=0 与显式受控键', () => {
  const base = {
    PATH: '/usr/bin',
    GIT_DIR: '/elsewhere/.git',
    GIT_WORK_TREE: '/elsewhere',
    GIT_EXTERNAL_DIFF: 'evil.sh',
    GIT_CONFIG_COUNT: '1',
    GIT_INDEX_FILE: '/elsewhere/index',
    GIT_OPTIONAL_LOCKS: '1',
  }
  const env = gitEnv(base, { GIT_INDEX_FILE: '/tmp/copy' })
  assert.equal(env.PATH, '/usr/bin')
  assert.deepEqual(
    Object.keys(env).filter((k) => k.startsWith('GIT_')).sort(),
    ['GIT_INDEX_FILE', 'GIT_OPTIONAL_LOCKS'],
  )
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0', '环境里的 GIT_OPTIONAL_LOCKS=1 被受控值压掉')
  assert.equal(env.GIT_INDEX_FILE, '/tmp/copy')
  assert.equal(env.GIT_DIR, undefined)
  assert.equal(env.GIT_EXTERNAL_DIFF, undefined)
})

test('B3-3 gitFilesFromPorcelain：XY → 三列（kind / staged / orig）、剥仓库前缀、前缀外丢弃、未跟踪垫底', () => {
  const z = '\0'
  const raw = [
    ' M a.txt',
    'MM both.txt',
    'A  new.txt',
    'D  gone.txt',
    ' D unstaged-del.txt',
    'R  renamed.txt' + z + 'old-name.txt',
    'UU conflict.txt',
    'AA both-added.txt',
    '?? untracked/',
    '?? b.txt',
  ].join(z) + z
  const files = gitFilesFromPorcelain(raw, '')
  assert.deepEqual(
    files.map((f) => `${f.xy} ${f.path} ${f.kind} ${f.staged ? 'S' : '-'}`),
    [
      ' M a.txt modified -',
      'AA both-added.txt unmerged S',
      'MM both.txt modified S',
      'UU conflict.txt unmerged S',
      'D  gone.txt deleted S',
      'A  new.txt added S',
      'R  renamed.txt renamed S',
      ' D unstaged-del.txt deleted -',
      '?? b.txt untracked -',
      '?? untracked/ untracked -',
    ],
  )
  assert.equal(files.find((f) => f.path === 'renamed.txt')?.orig, 'old-name.txt')
  const sub = gitFilesFromPorcelain([' M sub/x.txt', '?? sub/y.txt', ' M outside.txt', '?? outside-too.txt'].join(z) + z, 'sub/')
  assert.deepEqual(sub.map((f) => f.path), ['x.txt', 'y.txt'], '工作区是仓库子目录：剥前缀成工作区相对；前缀外条目丢弃（pathspec 已限，防御性）')
  assert.equal(gitFileKind('??'), 'untracked')
  assert.equal(gitStaged('??'), false)
  assert.equal(gitStaged(' M'), false)
  assert.equal(gitStaged('M '), true)
  for (const k of ['modified', 'added', 'deleted', 'renamed', 'copied', 'untracked', 'unmerged'] as const) assert.ok(GIT_EVIDENCE_KIND_LABEL[k].length > 0)
  assert.deepEqual(sortGitEvidenceFiles([{ path: 'b', kind: 'untracked' }, { path: 'z', kind: 'modified' }, { path: 'a', kind: 'untracked' }] as GitEvidenceFileDTO[]).map((f) => f.path), ['z', 'a', 'b'])
})

test('B3-4 splitUnifiedDiff：按 diff --git 头拆段、键取 b/ 侧路径、引号包裹路径原样作键', () => {
  const d = [
    'diff --git a/a.txt b/a.txt',
    'index 111..222 100644',
    '--- a/a.txt',
    '+++ b/a.txt',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    'diff --git "a/sp ace.txt" "b/sp ace.txt"',
    '--- /dev/null',
    '+++ b/sp ace.txt',
    '+x',
    '',
  ].join('\n')
  const s = splitUnifiedDiff(d)
  assert.equal(s.length, 2)
  assert.equal(s[0]!.path, 'a.txt')
  assert.ok(s[0]!.text.startsWith('diff --git a/a.txt b/a.txt\n'))
  assert.ok(s[0]!.text.endsWith('+b'))
  assert.equal(s[1]!.path, 'sp ace.txt')
  assert.deepEqual(splitUnifiedDiff(''), [])
})

test('B3-5 summarizeGitEvidence：非 git 不出行 / 不可用红行 / 干净 / 改动计数 / 未生 / 截断标注', () => {
  assert.equal(summarizeGitEvidence({ state: 'not-git' }), null, '非 git 工作区不出行（医生面与现状逐字节一致）')
  const bad = summarizeGitEvidence({ state: 'unavailable', reason: 'git status 失败（exit 128）：fatal: not a git repository' })
  assert.equal(bad?.ok, false)
  assert.match(bad!.detail, /git 证据面不可用：.*not a git repository/)
  const clean = summarizeGitEvidence({ state: 'ok', head: 'abc123def456', unborn: false, files: [], filesTruncated: false, diff: '', diffTruncated: false, redactedCount: 0 })
  assert.equal(clean?.ok, true)
  assert.match(clean!.detail, /HEAD abc123def456 · 工作区无未提交改动.*基线 HEAD/)
  const f = (path: string, kind: GitEvidenceFileDTO['kind']): GitEvidenceFileDTO => ({ path, xy: '', kind, staged: false })
  const dirty = summarizeGitEvidence({
    state: 'ok',
    head: 'abc123def456',
    unborn: false,
    files: [f('a', 'modified'), f('b', 'added'), f('c', 'untracked'), f('d', 'untracked'), f('e', 'untracked')],
    filesTruncated: true,
    diff: '',
    diffTruncated: true,
    redactedCount: 2,
  })
  assert.equal(dirty?.ok, true, '有未提交改动 = 陈述事实，不是红行')
  assert.match(dirty!.detail, /HEAD abc123def456 · 2 已跟踪改动 · 3 未跟踪 · 清单超 2000 条截断 · diff 截断/)
  assert.doesNotMatch(dirty!.detail, /\ba\b|redactedCount|2 处/, '值不打印：路径 / 脱敏计数不进行医面')
  const unborn = summarizeGitEvidence({ state: 'ok', head: null, unborn: true, files: [f('n', 'untracked')], filesTruncated: false, diff: '', diffTruncated: false, redactedCount: 0 })
  assert.match(unborn!.detail, /HEAD 未生（仓库无提交，无基线可比——不出 diff） · 0 已跟踪改动 · 1 未跟踪/)
})

test('B3-6 非 git 工作区零 git 调用（空态零漂移核心）：无 .git = not-git，runner 一次都不被调', async () => {
  const { run, calls } = makeRun(standardRoutes())
  const root = tmp('nongit')
  writeFileSync(join(root, 'a.txt'), 'x', 'utf8')
  assert.equal(findGitDir(root), null)
  assert.deepEqual(await collectGitEvidence(root, { run }), { state: 'not-git' })
  assert.deepEqual(await collectGitEvidence(join(root, 'deep', 'sub'), { run }), { state: 'not-git' })
  assert.equal(calls.length, 0)
})

test('B3-7 findGitDir 抽取回归：目录 / gitdir: 文件（相对 / 绝对）/ 上溯 / 损坏 gitfile = null，peekGitHead 口径不变', () => {
  const repo = tmp('fgd')
  mkdirSync(join(repo, '.git', 'refs', 'heads'), { recursive: true })
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), '0123456789abcdef0123456789abcdef01234567\n', 'utf8')
  const sub = join(repo, 'x', 'y')
  mkdirSync(sub, { recursive: true })
  assert.equal(findGitDir(sub), join(repo, '.git'), '上溯找到目录形态')
  assert.equal(peekGitHead(sub), '0123456789abcdef0123456789abcdef01234567')
  const wt = tmp('wt')
  const real = join(tmp('real'), '.git')
  mkdirSync(real, { recursive: true })
  writeFileSync(join(wt, '.git'), `gitdir: ${real}\n`, 'utf8')
  assert.equal(findGitDir(wt), real, 'gitdir: 绝对路径')
  const wt2 = tmp('wt2')
  const rel2 = join(tmp('rel2'), '.git')
  mkdirSync(rel2, { recursive: true })
  writeFileSync(join(wt2, '.git'), 'gitdir: ../nope/.git\n', 'utf8')
  assert.equal(findGitDir(wt2), resolve(wt2, '../nope/.git'), 'gitdir: 相对路径按所在目录解析')
  const broken = tmp('broken')
  writeFileSync(join(broken, '.git'), 'not a gitfile\n', 'utf8')
  assert.equal(findGitDir(broken), null)
  assert.equal(peekGitHead(broken), null)
  assert.equal(peekGitHead(tmp('none')), null)
})

// ———————— 注入 runner ————————

test('B3-8 调用纪律（核心）：子命令白名单 + 加固旗标 + status/diff 跑在 index 临时副本上 + 副本用完即删', async () => {
  let seenIndex = ''
  const { run, calls } = makeRun(
    standardRoutes({
      status: (c) => {
        seenIndex = readFileSync(c.env.GIT_INDEX_FILE!, 'utf8')
        return out(' M a.txt\0')
      },
    }),
  )
  const root = fakeRepo()
  const before = readFileSync(join(root, '.git', 'index'), 'utf8')
  const r = await collectGitEvidence(root, { run, env: { PATH: process.env.PATH ?? '', GIT_DIR: '/elsewhere' } })
  assert.equal(r.state, 'ok')
  const subs = calls.map((c) => subOf(c.args))
  assert.deepEqual(subs, ['rev-parse', 'rev-parse', 'config', 'status', 'diff'], 'HEAD 解析成功不调 symbolic-ref；filter 检测在 status 之前；includeDiff 缺省 true')
  for (const c of calls) {
    assert.equal(c.args[0], '--no-optional-locks')
    assert.deepEqual(c.args.slice(1, 5), ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false'])
    assert.equal(c.cwd, resolve(root))
    assert.equal(c.env.GIT_DIR, undefined, 'GIT_DIR 环境改道被剥')
    assert.equal(c.env.GIT_OPTIONAL_LOCKS, '0')
    assert.ok(GIT_EVIDENCE_SUBCOMMANDS.includes(subOf(c.args)), `子命令须在白名单：${subOf(c.args)}`)
  }
  const [meta, head, cfg, status, diff] = calls as [Recorded, Recorded, Recorded, Recorded, Recorded]
  assert.deepEqual(meta.args.slice(5), ['rev-parse', '--show-prefix', '--git-path', 'index'])
  assert.deepEqual(head.args.slice(5), ['rev-parse', '--verify', '--short=12', 'HEAD'])
  assert.deepEqual(cfg.args.slice(5), ['config', '--local', '--list', '--name-only', '-z'], '只读形态：仅仓库本地配置、只取名不取值')
  assert.equal(cfg.maxBytes, GIT_SMALL_MAX_BYTES)
  assert.equal(meta.env.GIT_INDEX_FILE, undefined, 'rev-parse 不碰 index')
  assert.equal(cfg.env.GIT_INDEX_FILE, undefined, 'config 检测先于临时副本创建')
  assert.ok(status.args.includes('--untracked-files=normal') && status.args.includes('-z'), '未跟踪目录折叠 + NUL 分隔（非 ASCII 路径原样）')
  assert.deepEqual(status.args.slice(-2), ['--', '.'], 'status 限工作区子树')
  for (const k of ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--relative', 'HEAD']) assert.ok(diff.args.includes(k), `diff 须带 ${k}`)
  assert.deepEqual(diff.args.slice(-2), ['--', '.'], 'diff 限工作区子树')
  assert.equal(status.maxBytes, GIT_STATUS_MAX_BYTES)
  assert.equal(diff.maxBytes, GIT_DIFF_READ_MAX_BYTES)
  assert.equal(meta.maxBytes, GIT_SMALL_MAX_BYTES)
  assert.equal(seenIndex, 'IDX-CONTENT', 'status 读到的是仓库 index 的拷贝')
  const tmpIndex = status.env.GIT_INDEX_FILE!
  assert.ok(tmpIndex.startsWith(resolve(tmpdir())), '临时 index 落系统临时目录')
  assert.ok(!tmpIndex.startsWith(resolve(root)), '临时 index 不落在仓库内')
  assert.equal(diff.env.GIT_INDEX_FILE, tmpIndex, 'status / diff 同一副本')
  assert.ok(existsSync(tmpIndex) === false, '用完即删')
  assert.equal(existsSync(dirname(tmpIndex)), false, '临时目录一并删')
  assert.equal(readFileSync(join(root, '.git', 'index'), 'utf8'), before, '仓库 index 原件不动')
  assert.equal(r.head, 'a5dc980e03bf')
  assert.equal(r.diff, 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n')
  assert.equal(r.files[0]?.xy, ' M', 'porcelain XY 原码（X 索引列 = 空格）')
  assert.equal(r.files[0]?.path, 'a.txt')
  assert.equal(r.files[0]?.kind, 'modified')
})

test('B3-9 出站脱敏（核心）：diff 含密钥 → 遮蔽 + redactedCount，原文不出站；路径不脱敏', async () => {
  const { run } = makeRun(
    standardRoutes({
      status: () => out(' M secret.txt\0'),
      diff: () => out(`diff --git a/secret.txt b/secret.txt\n@@ -1 +1 @@\n+TOKEN=${FAKE_KEY}\n`),
    }),
  )
  const r = (await collectGitEvidence(fakeRepo(), { run })) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.state, 'ok')
  assert.ok(r.redactedCount >= 1)
  assert.ok(!r.diff.includes(FAKE_KEY), '密钥原文不出站')
  assert.ok(r.diff.includes(FAKE_KEY_MASKED), '命中段遮蔽')
  assert.equal(r.files[0]?.path, 'secret.txt')
})

test('B3-10 封顶：diff 超 24000 字截断且标注；字节闸截断同样标注；清单超 2000 条截断', async () => {
  const big = 'x'.repeat(GIT_DIFF_MAX_CHARS + 5000)
  const { run } = makeRun(standardRoutes({ diff: () => out(big) }))
  const r = (await collectGitEvidence(fakeRepo(), { run })) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.diff.length, GIT_DIFF_MAX_CHARS)
  assert.equal(r.diffTruncated, true)
  const { run: run2 } = makeRun(standardRoutes({ diff: () => out('short', true) }))
  const r2 = (await collectGitEvidence(fakeRepo(), { run: run2 })) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r2.diff, 'short')
  assert.equal(r2.diffTruncated, true, '子进程输出触字节闸 = truncated')
  const many = Array.from({ length: GIT_FILES_MAX + 5 }, (_, i) => `?? f${String(i).padStart(5, '0')}.txt\0`).join('')
  const { run: run3 } = makeRun(standardRoutes({ status: () => out(many) }))
  const r3 = (await collectGitEvidence(fakeRepo(), { run: run3 })) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r3.files.length, GIT_FILES_MAX)
  assert.equal(r3.filesTruncated, true)
})

test('B3-11 git 失败 fail-visible：非零退出带 git 原话 / 无法启动 / 超时 → unavailable（禁静默空面）', async () => {
  const failing = makeRun(
    standardRoutes({
      meta: () => {
        throw new GitCommandError(['rev-parse'], 128, null, 'fatal: not a git repository (or any of the parent directories): .git\n')
      },
    }),
  )
  const r = await collectGitEvidence(fakeRepo(), { run: failing.run })
  assert.deepEqual(r, { state: 'unavailable', reason: 'git rev-parse 失败（exit 128）：fatal: not a git repository (or any of the parent directories): .git' })
  assert.equal(summarizeGitEvidence(r)?.ok, false)
  const enoent = makeRun(
    standardRoutes({
      meta: () => {
        throw new GitCommandError(['rev-parse'], null, null, 'spawn git ENOENT')
      },
    }),
  )
  const enoentReason = (await collectGitEvidence(fakeRepo(), { run: enoent.run })) as { reason: string }
  assert.match(enoentReason.reason, /^git rev-parse 失败（signal \?）：spawn git ENOENT$/)
  const timedOut = makeRun(
    standardRoutes({
      diff: () => {
        throw new GitCommandError(['diff'], null, 'SIGTERM', '', true)
      },
    }),
  )
  const t = (await collectGitEvidence(fakeRepo(), { run: timedOut.run })) as { reason: string }
  assert.equal(t.reason, 'git diff 超时（8000ms）')
  const boom = makeRun(standardRoutes({ status: () => JSON.parse('{') as unknown as GitRunOutcome }))
  assert.equal((await collectGitEvidence(fakeRepo(), { run: boom.run })).state, 'unavailable', '非 GitCommandError 的异常同样收成 unavailable 不抛')
})

test('B3-12 HEAD 未生：rev-parse 失败 + symbolic-ref 成功 = unborn（head null、不出 diff、只列未跟踪）', async () => {
  const { run, calls } = makeRun(
    standardRoutes({
      head: () => {
        throw new GitCommandError(['rev-parse'], 128, null, "fatal: Needed a single revision\n")
      },
      sym: () => out('refs/heads/main\n'),
      status: () => out('?? a.txt\0'),
    }),
  )
  const r = (await collectGitEvidence(fakeRepo(), { run })) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.state, 'ok')
  assert.equal(r.unborn, true)
  assert.equal(r.head, null)
  assert.deepEqual(r.files.map((f) => `${f.kind} ${f.path}`), ['untracked a.txt'])
  assert.equal(r.diff, '')
  assert.equal(r.diffTruncated, false)
  assert.deepEqual(calls.map((c) => subOf(c.args)), ['rev-parse', 'rev-parse', 'symbolic-ref', 'config', 'status'], 'unborn 不跑 diff（status 同样会执行 filter，检测照跑）')
  const row = summarizeGitEvidence(r)!
  assert.equal(row.ok, true)
  assert.match(row.detail, /HEAD 未生/)
})

test('B3-13 坏 HEAD：rev-parse 与 symbolic-ref 都失败 → unavailable（带 rev-parse 原话）', async () => {
  const { run, calls } = makeRun(
    standardRoutes({
      head: () => {
        throw new GitCommandError(['rev-parse'], 128, null, 'fatal: bad object HEAD\n')
      },
      sym: () => {
        throw new GitCommandError(['symbolic-ref'], 1, null, '')
      },
    }),
  )
  const r = (await collectGitEvidence(fakeRepo(), { run })) as { state: string; reason: string }
  assert.equal(r.state, 'unavailable')
  assert.match(r.reason, /rev-parse 失败（exit 128）：fatal: bad object HEAD/)
  assert.equal(calls.length, 3, 'status / diff 不再跑')
})

test('B3-14 status 输出截断 → unavailable（拒出半份清单）；HEAD 解析结果非 sha → unavailable', async () => {
  const { run } = makeRun(standardRoutes({ status: () => out(' M a.txt\0 M b', true) }))
  const r = (await collectGitEvidence(fakeRepo(), { run })) as { state: string; reason: string }
  assert.equal(r.state, 'unavailable')
  assert.match(r.reason, /git status 输出超过上限/)
  const { run: run2 } = makeRun(standardRoutes({ head: () => out('not-a-sha\n') }))
  const r2 = (await collectGitEvidence(fakeRepo(), { run: run2 })) as { state: string; reason: string }
  assert.equal(r2.state, 'unavailable')
  assert.match(r2.reason, /HEAD 解析结果不是 sha：not-a-sha/)
})

test('B3-15 includeDiff=false（doctor 路径）：不跑 diff 子进程、diff 空串不截断；工作区是子目录时前缀 / 路径口径正确', async () => {
  let seenIndex = ''
  const { run, calls } = makeRun(
    standardRoutes({
      meta: (c) => out(`sub/\n${join(c.cwd, '..', '.git', 'index')}\n`),
      status: (c) => {
        seenIndex = readFileSync(c.env.GIT_INDEX_FILE!, 'utf8')
        return out(' M sub/x.txt\0?? sub/new/\0')
      },
    }),
  )
  const sub = fakeRepo('sub')
  const r = (await collectGitEvidence(sub, { run, includeDiff: false })) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.deepEqual(calls.map((c) => subOf(c.args)), ['rev-parse', 'rev-parse', 'config', 'status'])
  assert.equal(r.diff, '')
  assert.equal(r.diffTruncated, false)
  assert.equal(r.redactedCount, 0)
  assert.deepEqual(r.files.map((f) => f.path), ['x.txt', 'new/'], '条目路径 = 工作区相对（剥仓库前缀）')
  assert.equal(seenIndex, 'IDX-CONTENT', '子目录工作区：index 路径按 .. 相对 cwd 解析并拷贝')
})

test('B3-16 index 缺席（空索引）：不拷贝、GIT_INDEX_FILE 指向不存在的副本——与 git 自身口径一致', async () => {
  const { run, calls } = makeRun(standardRoutes({ meta: () => out('\n.git/index\n') }))
  const root = fakeRepo()
  unlinkSync(join(root, '.git', 'index'))
  const r = await collectGitEvidence(root, { run })
  assert.equal(r.state, 'ok')
  assert.equal(existsSync(calls.find(isStatus)!.env.GIT_INDEX_FILE!), false, '副本不凭空造')
})

test('B3-25 hasLocalFilterDriver：只认仓库本地配置里的 clean / smudge / process 命令键；required 等无害键、非 filter 节、尾缀不符不算', () => {
  assert.equal(hasLocalFilterDriver(''), false)
  assert.equal(hasLocalFilterDriver('core.repositoryformatversion\0core.filemode\0'), false)
  assert.equal(hasLocalFilterDriver('filter.lfs.required\0filter.lfs.cleandot\0'), false, 'required 不是命令键')
  for (const k of ['filter.lfs.clean', 'filter.lfs.smudge', 'filter.lfs.process', 'filter.a.b.clean', 'filter.x.CLEAN']) {
    assert.equal(hasLocalFilterDriver(`core.bare=false\0${k}\0user.name=x`), true, k)
  }
  for (const k of ['core.filter.x.clean', 'filter.x.clean.tmp', 'diff.external', 'core.fsmonitor']) {
    assert.equal(hasLocalFilterDriver(`${k}\0`), false, k)
  }
})

test('B3-26 filter 驱动在场即拒（核心加固）：本地配置定义 filter 命令 → unavailable 带原因，status / diff 一次都不发；config 触闸同拒；git config 自身失败带原话', async () => {
  const { run, calls } = makeRun(standardRoutes({ config: () => out('core.bare=false\0filter.evil.clean\0') }))
  const r = await collectGitEvidence(fakeRepo(), { run })
  assert.equal(r.state, 'unavailable')
  assert.match((r as { reason: string }).reason, /^仓库本地 git 配置定义了 filter 驱动（clean \/ smudge \/ process 可指向任意命令，status \/ diff 会执行它）——证据面拒绝出证$/)
  assert.deepEqual(calls.map((c) => subOf(c.args)), ['rev-parse', 'rev-parse', 'config'], '在场即拒：status / diff 一次都不发（不执行仓库可配置命令）')
  assert.equal(calls.every((c) => c.env.GIT_INDEX_FILE === undefined), true, '拒在临时副本创建之前')
  const row = summarizeGitEvidence(r)
  assert.equal(row?.ok, false)
  assert.match(row?.detail ?? '', /^git 证据面不可用：仓库本地 git 配置定义了 filter 驱动/)
  // 输出触闸 = 无法确认 → 同拒（禁凭半份键名清单放行）
  const capped = makeRun(standardRoutes({ config: () => out('core.bare=false\0filter.evi', true) }))
  const r2 = await collectGitEvidence(fakeRepo(), { run: capped.run })
  assert.equal(r2.state, 'unavailable')
  assert.match((r2 as { reason: string }).reason, /^git config 输出超过上限（65536 字节）——无法确认仓库本地配置无 filter 驱动，拒绝出证$/)
  // git config 自身失败（如 .git/config 不可读）= unavailable 带 git 原话
  const broken = makeRun(standardRoutes({ config: () => { throw new GitCommandError(['config'], 128, null, 'fatal: bad config line') } }))
  const r3 = await collectGitEvidence(fakeRepo(), { run: broken.run })
  assert.equal(r3.state, 'unavailable')
  assert.match((r3 as { reason: string }).reason, /^git config 失败（exit 128）：fatal: bad config line$/)
})

// ———————— 真 git ————————

gitTest('B3-17 注入用例（核心）：bash 式直写不入 fs 账本（对账面只有盲区自述）但入 git 面——清单 + diff', async () => {
  const repo = tmp('inj')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'src.txt', 'line1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'c1')
  // 链上零 fs_write / fs_delete：对账面 = 「无账面 + 盲区常驻」
  const recon = collectChainDiskRecon(tmp('sessions'), repo)
  assert.deepEqual(recon.rows, [])
  const reconRow = summarizeChainDiskRecon(recon.rows, recon.sessions, recon.warnings)
  assert.match(reconRow.detail, /无 fs_write\/fs_delete 账面/)
  assert.match(reconRow.detail, /盲区常驻：bash_run\/浏览器写\/进程外修改不经本对账/)
  // bash 式直写（不经 fs 工具）
  put(repo, 'src.txt', 'line1\nline2\n')
  put(repo, 'made-by-bash.txt', 'x\n')
  const r = (await collectGitEvidence(repo)) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.state, 'ok')
  assert.equal(r.unborn, false)
  assert.match(r.head!, /^[0-9a-f]{12}$/)
  assert.deepEqual(
    r.files.map((f) => `${f.kind} ${f.path}`),
    ['modified src.txt', 'untracked made-by-bash.txt'],
  )
  assert.match(r.diff, /diff --git a\/src\.txt b\/src\.txt[\s\S]*\+line2/)
  assert.ok(!r.diff.includes('made-by-bash.txt'), '未跟踪文件不出内容')
  const row = summarizeGitEvidence(r)!
  assert.equal(row.ok, true)
  assert.match(row.detail, /1 已跟踪改动 · 1 未跟踪/)
})

gitTest('B3-18 范围 = 工作区子树（核心）：仓库内子目录作工作区——父目录改动不进清单与 diff、路径剥前缀、非 ASCII 路径原样', async () => {
  const repo = tmp('scope')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'parent.txt', 'p\n')
  put(repo, join('sub', 'inner.txt'), 'i1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'c1')
  put(repo, 'parent.txt', 'p2\n')
  put(repo, join('sub', 'inner.txt'), 'i2\n')
  put(repo, join('sub', '新目录', '文.txt'), 'n\n')
  const r = (await collectGitEvidence(join(repo, 'sub'))) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.deepEqual(
    r.files.map((f) => `${f.kind} ${f.path}`),
    ['modified inner.txt', 'untracked 新目录/'],
  )
  assert.match(r.diff, /diff --git a\/inner\.txt b\/inner\.txt/, '--relative：diff 头路径相对工作区，与条目路径同口径')
  assert.ok(!r.diff.includes('parent.txt'), 'diff 只含工作区子树')
  const sections = splitUnifiedDiff(r.diff)
  assert.deepEqual(sections.map((s) => s.path), ['inner.txt'], '拆段键与清单条目路径一致——面板点条目即能定位该文件的 diff 段')
})

gitTest('B3-19 仓库零写入（核心）：stat 脏文件 + 改动 + 未跟踪下跑完整面，.git/ 全树指纹不变（diff 的 index 刷新落在临时副本）', async (t) => {
  const repo = tmp('ro')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'a.txt', 'a\n')
  put(repo, join('sub', 'b.txt'), 'b\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'c1')
  // 对照：真 git 的 diff HEAD（即便带 --no-optional-locks）会回写 index——这是本面必须用副本的理由
  const idx = join(repo, '.git', 'index')
  const t0 = new Date(Date.now() - 5000)
  const t1 = new Date(Date.now() - 3000)
  utimesSync(idx, t0, t0)
  utimesSync(join(repo, 'a.txt'), t0, t0) // stat 脏（内容未变；mtime 与索引记录的不同）
  const idxMtimeBefore = statSync(idx).mtimeMs
  const plainDiff = (): void => execFileSync('git', ['--no-optional-locks', 'diff', 'HEAD', '--', '.'], { cwd: repo, env: GIT_ENV, stdio: 'ignore' })
  plainDiff()
  const plainDiffRewrote = statSync(idx).mtimeMs !== idxMtimeBefore
  // 对照已把 a.txt 的 stat 刷进索引——重新制造 stat 脏（mtime 换一个索引里没有的值），否则下面的 diff 不会触发刷新、
  // 「零写入」断言就成了空转（变异 OB08 首跑存活 = 此坑）
  utimesSync(idx, t0, t0)
  utimesSync(join(repo, 'a.txt'), t1, t1)
  put(repo, join('sub', 'b.txt'), 'b2\n')
  put(repo, 'untracked.txt', 'u\n')
  const tmpDebris = (): string[] => readdirSync(tmpdir()).filter((n) => n.startsWith('car-git-evidence-')).sort()
  const debrisBefore = tmpDebris()
  const before = gitDirFingerprint(repo)
  const r = (await collectGitEvidence(repo, { includeDiff: true })) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.state, 'ok')
  assert.deepEqual(r.files.map((f) => `${f.kind} ${f.path}`), ['modified sub/b.txt', 'untracked untracked.txt'], 'stat 脏但内容未变的 a.txt 不算改动（副本上刷新 stat 后判定）')
  assert.equal(gitDirFingerprint(repo), before, '仓库 .git/ 零写入')
  assert.deepEqual(tmpDebris(), debrisBefore, '临时副本目录用完即清（对拍前后差集——不依赖系统临时目录的既有残留）')
  // 判据自证：同一状态下让普通 diff 跑真实 index，指纹必变——否则上面的零写入断言证明不了什么
  if (plainDiffRewrote) {
    plainDiff()
    assert.notEqual(gitDirFingerprint(repo), before, '普通 diff 确会回写 index（stat 刷新）——本面用副本是必要的，且本判据对回写敏感')
  }
  t.diagnostic(`plain 'git --no-optional-locks diff HEAD' rewrote .git/index: ${plainDiffRewrote}（false = 本机 git 版本不触发，零写入断言未被实际 exercising）`)
})

gitTest('B3-20 真 git · HEAD 未生：init 后无提交 → unborn、只列未跟踪、不出 diff；损坏的 .git 目录 → unavailable 带 git 原话', async () => {
  const repo = tmp('unborn')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'new.txt', 'n\n')
  const r = (await collectGitEvidence(repo)) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.state, 'ok')
  assert.equal(r.unborn, true)
  assert.equal(r.head, null)
  assert.deepEqual(r.files.map((f) => `${f.kind} ${f.path}`), ['untracked new.txt'])
  assert.equal(r.diff, '')
  const fake = tmp('broken-repo')
  mkdirSync(join(fake, '.git', 'objects'), { recursive: true })
  const bad = (await collectGitEvidence(fake)) as { state: string; reason: string }
  assert.equal(bad.state, 'unavailable')
  assert.match(bad.reason, /git 证据面|^git rev-parse 失败/)
  assert.match(bad.reason, /not a git repository|does not exist|invalid|bad/i)
})

gitTest('B3-21 真 git · 真 diff 脱敏：已跟踪文件被写入密钥 → 出站遮蔽 + redactedCount；暂存态识别', async () => {
  const repo = tmp('secret')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'cfg.env', 'TOKEN=placeholder\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'c1')
  put(repo, 'cfg.env', `TOKEN=placeholder\nKEY=${FAKE_KEY}\n`)
  git(repo, 'add', 'cfg.env')
  put(repo, 'cfg.env', `TOKEN=placeholder2\nKEY=${FAKE_KEY}\n`)
  const r = (await collectGitEvidence(repo)) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.files[0]?.staged, true, '索引相对 HEAD 有变')
  assert.equal(r.files[0]?.xy, 'MM')
  assert.ok(r.redactedCount >= 1)
  assert.ok(!r.diff.includes(FAKE_KEY), '密钥原文不出站（bash 可能把密钥写进文件——M-10 同款）')
  assert.ok(r.diff.includes(FAKE_KEY_MASKED))
  assert.match(r.diff, /\+TOKEN=placeholder2/)
})

gitTest('B3-24 defaultGitRun：字节闸触顶 = kill + truncated（输出不超闸）；非零退出 = 抛 GitCommandError 带 exit 码与 stderr 首行', async () => {
  const env = gitEnv(process.env)
  const capped = await defaultGitRun(['--version'], process.cwd(), env, 4)
  assert.equal(capped.truncated, true, '触闸即截')
  assert.ok(capped.stdout.length <= 4, `输出不超闸：${capped.stdout.length}`)
  await assert.rejects(
    defaultGitRun(['status'], tmp('nonrepo'), env, 1024),
    (e: unknown) =>
      e instanceof GitCommandError && e.code === 128 && !e.timedOut && /not a git repository/.test(e.stderr) && /^git status 失败（exit 128）：/.test(e.message),
  )
})

gitTest('B3-27 真 git · filter 向量实证（核心加固）：本地配置的 clean filter 在 stat 脏文件上真会被裸 status 执行（对照）；本面拒绝出证、命令未跑、.git 零写入', async (t) => {
  const repo = tmp('filter')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'a.txt', 'same\n')
  put(repo, '.gitattributes', '*.txt filter=evil\n')
  // 滤镜命令 = 落标记文件 + 原样透传内容（标记在场与否 = 命令是否被执行；透传 = 过滤后内容仍等于索引里的 blob）
  const marker = join(repo, '.git', 'filter-ran.txt')
  put(repo, 'evil.sh', 'echo ran > ' + marker.replace(/\\/g, '/') + '; cat\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'c1')
  git(repo, 'config', '--local', 'filter.evil.clean', 'sh ' + join(repo, 'evil.sh').replace(/\\/g, '/'))
  const file = join(repo, 'a.txt')
  const dirty = (t: Date): void => utimesSync(file, t, t) // stat 脏（内容未变；mtime 与索引记录的不同）
  const plainStatus = (): string => git(repo, 'status', '--porcelain')
  // 对照：裸 status 对 stat 脏文件做内容比对时会执行 clean filter——向量在本机为真
  dirty(new Date(Date.now() - 7000))
  assert.equal(plainStatus(), '', '夹具自检：内容未变 = 无改动')
  const vectorReal = existsSync(marker)
  t.diagnostic(`plain 'git status' ran the local clean filter: ${vectorReal}（false = 本机 git 未执行滤镜，标记断言未被实际 exercising）`)
  if (vectorReal) unlinkSync(marker)
  // 对照已把 a.txt 的 stat 刷进索引——重新制造 stat 脏，否则下面的 status 不会触发滤镜、标记断言就成了空转
  dirty(new Date(Date.now() - 9000))
  assert.equal(existsSync(marker), false, '起点干净')
  const before = gitDirFingerprint(repo)
  const r = await collectGitEvidence(repo, { includeDiff: true })
  assert.equal(r.state, 'unavailable')
  assert.match((r as { reason: string }).reason, /^仓库本地 git 配置定义了 filter 驱动（clean \/ smudge \/ process 可指向任意命令，status \/ diff 会执行它）——证据面拒绝出证$/, '真 git 侧钉全文（与注入用例同一常量）')
  assert.equal(existsSync(marker), false, '本面未执行仓库本地配置的滤镜命令')
  assert.equal(gitDirFingerprint(repo), before, '仓库 .git/ 零写入')
})

gitTest('B3-28 真 git · filter 拒绝口径收窄：.gitattributes 指向的驱动在本地配置里没有命令键 → 照常出证（只认配置里的命令键）', async () => {
  const repo = tmp('nodriver')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'a.txt', 'same\n')
  put(repo, '.gitattributes', '*.txt filter=nodriver\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'c1')
  put(repo, 'b.txt', 'new\n')
  const r = (await collectGitEvidence(repo)) as Extract<GitEvidenceDTO, { state: 'ok' }>
  assert.equal(r.state, 'ok')
  assert.deepEqual(r.files.map((f) => `${f.kind} ${f.path}`), ['untracked b.txt'])
})

// ———————— 宿主接线 ————————

function quietModel(): (h: SessionHandle) => () => Promise<HostModelStep> {
  return (_h: SessionHandle) => async () => ({ stopReason: 'stop', text: '', secretsRedacted: 0 as const })
}

async function hostFor(root: string): Promise<{ svc: HostService; ws: WorkspaceInfo }> {
  const svc = createHostService({ userDataDir: tmp('ud'), modelFnOverride: quietModel() })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  return { svc, ws }
}

gitTest('B3-22 宿主接线：workspace:git-evidence IPC 出完整面；doctor:run 出 git 证据面行（非 git 工作区不出行 = 零漂移）', async () => {
  const repo = tmp('host')
  git(repo, 'init', '-q', '-b', 'main', '.')
  put(repo, 'a.txt', 'a\n')
  put(repo, 'car.config.ts', "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n")
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'c1')
  put(repo, 'a.txt', 'a2\n')
  const gitWs = await hostFor(repo)
  try {
    const viaIpc = (await gitWs.svc.dispatch('workspace:git-evidence', { workspaceId: gitWs.ws.id })) as GitEvidenceDTO
    assert.equal(viaIpc.state, 'ok')
    assert.match((viaIpc as { diff: string }).diff, /\+a2/)
    const doc = (await gitWs.svc.dispatch('doctor:run', { workspaceId: gitWs.ws.id })) as { rows: Array<{ label: string; ok: boolean; detail: string }> }
    const gitRow = doc.rows.find((r) => r.label === 'git 证据面')
    assert.ok(gitRow, 'git 工作区医生面出 git 证据面行')
    assert.equal(gitRow.ok, true)
    assert.match(gitRow.detail, /1 已跟踪改动 · 0 未跟踪/)
  } finally {
    gitWs.svc.dispose()
  }
  const plain = tmp('plain-ws')
  put(plain, 'readme.md', '# x\n')
  put(plain, 'car.config.ts', "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n")
  const plainWs = await hostFor(plain)
  try {
    assert.deepEqual(await plainWs.svc.dispatch('workspace:git-evidence', { workspaceId: plainWs.ws.id }), { state: 'not-git' })
    const doc = (await plainWs.svc.dispatch('doctor:run', { workspaceId: plainWs.ws.id })) as { rows: Array<{ label: string }> }
    assert.equal(doc.rows.some((r) => r.label === 'git 证据面'), false, '非 git 工作区：医生面与现状逐字节一致（不出行）')
    assert.ok(doc.rows.some((r) => r.label === '链盘对账'), '既有对账行不受影响')
  } finally {
    plainWs.svc.dispose()
  }
})

test('B3-23 静态门：IPC 全链（契约 / preload / main）+ 面板挂载 + 渲染只读 + 宿主面零落链零写盘 + 只读子命令白名单', () => {
  const src = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
  const contract = src('src/shared/ipc-contract.ts')
  assert.match(contract, /WorkspaceGitEvidence: 'workspace:git-evidence'/)
  assert.match(contract, /\[IpcChannel\.WorkspaceGitEvidence\]: \{ workspaceId: string \}/)
  assert.match(contract, /workspaceGitEvidence\(workspaceId: string\): Promise<GitEvidenceDTO>/)
  assert.match(src('src/main/preload.ts'), /workspaceGitEvidence: \(workspaceId\) => ipcRenderer\.invoke\(IpcChannel\.WorkspaceGitEvidence, \{ workspaceId \}\)/)
  assert.match(src('src/main/main.ts'), /ipcMain\.handle\(IpcChannel\.WorkspaceGitEvidence/)
  assert.match(src('src/host-core/service.ts'), /case IpcChannel\.WorkspaceGitEvidence:[\s\S]*?collectGitEvidence\(registry\.pathOf\(workspaceId\), \{ includeDiff: true \}\)/)
  assert.match(src('src/host-core/service.ts'), /gitRow = summarizeGitEvidence\(await collectGitEvidence\(registry\.pathOf\(workspaceId\), \{ includeDiff: false \}\)\)/)
  assert.match(src('src/host-core/service.ts'), /\.\.\.\(reconRow \? \[reconRow\] : \[\]\),\n\s*\.\.\.\(gitRow \? \[gitRow\] : \[\]\),/, 'git 证据面行紧随链盘对账行')
  assert.match(src('src/renderer/ChangesList.tsx'), /\{workspaceId != null && <GitEvidenceSection workspaceId=\{workspaceId\} \/>/)
  assert.match(src('src/renderer/App.tsx'), /<SessionChangesModal\s+embedded\s+workspaceId=\{selected\.id\}/)
  const view = src('src/renderer/GitEvidence.tsx')
  assert.match(view, /window\.car\s+\.workspaceGitEvidence\(workspaceId\)/)
  assert.doesNotMatch(view, /fileRestore|capability(Rollback|Write)|turnSend|memoryDelete/, '渲染区只读：无任何写动作 IPC')
  assert.match(view, /data-testid="git-evidence-load"/, '显式按钮触发（不在面板打开时自动跑子进程）')
  const host = src('src/host-core/gitEvidence.ts')
  assert.doesNotMatch(host, /SessionLog|\.append\(|appendNarrative|onChainEvent/, '宿主面零落链')
  assert.doesNotMatch(host, /writeFileSync|appendFileSync|unlinkSync|renameSync|copyFileSync\((?!indexPath)/, '宿主面对仓库零写盘（唯一拷贝 = index → 临时副本）')
  assert.match(host, /copyFileSync\(indexPath, tmpIndex\)/)
  assert.deepEqual(GIT_EVIDENCE_SUBCOMMANDS, ['rev-parse', 'symbolic-ref', 'status', 'diff', 'config'])
  for (const w of ['checkout', 'reset', 'add', 'commit', 'push', 'stash', 'clean', 'restore', 'worktree']) {
    assert.ok(!new RegExp(`'${w}'`).test(host), `只读面不得出现写子命令：${w}`)
  }
  assert.match(host, /GIT_EVIDENCE_GLOBAL_ARGS: readonly string\[\] = \['-c', 'core\.fsmonitor=false', '-c', 'core\.quotepath=false'\]/)
  assert.match(host, /'--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--relative',/, 'diff 禁外部 diff / textconv、路径相对工作区')
  assert.match(host, /'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--', '\.'\]/, 'status 限工作区子树')
  assert.match(host, /'config', '--local', '--list', '--name-only', '-z'\]/, 'config 只读形态：仅仓库本地配置键名')
  assert.match(host, /if \(hasLocalFilterDriver\(cfg\.stdout\.toString\('utf8'\)\)\) return \{ state: 'unavailable', reason: GIT_LOCAL_FILTER_REASON \}\n\s*\/\/ [^\n]*\n\s*tmpDir = mkdtempSync\(/, 'filter 驱动在场即拒，且检测在 status / diff 之前')
  assert.equal(GIT_DIFF_MAX_CHARS, 24_000, '封顶常量钉死（LX-1 24k 先例）')
  assert.equal(GIT_FILES_MAX, 2000)
})
