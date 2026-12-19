// 布局哨兵（2026-12-17 布局优化）：待办/状态面板折叠态与展开态 · 输入卡两行布局 · 附件 chips 入卡 · 分叉/谱系入顶栏
// 依赖夹具 S-dock（1 回合：todo_write 三态 + bash/start→bash/exit 已收口）。
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'

export const id = 'dock-layout'
export const title = '布局哨兵：待办/状态面板 · 输入卡/附件'

const squash = (s) => (s ?? '').replace(/\s+/g, ' ').trim()

export async function run(ctx) {
  const { api, page, ledger, shot } = ctx
  await page.openSession('ws', 'S-dock')
  await waitFor(api, `!!document.querySelector('.chat-input textarea') && !!document.querySelector('[data-testid="todo-panel"]')`, 10000)
  await sleep(500)

  // ── LAYOUT-1：自主 Agent 主面默认展开待办；用户可收起成一行胶囊头，再点开恢复明细 ──
  await api.clickSel('[data-testid="todo-panel"] .sp-head')
  await sleep(250)
  const todoClosed = await api.eval(`(() => {
    const p = document.querySelector('[data-testid="todo-panel"]')
    const head = p?.querySelector('.sp-head')
    return {
      h: Math.round(p.getBoundingClientRect().height),
      head: (head?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      body: !!p.querySelector('.sp-body'),
      rows: p.querySelectorAll('.todo-row').length,
      foot: !!p.querySelector('.sp-foot'),
    }
  })()`)
  await shot('layout-todo-collapsed')
  await api.clickSel('[data-testid="todo-panel"] .sp-head')
  await sleep(250)
  const todoOpen = await api.eval(`(() => {
    const p = document.querySelector('[data-testid="todo-panel"]')
    return { h: Math.round(p.getBoundingClientRect().height), body: !!p.querySelector('.sp-body'), rows: p.querySelectorAll('.todo-row').length, foot: !!p.querySelector('.sp-foot') }
  })()`)
  await shot('layout-todo-open')
  await api.clickSel('[data-testid="todo-panel"] .sp-head')
  await sleep(200)
  const todoReclosed = await api.eval(`(() => { const p = document.querySelector('[data-testid="todo-panel"]'); return { body: !!p.querySelector('.sp-body'), h: Math.round(p.getBoundingClientRect().height) } })()`)

  // ── LAYOUT-2：状态面板默认收起（一行头，说明隐藏）；点开 → 1 条任务行 + 说明；再点收起 ──
  const statusClosed = await api.eval(`(() => {
    const p = document.querySelector('[data-testid="task-panel"]')
    if (!p) return null
    return {
      h: Math.round(p.getBoundingClientRect().height),
      head: (p.querySelector('.sp-head')?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      rows: p.querySelectorAll('.sp-row').length,
      foot: !!p.querySelector('.sp-foot'),
    }
  })()`)
  await shot('layout-status-collapsed')
  await api.clickSel('[data-testid="task-panel"] .sp-head')
  await sleep(250)
  const statusOpen = await api.eval(`(() => { const p = document.querySelector('[data-testid="task-panel"]'); return { h: Math.round(p.getBoundingClientRect().height), rows: p.querySelectorAll('.sp-row').length, foot: !!p.querySelector('.sp-foot') } })()`)
  await shot('layout-status-open')
  await api.clickSel('[data-testid="task-panel"] .sp-head')
  await sleep(200)
  const statusReclosed = await api.eval(`(() => { const p = document.querySelector('[data-testid="task-panel"]'); return { rows: p.querySelectorAll('.sp-row').length, foot: !!p.querySelector('.sp-foot'), h: Math.round(p.getBoundingClientRect().height) } })()`)

  // ── LAYOUT-3：输入卡两行布局（textarea 满宽 ≥88%；工具条分左右组；无横向溢出；分叉/谱系在顶栏） ──
  const layout = await api.eval(`(() => {
    const ci = document.querySelector('.chat-input')
    const cr = ci.getBoundingClientRect()
    const ta = ci.querySelector('textarea')
    const tr = ta.getBoundingClientRect()
    const bar = ci.querySelector('.composer-bar')
    const tools = ci.querySelector('.composer-bar .input-tools')
    const cluster = ci.querySelector('.composer-bar .input-cluster')
    const toolbar = document.querySelector('.chat-toolbar')
    return {
      composerW: Math.round(cr.width),
      textareaW: Math.round(tr.width),
      widthRatio: Number((tr.width / cr.width).toFixed(3)),
      taBelowChips: tr.top >= cr.top,
      taOverflow: getComputedStyle(ta).overflowY,
      bar: !!bar,
      tools: !!tools,
      cluster: !!cluster,
      overflowX: bar ? bar.scrollWidth > bar.clientWidth + 1 : true,
      toolsText: (tools?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      clusterText: (cluster?.textContent ?? '').replace(/\\s+/g, ' ').trim(),
      forkInToolbar: !!toolbar?.querySelector('[data-testid="fork-session-btn"]'),
      lineageInToolbar: !!toolbar?.querySelector('[data-testid="lineage-btn"]'),
      forkInInput: !!ci.querySelector('[data-testid="fork-session-btn"]'),
      lineageInInput: !!ci.querySelector('[data-testid="lineage-btn"]'),
    }
  })()`)
  await shot('layout-composer')

  // ── LAYOUT-4：附件 chips 并入输入卡（位于 textarea 上方）+ 附件按钮仍在左下工具组 ──
  await api.eval(`(() => { const i = document.createElement('input'); i.type = 'file'; i.id = '__dockfile'; i.multiple = true; i.style.display = 'none'; document.body.appendChild(i); return true })()`)
  await api.setFiles('#__dockfile', [join(ctx.ws, 'drop-a.txt'), join(ctx.ws, 'drop-big.bin')])
  await sleep(250)
  await api.eval(`(() => { const dt = new DataTransfer(); for (const f of document.getElementById('__dockfile').files) dt.items.add(f); const el = document.querySelector('.chat-input'); el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })); el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); return true })()`)
  await waitFor(api, `document.querySelectorAll('.chat-input .att-chip').length >= 2`, 8000)
  await sleep(350)
  const attach = await api.eval(`(() => {
    const ci = document.querySelector('.chat-input')
    const chips = [...ci.querySelectorAll('.att-chip')]
    const tr = ci.querySelector('textarea').getBoundingClientRect()
    const cr = ci.getBoundingClientRect()
    const first = chips[0]?.getBoundingClientRect()
    return {
      chips: chips.length,
      inComposer: chips.length === 2 && chips.every((c) => c.closest('.chat-input') === ci),
      aboveTextarea: first ? first.bottom <= tr.top + 1 : false,
      widthRatio: Number((tr.width / cr.width).toFixed(3)),
    }
  })()`)
  await shot('layout-attachments')

  // ── LAYOUT-5：斜杠菜单可见性（锚输入卡上沿、在视口内） ──
  await page.focusTa()
  await page.setInput('.chat-input textarea', '')
  await api.insertText('/')
  await waitFor(api, `!!document.querySelector('[data-testid="slash-menu"]')`, 5000)
  await sleep(300)
  const slash = await api.eval(`(() => {
    const el = document.querySelector('[data-testid="slash-menu"]')
    const r = el.getBoundingClientRect()
    const ci = document.querySelector('.chat-input').getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), inViewport: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, aboveInput: r.bottom <= ci.top + 2, items: el.querySelectorAll('[data-testid^="slash-item-"]').length }
  })()`)
  await shot('layout-slash')
  await api.press({ key: 'Escape', code: 'Escape' })
  await page.setInput('.chat-input textarea', '')
  await sleep(200)

  // ── LAYOUT-6：查找条单行（高度 ≤ 44、输入框与按钮同行、不换行堆叠） ──
  await page.blur()
  await api.press({ key: 'f', code: 'KeyF', mods: { ctrl: true } })
  await sleep(400)
  const find = await api.eval(`(() => {
    const el = document.querySelector('[data-testid="find-bar"]')
    if (!el) return null
    const r = el.getBoundingClientRect()
    const inp = el.querySelector('input').getBoundingClientRect()
    const btn = el.querySelector('button')?.getBoundingClientRect()
    return { h: Math.round(r.height), display: getComputedStyle(el).display, inputW: Math.round(inp.width), sameRow: btn ? Math.abs(btn.top - inp.top) <= 8 : false }
  })()`)
  await shot('layout-findbar')
  await api.press({ key: 'Escape', code: 'Escape' })

  // ── LAYOUT-7：左侧菜单布局——导航 2 列紧凑网格（单行标题），高度还给工作区/会话列表，侧栏无溢出 ──
  const side = await api.eval(`(() => {
    const sb = document.querySelector('.sidebar')
    const sbw = Math.round(sb.getBoundingClientRect().width)
    const navs = [...document.querySelectorAll('[data-testid="side-nav"]')]
    const items = [...document.querySelectorAll('.side-nav .item')]
    const rects = items.map((b) => {
      const r = b.getBoundingClientRect()
      const br = b.querySelector('b')?.getBoundingClientRect()
      return { t: (b.querySelector('b')?.textContent ?? '').trim(), w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), bH: br ? Math.round(br.height) : 0, title: b.getAttribute('title') ?? '' }
    })
    const rows = [...new Set(rects.map((r) => r.top))].length
    const cols = navs[0] ? getComputedStyle(navs[0]).gridTemplateColumns.split(' ').length : 0
    const navH = Math.round(navs.reduce((n, el) => n + el.getBoundingClientRect().height, 0))
    const list = document.querySelector('.sidebar .list.grow')
    const lr = list.getBoundingClientRect()
    const inList = (el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.top >= lr.top - 1 && r.bottom <= lr.bottom + 1 }
    const visSessions = [...document.querySelectorAll('.ws-sessions .item.sess')].filter(inList).length
    const visWsHeads = [...document.querySelectorAll('.ws-head')].filter(inList).length
    const smallVisible = [...document.querySelectorAll('.side-nav .item small')].some((s) => getComputedStyle(s).display !== 'none')
    return {
      sbw, navCount: navs.length, itemCount: items.length, cols, rows, navH,
      maxItemH: rects.length ? Math.max(...rects.map((r) => r.h)) : 0,
      maxBH: rects.length ? Math.max(...rects.map((r) => r.bH)) : 0,
      allTitled: rects.every((r) => r.title.length > 0),
      labels: rects.map((r) => r.t),
      smallVisible,
      listH: Math.round(lr.height), visSessions, visWsHeads,
      sidebarOverflowY: sb.scrollHeight > sb.clientHeight + 1,
      sidebarOverflowX: sb.scrollWidth > sb.clientWidth + 1,
    }
  })()`)
  await shot('layout-sidebar')

  const checks = {
    todo: !!todoClosed && todoClosed.h <= 44 && todoClosed.body === false && todoClosed.rows === 0 && todoClosed.foot === false && todoClosed.head.includes('待办') && todoClosed.head.includes('完成') && todoClosed.head.includes('进行中') && todoOpen.body === true && todoOpen.rows === 3 && todoOpen.foot === true && todoOpen.h > todoClosed.h && todoReclosed.body === false,
    status: !!statusClosed && statusClosed.h <= 44 && statusClosed.rows === 0 && statusClosed.foot === false && statusClosed.head.includes('状态') && statusClosed.head.includes('项记录') && statusOpen.rows === 1 && statusOpen.foot === true && statusClosed.h > 0 && statusOpen.h > statusClosed.h && statusReclosed.rows === 0 && statusReclosed.foot === false,
    composer: layout.bar && layout.tools && layout.cluster && layout.widthRatio >= 0.88 && layout.overflowX === false && layout.taOverflow === 'hidden' && layout.toolsText.includes('附件') && layout.toolsText.includes('引用') && layout.toolsText.includes('记忆') && layout.clusterText.includes('发送') && layout.forkInToolbar && layout.lineageInToolbar && layout.forkInInput === false && layout.lineageInInput === false,
    attach: attach.chips === 2 && attach.inComposer === true && attach.aboveTextarea === true && attach.widthRatio >= 0.88,
    slash: slash.inViewport === true && slash.aboveInput === true && slash.items === 6 && slash.h > 0,
    find: !!find && find.h <= 44 && find.display === 'flex' && find.inputW >= 180 && find.sameRow === true,
    side: side.navCount === 2 && side.itemCount === 11 && side.cols === 2 && side.rows <= 7 && side.navH <= 220 && side.maxItemH <= 30 && side.maxBH <= 18 && side.allTitled === true && side.smallVisible === false && side.listH >= 300 && side.visSessions >= 2 && side.visWsHeads >= 1 && side.sidebarOverflowY === false && side.sidebarOverflowX === false,
  }
  ledger.rec('LAYOUT-1', '待办面板：默认展开（自主过程可见）· 可收起为一行胶囊头 · 再展开 3 行明细', checks.todo, { todoClosed, todoOpen, todoReclosed })
  ledger.rec('LAYOUT-2', '状态面板：默认一行头（N 项记录）· 说明不常驻 · 展开任务行 + 说明 · 再点收起', checks.status, { statusClosed, statusOpen, statusReclosed })
  ledger.rec('LAYOUT-3', '输入卡两行布局：textarea 满宽（≥88%）· 工具条左输入工具 / 右上下文+模型+发送 · 分叉/谱系在顶栏', checks.composer, layout)
  ledger.rec('LAYOUT-4', '附件 chips 并入输入卡顶部（textarea 上方）且不压窄输入框', checks.attach, attach)
  ledger.rec('LAYOUT-5', '斜杠菜单锚输入卡上沿、在视口内可见（6 项）', checks.slash, slash)
  ledger.rec('LAYOUT-6', '查找条单行工具条（≤44px，输入框与按钮同行）', checks.find, find)
  ledger.rec('LAYOUT-7', '左侧菜单：导航 2 列紧凑网格（11 项 6 行、单行标题、副标题入 title）· 工作区/会话列表 ≥300px 可见 · 侧栏无溢出', checks.side, side)
}