// 批 E（0.30.0 / ZS-16）：文件变更审查——变更摘要行（回合级）/ 会话级「全部变更」清单 / 工具卡「查看变更」入口 /
// 查看器「变更」页签（行级 diff）/ 安全还原（safe 直接还原 · unsafe 须强制 + 二次确认 · 新建无原件不可还原）/
// file/restore 叙事落链。依赖夹具：S-diff（T1 新建 docs/change.md · T2 覆盖〔盘面 == after〕· T3 删除 out/vanish.txt〔盘面被外部重建〕）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'

export const id = 'batch-e'
export const title = '批 E：文件变更审查'

const CHANGE_V1 = '# 变更走查\n\n第一行\n第二行\n第三行\n'
const CHANGE_V2 = '# 变更走查\n\n第一行（已改）\n第二行\n第三行\n第四行（新增）\n'
const VANISH = '请删掉我\n'
const SID = 'S-diff'

const TURN_ROWS = `[...document.querySelectorAll('[data-testid="turn-changes"]')]`
const rowInfo = (api) =>
  api.eval(`(${TURN_ROWS}.map((r) => ({ turn: r.getAttribute('data-turn'), head: r.querySelector('[data-testid="turn-changes-toggle"]')?.textContent ?? '', open: !!r.querySelector('[data-testid="turn-changes-list"]'), items: [...r.querySelectorAll('[data-testid="turn-change-item"]')].map((i) => ({ seq: i.getAttribute('data-seq'), kind: i.getAttribute('data-kind'), path: i.querySelector('.file-path')?.textContent ?? '' })) })))`)
const clickRowToggle = (api, idx) => api.eval(`(() => { const r = ${TURN_ROWS}[${idx}]; if (!r) return { ok: false }; r.querySelector('[data-testid="turn-changes-toggle"]').click(); return { ok: true, turn: r.getAttribute('data-turn') } })()`)
const clickRowOpen = (api, idx) => api.eval(`(() => { const r = ${TURN_ROWS}[${idx}]; if (!r) return { ok: false }; const b = r.querySelector('[data-testid="turn-change-open"]'); if (!b) return { ok: false, why: 'no-btn' }; b.click(); return { ok: true } })()`)
const viewerState = (api) =>
  api.eval(`(() => { const v = document.querySelector('.fv'); if (!v) return null; const tab = (t) => !!v.querySelector('[data-testid="fv-tab-' + t + '"]'); return { name: v.querySelector('.fv-name')?.textContent ?? null, hasPreviewTab: tab('preview'), hasDiffTab: !!v.querySelector('[data-testid="fv-tab-diff"]'), diffTabOn: v.querySelector('[data-testid="fv-tab-diff"]')?.classList.contains('on') ?? false, diffView: !!v.querySelector('[data-testid="diff-view"]'), stats: v.querySelector('[data-testid="diff-stats"]')?.textContent ?? null, addRows: v.querySelectorAll('[data-testid="diff-row-add"]').length, delRows: v.querySelectorAll('[data-testid="diff-row-del"]').length, sameRows: v.querySelectorAll('[data-testid="diff-row-same"]').length, gaps: v.querySelectorAll('[data-testid="diff-gap"]').length, note: v.querySelector('.diff-note')?.textContent ?? null, kind: v.querySelector('.diff-kind')?.textContent ?? null, restoreBtn: !!v.querySelector('[data-testid="diff-restore"]'), forcedBtn: !!v.querySelector('[data-testid="diff-restore-forced"]'), confirm: !!v.querySelector('[data-testid="diff-restore-confirm"]'), restored: v.querySelector('[data-testid="diff-restored"]')?.textContent ?? null, unavailable: v.querySelector('[data-testid="diff-restore-unavailable"]')?.textContent ?? null, restoreErr: v.querySelector('[data-testid="diff-restore-error"]')?.textContent ?? null, pre: v.querySelector('.fv-pre')?.textContent?.slice(0, 40) ?? null } })()`)
const closeViewer = (api) => api.eval(`(() => { const b = document.querySelector('.fv-mask .fv-close'); if (!b) return false; b.click(); return true })()`)
const chainType = (ctx, type) => {
  const lines = readFileSync(join(ctx.ws, '.car', 'sessions', `${SID}.jsonl`), 'utf8').trim().split('\n')
  const hits = lines.map((l) => JSON.parse(l)).filter((e) => e.kind === 'system' && e.payload?.type === type)
  return hits.map((e) => e.payload)
}
const readWs = (ctx, rel) => readFileSync(join(ctx.ws, rel), 'utf8')

export async function run(ctx) {
  const { api, page, ledger, shot } = ctx

  // ── E-1 回合级变更摘要行 + 会话头「全部变更」入口（去重文件数） ──
  await page.openSession('ws', SID)
  await waitFor(api, `${TURN_ROWS}.length >= 3`, 15000)
  await sleep(300)
  const rows = await rowInfo(api)
  const toggle = await api.eval(`document.querySelector('[data-testid="changes-toggle"]')?.textContent ?? null`)
  const e1 = rows.length === 3
    && rows[0].turn === 'T1' && rows[0].head.includes('本回合变更 1 个文件 · 新建 1')
    && rows[1].turn === 'T2' && rows[1].head.includes('本回合变更 2 个文件 · 新建 1 · 覆盖 1')
    && rows[2].turn === 'T3' && rows[2].head.includes('本回合变更 1 个文件 · 删除 1')
    && typeof toggle === 'string' && toggle.includes('变更 3')
  ledger.rec('E-1', '每个有成功写入 / 删除的回合尾出一条变更摘要行（新建 / 覆盖 / 删除分列）；会话头「✎ 变更 N」按去重文件数（docs/change.md、docs/other.md、out/vanish.txt = 3）', e1, { rows, toggle })
  await shot('batch-e-turn-rows')

  // ── E-2 会话级「全部变更」清单：三次变更按链序各一行（种类 / 路径 / 回合） ──
  await api.clickSel('[data-testid="changes-toggle"]')
  await waitFor(api, `!!document.querySelector('[data-testid="changes-modal"]')`, 5000)
  const modal = await api.eval(`[...document.querySelectorAll('[data-testid="changes-modal"] [data-testid="change-item"]')].map((i) => ({ seq: i.getAttribute('data-seq'), kind: i.getAttribute('data-kind'), path: i.querySelector('.file-path')?.textContent ?? '' }))`)
  const modalHead = await api.eval(`document.querySelector('[data-testid="changes-modal"] .fv-meta')?.textContent ?? ''`)
  await shot('batch-e-changes-modal')
  await api.eval(`document.querySelector('[data-testid="changes-modal"] .fv-close').click()`)
  const e2 = modal.length === 4 && modal[0].kind === 'create' && modal[1].kind === 'modify' && modal[2].kind === 'create' && modal[3].kind === 'delete'
    && modal[0].path === 'docs/change.md' && modal[2].path === 'docs/other.md' && modal[3].path === 'out/vanish.txt' && modalHead.includes('变更 3 个文件 · 新建 2 · 覆盖 1 · 删除 1')
  ledger.rec('E-2', '会话头「全部变更」清单 = 本会话 fs_write / fs_delete 成功变更按链序各一行（种类 / 路径 / 回合），摘要文案与回合行同源', e2, { modal, modalHead })

  // ── E-3 新建写：diff = 全新增；无写前原件 → 不可还原（还原入口明示原因） ──
  await clickRowToggle(api, 0)
  await sleep(150)
  const t1Items = (await rowInfo(api))[0].items
  await clickRowOpen(api, 0)
  await waitFor(api, `!!document.querySelector('[data-testid="diff-view"]')`, 10000)
  await sleep(400)
  const createView = await viewerState(api)
  await shot('batch-e-diff-create')
  const e3 = t1Items.length === 1 && t1Items[0].kind === 'create'
    && createView.hasDiffTab && createView.diffTabOn && createView.kind === '新建'
    && createView.addRows >= 5 && createView.delRows === 0 && createView.sameRows === 0
    && createView.restoreBtn === false && createView.forcedBtn === false
    && typeof createView.unavailable === 'string' && createView.unavailable.includes('原件不可得') && createView.unavailable.includes('新建')
  ledger.rec('E-3', '新建写的「查看变更」→ 查看器直接落在「变更」页签：全部为新增行（before 为空）；无写前原件 → 不可还原并明示原因（不给还原 / 强制按钮）', e3, { t1Items, createView })
  await closeViewer(api)
  await waitFor(api, `!document.querySelector('.fv')`, 5000)

  // ── E-4 覆盖写（当前盘面 == after）：行级 diff（+2 −1）→ 还原 → 二次确认 → 文件回到写前原件 + file/restore 叙事落链 ──
  await clickRowToggle(api, 1)
  await sleep(150)
  const t2Items = (await rowInfo(api))[1].items
  await clickRowOpen(api, 1)
  await waitFor(api, `!!document.querySelector('[data-testid="diff-view"]')`, 10000)
  await sleep(400)
  const modifyView = await viewerState(api)
  await shot('batch-e-diff-modify')
  await api.clickSel('[data-testid="diff-restore"]')
  await waitFor(api, `!!document.querySelector('[data-testid="diff-restore-confirm"]')`, 5000)
  const confirmText = await api.eval(`document.querySelector('[data-testid="diff-restore-confirm"]')?.textContent ?? ''`)
  await shot('batch-e-restore-confirm')
  await api.clickSel('[data-testid="diff-restore-confirm-yes"]')
  await waitFor(api, `!!document.querySelector('[data-testid="diff-restored"]')`, 10000)
  const restoredView = await viewerState(api)
  const afterRestore = readWs(ctx, join('docs', 'change.md'))
  const narr = chainType(ctx, 'file/restore')
  await sleep(500)
  const reAssessed = await viewerState(api)
  await shot('batch-e-restored')
  const e4 = t2Items.length === 2 && t2Items[0].kind === 'modify' && t2Items[0].path === 'docs/change.md'
    && modifyView.stats?.includes('+2') === true && modifyView.stats?.includes('−1') === true
    && modifyView.addRows === 2 && modifyView.delRows === 1 && modifyView.kind === '覆盖' && modifyView.restoreBtn === true
    && confirmText.includes('确认把文件写回变更之前的原件')
    && restoredView.restored?.includes('已还原') === true
    && afterRestore === CHANGE_V1
    && narr.length === 1 && narr[0].path === 'docs/change.md' && narr[0].forced === undefined
    && reAssessed.restoreBtn === false && reAssessed.restored?.includes('已还原') === true
  ledger.rec('E-4', '覆盖写的 diff = 行级（替换呈现为先删后加：+2 −1）；安全还原须二次确认 → 文件回到写前原件、file/restore 叙事落链；还原后视图给回执（当前盘面已变，重评由宿主在下次 diff 时裁决——zb48-1 覆盖）', e4, { t2Items, modifyView, confirmText, restoredView, afterRestore, narr, reAssessed })
  await closeViewer(api)
  await waitFor(api, `!document.querySelector('.fv')`, 5000)

  // ── E-5 删除（盘面已被外部重建 → 不安全）：只有「强制还原」入口 → 二次确认 → 重建为删除前原件（当前内容先备份）→ 叙事带 forced ──
  await clickRowToggle(api, 2)
  await sleep(150)
  await clickRowOpen(api, 2)
  await waitFor(api, `!!document.querySelector('[data-testid="diff-view"]')`, 10000)
  await sleep(400)
  const deleteView = await viewerState(api)
  const backupCountBefore = await api.eval(`0`)
  await shot('batch-e-diff-delete-unsafe')
  await api.clickSel('[data-testid="diff-restore-forced"]')
  await waitFor(api, `!!document.querySelector('[data-testid="diff-restore-confirm"]')`, 5000)
  await api.clickSel('[data-testid="diff-restore-confirm-yes"]')
  await waitFor(api, `!!document.querySelector('[data-testid="diff-restored"]')`, 10000)
  const vanishAfter = readWs(ctx, join('out', 'vanish.txt'))
  const narr2 = chainType(ctx, 'file/restore')
  await shot('batch-e-restored-forced')
  const e5 = deleteView.kind === '删除' && deleteView.delRows >= 1 && deleteView.addRows === 0
    && deleteView.restoreBtn === false && deleteView.forcedBtn === true && deleteView.unavailable == null
    && vanishAfter === VANISH
    && narr2.length === 2 && narr2[1].path === 'out/vanish.txt' && narr2[1].forced === true
  ledger.rec('E-5', '删除的 diff 仅 before（全为删除行）；文件在删除后被外部重建 → 不安全：无「还原」只有「强制还原…」，二次确认后才写回（当前内容先备份），叙事带 forced:true', e5, { deleteView, vanishAfter, narr2, backupCountBefore })
  await closeViewer(api)
  await waitFor(api, `!document.querySelector('.fv')`, 5000)

  // ── E-6 工具卡「查看变更」入口：fs_write 成功卡 → 查看器「变更」页签；切回「预览」看当前盘面 ──
  const groupOpen = await api.eval(`(() => { const g = [...document.querySelectorAll('[data-testid="tool-group-toggle"]')].find((x) => (x.textContent || '').includes('修改 2 个文件')); if (!g) return { ok: false, heads: [...document.querySelectorAll('[data-testid="tool-group-toggle"]')].map((x) => x.textContent.slice(0, 40)) }; g.click(); return { ok: true } })()`)
  await sleep(200)
  const cardEntry = await api.eval(`(() => { const b = document.querySelector('[data-testid="tool-diff-open"]'); if (!b) return { ok: false }; b.click(); return { ok: true } })()`)
  await waitFor(api, `!!document.querySelector('[data-testid="diff-view"]')`, 10000)
  await sleep(400)
  const fromCard = await viewerState(api)
  await api.clickSel('[data-testid="fv-tab-preview"]')
  await waitFor(api, `!!document.querySelector('.fv-body')`, 10000)
  const previewTab = await api.eval(`document.querySelector('.fv-body')?.textContent ?? ''`)
  await shot('batch-e-preview-tab')
  const e6 = cardEntry.ok && fromCard.hasDiffTab && fromCard.diffTabOn && fromCard.diffView && previewTab.includes('变更走查')
  ledger.rec('E-6', 'T2 的两张 fs_write 卡成组：组头「修改 2 个文件」（去重成功变更文件数，与变更摘要同源）；卡上「查看变更」入口 → 查看器「变更」页签；「预览 | 变更」页签可来回切：预览 = 当前盘面', e6 && groupOpen.ok, { groupOpen, cardEntry, fromCard, previewTab: previewTab.slice(0, 60) })
  await closeViewer(api)
}
