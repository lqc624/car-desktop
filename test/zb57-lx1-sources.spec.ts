/**
 * zb57 · LX-1（随批 A）页级映射与来源血缘持久化
 *
 * 判据（提案 LX-1 验收 1~3）：
 *  - 注入用例：大纲 LLM 返回含幽灵文件 / files 超 20 个 / 非 \d{2} 的合法 SAFE_ID（api_pay、ab）/ 畸形 id（../evil）
 *    四种污染输入 → 落盘 manifest 的 files 已被 knownFiles 过滤且 ≤20；sources 与 files（去重排序后）一一对应、
 *    id 连续为 s1..sn、sha256 = 生成时语料（fs_read 同管线返回内容）指纹；api_pay 页可被 @引用（修 /^\d{2}$/ 窄正则）；
 *    ../evil 被 SAFE_ID_RE 拒绝且不落盘；
 *  - 空态零漂移：LX-1 之前生成的存量 manifest（无 files / focus / sources、无 baseline）→ repoWikiGet 页条目键集不变、
 *    不带 stale / staleDetail、manifest.json 不被改写、导出产物逐字节不变；
 *  - 确定性：同一组 files + corpus 连续构建两次 sources，序列逐字节相等。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildPageSources, corpusSha256 } from '../src/host-core/repoWiki.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { fsReadTool } from '../src/host-core/tools.ts'
import type { RepoWikiManifestDTO, RepoWikiPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb57-${label}-`))
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** 顺序脚本 SSE：请求 1 = 大纲 JSON、后续 = 页面 md（脚本尽 = 重复末项） */
async function startScriptedSse(scripts: string[]): Promise<{ server: Server; port: number }> {
  const bodies: string[] = []
  const server: Server = createServer((req, res) => {
    let body = ''
    req.on('data', (c: Buffer) => (body += c.toString('utf8')))
    req.on('end', () => {
      bodies.push(body)
      const idx = Math.min(bodies.length - 1, scripts.length - 1)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { content: scripts[idx] } }] })}\n\n` +
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
          'data: [DONE]\n\n',
      )
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: (server.address() as { port: number }).port }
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
  `export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' }, modelPool: { endpoints: [{ id: 'live-ep', baseUrl: 'http://127.0.0.1:${port}', model: 'm-live', keyEnv: 'CAR_ZB57_KEY' }], probe: { enabled: false } } }\n`

function withKey<T>(fn: () => Promise<T>): Promise<T> {
  const prev = process.env.CAR_ZB57_KEY
  process.env.CAR_ZB57_KEY = 'sk-zb57-loopback-test' // secrets-scan:allow dummy loopback endpoint credential (fixture, not a real key)
  return fn().finally(() => {
    if (prev === undefined) delete process.env.CAR_ZB57_KEY
    else process.env.CAR_ZB57_KEY = prev
  })
}

// ==================== 注入用例（核心验收） ====================

test('zb57-1 污染大纲：files 按 knownFiles 过滤且 ≤20 / sources 一一对应 s1..sn + 语料 sha256 / api_pay 可 @引用 / ../evil 不落盘', () =>
  withKey(async () => {
  const MANY = Array.from({ length: 25 }, (_, i) => `src/f${String(i).padStart(2, '0')}.ts`)
  const OUTLINE = JSON.stringify([
    { id: '00', title: '项目总览', files: ['README.md', 'src/index.ts', 'ghost/nope.ts'], focus: '架构与边界' },
    { id: 'api_pay', title: '支付模块', files: ['src/f03.ts', 'src/f01.ts', 'src/f02.ts'], focus: '支付链路' },
    { id: 'ab', title: '全部文件', files: [...[...MANY].reverse(), 'src/f24.ts'], focus: '' },
    { id: '../evil', title: '穿越页', files: ['README.md'], focus: '不该出现' },
  ])
  const { server, port } = await startScriptedSse([OUTLINE, '# 页面正文\n\n（生成内容）'])
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), CONFIG(port), 'utf8')
  writeFileSync(join(root, 'README.md'), '# demo repo\n\n入口说明。', 'utf8')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'index.ts'), 'export const main = (): number => 42\n', 'utf8')
  for (const rel of MANY) writeFileSync(join(root, rel), `export const v_${rel.slice(4, 7)} = '${rel}'\n`, 'utf8')
  const svc = createHostService({ userDataDir: userData })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root }) as WorkspaceInfo)
    const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    const g = (await svc.dispatch('repoWiki:generate', { workspaceId: ws.id, sessionId: sess.sessionId })) as { runId: string }
    await waitForRepoWikiDone(pushes, g.runId)
    const manifest = (await svc.dispatch('repoWiki:get', { workspaceId: ws.id })) as RepoWikiManifestDTO

    // 畸形 id 被 SAFE_ID_RE 拒绝——不进 manifest、不落盘
    assert.deepEqual(
      manifest.pages.map((p) => p.id),
      ['00', 'api_pay', 'ab'],
      '../evil 不落盘；非两位数字的合法 SAFE_ID 照常进 manifest',
    )
    const raw = JSON.parse(readFileSync(join(userData, 'repo-wiki', ws.id, 'manifest.json'), 'utf8')) as RepoWikiManifestDTO
    assert.equal(raw.pages.some((p) => p.id.includes('evil')), false, 'manifest.json 不含穿越页')
    assert.equal(raw.stale, undefined, 'stale 不持久化')

    // 幽灵文件被 knownFiles 过滤
    const p00 = raw.pages.find((p) => p.id === '00')!
    assert.deepEqual(p00.files, ['README.md', 'src/index.ts'], '幽灵文件 ghost/nope.ts 被过滤')
    assert.equal(p00.focus, '架构与边界', 'focus 原值持久化')
    assert.deepEqual(
      p00.sources,
      [
        { id: 's1', path: 'README.md', sha256: sha256('# demo repo\n\n入口说明。') },
        { id: 's2', path: 'src/index.ts', sha256: sha256('export const main = (): number => 42\n') },
      ],
      'sources 按路径排序赋号 s1..sn；sha256 = 生成时语料（fs_read 同管线）指纹',
    )

    // 非 \d{2} 的合法 SAFE_ID 页：@引用成功（修 :905 窄正则缺陷）
    const pay = raw.pages.find((p) => p.id === 'api_pay')!
    assert.deepEqual(pay.files, ['src/f03.ts', 'src/f01.ts', 'src/f02.ts'], 'files 保留大纲原数组顺序')
    assert.deepEqual(
      pay.sources.map((s) => s.path),
      ['src/f01.ts', 'src/f02.ts', 'src/f03.ts'],
      'sources 按路径排序（与 files 按 path 关联）',
    )
    await svc.dispatch('wikiPageRef:add', { workspaceId: ws.id, sessionId: sess.sessionId, pageId: 'api_pay' })
    const adds = pushes
      .filter((m) => m.topic === 'push:session-event')
      .map((m) => (m.payload as { event: { kind: string; payload: unknown; meta: Record<string, unknown> | null } }).event)
      .filter((e) => e.kind === 'system' && e.meta?.['injection'] === 'wiki-page' && e.meta['op'] === 'add')
    assert.deepEqual(
      adds.map((e) => [e.payload, e.meta?.['refId']]),
      [['支付模块', 'wiki:api_pay']],
      'api_pay 页引用 add 落链（读取面与大纲 id 口径一致；畸形 id 的 add 不落链）',
    )
    assert.equal(
      manifest.pages.find((p) => p.id === 'api_pay')?.md,
      '# 页面正文\n\n（生成内容）',
      '非两位数字 id 的页文件正常落盘读回',
    )

    // files 超 20 → 截断 ≤20；sources 与去重排序后的 files 一一对应、id 连续
    const pab = raw.pages.find((p) => p.id === 'ab')!
    assert.equal(pab.files.length, 20, '每页 files ≤20')
    assert.equal(pab.focus, '', 'focus 缺省空串（键在——与存量 manifest「键缺席」可区分）')
    assert.deepEqual(pab.sources.map((s) => s.id), Array.from({ length: 20 }, (_, i) => `s${i + 1}`), 'id 连续 s1..s20')
    assert.deepEqual(pab.sources.map((s) => s.path), [...new Set(pab.files!)].sort(), 'sources 路径 = files 去重排序')
    const read = fsReadTool(root)
    for (const s of pab.sources!) {
      const content = ((await read.run({ path: s.path })) as { content: string }).content
      assert.equal(s.sha256, sha256(content), `来源指纹 = 语料全文 sha256（${s.path}）`)
    }

    // 畸形 pageId 经 @引用读取面同样被拒（路径拼接只用通过安全面的 id）
    for (const bad of ['../evil', 'a/b', '..', '00/../../x']) {
      await assert.rejects(
        () => svc.dispatch('wikiPageRef:add', { workspaceId: ws.id, sessionId: sess.sessionId, pageId: bad }),
        (e: Error) => /页面不存在/.test(e.message),
        `畸形 pageId 被拒：${bad}`,
      )
    }
  } finally {
    svc.dispose()
    await new Promise<void>((r) => server.close(() => r()))
  }
  }))

// ==================== 确定性断言 ====================

test('zb57-2 确定性：同一组 files + corpus 连续构建两次 sources 序列逐字节相等（重复路径只出一条 / 未知路径不落条目）', () => {
  const corpus = [
    { path: 'src/b.ts', content: 'bbb' },
    { path: 'src/a.ts', content: 'aaa' },
    { path: 'README.md', content: '# r' },
  ]
  const sha = corpusSha256(corpus)
  const files = ['src/b.ts', 'README.md', 'src/a.ts', 'src/b.ts']
  const first = buildPageSources(files, sha)
  const second = buildPageSources(files, sha)
  assert.equal(JSON.stringify(first), JSON.stringify(second), '两次构建逐字节相等')
  assert.deepEqual(
    first.map((s) => [s.id, s.path]),
    [
      ['s1', 'README.md'],
      ['s2', 'src/a.ts'],
      ['s3', 'src/b.ts'],
    ],
    '按路径排序赋号；重复路径只出一条；id 无跳号',
  )
  assert.deepEqual(buildPageSources(['src/zz.ts'], sha), [], '不在指纹表内的路径不落来源条目')
  assert.deepEqual(buildPageSources([], sha), [], '无 files = 空来源清单（键在、值空）')
  assert.equal(corpusSha256([{ path: 'x', content: 'v1' }, { path: 'x', content: 'v2' }]).get('x'), sha256('v1'), '同一路径取首见语料')
})

// ==================== 空态零漂移（核心） ====================

test('zb57-3 存量 manifest（无 files / focus / sources、无 baseline）：repoWikiGet 键集不变、不改写 manifest、导出逐字节不变', async () => {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const OLD_MD = '# 项目总览\n\n存量 wiki（LX-1 之前生成）。\n'
  const svc0 = createHostService({ userDataDir: userData })
  const ws = (await svc0.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const dir = join(userData, 'repo-wiki', ws.id)
  mkdirSync(join(dir, 'pages'), { recursive: true })
  const oldManifestText = JSON.stringify(
    { workspaceId: ws.id, generatedAt: 1, model: 'old', durationMs: 1, pages: [{ id: '00', title: '项目总览', chars: OLD_MD.length }, { id: '01', title: '架构说明', chars: 456 }] },
    null,
    2,
  )
  writeFileSync(join(dir, 'manifest.json'), oldManifestText, 'utf8')
  writeFileSync(join(dir, 'pages', '00.md'), OLD_MD, 'utf8')
  writeFileSync(join(dir, 'pages', '01.md'), '# 架构说明\n\n宿主装配层。\n', 'utf8')
  svc0.dispose()
  const svc = createHostService({ userDataDir: userData })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  try {
    const m = (await svc.dispatch('repoWiki:get', { workspaceId: ws.id })) as RepoWikiManifestDTO
    // 随批 B（0.36.0 · LX-4）：页条目新增只读派生键 sha256（供 repoWiki:verify 绑定当前页修订）——
    // 仍不补写 files / focus / sources（LX-1 零漂移口径只针对血缘键与 manifest 落盘）。
    assert.deepEqual(
      m.pages.map((p) => Object.keys(p).sort()),
      [
        ['chars', 'id', 'md', 'sha256', 'title'],
        ['chars', 'id', 'md', 'sha256', 'title'],
      ],
      '存量页条目键集 = 既有键 + 派生 sha256（不被自动补写 files / focus / sources）',
    )
    assert.equal(m.pages[0]?.sha256, sha256(OLD_MD), 'sha256 由当前页正文派生（存量页同样可核验）')
    assert.equal('stale' in m, false, '无 baseline = 不带 stale（与 0.34.0 一致）')
    assert.equal('staleDetail' in m, false, '无 baseline = 不带 staleDetail')
    assert.equal(readFileSync(join(dir, 'manifest.json'), 'utf8'), oldManifestText, 'manifest.json 不被改写')
    const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    const outDir = tmpDir('out')
    const r = (await svc.dispatch('repoWiki:export', { workspaceId: ws.id, sessionId: sess.sessionId, dir: outDir })) as { ok: boolean; fileCount: number }
    assert.equal(r.ok, true)
    assert.equal(r.fileCount, 3, '2 页 + manifest 副本')
    assert.equal(readFileSync(join(outDir, 'manifest.json'), 'utf8'), oldManifestText, '导出的 manifest 副本逐字节等于原件（导出格式不改）')
    assert.equal(readFileSync(join(outDir, 'pages', '00.md'), 'utf8'), OLD_MD, '导出页逐字节一致')
  } finally {
    svc.dispose()
  }
})

// ==================== 读取面路径安全（LX-1 id 对齐的边界） ====================

test('zb57-4 读取面路径安全：manifest 被篡改含越界 page id（../evil、a/b）→ 读取面一律 null——不拼盘、不落链；在册合法 id 照常', async () => {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData })
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    const dir = join(userData, 'repo-wiki', ws.id)
    mkdirSync(join(dir, 'pages', 'a'), { recursive: true })
    // 篡改态：manifest 含越界 id；对应「按 id 直接拼路径」才会读到的盘页放在 pages/../evil.md 与 pages/a/b.md
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        workspaceId: ws.id,
        generatedAt: 1,
        model: 'x',
        durationMs: 1,
        pages: [
          { id: '../evil', title: '穿越页', chars: 9 },
          { id: 'a/b', title: '子路径页', chars: 9 },
          { id: '00', title: '在册页', chars: 9 },
        ],
      }),
      'utf8',
    )
    writeFileSync(join(dir, 'evil.md'), '# 穿越正文\n\n', 'utf8')
    writeFileSync(join(dir, 'pages', 'a', 'b.md'), '# 子路径正文\n\n', 'utf8')
    writeFileSync(join(dir, 'pages', '00.md'), '# 在册正文\n\n', 'utf8')
    const pushes: PushMessage[] = []
    svc.onPush((m) => pushes.push(m))
    for (const bad of ['../evil', 'a/b']) {
      await assert.rejects(
        () => svc.dispatch('wikiPageRef:add', { workspaceId: ws.id, sessionId: sess.sessionId, pageId: bad }),
        (e: Error) => /页面不存在/.test(e.message),
        `越界 id 即使在 manifest 在册也不被读取面接受：${bad}`,
      )
    }
    assert.equal(pushes.filter((m) => m.topic === 'push:session-event').length, 0, '越界 id 零落链')
    // 对照：同 manifest 里的合法 id 照常可读可引用（拒绝的是 id 不是整册 manifest）
    await svc.dispatch('wikiPageRef:add', { workspaceId: ws.id, sessionId: sess.sessionId, pageId: '00' })
    const adds = pushes
      .filter((m) => m.topic === 'push:session-event')
      .map((m) => (m.payload as { event: { payload: unknown; meta: Record<string, unknown> | null } }).event)
      .filter((e) => e.meta?.['injection'] === 'wiki-page' && e.meta['op'] === 'add')
    assert.deepEqual(adds.map((e) => [e.payload, e.meta?.['refId']]), [['在册页', 'wiki:00']])
  } finally {
    svc.dispose()
  }
})
