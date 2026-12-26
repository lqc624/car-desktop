// LiveX-Wiki 随批 A（LX-1 / LX-2 / LX-3 · 2026-12-26 用户令「批 A」）：RepoWiki 页级来源 + 滞后两组报告 + 页版本历史回滚。
// 真实链路：假网关 RepoWiki 台本（页正文带生成代号）→ UI 生成落盘 → 改工作区文件 → 重进视图读滞后报告（两组分列 + 固定文案）
// → 重新生成 → 版本历史（先上链留底）→「查看改动」→「还原到修订前」（二次确认 → rollback 叙事 → 原子写回 → 盘页逐字节回到上一代）
// → 外部改动 → 回滚置灰（防覆盖未入链改动）。
// 夹具工作区在桌面仓内且被 .gitignore 忽略（.e2e/）——git 对它全盲：滞后全靠语料面对拍兜底（LX-2 并集口径）。
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'

export const id = 'repo-wiki-batch-a'
export const title = 'RepoWiki：页级来源 + 滞后两组报告 + 版本历史回滚'

/** 页面内压空白（模板串里正则要双反斜杠——单反斜杠的 \s 在模板串里会退化成字母 s） */
const SQ = "const __sq = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim()"

const STATE = `(() => { ${SQ}
  const md = document.querySelector('.rw-content .rw-md')
  return {
    pages: [...document.querySelectorAll('.rw-page')].map((b) => __sq(b.textContent)),
    tips: [...document.querySelectorAll('.rw-page')].map((b) => b.title),
    stale: __sq(document.querySelector('[data-testid="rw-stale"]')?.textContent),
    stalePages: __sq(document.querySelector('[data-testid="rw-stale-pages"]')?.textContent),
    staleUnmapped: __sq(document.querySelector('[data-testid="rw-stale-unmapped"]')?.textContent),
    body: __sq(md?.textContent),
    histSum: __sq(document.querySelector('.rw-hist-sum')?.textContent),
    histRows: [...document.querySelectorAll('details.rw-hist tbody tr')].map((tr) => __sq(tr.textContent)),
    dirty: !!document.querySelector('[data-testid="rw-history-dirty"]'),
    diff: !!document.querySelector('[data-testid="rw-revision-diff"]'),
    diffStats: __sq(document.querySelector('[data-testid="rw-revision-stats"]')?.textContent),
    rollbackBtns: [...document.querySelectorAll('[data-testid^="rw-rollback-"]')].map((b) => ({ id: b.dataset.testid, disabled: b.disabled === true, text: __sq(b.textContent) })),
  } })()`

export async function run(ctx) {
  const { api, page, ledger, shot, ws, userData, wsId } = ctx
  const pageFile = join(userData, 'repo-wiki', wsId, 'pages', '00.md')
  const aTxt = join(ws, 'a.txt')
  const newFile = join(ws, 'new-module.txt')
  const aOrig = readFileSync(aTxt, 'utf8')

  const enter = async () => {
    await api.eval(`document.querySelector('button.item[title^="RepoWiki"]')?.click()`)
    await waitFor(api, `!!document.querySelector('.rw-gen')`, 10000)
    await sleep(400)
  }
  /** 切走再切回 = 视图重挂载 → manifest 重读（滞后报告读取时现算） */
  const reenter = async () => {
    await api.eval(`document.querySelector('button.item[title^="设置"]')?.click()`)
    await waitFor(api, `!document.querySelector('.rw-gen')`, 8000)
    await enter()
  }
  const openHistory = async () => {
    await api.eval(`document.querySelector('.rw-page')?.click()`)
    await waitFor(api, `!!document.querySelector('details.rw-hist')`, 8000)
    await api.eval(`document.querySelector('details.rw-hist').open = true`)
    await sleep(350)
  }
  const bodyHas = (tag) => `(() => { const b = document.querySelector('.rw-content .rw-md'); return !!b && b.textContent.includes(${JSON.stringify(tag)}) })()`

  // confirm 捕获（真实弹窗会阻塞 CDP 求值——记录文案并放行；finally 还原原生 confirm）
  await api.eval(`(() => { window.__rwConfirmOrig = window.confirm.bind(window); window.__rwConfirm = ''; window.confirm = (msg) => { window.__rwConfirm = String(msg); return true }; return true })()`)

  let g1 = null
  let disk1 = null
  let s1 = null
  let h1 = null
  let g2 = null
  let d1 = null
  let r1 = null
  let confirmText = null
  let diskAfter = null
  let status = null
  let x1 = null
  let confirmAfter = null
  let diskX = null
  try {
    // ── RW-A-1：生成 → 页钮带来源数与血缘提示（LX-1）──
    await page.openSession('ws', 'S-main')
    await enter()
    await api.clickText('生成 RepoWiki', '.rw-gen button')
    await waitFor(api, `document.querySelectorAll('.rw-page').length === 2 && !document.querySelector('.rw-gen .btn.danger')`, 30000)
    await sleep(700)
    g1 = await api.eval(STATE)
    disk1 = readFileSync(pageFile, 'utf8')
    await shot('rw-batch-a-generated')

    // ── RW-A-2：改一个页来源文件 + 新增一个文件 → 重进视图 → 滞后报告两组分列（LX-2）──
    writeFileSync(aTxt, aOrig + 'E2E-STALE-MARK：批 A 滞后报告夹具追加行。\n', 'utf8')
    writeFileSync(newFile, 'E2E-NEW-MODULE：批 A 地图外新增文件夹具。\n', 'utf8')
    await reenter()
    s1 = await api.eval(STATE)
    await shot('rw-batch-a-stale')

    // ── RW-A-3：版本历史——初版 1 条（初版不可回滚）→ 重新生成 → 2 条 → 查看改动（LX-3）──
    await openHistory()
    h1 = await api.eval(STATE)
    await api.clickText('重新生成', '.rw-gen .mem-ops button.btn.primary')
    await waitFor(api, bodyHas('RW-GEN-2'), 30000)
    await sleep(900)
    g2 = await api.eval(STATE)
    await shot('rw-batch-a-regenerated')
    // 第 2 行（重新生成）才是两代正文的对照；第 1 行是初版（before 为空 → 整页新增 +6 −0，首跑实测选错行）。
    // clickText 的 scope 即候选元素选择器（非容器）——须直接落到行内按钮。
    const clickDiff = await api.clickText('查看改动', 'details.rw-hist tbody tr:nth-child(2) button.mini')
    await waitFor(api, `!!document.querySelector('[data-testid="rw-revision-diff"]')`, 8000)
    await sleep(300)
    d1 = { ...(await api.eval(STATE)), click: clickDiff }
    await shot('rw-batch-a-diff')

    // ── RW-A-4：还原到修订前——二次确认文案 → 页正文与盘页逐字节回到上一代 → 历史追加 rollback 行 ──
    await api.eval(`window.__rwConfirm = ''`)
    await api.clickSel(`[data-testid="${g2.rollbackBtns[0]?.id}"]`)
    await waitFor(api, bodyHas('RW-GEN-1'), 15000)
    await sleep(900)
    r1 = await api.eval(STATE)
    confirmText = await api.eval(`window.__rwConfirm`)
    diskAfter = readFileSync(pageFile, 'utf8')
    status = await page.status()
    await shot('rw-batch-a-rolled-back')

    // ── RW-A-5：盘页被外部改动 → 徽标 + 提示 + 回滚钮全部置灰（点击不触发确认、盘页不动）──
    const EXTERNAL = '# 外部改动\n\nE2E-EXTERNAL：未经链留底的盘页改动。\n'
    writeFileSync(pageFile, EXTERNAL, 'utf8')
    await reenter()
    await openHistory()
    x1 = await api.eval(STATE)
    await api.eval(`window.__rwConfirm = ''`)
    await api.eval(`document.querySelector('[data-testid^="rw-rollback-"]')?.click()`)
    await sleep(400)
    confirmAfter = await api.eval(`window.__rwConfirm`)
    diskX = readFileSync(pageFile, 'utf8')
    await shot('rw-batch-a-external-dirty')
  } finally {
    // 还原夹具与页面态（后续场景不受影响）：a.txt 原文 · 删除新增文件 · 原生 confirm · 回到聊天视图
    writeFileSync(aTxt, aOrig, 'utf8')
    try {
      unlinkSync(newFile)
    } catch {
      /* 未建 */
    }
    await api.eval(`(() => { if (window.__rwConfirmOrig) window.confirm = window.__rwConfirmOrig; return true })()`)
    await page.openSession('ws', 'S-main').catch(() => {})
  }

  const has = (s, t) => String(s ?? '').includes(t)
  ledger.rec(
    'RW-A-1',
    'UI 生成 RepoWiki：两页落盘；页钮带来源数与血缘提示（侧重 + 来源文件——LX-1 持久化）；刚生成零滞后',
    g1?.pages?.length === 2 && has(g1.pages[0], '项目总览') && has(g1.pages[0], '2 来源') && has(g1.tips[0], '侧重：总览') && has(g1.tips[0], 'car.config.ts') && has(g1.tips[0], 'a.txt') && g1.stale === '' && has(disk1, 'RW-GEN-1'),
    { g1, diskHead: String(disk1).slice(0, 60) },
  )
  ledger.rec(
    'RW-A-2',
    '改页来源文件 + 新增文件 → 滞后报告两组分列：受影响页面（内容已确认变更）/ 未归入清单（新增）+ 固定文案「不代表其无影响」；git 全盲的夹具工作区照样报出',
    has(s1?.stale, '滞后：1 个来源文件已变更或删除') && has(s1?.stale, '口径') && has(s1?.stalePages, '受影响的页面（1）') && has(s1?.stalePages, '项目总览') && has(s1?.stalePages, 'a.txt') && has(s1?.stalePages, '内容已确认变更') && !has(s1?.stalePages, 'b.txt') && has(s1?.staleUnmapped, '未归入任何页的变更 / 新增文件（1）') && has(s1?.staleUnmapped, 'new-module.txt') && has(s1?.staleUnmapped, '（新增）') && has(s1?.staleUnmapped, '这些变更不在现有页面来源清单中') && has(s1?.staleUnmapped, '不代表其无影响'),
    { s1 },
  )
  ledger.rec(
    'RW-A-3',
    '版本历史（当前会话链）：初版 1 条且不可回滚 → 重新生成后 2 条 + 滞后卡消隐 →「查看改动」出两代正文的行级 diff',
    h1?.histRows?.length === 1 && has(h1.histRows[0], '初版写入') && h1.rollbackBtns.length === 0 && has(h1.histSum, '1 条修订') && h1.dirty === false && has(g2?.body, 'RW-GEN-2') && g2.histRows.length === 2 && has(g2.histRows[1], '重新生成') && g2.stale === '' && g2.rollbackBtns.length === 1 && g2.rollbackBtns[0].disabled === false && d1?.diff === true && has(d1.diffStats, '+2') && has(d1.diffStats, '−2'),
    { h1: { rows: h1?.histRows, sum: h1?.histSum, dirty: h1?.dirty }, g2: { rows: g2?.histRows, btns: g2?.rollbackBtns, stale: g2?.stale, gen2: has(g2?.body, 'RW-GEN-2') }, d1: { stats: d1?.diffStats, click: d1?.click } },
  )
  ledger.rec(
    'RW-A-4',
    '「还原到修订前」：二次确认文案含页标题与留底说明 → 页正文回到上一代 → 盘页与生成 1 逐字节一致 → 历史追加 rollback 行（append-only）→ 状态条回执',
    has(confirmText, '「项目总览」') && has(confirmText, '留底') && has(r1?.body, 'RW-GEN-1') && diskAfter === disk1 && r1?.histRows?.length === 3 && has(r1.histRows[2], '回滚') && r1.dirty === false && has(status, '已还原'),
    { confirmText, diskEqual: diskAfter === disk1, rows: r1?.histRows, status },
  )
  ledger.rec(
    'RW-A-5',
    '盘页被外部改动：徽标「盘页已被外部修改」+ 提示；回滚钮全部置灰——点击不触发确认、盘页保持外部内容',
    x1?.dirty === true && has(x1.histSum, '盘页已被外部修改') && x1.rollbackBtns.length >= 1 && x1.rollbackBtns.every((b) => b.disabled) && confirmAfter === '' && diskX === '# 外部改动\n\nE2E-EXTERNAL：未经链留底的盘页改动。\n',
    { x1: { sum: x1?.histSum, btns: x1?.rollbackBtns }, confirmAfter },
  )
}
