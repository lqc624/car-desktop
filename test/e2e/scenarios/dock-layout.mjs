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

  // ── LAYOUT-1（0.28）：待办面板缺省收起（浮层头一行：完成数 / 进行中可见）；点开 → 3 行明细 + 说明；再点收起 ──
  await sleep(250)
  const todoDefault = await api.eval(`(() => {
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

  // ── LAYOUT-2：状态面板缺省收起（一行头，说明隐藏）；点开 → 1 条任务行 + 说明；再点收起 ──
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

  // ── LAYOUT-8（0.28）：浮动停靠坞几何——浮层等大盖在消息区、右贴边、宽 = 会话窗口 1/3、不盖输入卡、空白处点击穿透；
  //    两面板都展开时仍不越过消息区；面板底不透明 ──
  await api.clickSel('[data-testid="todo-panel"] .sp-head')
  await api.clickSel('[data-testid="task-panel"] .sp-head')
  await sleep(350)
  const dock = await api.eval(`(() => {
    const chat = document.querySelector('.chat').getBoundingClientRect()
    const body = document.querySelector('.chat-body').getBoundingClientRect()
    const layer = document.querySelector('[data-testid="side-dock-layer"]')
    const fl = document.querySelector('[data-testid="side-dock"]')
    const fr = fl.getBoundingClientRect()
    const lr = layer.getBoundingClientRect()
    const input = document.querySelector('.chat-input').getBoundingClientRect()
    const cs = getComputedStyle(fl)
    const todoEl = document.querySelector('[data-testid="todo-panel"]')
    const taskEl = document.querySelector('[data-testid="task-panel"]')
    // 浮层左侧空白处（消息区）取点：命中元素不得在浮层内（层不拦点击）
    const probe = document.elementFromPoint(lr.left + 40, lr.top + 30)
    const inside = (el, x, y) => { const r = el.getBoundingClientRect(); return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom }
    const through = inside(layer, lr.left + 40, lr.top + 30) && !layer.contains(probe)
    return {
      chatW: Math.round(chat.width), floatW: Math.round(fr.width), floatH: Math.round(fr.height),
      ratio: Number((fr.width / chat.width).toFixed(4)),
      rightGap: Math.round((chat.right - fr.right) * 10) / 10,
      topInset: Math.round((fr.top - body.top) * 10) / 10,
      layerEqualsBody: Math.abs(lr.height - body.height) <= 1 && Math.abs(lr.width - body.width) <= 1 && Math.abs(lr.top - body.top) <= 1,
      layerPosition: getComputedStyle(layer).position, layerPointer: getComputedStyle(layer).pointerEvents, floatPointer: cs.pointerEvents,
      bottomAboveInput: fr.bottom <= input.top + 0.5,
      floatOverflowY: cs.overflowY,
      maxHeightPx: parseFloat(cs.maxHeight), layerInnerH: lr.height - 12,
      panelsInside: !!todoEl && !!taskEl && fl.contains(todoEl) && fl.contains(taskEl),
      bothOpen: !!todoEl?.querySelector('.sp-body') && !!taskEl?.querySelector('.sp-body'),
      floatBg: cs.backgroundColor,
      through,
    }
  })()`)
  await shot('layout-dock-both-open')
  await api.clickSel('[data-testid="todo-panel"] .sp-head')
  await api.clickSel('[data-testid="task-panel"] .sp-head')
  await sleep(250)
  const dockClosedH = await api.eval(`Math.round(document.querySelector('[data-testid="side-dock"]').getBoundingClientRect().height)`)
  await shot('layout-dock-closed')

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
    todo: !!todoDefault && todoDefault.body === false && todoDefault.rows === 0 && todoDefault.foot === false && todoDefault.head.includes('待办') && todoDefault.head.includes('完成') && todoDefault.head.includes('进行中') && todoOpen.body === true && todoOpen.rows === 3 && todoOpen.foot === true && todoOpen.h > todoDefault.h && todoReclosed.body === false,
    status: !!statusClosed && statusClosed.h <= 64 && statusClosed.rows === 0 && statusClosed.foot === false && statusClosed.head.includes('状态') && statusClosed.head.includes('项记录') && statusOpen.rows === 1 && statusOpen.foot === true && statusClosed.h > 0 && statusOpen.h > statusClosed.h && statusReclosed.rows === 0 && statusReclosed.foot === false,
    dock: dock.layerEqualsBody === true && dock.layerPosition === 'absolute' && dock.layerPointer === 'none' && dock.floatPointer === 'auto' && Math.abs(dock.ratio - 1 / 3) <= 0.006 && dock.rightGap >= 12 && dock.rightGap <= 14 && Math.abs(dock.topInset - 6) <= 1.5 && dock.bottomAboveInput === true && dock.floatOverflowY === 'auto' && Number.isFinite(dock.maxHeightPx) && dock.maxHeightPx <= dock.layerInnerH + 1 && dock.panelsInside === true && dock.bothOpen === true && dock.floatBg !== 'rgba(0, 0, 0, 0)' && dock.floatBg !== 'transparent' && dock.through === true && dockClosedH <= 2 * 64,
    composer: layout.bar && layout.tools && layout.cluster && layout.widthRatio >= 0.88 && layout.overflowX === false && layout.taOverflow === 'hidden' && layout.toolsText.includes('附件') && layout.toolsText.includes('引用') && layout.toolsText.includes('记忆') && layout.clusterText.includes('发送') && layout.forkInToolbar && layout.lineageInToolbar && layout.forkInInput === false && layout.lineageInInput === false,
    attach: attach.chips === 2 && attach.inComposer === true && attach.aboveTextarea === true && attach.widthRatio >= 0.88,
    slash: slash.inViewport === true && slash.aboveInput === true && slash.items === 6 && slash.h > 0,
    find: !!find && find.h <= 44 && find.display === 'flex' && find.inputW >= 180 && find.sameRow === true,
    side: side.navCount === 2 && side.itemCount === 11 && side.cols === 2 && side.rows <= 7 && side.navH <= 220 && side.maxItemH <= 30 && side.maxBH <= 18 && side.allTitled === true && side.smallVisible === false && side.listH >= 300 && side.visSessions >= 2 && side.visWsHeads >= 1 && side.sidebarOverflowY === false && side.sidebarOverflowX === false,
  }
  ledger.rec('LAYOUT-1', '待办面板（0.28）：缺省收起为浮层头（完成数 / 进行中可见）· 点开 3 行明细 + 说明 · 再点收起', checks.todo, { todoDefault, todoOpen, todoReclosed })
  ledger.rec('LAYOUT-2', '状态面板：缺省一行头（N 项记录）· 说明不常驻 · 展开任务行 + 说明 · 再点收起', checks.status, { statusClosed, statusOpen, statusReclosed })
  ledger.rec('LAYOUT-8', '浮动停靠坞（0.28）：浮层等大盖在消息区（绝对定位、点击穿透）· 浮块右贴边、宽 = 会话窗口 1/3 · 高不越过消息区（不盖输入卡）· 两面板都在浮块内且底不透明', checks.dock, dock)
  ledger.rec('LAYOUT-3', '输入卡两行布局：textarea 满宽（≥88%）· 工具条左输入工具 / 右上下文+模型+发送 · 分叉/谱系在顶栏', checks.composer, layout)
  ledger.rec('LAYOUT-4', '附件 chips 并入输入卡顶部（textarea 上方）且不压窄输入框', checks.attach, attach)
  ledger.rec('LAYOUT-5', '斜杠菜单锚输入卡上沿、在视口内可见（6 项）', checks.slash, slash)
  ledger.rec('LAYOUT-6', '查找条单行工具条（≤44px，输入框与按钮同行）', checks.find, find)
  ledger.rec('LAYOUT-7', '左侧菜单：导航 2 列紧凑网格（11 项 6 行、单行标题、副标题入 title）· 工作区/会话列表 ≥300px 可见 · 侧栏无溢出', checks.side, side)
}