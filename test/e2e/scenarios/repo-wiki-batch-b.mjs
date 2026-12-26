// LiveX-Wiki 随批 B（LX-4 / LX-5 · 2026-12-26 用户令「批 B」）：
//  LX-4 人工回源核验（UI 核验钮 → manifest 页级 verified + 链上 repo-wiki/verify 叙事 → 重进仍在 → 盘页改一字自动回落）
//  LX-5 知识工具开关（缺省关 → 开启独立于回流且持久化）→ 聊天发 KNOWLEDGE-READ → 假网关台本连调 3 次 knowledge_read
//  （wiki 目录 / 读 00 总览页〔LX-4 状态头 + 滞后 1 + 纪律尾注〕/ memory 目录）→ 收口 → 关开关摘除 + 持久化。
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'
import { TA } from '../harness/page.mjs'

export const id = 'repo-wiki-batch-b'
export const title = 'RepoWiki：人工回源核验 + knowledge_read 按需知识工具'

const SQ = "const __sq = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim()"

const STATE = `(() => { ${SQ}
  const md = document.querySelector('.rw-content .rw-md')
  const vt = document.querySelector('[data-testid="rw-knowledge-tool-toggle"]')
  const bf = [...document.querySelectorAll('.rw-gen label.inline input[type=checkbox]')][0]
  return {
    pages: [...document.querySelectorAll('.rw-page')].map((b) => __sq(b.textContent)),
    body: __sq(md?.textContent),
    verifyBar: __sq(document.querySelector('[data-testid="rw-verify-bar"]')?.textContent),
    verifyDisabled: document.querySelector('[data-testid="rw-verify-btn"]')?.disabled ?? null,
    verified: !!document.querySelector('[data-testid="rw-verified-badge"]'),
    verifiedText: __sq(document.querySelector('[data-testid="rw-verified-badge"]')?.textContent),
    ktExists: !!vt,
    ktChecked: vt ? vt.checked : null,
    ktDisabled: vt ? vt.disabled : null,
    bfChecked: bf ? bf.checked : null,
  } })()`

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex')

const readChain = (ws, sid) =>
  readFileSync(join(ws, '.car', 'sessions', `${sid}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))

export async function run(ctx) {
  const { api, page, ledger, shot, ws, userData, wsId } = ctx
  const wikiDir = join(userData, 'repo-wiki', wsId)
  const pageFile = join(wikiDir, 'pages', '00.md')
  const manifestFile = join(wikiDir, 'manifest.json')
  const aTxt = join(ws, 'a.txt')
  const aOrig = readFileSync(aTxt, 'utf8')

  const enter = async () => {
    await api.eval(`document.querySelector('button.item[title^="RepoWiki"]')?.click()`)
    await waitFor(api, `!!document.querySelector('.rw-gen')`, 10000)
    await sleep(400)
  }
  const reenter = async () => {
    await api.eval(`document.querySelector('button.item[title^="设置"]')?.click()`)
    await waitFor(api, `!document.querySelector('.rw-gen')`, 8000)
    await enter()
  }
  const openPage0 = async () => {
    await api.eval(`document.querySelectorAll('.rw-page')[0]?.click()`)
    await waitFor(api, `!!document.querySelector('[data-testid="rw-verify-bar"]')`, 8000)
    await sleep(300)
  }
  // 从非会话视图（RepoWiki 等）回到会话：先按会话行，再点侧栏底部「← 返回会话」（全套 e2e 里会话行可能被
  // 水位线/已选态吞掉而不切视图——全套实跑踩坑）；以 textarea 可见（offsetParent 非空）为准。
  const ensureChat = async () => {
    await page.openSession('ws', 'S-main')
    await api.eval(`(() => { const b = [...document.querySelectorAll('.side-foot button')].find((x) => (x.textContent || '').includes('返回会话')); if (b && b.offsetParent !== null) b.click(); return true })()`)
    await waitFor(api, `(() => { const el = document.querySelector('.chat-input textarea'); return !!el && el.offsetParent !== null })()`, 8000)
    await sleep(300)
  }
  const KR_TEXT = 'KNOWLEDGE-READ：按需读取本工作区知识并汇报'
  let sendDiag = null
  let queueDiag = null

  let v0 = null
  let v1 = null
  let manifest1 = null
  let verifyEv = null
  let sha1 = null
  let v2 = null
  let v3 = null
  let k1 = null
  let k2 = null
  let answered = false
  let krResults = []
  let authzKr = []
  let k3 = null
  let k4 = null
  try {
    // ── 准备：S-main 生成两页 RepoWiki ──
    await ensureChat()
    await enter()
    await api.clickText('生成 RepoWiki', '.rw-gen button')
    await waitFor(api, `document.querySelectorAll('.rw-page').length === 2 && !document.querySelector('.rw-gen .btn.danger')`, 30000)
    await sleep(700)
    await openPage0()
    v0 = await api.eval(STATE)
    await shot('rw-batch-b-initial')

    // ── RW-B-1：LX-4 人工回源核验（逐页按钮 → manifest.verified + 链上 repo-wiki/verify）；改盘页一字自动回落 ──
    await api.eval(`document.querySelector('[data-testid="rw-verify-btn"]')?.click()`)
    await waitFor(api, `!!document.querySelector('[data-testid="rw-verified-badge"]')`, 8000)
    await sleep(500)
    v1 = await api.eval(STATE)
    manifest1 = JSON.parse(readFileSync(manifestFile, 'utf8'))
    const page1 = readFileSync(pageFile, 'utf8')
    sha1 = sha256(page1)
    const chain1 = readChain(ws, 'S-main')
    verifyEv = chain1.filter((e) => e.kind === 'system' && e.payload && typeof e.payload === 'object' && e.payload.type === 'repo-wiki/verify')
    await shot('rw-batch-b-verified')

    // 重进视图：已核验徽标仍在（manifest 镜像持久——不依赖组件内存）
    await reenter()
    await openPage0()
    v2 = await api.eval(STATE)

    // 盘页被外部改一字 → 重进 → 核验自动回落（sha 不符）+ 按钮恢复可点
    writeFileSync(pageFile, page1 + '。', 'utf8')
    await reenter()
    await openPage0()
    v3 = await api.eval(STATE)
    await shot('rw-batch-b-invalidated')

    // 改 1 个页来源文件（a.txt 追加行；产物 = 滞后 1）——供 LX-5 读页头里的新鲜度行可观测；finally 还原
    writeFileSync(aTxt, aOrig + 'E2E-STALE-MARK：批 B 知识头滞后夹具追加行。\n', 'utf8')

    // ── RW-B-2：LX-5 知识工具开关（缺省关 / 开启独立于回流 / 重进持久化）──
    await api.eval(`document.querySelector('[data-testid="rw-knowledge-tool-toggle"]')?.click()`)
    await waitFor(api, `document.querySelector('[data-testid="rw-knowledge-tool-toggle"]')?.checked === true`, 8000)
    await sleep(300)
    k1 = await api.eval(STATE)
    await reenter()
    k2 = await api.eval(STATE)

    // ── RW-B-3：发消息 → 假网关台本连调 3 次 knowledge_read（目录 / 00 总览页 / 记忆目录）→ 收口 ──
    await ensureChat()
    // 全套顺序实踩（verify #3）：前面 batch-c-input-nav 的 BUSY-1 在 S-main 留下「已停止的暂停队列」（STEER-1 待执行），
    // 暂停态下发消息会被发送前确认条（ZS-1）拦截——setInput('') 不落链，等 DONE 必超时。先点【继续队列】把遗留队列续跑清空；
    // 单跑本场景时 S-main 无遗留队列 → 本分支跳过。
    const legacyPaused = await api.eval(
      `(() => ({ banner: !!document.querySelector('[data-testid="queue-paused-banner"]'), resumeBtn: !!document.querySelector('[data-testid="queue-resume"]') }))()`,
    )
    if (legacyPaused.banner || legacyPaused.resumeBtn) {
      await api.eval(`document.querySelector('[data-testid="queue-resume"]')?.click()`)
      await waitFor(api, `!document.querySelector('[data-testid="queue-paused-banner"]') && !document.querySelector('[data-testid="queue-dock"]') && !document.querySelector('.live')`, 30000)
      await sleep(500)
    }
    queueDiag = { legacyPaused, after: await api.eval(`(() => ({ banner: !!document.querySelector('[data-testid="queue-paused-banner"]'), dock: !!document.querySelector('[data-testid="queue-dock"]'), live: !!document.querySelector('.live') }))()`) }
    // 发送：输入落值后回读 textarea 值与发送钮 disabled（防 openSession 草稿恢复/暂停确认条把输入清掉却点了个寂寞）→ 点发送 → 600ms 回读确认没被拦
    let pre = null
    for (let attempt = 0; attempt < 3; attempt++) {
      await page.setInput(TA, KR_TEXT)
      await page.focusTa()
      await sleep(200)
      const v = await page.taValue()
      const btn = await api.eval(`(() => { const b = [...document.querySelectorAll('.chat-input button')].find((x) => (x.textContent || '').trim() === '发送'); return b ? { disabled: !!b.disabled } : null })()`)
      pre = { v, btn }
      if (v === KR_TEXT && btn && btn.disabled === false) break
    }
    const sendClick = await api.clickText('发送', '.chat-input button')
    await sleep(700)
    const post = await api.eval(
      `(() => ({ ta: document.querySelector('.chat-input textarea')?.value ?? null, confirm: !!document.querySelector('[data-testid="send-queue-confirm"]'), err: document.querySelector('.error[role="alert"]')?.textContent ?? null, userBubbles: document.querySelectorAll('.chat-scroll .msg.user').length, status: document.querySelector('.status')?.textContent ?? null }))()`,
    )
    sendDiag = { typedOk: pre?.v === KR_TEXT, sendBtn: pre?.btn ?? null, sendOk: sendClick?.ok === true, sendClick, post }
    await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.agent')].some((e) => (e.textContent || '').includes('KNOWLEDGE-READ-DONE'))`, 30000)
    answered = true
    await sleep(400)
    const chain2 = readChain(ws, 'S-main')
    // 同一调用 id 的成功路径有内核中间记录（authorization-denied 占位，granted:true）在前、真结果在后 → 取末条
    const krLastById = {}
    for (const e of chain2) {
      if (e.kind === 'toolResult' && String(e.payload?.id ?? '').startsWith('call_kr_')) krLastById[e.payload.id] = e.payload?.result && typeof e.payload.result === 'object' ? e.payload.result : { __error: e.payload?.error ?? JSON.stringify(e.payload) }
    }
    krResults = Object.values(krLastById)
    authzKr = chain2.filter((e) => e.kind === 'turnEnd' && String(e.turnId).includes(':ro-tool:knowledge_read:'))
    await shot('rw-batch-b-knowledge-read')

    // ── RW-B-4：关开关 → 摘除 + 重进持久化 ──
    await enter()
    await api.eval(`document.querySelector('[data-testid="rw-knowledge-tool-toggle"]')?.click()`)
    await waitFor(api, `document.querySelector('[data-testid="rw-knowledge-tool-toggle"]')?.checked === false`, 8000)
    await sleep(300)
    k3 = await api.eval(STATE)
    await reenter()
    k4 = await api.eval(STATE)
  } finally {
    writeFileSync(aTxt, aOrig, 'utf8')
    await page.openSession('ws', 'S-main').catch(() => {})
  }

  const has = (s, t) => String(s ?? '').includes(t)
  const kr0 = krResults[0] ?? {}
  const kr1 = krResults[1] ?? {}
  const kr2 = krResults[2] ?? {}
  ledger.rec(
    'RW-B-1',
    'LX-4 人工回源核验：初始「未人工核验（机器生成）」→ 点核验钮 → 徽标 ✓ 已核验 · human:user@ISO + 钮禁用 + manifest.verified 绑定当前页 sha256 + 链上 repo-wiki/verify 叙事；重进徽标仍在；盘页改一字 → 自动回落「未人工核验」+ 钮恢复可点',
    has(v0?.verifyBar, '未人工核验（机器生成）') &&
      v0?.verified === false &&
      v0?.verifyDisabled === false &&
      v1?.verified === true &&
      has(v1?.verifiedText, '✓ 已核验') &&
      has(v1?.verifiedText, 'human:user@') &&
      v1?.verifyDisabled === true &&
      manifest1?.pages?.[0]?.verified?.pageSha256 === sha1 &&
      manifest1?.pages?.[0]?.verified?.by === 'human:user' &&
      verifyEv?.length === 1 &&
      verifyEv[0]?.payload?.pageId === '00' &&
      verifyEv[0]?.payload?.pageSha256 === sha1 &&
      verifyEv[0]?.payload?.verifiedBy === 'human:user' &&
      v2?.verified === true &&
      v3?.verified === false &&
      has(v3?.verifyBar, '未人工核验') &&
      v3?.verifyDisabled === false,
    { v0: { bar: v0?.verifyBar, dis: v0?.verifyDisabled }, v1: { text: v1?.verifiedText, dis: v1?.verifyDisabled }, manifestVerified: manifest1?.pages?.[0]?.verified, verifyEv: verifyEv?.length, v2: { verified: v2?.verified }, v3: { verified: v3?.verified, dis: v3?.verifyDisabled } },
  )
  ledger.rec(
    'RW-B-2',
    'LX-5 知识工具开关：缺省关（独立于「知识回流引用开关」——回流仍关）；点击开启 → 已勾选且不联动回流；重进视图仍勾选（per-workspace 持久化）',
    v0?.ktExists === true && v0?.ktChecked === false && v0?.ktDisabled === false && v0?.bfChecked === false && k1?.ktChecked === true && k1?.bfChecked === false && k2?.ktChecked === true,
    { v0: { exists: v0?.ktExists, checked: v0?.ktChecked, bf: v0?.bfChecked }, k1: { kt: k1?.ktChecked, bf: k1?.bfChecked }, k2: { kt: k2?.ktChecked } },
  )
  ledger.rec(
    'RW-B-3',
    'LX-5 knowledge_read 全链真跑（UI 发消息 → 假网关台本 3 次工具调用 → 收口）：目录（count 2 / trustTier / stalePageCount=1）→ 读 00 总览页（状态头「机器生成·未人工核验」+「滞后（本页 1 个来源文件已变更）」+ 尾注纪律行 + pageSha256）→ 记忆目录；授权 ⓪⁼ 直判 3 次 APPROVED policy 落链',
    answered === true &&
      sendDiag?.typedOk === true &&
      sendDiag?.sendOk === true &&
      krResults.length === 3 &&
      kr0.kind === 'wiki' &&
      kr0.count === 2 &&
      kr0.pages?.[0]?.id === '00' &&
      kr0.pages?.[0]?.trustTier === 'unverified' &&
      kr0.pages?.[0]?.stalePageCount === 1 &&
      kr1.kind === 'wiki' &&
      kr1.id === '00' &&
      kr1.trustTier === 'unverified' &&
      typeof kr1.pageSha256 === 'string' &&
      kr1.pageSha256.length === 64 &&
      has(kr1.text, '知识状态：机器生成·未人工核验') &&
      has(kr1.text, '新鲜度：滞后（本页 1 个来源文件已变更，未经重新核验）') &&
      has(kr1.text, '下一步：用上面给出的来源路径经 fs_read 回核当前代码') &&
      has(kr1.text, '证据齐备即停止读取') &&
      kr2.kind === 'memory' &&
      typeof kr2.count === 'number' &&
      authzKr.length === 3 &&
      authzKr.every((a) => a.payload?.decision === 'APPROVED' && a.payload?.decidedBy === 'policy' && JSON.stringify(a.meta ?? {}).includes('knowledge_read')),
    {
      answered,
      queueDiag,
      sendDiag,
      kr0: { kind: kr0.kind, count: kr0.count, p0: kr0.pages?.[0] },
      kr1: { kind: kr1.kind, id: kr1.id, trustTier: kr1.trustTier, sha: String(kr1.pageSha256 ?? '').slice(0, 8), textHead: String(kr1.text ?? '').slice(0, 260), tail: String(kr1.text ?? '').slice(-90) },
      kr2: { kind: kr2.kind, count: kr2.count },
      authzKr: authzKr.map((a) => a.payload?.decision),
    },
  )
  ledger.rec(
    'RW-B-4',
    'LX-5 关开关：取消勾选 → 立即摘除（会话工具面同步）；重进视图仍未勾选（关闭持久化）',
    k3?.ktChecked === false && k4?.ktChecked === false,
    { k3: k3?.ktChecked, k4: k4?.ktChecked },
  )
}