/**
 * 0.36.0 · LiveX-Wiki 随批 B · LX-4：注入面「新鲜度 / 信任级状态头」+ 人工回源核验 + meta 扩充（zb61）
 *
 * 判据（提案 LX-4 验收原文）：
 *  - ① 带 baseline+files 的 manifest，改 1 个来源文件 → prepareTurn 后链上 repo-wiki 注入行 payload 含「滞后」与数字，
 *       meta.trustTier === 'unverified'、meta.stalePageCount >= 1；
 *  - ② verify 正确 sha → 下一 turn 头「人工已核验」+ 固化 ISO（meta.trustTier === 'human-reviewed'）；
 *  - ③ 页尾改一字 → 自动回「机器生成·未人工核验」+ meta.trustTier 变 'unverified'；
 *  - ④ 陈旧 sha verify 抛错且无 repo-wiki/verify 叙事（TOCTOU 防护——不落链不写 manifest）；
 *  - ⑤ 无 baseline 旧 manifest → 头含「未知」且不含「与基线一致」；
 *  - ⑥ backflowEnabled=false 且无 @页 → 不注入、toolDefs 不变；同一状态连续 prepareTurn 10 次 repo-wiki 注入行恒为 1；
 *  - ⑦ >12,000 字符且滞后的页 @引用 → 头完整保留、尾带 TRUNCATION_MARKER、meta.truncated === true（句柄级：抬高 memoryBudgetChars）；
 *  - 纯函数面：状态头确定性 3 行（分支顺序写死）/ 状态头永不参与截断 / trust 缺席 = 与 0.35.0 逐字节一致。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { SessionHandle, type SessionHandleDeps } from '../src/host-core/session-handle.ts'
import { createRepoWikiSettingsStore } from '../src/host-core/repoWikiSettingsStore.ts'
import { pageEntryAfterRollback, snapshotOfPage } from '../src/host-core/repoWikiRevise.ts'
import { peekGitHead } from '../src/host-core/repoWikiChangeMap.ts'
import {
  buildKnowledgeProvenanceHeader,
  buildOverviewInjectionText,
  assembleWikiPageRefText,
  KNOWLEDGE_USAGE_DISCIPLINE,
  trustTierOf,
  type KnowledgeTrustInput,
} from '../src/shared/repoWikiBackflow.ts'
import type { WorkspaceInfo, SessionEventDTO, SessionEventPush, RepoWikiManifestDTO, RepoWikiVerifyResultDTO } from '../src/shared/ipc-contract.ts'
import type { HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zb61-${label}-`))
}

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

const PAGE00_MD = '# 项目总览\n\nCAR 桌面端三层：内核编排 + 宿主装配 + 渲染层。\n'
const PAGE01_MD = '# 架构说明\n\n宿主装配层 = service.ts（会话/工具/安全面组装）。\n'
const SRC_A = 'export const a = 1\n'
const SRC_B = 'export const b = 2\n'

function statEntry(root: string, rel: string): { size: number; mtimeMs: number } {
  const st = statSync(join(root, rel))
  return { size: st.size, mtimeMs: st.mtimeMs }
}

/** LX-4 夹具：带 baseline + 页级 files/sources（sha = 原始内容）的 manifest + pages/00.md + pages/01.md */
function seedBaselineWiki(userData: string, wsId: string, root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'a.ts'), SRC_A, 'utf8')
  writeFileSync(join(root, 'src', 'b.ts'), SRC_B, 'utf8')
  const dir = join(userData, 'repo-wiki', wsId)
  mkdirSync(join(dir, 'pages'), { recursive: true })
  const manifest = {
    workspaceId: wsId,
    generatedAt: 1700000000000,
    model: 'test-model',
    durationMs: 1,
    pages: [
      {
        id: '00',
        title: '项目总览',
        chars: PAGE00_MD.length,
        files: ['src/a.ts'],
        focus: '总览',
        sources: [{ id: 's1', path: 'src/a.ts', sha256: sha256(SRC_A) }],
      },
      {
        id: '01',
        title: '架构说明',
        chars: PAGE01_MD.length,
        files: ['src/b.ts'],
        focus: '架构',
        sources: [{ id: 's1', path: 'src/b.ts', sha256: sha256(SRC_B) }],
      },
    ],
    baseline: {
      estimated: true,
      files: { 'src/a.ts': statEntry(root, 'src/a.ts'), 'src/b.ts': statEntry(root, 'src/b.ts') },
      skipped: ['car.config.ts'],
    },
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  writeFileSync(join(dir, 'pages', '00.md'), PAGE00_MD, 'utf8')
  writeFileSync(join(dir, 'pages', '01.md'), PAGE01_MD, 'utf8')
}

/** 旧版（0.34 前口径）无 baseline / 无 files 的 manifest */
function seedOldWiki(userData: string, wsId: string): void {
  const dir = join(userData, 'repo-wiki', wsId)
  mkdirSync(join(dir, 'pages'), { recursive: true })
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      workspaceId: wsId,
      generatedAt: 1700000000000,
      model: 'test-model',
      durationMs: 1,
      pages: [
        { id: '00', title: '项目总览', chars: PAGE00_MD.length },
        { id: '01', title: '架构说明', chars: PAGE01_MD.length },
      ],
    }),
    'utf8',
  )
  writeFileSync(join(dir, 'pages', '00.md'), PAGE00_MD, 'utf8')
  writeFileSync(join(dir, 'pages', '01.md'), PAGE01_MD, 'utf8')
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  userData: string
  pushes: PushMessage[]
}

function scriptedParentModel(steps: Array<{ text?: string }>) {
  return (h: SessionHandle) => {
    let i = 0
    return async (): Promise<HostModelStep> => {
      const s = steps[i++] ?? { text: '（脚本尽——自然收口）' }
      const text = s.text ?? ''
      if (text.length > 0) h.log.append('model', 'assistant', h.currentTurnId(), text)
      return { stopReason: 'stop' as const, text, secretsRedacted: 0 }
    }
  }
}

async function makeEnv(steps: Array<{ text?: string }>, seed: 'baseline' | 'old' = 'baseline'): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, modelFnOverride: scriptedParentModel(steps) })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  if (seed === 'baseline') seedBaselineWiki(userData, ws.id, root)
  else seedOldWiki(userData, ws.id)
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, userData, pushes }
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}

function injectionRows(env: Env, key: string): Array<{ seq: number; payload: string; meta: Record<string, unknown> }> {
  return eventsOf(env)
    .filter((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === key)
    .map((e) => ({ seq: e.seq, payload: String(e.payload ?? ''), meta: (e.meta ?? {}) as Record<string, unknown> }))
}

function verifyEvents(env: Env): SessionEventDTO[] {
  return eventsOf(env).filter((e) => e.kind === 'system' && e.payload != null && typeof e.payload === 'object' && (e.payload as Record<string, unknown>)['type'] === 'repo-wiki/verify')
}

async function sendTurn(env: Env, text: string): Promise<string> {
  return ((await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }).turnId
}

async function waitTurnEnd(env: Env, turnId: string, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (eventsOf(env).some((x) => x.kind === 'turnEnd' && x.turnId === turnId)) return
    if (Date.now() > deadline) throw new Error(`等待超时：turnEnd(${turnId})`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

async function runTurn(env: Env, text: string): Promise<void> {
  await waitTurnEnd(env, await sendTurn(env, text))
}

// ── 纯函数面 ──

test('ZB61-1 状态头纯函数：确定性 3 行 + 新鲜度分支顺序写死 + 无墙钟', () => {
  const base: KnowledgeTrustInput = {
    pageId: '00',
    pageRev: 'a1b2c3d4',
    baselineLabel: '9f31c2ab',
    baselineGitHead: '9f31c2ab00000000000000000000000000000000',
    stalePageCount: 0,
    repoHeadMoved: false,
  }
  const fresh = buildKnowledgeProvenanceHeader(base)
  const lines = fresh.split('\n')
  assert.equal(lines.length, 3, '恰 3 行状态头')
  assert.equal(lines[0], '> 知识状态：机器生成·未人工核验 ｜ 页修订:a1b2c3d4 ｜ 基线:9f31c2ab')
  assert.equal(lines[1], '> 新鲜度：与基线一致（本页来源未见变更）')
  assert.equal(lines[2], KNOWLEDGE_USAGE_DISCIPLINE)
  assert.equal(buildKnowledgeProvenanceHeader(base), fresh, '重复装配逐字节相等（无墙钟）')
  assert.equal(trustTierOf(base), 'unverified')

  // 滞后 n>0
  const stale = buildKnowledgeProvenanceHeader({ ...base, stalePageCount: 3 })
  assert.ok(stale.includes('> 新鲜度：滞后（本页 3 个来源文件已变更，未经重新核验）'))
  // 未定位到页级 + HEAD 前移（有基线）
  const moved = buildKnowledgeProvenanceHeader({ ...base, stalePageCount: null, repoHeadMoved: true })
  assert.ok(moved.includes('> 新鲜度：仓库基线已前移（未定位到页级变更）'))
  // 未定位到页级 + HEAD 未动（有基线）
  const unknownPage = buildKnowledgeProvenanceHeader({ ...base, stalePageCount: null, repoHeadMoved: false })
  assert.ok(unknownPage.includes('> 新鲜度：未定位到页级来源（无来源清单或尚未完成比对）'))
  // 无 baseline：先判「未知」——即便 repoHeadMoved=true 也不得出现「与基线一致」/「前移」/「基线:」
  const noBase: KnowledgeTrustInput = { pageId: '00', pageRev: 'a1b2c3d4', stalePageCount: null, repoHeadMoved: true }
  const nb = buildKnowledgeProvenanceHeader(noBase)
  assert.equal(nb.split('\n')[0], '> 知识状态：机器生成·未人工核验 ｜ 页修订:a1b2c3d4')
  assert.ok(!nb.includes('基线:'), '无基线 → 行 1 不带基线段')
  assert.ok(nb.includes('> 新鲜度：未知（本页生成时未记录基线）'))
  assert.ok(!nb.includes('与基线一致'), '无基线绝不出现「与基线一致」')
  assert.ok(!nb.includes('前移'), '无基线不出现「前移」')
  // 已核验（human:user@ISO 固化）
  const verified: KnowledgeTrustInput = { ...base, verified: { by: 'human:user', at: '2026-12-26T02:00:00.000Z' } }
  assert.equal(trustTierOf(verified), 'human-reviewed')
  const vh = buildKnowledgeProvenanceHeader(verified)
  assert.equal(vh.split('\n')[0], '> 知识状态：人工已核验（human:user@2026-12-26T02:00:00.000Z，针对当前页修订） ｜ 页修订:a1b2c3d4 ｜ 基线:9f31c2ab')
  // 非 git 基线 label
  const nonGit = buildKnowledgeProvenanceHeader({ ...base, baselineLabel: '非git基线', baselineGitHead: undefined })
  assert.ok(nonGit.split('\n')[0].endsWith('｜ 基线:非git基线'))
})

test('ZB61-2 装配纯函数：状态头插标题后正文前、永不参与截断；trust 缺席 = 逐字节旧形态', () => {
  const trust: KnowledgeTrustInput = {
    pageId: '00',
    pageRev: 'deadbeef',
    baselineLabel: '9f31c2ab',
    stalePageCount: 2,
    repoHeadMoved: false,
  }
  // 旧形态（无 trust）字节恒等断言
  const legacy = buildOverviewInjectionText(PAGE00_MD)
  assert.equal(legacy.text, `## RepoWiki · 00 项目总览（知识回流 · 固定摘要）\n\n${PAGE00_MD.trim()}`)
  assert.ok(!legacy.text.includes('知识状态'))
  assert.equal(legacy.truncated, false)
  // 有 trust：标题 → 空行 → 3 行头 → 空行 → 正文
  const withHead = buildOverviewInjectionText(PAGE00_MD, 4000, trust)
  assert.ok(
    withHead.text.startsWith(
      '## RepoWiki · 00 项目总览（知识回流 · 固定摘要）\n\n> 知识状态：机器生成·未人工核验 ｜ 页修订:deadbeef ｜ 基线:9f31c2ab\n> 新鲜度：滞后（本页 2 个来源文件已变更，未经重新核验）\n> 使用纪律：',
    ),
  )
  assert.ok(withHead.text.endsWith(PAGE00_MD.trim()), '正文在头之后')
  // 截断只作用于正文：超预算 → 头完整 + 尾带 TRUNCATION_MARKER
  const bigMd = 'x'.repeat(5000)
  const big = buildOverviewInjectionText(bigMd, 4000, trust)
  assert.equal(big.truncated, true)
  assert.ok(big.text.endsWith('\n\n……〔截断〕'))
  assert.ok(big.text.includes('> 新鲜度：滞后（本页 2 个来源文件已变更，未经重新核验）'), '状态头永不被截')
  assert.ok(big.text.length < 4000 + 300 + 64, '只截正文（头不计入预算）')

  // @页面引用装配
  const legacyPage = assembleWikiPageRefText({ pageId: '01', title: '架构说明', md: '# 架构说明\n\n正文。' })
  assert.equal(legacyPage.text, '## 架构说明（RepoWiki 页面 01）\n\n# 架构说明\n\n正文。')
  assert.ok(!legacyPage.text.includes('知识状态'))
  const pageBig = assembleWikiPageRefText({ pageId: '01', title: '大页', md: 'z'.repeat(13000), trust })
  assert.equal(pageBig.truncated, true)
  assert.ok(pageBig.text.startsWith('## 大页（RepoWiki 页面 01）\n\n> 知识状态：机器生成·未人工核验 ｜ 页修订:deadbeef'))
  assert.ok(pageBig.text.endsWith('\n\n……〔截断〕'))
  // 滞后的已核验页：状态行仍是 human-reviewed（核验针对当前页修订；新鲜度单独在行 2 如实报）
  const vp = assembleWikiPageRefText({
    pageId: '01',
    title: '大页',
    md: 'body',
    trust: { ...trust, verified: { by: 'human:user', at: '2026-12-26T00:00:00.000Z' } },
  })
  assert.ok(vp.text.includes('> 知识状态：人工已核验（human:user@2026-12-26T00:00:00.000Z，针对当前页修订）'))
})

test('ZB61-3 LX-4 修订快照纯函数：verified 随快照还原（sha 匹配才保留，不匹配不写键）', () => {
  const verified = { pageSha256: sha256('BODY-1'), at: '2026-12-26T00:00:00.000Z', by: 'human:user' }
  const snap = snapshotOfPage({ title: '页', chars: 1, files: ['a.ts'], verified })
  assert.deepEqual(snap?.verified, verified, '快照携带 verified')
  // 回滚目标正文 sha 与 verified 匹配 → 保留核验态
  const cur = { id: '01', title: '页', chars: 6 }
  const entryHit = pageEntryAfterRollback(cur, 'BODY-1', snap)
  assert.deepEqual(entryHit.verified, verified)
  // 回滚目标正文 sha 不匹配 → 不写 verified 键（核验失效）
  const entryMiss = pageEntryAfterRollback(cur, 'BODY-2', snap)
  assert.equal('verified' in entryMiss, false)
  // 无快照 + 当前条目已验证且 sha 与目标正文相同 → 仍携带
  const curVerified = { ...cur, verified: { pageSha256: sha256('TARGET'), at: '2026-12-26T01:00:00.000Z', by: 'human:user' } }
  assert.deepEqual(pageEntryAfterRollback(curVerified, 'TARGET', undefined).verified, curVerified.verified)
})

// ── 设置 store：LX-5 新键 + 部分更新 ──

test('ZB61-4 repoWikiSettingsStore：knowledgeToolEnabled 缺省关 / 旧文件无键=false / 部分更新不碰未传键', () => {
  const dir = tmpDir('settings')
  const store = createRepoWikiSettingsStore(dir)
  assert.equal(store.get().backflowEnabled, false)
  assert.equal(store.get().knowledgeToolEnabled, false, '出厂双关')
  // 旧 settings.json（无 knowledgeToolEnabled 键）→ false（deny-by-default，不回退出厂或开启态）
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ version: 1, updatedAt: 1, backflowEnabled: true }), 'utf8')
  const store2 = createRepoWikiSettingsStore(dir)
  assert.equal(store2.get().backflowEnabled, true)
  assert.equal(store2.get().knowledgeToolEnabled, false, '旧文件无键 = false')
  // 部分更新：只传 knowledgeToolEnabled 不动 backflowEnabled
  const after1 = store2.set({ knowledgeToolEnabled: true })
  assert.equal(after1.knowledgeToolEnabled, true)
  assert.equal(after1.backflowEnabled, true, '未传键保留 current（不写 false）')
  // 只传 backflowEnabled 不动 knowledgeToolEnabled
  const after2 = store2.set({ backflowEnabled: false })
  assert.equal(after2.backflowEnabled, false)
  assert.equal(after2.knowledgeToolEnabled, true, '未传键保留 current')
  // 落盘往返
  assert.equal(createRepoWikiSettingsStore(dir).get().knowledgeToolEnabled, true)
})

// ── E2E：服务面 ──

test('ZB61-5 ① 滞后状态头：改 1 个来源文件 → repo-wiki 注入行含「滞后」与数字 + meta 扩充', async () => {
  const env = await makeEnv([{ text: '一' }])
  try {
    // 改 1 个来源文件（src/a.ts → 页 00；size 变化让 stat 候选必中）
    writeFileSync(join(env.root, 'src', 'a.ts'), SRC_A + '// changed\n', 'utf8')
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, backflowEnabled: true })
    await runTurn(env, '看总览')
    const rows = injectionRows(env, 'repo-wiki')
    assert.equal(rows.length, 1, '首轮注入 1 行')
    const r = rows[0]!
    assert.ok(r.payload.includes('新鲜度：滞后（本页 1 个来源文件已变更，未经重新核验）'), `payload 含滞后与数字：${r.payload.slice(0, 300)}`)
    assert.ok(r.payload.includes('页修订:'))
    assert.ok(r.payload.includes('基线:非git基线'), '非 git 基线 → 非git基线 label')
    assert.equal(r.meta['trustTier'], 'unverified')
    assert.equal(r.meta['stalePageCount'], 1)
    assert.equal('baselineGitHead' in r.meta, false, '非 git 基线无 baselineGitHead 键')
    assert.equal(r.meta['pageSha256'], sha256(r.payload), 'sha256 = 含头注入文本回执自含')
    // 分页精确：页 01（src/b.ts 未动）不滞后 → repoWiki:get 明细里 affectedPages 只有 00
    const m = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    assert.deepEqual(m.staleDetail?.affectedPages.map((p) => p.id), ['00'])
  } finally {
    env.svc.dispose()
  }
})

test('ZB61-6 ②③④ 人工回源核验：正确 sha → 人工已核验（固化 ISO）→ 页尾改一字自动回落；陈旧 sha 拒绝且不落链', async () => {
  const env = await makeEnv([{ text: '一' }, { text: '二' }, { text: '三' }, { text: '四' }, { text: '五' }, { text: '六' }])
  try {
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, backflowEnabled: true })
    await runTurn(env, 'T1')
    assert.equal(injectionRows(env, 'repo-wiki').length, 1)
    // manifest 读面带派生 sha256（UI 核验按钮入参）
    const m0 = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    const p0 = m0.pages.find((p) => p.id === '00')!
    assert.equal(p0.sha256, sha256(PAGE00_MD), 'repoWikiGet 派生 sha256 = 盘页正文 sha')
    assert.equal(p0.sha256, sha256(p0.md ?? ''))

    // ④ 非法入参 / 不存在页
    await assert.rejects(
      () => env.svc.dispatch('repoWiki:verify', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '00', pageSha256: 'not-a-sha' }),
      /pageSha256 非法/,
    )
    await assert.rejects(
      () => env.svc.dispatch('repoWiki:verify', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '99', pageSha256: p0.sha256 }),
      /页面不存在/,
    )
    // ④ 陈旧 sha：先把盘页改掉，再用旧 sha 核验 → 抛错且不落链不写 manifest
    const mdFile = join(env.userData, 'repo-wiki', env.ws.id, 'pages', '00.md')
    writeFileSync(mdFile, PAGE00_MD + '（外部改动）\n', 'utf8')
    await assert.rejects(
      () => env.svc.dispatch('repoWiki:verify', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '00', pageSha256: p0.sha256 }),
      /页面已变化，请刷新后重核/,
    )
    assert.equal(verifyEvents(env).length, 0, '陈旧 sha 拒绝 = 无 repo-wiki/verify 叙事')
    const mAfterReject = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    assert.equal(mAfterReject.pages.find((p) => p.id === '00')?.verified, undefined, '拒绝不写 manifest.verified')
    // 还原盘页 → 用正确 sha 核验通过
    writeFileSync(mdFile, PAGE00_MD, 'utf8')
    const vr = (await env.svc.dispatch('repoWiki:verify', {
      workspaceId: env.ws.id,
      sessionId: env.sess.sessionId,
      pageId: '00',
      pageSha256: p0.sha256,
    })) as RepoWikiVerifyResultDTO
    assert.equal(vr.ok, true)
    assert.equal(vr.by, 'human:user')
    assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(vr.at), '固化 ISO 时间')
    assert.equal(vr.pageSha256, p0.sha256)
    assert.equal(typeof vr.seq, 'number')
    // 链上对象叙事（权威源）+ manifest 页级 verified（镜像）
    const vevs = verifyEvents(env)
    assert.equal(vevs.length, 1)
    const vp = vevs[0]!.payload as Record<string, unknown>
    assert.equal(vp['pageId'], '00')
    assert.equal(vp['pageSha256'], p0.sha256)
    assert.equal(vp['verifiedBy'], 'human:user')
    assert.equal(vp['verifiedAt'], vr.at)
    assert.equal(vevs[0]!.seq, vr.seq)
    const m1 = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    assert.deepEqual(m1.pages.find((p) => p.id === '00')?.verified, { pageSha256: p0.sha256, at: vr.at, by: 'human:user' })

    // ② 下一 turn：头变「人工已核验」+ 固化 ISO；meta.trustTier = human-reviewed；无变更 → 与基线一致
    await runTurn(env, 'T2')
    const rows2 = injectionRows(env, 'repo-wiki')
    assert.equal(rows2.length, 2, '核验后文本变 → 重注入')
    const r2 = rows2[1]!
    assert.ok(r2.payload.includes(`人工已核验（human:user@${vr.at}，针对当前页修订）`), `下一 turn 头 = 人工已核验 + 固化 ISO：${r2.payload.slice(0, 260)}`)
    assert.ok(r2.payload.includes('新鲜度：与基线一致（本页来源未见变更）'))
    assert.equal(r2.meta['trustTier'], 'human-reviewed')
    assert.equal(r2.meta['stalePageCount'], 0)
    // 再一轮不变 → 零新行（对账键含状态头——确定性）
    await runTurn(env, 'T3')
    assert.equal(injectionRows(env, 'repo-wiki').length, 2, '状态不变 = 零重注')

    // ③ 页尾改一字 → 自动回「机器生成·未人工核验」+ meta.trustTier 变 unverified
    writeFileSync(mdFile, PAGE00_MD + '。', 'utf8')
    await runTurn(env, 'T4')
    const rows4 = injectionRows(env, 'repo-wiki')
    assert.equal(rows4.length, 3, '页文变 → 重注入')
    const r4 = rows4[2]!
    assert.ok(r4.payload.includes('知识状态：机器生成·未人工核验'), 'sha 不符 → 核验态自动回落')
    assert.ok(!r4.payload.includes('人工已核验'), '不得残留人工已核验')
    assert.equal(r4.meta['trustTier'], 'unverified')
    assert.notEqual(r4.meta['pageSha256'], r2.meta['pageSha256'])

    // 回退到核验过的正文（sha 一致）→ 核验态自动恢复（verified 绑定 sha256，无需重新标记）
    writeFileSync(mdFile, PAGE00_MD, 'utf8')
    await runTurn(env, 'T5')
    const rows5 = injectionRows(env, 'repo-wiki')
    assert.equal(rows5.length, 4)
    assert.ok(rows5[3]!.payload.includes(`人工已核验（human:user@${vr.at}，针对当前页修订）`), '回到已核验正文 → 核验态恢复')
    assert.equal(rows5[3]!.meta['trustTier'], 'human-reviewed')

    // 新会话（无链上 verify 记录）→ 回退 manifest.verified 镜像，仍判 human-reviewed
    const sess2 = (await env.svc.dispatch('session:create', { workspaceId: env.ws.id })) as { sessionId: string }
    await waitTurnEnd(env, ((await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: sess2.sessionId, text: '新会话' })) as { turnId: string }).turnId)
    const rows6 = injectionRows(env, 'repo-wiki')
    assert.equal(rows6.length, 5, '新会话首轮：链上无该会话台账 → manifest 镜像兜底')
    const r6 = rows6[4]!
    assert.ok(r6.payload.includes(`人工已核验（human:user@${vr.at}，针对当前页修订）`), 'manifest.verified 镜像兜底 → 仍判人工已核验')
    assert.equal(r6.meta['trustTier'], 'human-reviewed')
    // 对象叙事不进模型消息（投影面只含文本头）
    const msgs = JSON.stringify(eventsOf(env).filter((e) => e.kind !== 'system'))
    assert.ok(!msgs.includes('"repo-wiki/verify"'))
  } finally {
    env.svc.dispose()
  }
})

test('ZB61-7 ⑤ 无 baseline 旧 manifest：头含「未知」且不含「与基线一致」；meta 不带 stalePageCount/baselineGitHead', async () => {
  const env = await makeEnv([{ text: '一' }], 'old')
  try {
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, backflowEnabled: true })
    await runTurn(env, '旧 wiki')
    const rows = injectionRows(env, 'repo-wiki')
    assert.equal(rows.length, 1)
    const r = rows[0]!
    assert.ok(r.payload.includes('新鲜度：未知（本页生成时未记录基线）'), '无 baseline → 未知')
    assert.ok(!r.payload.includes('与基线一致'), '不含「与基线一致」')
    assert.ok(!r.payload.includes('基线:'), '行 1 不带基线段')
    assert.equal(r.meta['trustTier'], 'unverified')
    assert.equal('stalePageCount' in r.meta, false, '未定位到页级 → 省略 stalePageCount 键')
    assert.equal('baselineGitHead' in r.meta, false)
    // 旧 manifest 无 baseline：repoWiki:get 也不报滞后
    const m = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    assert.equal(m.stale, undefined)
    assert.equal(m.staleDetail, undefined)
    assert.equal(typeof m.pages[0]?.sha256, 'string', 'sha256 派生照常（UI 核验按钮可用）')
  } finally {
    env.svc.dispose()
  }
})

test('ZB61-8 ⑥ 开关关=零注入零工具面变化；同状态连续 10 次 prepareTurn 注入行恒为 1', async () => {
  const steps = Array.from({ length: 14 }, () => ({ text: '收口' }))
  const env = await makeEnv(steps)
  try {
    // 关：零注入（即便带 baseline）
    await runTurn(env, '关态')
    assert.equal(injectionRows(env, 'repo-wiki').length, 0, '开关关 = 零 repo-wiki 注入行')
    assert.equal(injectionRows(env, 'wiki-page').length, 0, '无 @页 = 零 wiki-page 注入行')
    // 开：连续 11 个 turn → repo-wiki 注入行恒为 1（幂等对账键含状态头）
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, backflowEnabled: true })
    for (let i = 0; i < 11; i++) await runTurn(env, `轮-${i}`)
    assert.equal(injectionRows(env, 'repo-wiki').length, 1, '同状态连续 prepareTurn 11 次：repo-wiki 注入行恒为 1')
  } finally {
    env.svc.dispose()
  }
})

test('ZB61-9 ⑥b @页面引用注入带状态头 + meta 汇总（trustTier / stalePageCount）；核验后重注 human-reviewed', async () => {
  const env = await makeEnv([{ text: '一' }, { text: '二' }, { text: '三' }, { text: '四' }])
  try {
    await env.svc.dispatch('wikiPageRef:add', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '01' })
    await runTurn(env, '引用架构页')
    const injects1 = injectionRows(env, 'wiki-page').filter((r) => r.meta['op'] === 'inject')
    assert.equal(injects1.length, 1)
    const r1 = injects1[0]!
    assert.ok(r1.payload.startsWith('## 架构说明（RepoWiki 页面 01）\n\n> 知识状态：机器生成·未人工核验'), '标题 → 状态头 → 正文')
    assert.ok(r1.payload.includes('新鲜度：与基线一致（本页来源未见变更）'))
    assert.equal(r1.meta['trustTier'], 'unverified')
    assert.equal(r1.meta['stalePageCount'], 0)
    // 核验页 01 → 下一 turn 重注 + meta 汇总 human-reviewed
    const m = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    const p1 = m.pages.find((p) => p.id === '01')!
    await env.svc.dispatch('repoWiki:verify', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '01', pageSha256: p1.sha256 })
    await runTurn(env, '再引用')
    const injects2 = injectionRows(env, 'wiki-page').filter((r) => r.meta['op'] === 'inject')
    assert.equal(injects2.length, 2, '引用文本（含状态头）变 → 重注')
    const r2 = injects2[1]!
    assert.ok(r2.payload.includes('人工已核验（human:user@'), '已核验页带头')
    assert.equal(r2.meta['trustTier'], 'human-reviewed')
    assert.equal(r2.meta['stalePageCount'], 0)
  } finally {
    env.svc.dispose()
  }
})

test('ZB61-10 ⑦ >12,000 字符且滞后的页 @引用：头完整保留 + 尾带截断标记 + meta.truncated（句柄级：抬高合并预算）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb61-h-'))
  const bigMd = '# 大页\n\n' + 'z'.repeat(12500)
  const trust: KnowledgeTrustInput = {
    pageId: '01',
    pageRev: 'feedc0de',
    baselineLabel: '9f31c2ab',
    baselineGitHead: '9f31c2ab00000000000000000000000000000000',
    stalePageCount: 2,
    repoHeadMoved: false,
  }
  const deps: SessionHandleDeps = {
    workspaceId: 'ws',
    authzTimeoutMs: 100,
    sessionsDir: dir,
    emitEvent: () => {},
    emitAuthzPending: () => {},
    emitAuthzResolved: () => {},
    waitAuthzDecision: async () => ({ response: 'deny' }),
    contextWindow: 100_000,
    memoryBudgetChars: 30_000, // 抬高合并预算（缺省 8000 会先抛 CAR-E-MEM-BUDGET——R2-7 先例）
    // LX-4：最小 wiki 面——只挂 loadWikiPage（页含 trust）
    loadWikiPage: (pageId: string) => (pageId === '01' ? { pageId: '01', title: '大页', md: bigMd, trust } : null),
  }
  const h = SessionHandle.createFresh({ sessionId: 'S-zb61-10', workspaceId: 'ws', workspaceRoot: dir, configModel: 'm', modelError: null, deps })
  h.attachModelFn(async () => ({ stopReason: 'stop', text: '收口', secretsRedacted: 0 }))
  h.wikiPageRefAdd('01')
  h.sendTurn('看大页')
  for (let i = 0; i < 300 && h.busy; i++) await new Promise((r) => setTimeout(r, 10))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(h.busy, false, '回合收口')
  const rows = h.log.events.filter((e) => e.kind === 'system' && (e.meta as Record<string, unknown> | null)?.['injection'] === 'wiki-page' && (e.meta as Record<string, unknown> | null)?.['op'] === 'inject')
  assert.equal(rows.length, 1, 'inject 行落链')
  const ev = rows[0] as unknown as { payload: string; meta: Record<string, unknown> }
  const payload = String(ev.payload ?? '')
  assert.ok(payload.startsWith('## 大页（RepoWiki 页面 01）\n\n> 知识状态：机器生成·未人工核验 ｜ 页修订:feedc0de ｜ 基线:9f31c2ab\n> 新鲜度：滞后（本页 2 个来源文件已变更，未经重新核验）\n> 使用纪律：'))
  assert.ok(payload.endsWith('\n\n……〔截断〕'), '正文超 12,000 → 尾带截断标记')
  assert.ok(payload.length < 12600, `截断后总长受控（实际 ${payload.length}）`)
  assert.equal(ev.meta['truncated'], true)
  assert.equal(ev.meta['trustTier'], 'unverified')
  assert.equal(ev.meta['stalePageCount'], 2)
  assert.equal(ev.meta['baselineGitHead'], '9f31c2ab00000000000000000000000000000000')
})

test('ZB61-11 写入链：verify 持久化把 verified 写进 manifest.json；读盘后 repoWikiGet 原样带出', async () => {
  const env = await makeEnv([{ text: '一' }])
  try {
    const m0 = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    const p = m0.pages.find((x) => x.id === '01')!
    await env.svc.dispatch('repoWiki:verify', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, pageId: '01', pageSha256: p.sha256 })
    const raw = JSON.parse(readFileSync(join(env.userData, 'repo-wiki', env.ws.id, 'manifest.json'), 'utf8')) as { pages: Array<{ id: string; verified?: { pageSha256: string; at: string; by: string } }> }
    const rawP1 = raw.pages.find((x) => x.id === '01')!
    assert.equal(rawP1.verified?.pageSha256, p.sha256)
    assert.equal(rawP1.verified?.by, 'human:user')
    assert.equal(raw.pages.find((x) => x.id === '00')?.verified, undefined, '只标当前页（不提供一键全部核验）')
  } finally {
    env.svc.dispose()
  }
})

test('ZB61-12 peekGitHead 零子进程读 HEAD：loose ref / packed-refs / detached / worktree gitdir 文件 / 畸形 → null', () => {
  const base = tmpDir('peek')
  // ① loose ref + 子目录沿父目录找 .git
  const r1 = join(base, 'r1')
  mkdirSync(join(r1, '.git', 'refs', 'heads'), { recursive: true })
  const shaA = 'a'.repeat(40)
  writeFileSync(join(r1, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  writeFileSync(join(r1, '.git', 'refs', 'heads', 'main'), shaA + '\n', 'utf8')
  assert.equal(peekGitHead(join(r1, 'sub', 'deep')), shaA, '子目录沿父目录找 .git + loose ref')
  // ② packed-refs（无 loose ref）
  const r2 = join(base, 'r2')
  mkdirSync(join(r2, '.git'), { recursive: true })
  const shaB = 'B'.repeat(40)
  writeFileSync(join(r2, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n', 'utf8')
  writeFileSync(join(r2, '.git', 'packed-refs'), `# pack-refs with: peeled\n${shaB} refs/heads/feature/x\n^${'c'.repeat(40)}\n`, 'utf8')
  assert.equal(peekGitHead(r2), shaB.toLowerCase(), 'packed-refs 命中且小写化')
  // ③ detached HEAD（裸 sha）
  const r3 = join(base, 'r3')
  mkdirSync(join(r3, '.git'), { recursive: true })
  const shaC = 'c'.repeat(40)
  writeFileSync(join(r3, '.git', 'HEAD'), shaC.toUpperCase() + '\n', 'utf8')
  assert.equal(peekGitHead(r3), shaC, '裸 sha（detached）小写化')
  // ④ worktree：.git 是 gitdir 文件（相对路径）
  const r4 = join(base, 'r4')
  const realGit = join(base, 'real-git-r4')
  mkdirSync(join(r4, 'src'), { recursive: true })
  mkdirSync(join(realGit, 'refs', 'heads'), { recursive: true })
  const shaD = 'd'.repeat(40)
  writeFileSync(join(realGit, 'HEAD'), 'ref: refs/heads/wt\n', 'utf8')
  writeFileSync(join(realGit, 'refs', 'heads', 'wt'), shaD + '\n', 'utf8')
  writeFileSync(join(r4, '.git'), 'gitdir: ../real-git-r4\n', 'utf8')
  assert.equal(peekGitHead(join(r4, 'src')), shaD, '.git 文件（gitdir 相对路径）worktree 可读')
  // ⑤ 畸形 .git 文件 → null（不抛）
  const r5 = join(base, 'r5')
  mkdirSync(r5, { recursive: true })
  writeFileSync(join(r5, '.git'), 'not a gitdir line\n', 'utf8')
  assert.equal(peekGitHead(r5), null, '畸形 .git 文件 → null（不抛）')
})

test('ZB61-13 状态头快照缓存指纹：先预热（repoWiki:get）→ 改来源文件 → 指纹变化令缓存失效重算（get 与下一 turn 都报滞后 1）', async () => {
  const env = await makeEnv([{ text: '一' }, { text: '二' }])
  try {
    // ① 预热：首次 repoWiki:get 读时现算并写入快照缓存（未改文件 → 无受影响页）
    const m0 = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    assert.deepEqual(m0.staleDetail?.affectedPages ?? [], [], '未改文件：无受影响页（快照已入缓存）')
    // ② 改来源文件（size 变化 → stat 候选必中）→ 指纹变化 → 不许复用旧快照
    writeFileSync(join(env.root, 'src', 'a.ts'), SRC_A + '// cache-fingerprint check\n', 'utf8')
    const m1 = (await env.svc.dispatch('repoWiki:get', { workspaceId: env.ws.id })) as RepoWikiManifestDTO
    assert.deepEqual(m1.staleDetail?.affectedPages.map((p) => p.id), ['00'], '指纹变化 → 缓存失效重算（非复用旧快照）')
    assert.equal(m1.staleDetail?.affectedPages[0]?.changedSources.length, 1)
    // ③ 同一快照供下一 turn 状态头消费
    await env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, backflowEnabled: true })
    await runTurn(env, '看总览')
    const r = injectionRows(env, 'repo-wiki')[0]!
    assert.ok(r.payload.includes('新鲜度：滞后（本页 1 个来源文件已变更，未经重新核验）'))
    assert.equal(r.meta['stalePageCount'], 1)
  } finally {
    env.svc.dispose()
  }
})