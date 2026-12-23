// 0.34.0 会话窗口 P2（P2-10 外壳响应式 + P2-11 渲染层最小 registry）：
// 侧栏 280 默认 / 264–420 拖拽调宽 + 极值 clamp + 双击复位 / 折叠为 56px 图标轨道与 localStorage 持久化；
// 右栏 push 首开 45% 视口但保中栏 400 / 拖拽调宽（300~70%）+ 全局像素偏好 / 全屏覆盖 chat-row；
// CDP Emulation 切换 900（compact：默认 rail、打开右栏自动收起左栏、中栏 400）→ 768（300 下限 + 空间不足徽标）→
// 700（drawer：不占主区、抽屉按钮/蒙层/Esc、右栏自动全屏且不写回会话 fullscreen）；恢复 1280 宽屏并清理布局键。
// 另验会话头扩展 action 注册点：ch-action-copy-session-id 点击回执。
import { sleep, waitFor } from '../harness/cdp.mjs'
import { K } from '../harness/page.mjs'

export const id = 'shell-layout-p2'
export const title = '外壳响应式（P2-10）与渲染层扩展点（P2-11）'

const LAYOUT_KEYS = ['car-desktop.layout.sidebarWidth', 'car-desktop.layout.sidebarCollapsed', 'car-desktop.layout.dockWidth']

const GEOM = `(() => {
  const app = document.querySelector('.app')
  const sb = document.querySelector('.sidebar')
  const sbr = sb ? sb.getBoundingClientRect() : null
  const chat = document.querySelector('.chat')
  const cbr = chat ? chat.getBoundingClientRect() : null
  const dock = document.querySelector('.right-dock')
  const dbr = dock ? dock.getBoundingClientRect() : null
  const row = document.querySelector('.chat-row')
  const rbr = row ? row.getBoundingClientRect() : null
  const main = document.querySelector('.main')
  const mbr = main ? main.getBoundingClientRect() : null
  const nav = document.querySelector('[data-testid="side-nav"]')
  const navCols = nav ? getComputedStyle(nav).gridTemplateColumns.split(' ').filter(Boolean).length : 0
  const brandB = document.querySelector('.brand b')
  return {
    vw: window.innerWidth,
    mode: app?.dataset.sidebarMode ?? null,
    rail: app?.dataset.sidebarRail ?? null,
    sidebarOpen: app?.dataset.sidebarOpen ?? null,
    dockAppMode: app?.dataset.dockMode ?? null,
    sidebarW: sbr ? Math.round(sbr.width) : 0,
    sidebarDisplay: sb ? getComputedStyle(sb).display : null,
    sidebarPos: sb ? getComputedStyle(sb).position : null,
    sidebarVar: getComputedStyle(app).getPropertyValue('--sidebar-w').trim(),
    mainW: mbr ? Math.round(mbr.width) : 0,
    navCols,
    brandBDisplay: brandB ? getComputedStyle(brandB).display : null,
    chatW: cbr ? Math.round(cbr.width) : 0,
    dockW: dbr ? Math.round(dbr.width) : 0,
    rowW: rbr ? Math.round(rbr.width) : 0,
    rowH: rbr ? Math.round(rbr.height) : 0,
    dockH: dbr ? Math.round(dbr.height) : 0,
    dockFull: dock ? dock.classList.contains('full') : false,
    dockKind: dock?.dataset.kind ?? null,
    spaceShort: dock?.dataset.spaceShort === 'true',
    spaceBadge: !!document.querySelector('[data-testid="dock-space-short"]'),
    hasDockResizer: !!document.querySelector('[data-testid="right-dock-resizer"]'),
    hasSideResizer: !!document.querySelector('[data-testid="sidebar-resizer"]'),
    hasCollapseBtn: !!document.querySelector('[data-testid="sidebar-collapse"]'),
    drawerBtn: !!document.querySelector('[data-testid="sidebar-drawer-btn"]'),
    backdrop: !!document.querySelector('[data-testid="sidebar-backdrop"]'),
    hasDock: !!dock,
    status: document.querySelector('.status')?.textContent ?? null,
  }
})()`

async function dragSidebar(api, delta) {
  return api.eval(`(() => {
    const r = document.querySelector('[data-testid="sidebar-resizer"]')
    if (!r) return { ok: false }
    const rect = r.getBoundingClientRect()
    const x = Math.round(rect.left + rect.width / 2)
    const base = { bubbles: true, cancelable: true, button: 0, clientX: x }
    r.dispatchEvent(new MouseEvent('mousedown', base))
    window.dispatchEvent(new MouseEvent('mousemove', { ...base, clientX: x + (${delta}) }))
    window.dispatchEvent(new MouseEvent('mouseup', { ...base, clientX: x + (${delta}) }))
    return { ok: true, x }
  })()`)
}

async function dragDock(api, delta) {
  return api.eval(`(() => {
    const r = document.querySelector('[data-testid="right-dock-resizer"]')
    if (!r) return { ok: false }
    const rect = r.getBoundingClientRect()
    const x = Math.round(rect.left + rect.width / 2)
    const base = { bubbles: true, cancelable: true, button: 0, clientX: x }
    r.dispatchEvent(new MouseEvent('mousedown', base))
    window.dispatchEvent(new MouseEvent('mousemove', { ...base, clientX: x + (${delta}) }))
    window.dispatchEvent(new MouseEvent('mouseup', { ...base, clientX: x + (${delta}) }))
    return { ok: true, x }
  })()`)
}

async function setViewport(api, width, height = 760) {
  await api.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  await waitFor(api, `window.innerWidth === ${width}`, 5000)
  await sleep(350)
}

export async function run(ctx) {
  const { api, page, ledger, shot } = ctx

  // ── 准备：清布局偏好 + 重载复位内存壳状态；打开 S-prod（同时有产出可开右栏）并回对话视图 ──
  await api.eval(`(() => { ${JSON.stringify(LAYOUT_KEYS)}.forEach((k) => localStorage.removeItem(k)); return true })()`)
  await api.reload()
  await waitFor(api, `!!document.querySelector('.ws-group')`, 20000)
  await sleep(800)
  await page.openSession('ws', 'S-prod')
  await waitFor(api, `!!document.querySelector('[data-testid="chat-header"]')`, 15000)
  await sleep(400)
  if (await api.eval(`!!document.querySelector('[data-testid="chat-view-tab-chat"]')`)) {
    await api.clickSel('[data-testid="chat-view-tab-chat"]')
    await sleep(200)
  }

  // ── P2-10a 桌面宽屏基线：默认 280 展开、2 列导航、折叠钮 / 调宽条 / 会话头扩展 action 容器均在 ──
  const initial = await api.eval(GEOM)
  const p210a = initial.vw >= 1024 && initial.mode === 'wide' && initial.rail === 'false'
    && Math.abs(initial.sidebarW - 280) <= 2 && initial.navCols === 2 && initial.brandBDisplay !== 'none'
    && initial.hasCollapseBtn && initial.hasSideResizer && initial.drawerBtn === false
  ledger.rec('P2-10a', '宽屏基线（≥1024）：侧栏默认 280px 展开 · 2 列导航 · 折叠钮与调宽条就位 · 无抽屉按钮', Boolean(p210a), initial)
  await shot('p2-desktop-base')

  // ── P2-11a 会话头扩展 action（ui-registry 注册点 2）：copy-session-id 点击 → 状态条回执含当前会话 ID ──
  const actionInit = await api.eval(`(() => ({ bar: !!document.querySelector('[data-testid="chat-header-actions"]'), btn: !!document.querySelector('[data-testid="ch-action-copy-session-id"]'), title: document.querySelector('[data-testid="ch-action-copy-session-id"]')?.getAttribute('title') ?? '' }))()`)
  await api.clickSel('[data-testid="ch-action-copy-session-id"]')
  await waitFor(api, `(document.querySelector('.status')?.textContent ?? '').includes('S-prod')`, 4000).catch(() => {})
  const copyStatus = await page.status()
  const p211a = actionInit.bar && actionInit.btn && actionInit.title.includes('复制当前会话 ID') && typeof copyStatus === 'string' && copyStatus.includes('S-prod') && (copyStatus.includes('已复制') || copyStatus.includes('复制失败'))
  ledger.rec('P2-11a', '会话头扩展 action 注册点：chat-header-actions 渲染 ch-action-copy-session-id；点击给出含会话 ID 的复制回执', Boolean(p211a), { actionInit, copyStatus })
  await shot('p2-header-action')

  // ── P2-10b 侧栏折叠 / 展开：56px 图标轨道 + 持久化（localStorage）──
  await api.clickSel('[data-testid="sidebar-collapse"]')
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarRail === 'true'`, 4000)
  await sleep(250)
  const rail = await api.eval(GEOM)
  const railLs = await page.ls('car-desktop.layout.sidebarCollapsed')
  await shot('p2-sidebar-rail')
  await api.clickSel('[data-testid="sidebar-collapse"]')
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarRail === 'false'`, 4000)
  await sleep(250)
  const expanded = await api.eval(GEOM)
  const expLs = await page.ls('car-desktop.layout.sidebarCollapsed')
  const p210b = rail.sidebarW === 56 && rail.navCols === 1 && rail.brandBDisplay === 'none' && railLs === '1'
    && expanded.sidebarW === 280 && expanded.navCols === 2 && expanded.brandBDisplay !== 'none' && expLs === null
  ledger.rec('P2-10b', '侧栏折叠：56px 图标轨道（单列导航 / 隐藏品牌文字）· 偏好落 localStorage；再次点击恢复 280px 并清键', Boolean(p210b), { rail, railLs, expanded, expLs })

  // ── P2-10c 侧栏拖拽调宽：264–420 clamp + 实时样式 + localStorage 写入 + 双击复位 280 ──
  await dragSidebar(api, 100)
  await sleep(250)
  const wideDrag = await api.eval(GEOM)
  const wideLs = await page.ls('car-desktop.layout.sidebarWidth')
  await dragSidebar(api, 500)
  await sleep(250)
  const maxDrag = await api.eval(GEOM)
  await dragSidebar(api, -1000)
  await sleep(250)
  const minDrag = await api.eval(GEOM)
  await api.eval(`document.querySelector('[data-testid="sidebar-resizer"]')?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`)
  await sleep(250)
  const resetDrag = await api.eval(GEOM)
  const resetLs = await page.ls('car-desktop.layout.sidebarWidth')
  const p210c = Math.abs(wideDrag.sidebarW - 380) <= 2 && wideLs === '380' && wideDrag.sidebarVar === '380px'
    && maxDrag.sidebarW === 420 && minDrag.sidebarW === 264 && resetDrag.sidebarW === 280 && resetLs === '280'
  ledger.rec('P2-10c', '侧栏拖拽调宽：280→380 实时生效并落 localStorage；向右/向左拖到极值钳制 420 / 264；双击复位 280', Boolean(p210c), { wideDrag: { w: wideDrag.sidebarW, var: wideDrag.sidebarVar }, wideLs, maxW: maxDrag.sidebarW, minW: minDrag.sidebarW, resetW: resetDrag.sidebarW, resetLs })

  // ── P2-10d 右栏 push 宽度：首开按 45% 视口但保中栏 400 → 拖拽调宽（下限 300 / 全局像素偏好）→ 全屏覆盖 chat-row ──
  await api.clickSel('[data-testid="produced-toggle"]')
  await waitFor(api, `!!document.querySelector('[data-testid="right-dock"]')`, 8000)
  await sleep(350)
  const dockFirst = await api.eval(GEOM)
  const maxForChatFirst = dockFirst.vw - 280 - 60 - 400
  // 宽屏首开：45% 视口可行则用之；若 45% 会挤压中栏 <400，则回落既有 42% 会话行几何（P0 PROD-2 比例回归）
  const desiredFirst = Math.round(dockFirst.vw * 0.45) > maxForChatFirst ? Math.round(dockFirst.rowW * 0.42) : Math.round(dockFirst.vw * 0.45)
  const expectFirst = Math.max(300, Math.min(desiredFirst, Math.floor(dockFirst.vw * 0.7), maxForChatFirst))
  const firstOk = dockFirst.dockKind === 'produced' && dockFirst.dockAppMode === 'push' && dockFirst.dockFull === false
    && dockFirst.hasDockResizer === true && Math.abs(dockFirst.dockW - expectFirst) <= 2
    && dockFirst.chatW >= 398 && dockFirst.dockW >= 300 && dockFirst.dockW <= Math.floor(dockFirst.vw * 0.7)
    && Math.abs(dockFirst.chatW + dockFirst.dockW + 12 - dockFirst.rowW) <= 3
  await shot('p2-dock-push')

  // 拖拽向左缘右侧 +80 → 宽度减 80（保留全局像素偏好）
  await dragDock(api, 80)
  await sleep(300)
  const shrink = await api.eval(GEOM)
  const shrinkLs = await page.ls('car-desktop.layout.dockWidth')
  const expectShrink = Math.max(300, dockFirst.dockW - 80)
  const shrinkOk = Math.abs(shrink.dockW - expectShrink) <= 2 && shrinkLs === String(expectShrink) && shrink.chatW > dockFirst.chatW

  // 拖到极窄 → 下限 300
  await dragDock(api, 1200)
  await sleep(300)
  const dockMin = await api.eval(GEOM)
  const minLs = await page.ls('car-desktop.layout.dockWidth')
  const minOk = dockMin.dockW === 300 && minLs === '300' && dockMin.spaceShort === false

  // 从 300 拖宽 100 → 400，全局像素宽度保持（切会话再回来仍是 400）
  await dragDock(api, -100)
  await sleep(300)
  const dockKept = await api.eval(GEOM)
  const keptLs = await page.ls('car-desktop.layout.dockWidth')
  await page.openSession('ws', 'S-main')
  await waitFor(api, `!document.querySelector('[data-testid="right-dock"]')`, 8000)
  await page.openSession('ws', 'S-prod')
  await waitFor(api, `!!document.querySelector('[data-testid="right-dock"]')`, 8000)
  await sleep(350)
  const dockBack = await api.eval(GEOM)
  const keptOk = Math.abs(dockKept.dockW - 400) <= 2 && keptLs === '400' && Math.abs(dockBack.dockW - 400) <= 2

  // 全屏：覆盖 chat-row（宽高差 ≤2px），全屏时不渲染调宽条；还原后回到 400 push
  await api.clickSel('[data-testid="right-dock-fullscreen"]')
  await sleep(300)
  const full = await api.eval(GEOM)
  const fullOk = full.dockFull === true && Math.abs(full.dockW - full.rowW) <= 2 && Math.abs(full.dockH - full.rowH) <= 2 && full.hasDockResizer === false
  await shot('p2-dock-full')
  await api.clickSel('[data-testid="right-dock-fullscreen"]')
  await sleep(300)
  const restored = await api.eval(GEOM)
  const restoreOk = restored.dockFull === false && Math.abs(restored.dockW - 400) <= 2 && restored.hasDockResizer === true

  const p210d = firstOk && shrinkOk && minOk && keptOk && fullOk && restoreOk
  ledger.rec('P2-10d', '右栏 push 宽度：宽屏首开 45% 视口（若挤压中栏 <400 则回落既有 42% 会话行几何以保 P0 产出比例）；拖拽调宽并持久全局 dockWidth（下限 300、跨会话保留 400）；全屏覆盖 chat-row 且隐藏调宽条；还原回 400', Boolean(p210d), {
    first: { vw: dockFirst.vw, dockW: dockFirst.dockW, chatW: dockFirst.chatW, rowW: dockFirst.rowW, expectFirst, firstOk },
    shrink: { dockW: shrink.dockW, chatW: shrink.chatW, ls: shrinkLs, expectShrink, shrinkOk },
    dockMin: { dockW: dockMin.dockW, ls: minLs, minOk },
    dockKept: { dockW: dockKept.dockW, ls: keptLs },
    dockBack: { dockW: dockBack.dockW },
    full: { dockW: full.dockW, rowW: full.rowW, dockH: full.dockH, rowH: full.rowH, resizer: full.hasDockResizer, fullOk },
    restored: { dockW: restored.dockW, full: restored.dockFull, restoreOk },
  })

  // ── P2-10e compact（900）：默认 rail 56；手动展开后打开右栏自动收起左栏；右栏 push 384、中栏恰 400、无溢出 ──
  await setViewport(api, 900)
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarMode === 'compact'`, 5000)
  await sleep(350)
  const compactDock = await api.eval(GEOM)
  const compactDockOk = compactDock.mode === 'compact' && compactDock.rail === 'true' && compactDock.sidebarW === 56
    && compactDock.dockAppMode === 'push' && compactDock.dockW === 384 && compactDock.chatW >= 398
    && compactDock.spaceShort === false && compactDock.spaceBadge === false
    && compactDock.chatW + compactDock.dockW + 12 <= compactDock.rowW + 2

  // 关右栏 → 仍 rail；点折叠钮窥视展开 280；再点产出开关打开右栏 → 自动 rail 收起
  await api.clickSel('[data-testid="produced-pane"] .pp-head .fv-close')
  await waitFor(api, `!document.querySelector('[data-testid="right-dock"]')`, 8000)
  await sleep(300)
  const compactNoDock = await api.eval(GEOM)
  await api.clickSel('[data-testid="sidebar-collapse"]')
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarRail === 'false'`, 4000)
  await sleep(250)
  const compactPeek = await api.eval(GEOM)
  await api.clickSel('[data-testid="produced-toggle"]')
  await waitFor(api, `!!document.querySelector('[data-testid="right-dock"]')`, 8000)
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarRail === 'true'`, 4000)
  await sleep(350)
  const compactAuto = await api.eval(GEOM)
  await shot('p2-compact-900')
  const compactOk = compactNoDock.rail === 'true' && compactNoDock.sidebarW === 56
    && compactPeek.rail === 'false' && Math.abs(compactPeek.sidebarW - 280) <= 2
    && compactAuto.rail === 'true' && compactAuto.sidebarW === 56 && compactAuto.dockW === 384 && compactAuto.chatW >= 398
  ledger.rec('P2-10e', 'compact 900px：默认 56px 轨道；关闭右栏仍 rail；窥视展开 280px 后打开右栏自动收回 rail；右栏 push 384px、中栏 400px 不溢出', Boolean(compactDockOk && compactOk), { compactDock, compactNoDock: { rail: compactNoDock.rail, w: compactNoDock.sidebarW }, compactPeek: { rail: compactPeek.rail, w: compactPeek.sidebarW }, compactAuto: { rail: compactAuto.rail, w: compactAuto.sidebarW, dockW: compactAuto.dockW, chatW: compactAuto.chatW }, compactDockOk, compactOk })

  // ── P2-10f compact 768：中栏 400 与右栏 300 冲突 → 右栏先压到 300，再显示「空间不足」徽标 ──
  await setViewport(api, 768)
  await sleep(400)
  const short = await api.eval(GEOM)
  const p210f = short.mode === 'compact' && short.rail === 'true' && short.sidebarW === 56
    && short.dockAppMode === 'push' && short.dockW === 300 && short.spaceShort === true && short.spaceBadge === true
    && short.chatW >= 398
  await shot('p2-compact-768-short')
  ledger.rec('P2-10f', 'compact 768px：右栏触下限 300px 并显示 dock-space-short「空间不足」徽标（中栏维持 >=400）', Boolean(p210f), { short })

  // ── P2-10g drawer（700）：侧栏藏起不占主区；抽屉按钮 → 浮层 + 蒙层 + 主区宽度不变；蒙层 / Esc 关闭；右栏自动全屏（不写回 fullscreen）──
  await setViewport(api, 700)
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarMode === 'drawer'`, 5000)
  await sleep(400)
  const drawerDock = await api.eval(GEOM)
  const persistedDockLs = await api.eval(`(() => { const k = Object.keys(localStorage).find((x) => x.startsWith('car-desktop.rightdock.v1::')); if (!k) return null; try { return JSON.parse(localStorage.getItem(k) ?? 'null') } catch { return null } })()`)
  const drawerDockOk = drawerDock.mode === 'drawer' && drawerDock.sidebarOpen === 'false'
    && drawerDock.sidebarDisplay === 'none' && drawerDock.drawerBtn === true && drawerDock.backdrop === false
    && drawerDock.dockAppMode === 'fullscreen' && drawerDock.dockFull === true && drawerDock.hasDockResizer === false
    && Math.abs(drawerDock.dockW - drawerDock.rowW) <= 2 && Math.abs(drawerDock.dockH - drawerDock.rowH) <= 2
    && persistedDockLs?.fullscreen === false
  await shot('p2-drawer-700-full')

  await api.clickSel('[data-testid="sidebar-drawer-btn"]')
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarOpen === 'true'`, 4000)
  await sleep(300)
  const drawerOpen = await api.eval(GEOM)
  const drawerOpenOk = drawerOpen.sidebarOpen === 'true' && drawerOpen.sidebarDisplay !== 'none'
    && drawerOpen.sidebarPos === 'fixed' && Math.abs(drawerOpen.sidebarW - 280) <= 2
    && drawerOpen.backdrop === true && Math.abs(drawerOpen.mainW - 700) <= 2
  await shot('p2-drawer-open')
  await api.clickSel('[data-testid="sidebar-backdrop"]')
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarOpen === 'false'`, 4000)
  await sleep(250)
  const drawerClosedByBackdrop = await api.eval(GEOM)
  await api.clickSel('[data-testid="sidebar-drawer-btn"]')
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarOpen === 'true'`, 4000)
  await sleep(200)
  await api.press(K.esc)
  await waitFor(api, `document.querySelector('.app')?.dataset.sidebarOpen === 'false'`, 4000)
  await sleep(250)
  const drawerClosedByEsc = await api.eval(GEOM)
  const drawerCloseOk = drawerClosedByBackdrop.backdrop === false && drawerClosedByBackdrop.sidebarDisplay === 'none'
    && drawerClosedByEsc.backdrop === false && drawerClosedByEsc.sidebarDisplay === 'none' && drawerClosedByEsc.drawerBtn === true
  // 关闭抽屉里的右栏（全屏态）：回到无右栏
  await api.clickSel('[data-testid="produced-pane"] .fv-close')
  await waitFor(api, `!document.querySelector('[data-testid="right-dock"]')`, 8000)
  await sleep(250)
  const drawerNoDock = await api.eval(GEOM)
  const drawerNoDockOk = drawerNoDock.dockAppMode === 'hidden' && drawerNoDock.hasDock === false
  ledger.rec('P2-10g', 'drawer <768（700px）：侧栏默认隐藏不占主区；抽屉按钮展开为 fixed 浮层 + 蒙层（主区仍 700 宽）；蒙层 / Esc 关闭；右栏自动全屏覆盖 chat-row 且不写回会话 fullscreen 偏好', Boolean(drawerDockOk && drawerOpenOk && drawerCloseOk && drawerNoDockOk), {
    drawerDock: { mode: drawerDock.mode, sidebarDisplay: drawerDock.sidebarDisplay, drawerBtn: drawerDock.drawerBtn, dockAppMode: drawerDock.dockAppMode, dockFull: drawerDock.dockFull, dockW: drawerDock.dockW, rowW: drawerDock.rowW, dockH: drawerDock.dockH, rowH: drawerDock.rowH, persistedFullscreen: persistedDockLs?.fullscreen },
    drawerOpen: { sidebarOpen: drawerOpen.sidebarOpen, pos: drawerOpen.sidebarPos, sidebarW: drawerOpen.sidebarW, backdrop: drawerOpen.backdrop, mainW: drawerOpen.mainW },
    closeByBackdrop: drawerClosedByBackdrop.backdrop, closeByEsc: drawerClosedByEsc.backdrop, drawerNoDockOk, drawerDockOk, drawerOpenOk, drawerCloseOk,
  })

  // ── P2-10h 恢复视口 + 收尾：清布局偏好 → 宽屏 280 展开、无右栏、导航 2 列（不污染后续场景）──
  await api.send('Emulation.clearDeviceMetricsOverride')
  await waitFor(api, `window.innerWidth >= 1024 && document.querySelector('.app')?.dataset.sidebarMode === 'wide'`, 5000)
  await sleep(400)
  await api.eval(`(() => { ${JSON.stringify(LAYOUT_KEYS)}.forEach((k) => localStorage.removeItem(k)); return true })()`)
  const final = await api.eval(GEOM)
  const p210h = final.mode === 'wide' && final.rail === 'false' && Math.abs(final.sidebarW - 280) <= 2
    && final.navCols === 2 && final.hasDock === false && final.drawerBtn === false
    && (await page.ls('car-desktop.layout.sidebarWidth')) === null
    && (await page.ls('car-desktop.layout.sidebarCollapsed')) === null
    && (await page.ls('car-desktop.layout.dockWidth')) === null
  ledger.rec('P2-10h', '收尾：清除 Emulation 恢复宽屏；侧栏回 280 展开 / 2 列导航；右栏已关；布局 localStorage 键清空', Boolean(p210h), final)
  await shot('p2-final-desktop')
}