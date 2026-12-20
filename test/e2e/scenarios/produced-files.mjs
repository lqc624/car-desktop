// 0.28 会话产出区（2026-12-20 用户令「会话生成的文件要显示出来，并且能点击在右边显示多块区域展示，如 zcode 的」）：
// 入口按钮 = 本会话 fs_write 落盘的文件数 · 文件条 · 点开在右侧逐块展示 · 多块并存与活动块切换 ·
// 关块 / 清空 / 收起 · 消息里 fs_write 卡片路径入口。
// 依赖夹具 S-prod（2 回合：fs_write 成功 4〔含草稿类路径〕+ 失败 1 + 写后删 1；文件实体在工作区）。
import { sleep, waitFor } from '../harness/cdp.mjs'

export const id = 'produced-files'
export const title = '会话产出区：生成文件列表 + 右侧多块展示'

/** 页面内压空白（模板串里正则要双反斜杠——单反斜杠的 \s 在模板串里会退化成字母 s） */
const SQ = "const __sq = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim()"

const BLOCK_STATE = `(() => { ${SQ}; return [...document.querySelectorAll('[data-testid="produced-block"]')].map((b) => ({
  file: b.dataset.file,
  active: b.classList.contains('active'),
  kind: b.querySelector('.fv-md') ? 'md' : b.querySelector('.fv-table') ? 'table' : b.querySelector('.fv-pre') ? 'pre' : b.querySelector('.pp-bbody') ? 'other' : null,
  text: __sq(b.querySelector('.pp-bbody')?.textContent).slice(0, 60),
})) })()`

export async function run(ctx) {
  const { api, page, ledger, shot } = ctx
  await page.openSession('ws', 'S-prod')
  await waitFor(api, `!!document.querySelector('[data-testid="produced-toggle"]')`, 10000)
  await sleep(400)

  // ── PROD-1：入口按钮 = 本会话 fs_write 落盘的文件数（失败 / 已删的不计）；产出区缺省收起 ──
  const entry = await api.eval(`(() => { ${SQ}; const t = document.querySelector('[data-testid="produced-toggle"]'); return { text: __sq(t?.textContent), title: t?.title ?? '', pane: !!document.querySelector('[data-testid="produced-pane"]'), chatW: Math.round(document.querySelector('.chat').getBoundingClientRect().width) } })()`)
  await shot('produced-closed')
  await api.clickSel('[data-testid="produced-toggle"]')
  await sleep(400)

  // ── PROD-2：产出区开在右侧（与会话列同高、不重叠）；文件条 = 正式产出在前、草稿在后 ──
  const opened = await api.eval(`(() => { ${SQ};
    const chips = [...document.querySelectorAll('[data-testid="produced-chip"]')]
    const chat = document.querySelector('.chat').getBoundingClientRect()
    const pane = document.querySelector('[data-testid="produced-pane"]').getBoundingClientRect()
    return {
      chips: chips.map((c) => ({ file: c.dataset.file, draft: c.classList.contains('draft') })),
      blocks: document.querySelectorAll('[data-testid="produced-block"]').length,
      chatW: Math.round(chat.width), paneW: Math.round(pane.width),
      rightOfChat: pane.left >= chat.right,
      sameTop: Math.abs(pane.top - chat.top) <= 1, sameBottom: Math.abs(pane.bottom - chat.bottom) <= 1,
      empty: __sq(document.querySelector('.pp-empty')?.textContent),
      dockInChat: !!document.querySelector('.chat [data-testid="side-dock"]'),
      toggleOn: document.querySelector('[data-testid="produced-toggle"]')?.classList.contains('on') === true,
      overflowX: document.querySelector('.chat-row').scrollWidth > document.querySelector('.chat-row').clientWidth + 1,
    }
  })()`)
  await shot('produced-open')

  // ── PROD-3：点文件条 → 一块（md 渲染）；再点另一枚 → 两块并存，后点的为活动块 ──
  await api.clickSel('[data-testid="produced-chip"][data-file="summary.md"]')
  await waitFor(api, `!!document.querySelector('[data-testid="produced-block"][data-file="summary.md"] .fv-md')`, 8000)
  await api.clickSel('[data-testid="produced-chip"][data-file="report.csv"]')
  await waitFor(api, `document.querySelectorAll('[data-testid="produced-block"]').length === 2 && !!document.querySelector('[data-testid="produced-block"][data-file="report.csv"] .fv-table')`, 8000)
  const two = await api.eval(BLOCK_STATE)
  await shot('produced-two-blocks')

  // ── PROD-4：点回第一枚 → 不新增块，活动块切回 ──
  await api.clickSel('[data-testid="produced-chip"][data-file="summary.md"]')
  await sleep(250)
  const back = await api.eval(BLOCK_STATE)

  // ── PROD-5：关活动块 → 剩一块且它成为活动块 ──
  await api.clickSel('[data-testid="produced-block"][data-file="summary.md"] .pp-bclose')
  await sleep(250)
  const removed = await api.eval(BLOCK_STATE)

  // ── PROD-6：清空 → 0 块 + 空态；消息里 fs_write 卡片的路径 = 另一入口（点开一块）──
  await api.clickSel('[data-testid="produced-pane"] .pp-head .link-btn')
  await sleep(250)
  const cleared = await api.eval(`(() => { ${SQ}; return { blocks: document.querySelectorAll('[data-testid="produced-block"]').length, empty: __sq(document.querySelector('.pp-empty')?.textContent) } })()`)
  await api.clickSel('[data-testid="tool-group-toggle"]')
  await sleep(250)
  const cardClick = await api.eval(`(() => {
    const g = document.querySelector('[data-testid="tool-group"]')
    const card = [...document.querySelectorAll('[data-testid^="tool-card-"]')].find((c) => c.querySelector('.tc-tool')?.textContent === 'fs_write' && (c.querySelector('.file-path')?.textContent ?? '').includes('report.csv'))
    const el = card?.querySelector('.file-path')
    if (!el) return { found: false }
    el.click()
    return { found: true, title: el.title, groupSeq: g?.dataset.seq ?? null, groupOpen: g?.classList.contains('open') === true }
  })()`)
  await waitFor(api, `!!document.querySelector('[data-testid="produced-block"][data-file="report.csv"] .fv-table')`, 8000)
  const viaCard = await api.eval(BLOCK_STATE)
  await shot('produced-card-entry')

  // ── PROD-7：收起 → 产出区消失，会话列宽恢复；入口仍在 ──
  await api.clickSel('[data-testid="produced-pane"] .pp-head .fv-close')
  await sleep(300)
  const closed = await api.eval(`({ pane: !!document.querySelector('[data-testid="produced-pane"]'), chatW: Math.round(document.querySelector('.chat').getBoundingClientRect().width), toggle: !!document.querySelector('[data-testid="produced-toggle"]') })`)
  await shot('produced-reclosed')

  // ── PROD-8：跨会话切换不继承工具组展开态（PROD-6 已把本会话首段组展开；S-sentinel 首段组同 seq 须是收起态）──
  await page.openSession('ws', 'S-sentinel')
  await waitFor(api, `!!document.querySelector('.chat-scroll [data-testid="tool-group"]')`, 10000)
  await sleep(300)
  const cross = await api.eval(`(() => {
    const g = document.querySelector('[data-testid="tool-group"]')
    return { seq: g?.dataset.seq ?? null, open: g?.classList.contains('open') === true, caret: (g?.querySelector('.tg-caret')?.textContent ?? '').trim() }
  })()`)

  const files = (s) => s.map((b) => b.file)
  const actives = (s) => s.filter((b) => b.active).map((b) => b.file)
  ledger.rec('PROD-1', '入口按钮 = 会话生成文件数（fs_write 成功；失败 / 已删不计）· 产出区缺省收起', entry.text === '📄 产出 3 ▸' && entry.pane === false && entry.title.includes('会话生成的文件'), { entry })
  ledger.rec('PROD-2', '产出区开在会话列右侧（同高、不重叠、无横向溢出）；文件条 = 正式产出在前、草稿在后', opened.chips.map((c) => c.file).join('|') === 'summary.md|report.csv|.tmp_scratch.py' && opened.chips.filter((c) => c.draft).map((c) => c.file).join('|') === '.tmp_scratch.py' && opened.blocks === 0 && opened.rightOfChat && opened.sameTop && opened.sameBottom && opened.paneW >= 320 && Math.abs(opened.paneW / (opened.paneW + opened.chatW + 12) - 0.42) <= 0.03 && opened.overflowX === false && opened.toggleOn && opened.empty.includes('点上方文件'), { opened })
  ledger.rec('PROD-3', '点文件条逐块打开：md 渲染 / CSV 表格各一块；两块并存，后点的为活动块', files(two).join('|') === 'summary.md|report.csv' && two[0]?.kind === 'md' && two[0]?.text.includes('产出小结') && two[1]?.kind === 'table' && two[1]?.text.includes('2026-01-01') && actives(two).join('|') === 'report.csv', { two })
  ledger.rec('PROD-4', '点已打开的文件 → 不新增块，活动块切换', files(back).join('|') === 'summary.md|report.csv' && actives(back).join('|') === 'summary.md', { back })
  ledger.rec('PROD-5', '关活动块 → 剩下的块成为活动块', files(removed).join('|') === 'report.csv' && actives(removed).join('|') === 'report.csv', { removed })
  ledger.rec('PROD-6', '清空 → 0 块 + 空态；消息里 fs_write 卡片的路径点开一块', cleared.blocks === 0 && cleared.empty.includes('点上方文件') && cardClick.found === true && files(viaCard).join('|') === 'report.csv' && viaCard[0]?.kind === 'table' && actives(viaCard).join('|') === 'report.csv', { cleared, cardClick, viaCard })
  ledger.rec('PROD-7', '收起 → 产出区消失、会话列宽恢复、入口仍在', closed.pane === false && closed.chatW === entry.chatW && closed.toggle === true, { closed, entryChatW: entry.chatW })
  ledger.rec('PROD-8', '跨会话切换不继承工具组展开态（S-prod 首段组展开后切到 S-sentinel，其同 seq 组仍收起）', cardClick.groupOpen === true && cardClick.groupSeq !== null && cross.seq === cardClick.groupSeq && cross.open === false && cross.caret === '▸', { cross, groupSeq: cardClick.groupSeq })
}
