// 0.33.0 会话窗口 P0（0.33 壳）：会话头 / View tabs / 右栏统一 dock（多 tab · 全屏 · 按会话持久化）/
// 子链 tab / 过程折叠档位与收起时机。（空会话 Hero 在 00-first-run-hero.mjs——只在首个场景的空态可验。）
// 依赖夹具：S-prod（产出 + 变更）· S-main（多回合 + 子链 S-child）· S-other。
import { sleep, waitFor } from '../harness/cdp.mjs'

export const id = 'session-window-p0'
export const title = '会话窗口 P0：会话头 / View tabs / 右栏 dock / 过程折叠'

const SQ = "const __sq = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim()"

export async function run(ctx) {
  const { api, page, ledger, shot } = ctx

  // 打开夹具会话（带产出 / 变更 / 子链/多回合夹具在后续步骤分别切换）
  await page.openSession('ws', 'S-prod')
  await waitFor(api, `!!document.querySelector('[data-testid="chat-header"]')`, 10000)
  await sleep(400)

  // ── P0-1/P0-2：会话头（标题 / 工作区 / 状态摘要 / 导出 / 右栏开关）+ View tabs（对话 / 轨迹 / 文件 / 子链）──
  const header = await api.eval(`(() => { ${SQ};
    const tabs = [...document.querySelectorAll('[data-testid="chat-view-tabs"] [role="tab"]')].map((b) => __sq(b.textContent))
    return {
      ws: __sq(document.querySelector('[data-testid="chat-header-ws"]')?.textContent),
      title: __sq(document.querySelector('[data-testid="chat-header-title"]')?.textContent),
      status: !!document.querySelector('[data-testid="chat-header-status"]'),
      statusText: __sq(document.querySelector('[data-testid="chat-header-status"]')?.textContent),
      exportBtn: !!document.querySelector('[data-testid="chat-header-export"]'),
      dockBtn: !!document.querySelector('[data-testid="chat-header-dock"]'),
      tabs,
      foldBar: !!document.querySelector('[data-testid="fold-mode-bar"]'),
      foldModes: [...document.querySelectorAll('[data-testid="fold-mode-bar"] .fold-mode-btn')].map((b) => __sq(b.textContent)),
      timing: __sq(document.querySelector('[data-testid="fold-timing-toggle"]')?.textContent),
    }
  })()`)
  ledger.rec('P0-2', '会话头：工作区 / 标题 / 状态摘要 / 导出 / 右栏开关；View tabs = 对话·轨迹·文件·子链；折叠档位条 5 档', Boolean(header.ws && header.title && header.status && header.exportBtn && header.dockBtn && header.tabs.length === 4 && header.tabs[0].startsWith('对话') && header.tabs[1] === '轨迹' && header.tabs[2].startsWith('文件') && header.tabs[3].startsWith('子链') && header.foldBar && header.foldModes.length === 5 && header.timing.includes('完成时收起')), header)

  // View tabs：文件 / 轨迹 / 子链（对话流保持挂载、CSS 隐藏）→ 切回对话；偏好按会话落 localStorage
  await api.clickSel('[data-testid="chat-view-tab-files"]')
  await waitFor(api, `!!document.querySelector('[data-testid="session-files-view"]')`, 8000)
  const filesView = await api.eval(`(() => ({
    chatBodyDisplay: getComputedStyle(document.querySelector('.chat-body')).display,
    chatStillMounted: !!document.querySelector('.chat-scroll'),
    toolbarVisible: getComputedStyle(document.querySelector('.chat-toolbar')).display !== 'none',
    hasSections: document.querySelectorAll('[data-testid="session-files-view"] .sf-section').length,
  }))()`)
  const winLs = await api.eval(`(() => { const k = Object.keys(localStorage).find((x) => x.startsWith('car-desktop.sessionwindow.v1::')); return k ? { key: k, value: localStorage.getItem(k) } : null })()`)
  await api.clickSel('[data-testid="chat-view-tab-trace"]')
  await waitFor(api, `!!document.querySelector('[data-testid="session-trace-view"]') && !!document.querySelector('[data-testid="session-trace-view"] select')`, 10000)
  await api.clickSel('[data-testid="chat-view-tab-subchains"]')
  await waitFor(api, `!!document.querySelector('[data-testid="session-subchains-view"]')`, 8000)
  await api.clickSel('[data-testid="chat-view-tab-chat"]')
  await waitFor(api, `getComputedStyle(document.querySelector('.chat-body')).display !== 'none'`, 8000)
  ledger.rec('P0-3', 'View tabs 切换：对话流不卸载（CSS 隐藏）；文件 / 轨迹（审计流水）/ 子链三视图可渲染；偏好落 sessionwindow 键', Boolean(filesView.chatBodyDisplay === 'none' && filesView.chatStillMounted && filesView.toolbarVisible === false && filesView.hasSections === 2 && winLs && winLs.value.includes('"view":"files"')), { filesView, winLs })
  await sleep(300)
  await shot('p0-header-chat')

  // ── P0-3：右栏统一 dock（S-prod：产出 + 谱系多 tab → 切 tab / 全屏 / 会话隔离 + 恢复 / 关到空收起）──
  await page.openSession('ws', 'S-prod')
  await waitFor(api, `!!document.querySelector('[data-testid="produced-toggle"]')`, 10000)
  await sleep(500)
  await api.clickSel('[data-testid="produced-toggle"]')
  await waitFor(api, `!!document.querySelector('[data-testid="produced-pane"]')`, 8000)
  const dockSingle = await api.eval(`(() => ({
    dock: !!document.querySelector('[data-testid="right-dock"]'),
    kind: document.querySelector('[data-testid="right-dock"]')?.getAttribute('data-kind'),
    tabStrip: !!document.querySelector('[data-testid="right-dock-tabs"]'),
    fullBtn: !!document.querySelector('[data-testid="right-dock-fullscreen"]'),
  }))()`)
  await api.clickSel('[data-testid="lineage-btn"]')
  await waitFor(api, `!!document.querySelector('[data-testid="lineage-panel"]')`, 8000)
  await sleep(300)
  const dockMulti = await api.eval(`(() => { ${SQ};
    const tabs = [...document.querySelectorAll('[data-testid="right-dock-tabs"] .rd-tab')].map((t) => ({ id: t.getAttribute('data-dock-tab-id'), on: t.classList.contains('on'), text: __sq(t.querySelector('.rd-tab-name')?.textContent) }))
    return { kind: document.querySelector('[data-testid="right-dock"]')?.getAttribute('data-kind'), tabs, lineage: !!document.querySelector('[data-testid="lineage-panel"]'), overflowX: document.querySelector('.chat-row').scrollWidth > document.querySelector('.chat-row').clientWidth + 1 }
  })()`)
  await shot('p0-dock-multi')
  // 切到产出 tab → 产出面板回来；切回谱系 tab → 谱系面板回来
  await api.clickSel('[data-testid="right-dock-tab-produced"]')
  await waitFor(api, `!!document.querySelector('[data-testid="produced-pane"]') && !document.querySelector('[data-testid="lineage-panel"]')`, 8000)
  await api.clickSel('[data-testid="right-dock-tab-lineage"]')
  await waitFor(api, `!!document.querySelector('[data-testid="lineage-panel"]')`, 8000)
  // 全屏右栏：铺满 chat-row（盖住 chat）；再点还原
  await api.clickSel('[data-testid="right-dock-fullscreen"]')
  await sleep(300)
  const fullState = await api.eval(`(() => {
    const row = document.querySelector('.chat-row').getBoundingClientRect()
    const dock = document.querySelector('.right-dock').getBoundingClientRect()
    return { isFull: document.querySelector('.right-dock').classList.contains('full'), coversRow: Math.abs(dock.width - row.width) <= 2 && Math.abs(dock.height - row.height) <= 2 }
  })()`)
  await shot('p0-dock-full')
  await api.clickSel('[data-testid="right-dock-fullscreen"]')
  await sleep(250)
  const restored = await api.eval(`document.querySelector('.right-dock')?.classList.contains('full') === false`)
  // 会话隔离 + 恢复：切到 S-other（空 dock）→ 切回 S-prod（产出 + 谱系两 tab 恢复）
  await page.openSession('ws', 'S-other')
  await waitFor(api, `!document.querySelector('[data-testid="right-dock"]')`, 8000)
  await page.openSession('ws', 'S-prod')
  await waitFor(api, `!!document.querySelector('[data-testid="right-dock-tabs"]') && document.querySelectorAll('[data-testid="right-dock-tabs"] .rd-tab').length === 2`, 8000)
  const persisted = await api.eval(`(() => {
    const entries = Object.keys(localStorage).filter((x) => x.startsWith('car-desktop.rightdock.v1::')).map((k) => { try { return { key: k, v: JSON.parse(localStorage.getItem(k) ?? 'null') } } catch { return { key: k, v: null } } })
    const hit = entries.find((e) => Array.isArray(e.v?.tabs) && e.v.tabs.some((t) => t.kind === 'produced') && e.v.tabs.some((t) => t.kind === 'lineage') && e.v.activeId === 'lineage')
    return { key: hit?.key ?? null, tabKinds: hit ? hit.v.tabs.map((t) => t.kind) : [], activeId: hit?.v?.activeId ?? null }
  })()`)
  // 关谱系 tab（剩单 tab → tab 条消失）→ 关产出（dock 全收起、chat 宽恢复）
  const chatWWithDock = await api.eval(`Math.round(document.querySelector('.chat').getBoundingClientRect().width)`)
  await api.clickSel('[data-testid="right-dock-tab-close"][data-dock-tab-id="lineage"]')
  await sleep(300)
  const afterCloseOne = await api.eval(`(() => ({ strip: !!document.querySelector('[data-testid="right-dock-tabs"]'), kind: document.querySelector('[data-testid="right-dock"]')?.getAttribute('data-kind'), pane: !!document.querySelector('[data-testid="produced-pane"]') }))()`)
  await api.clickSel('[data-testid="produced-pane"] .pp-head .fv-close')
  await waitFor(api, `!document.querySelector('[data-testid="right-dock"]')`, 8000)
  const chatWClosed = await api.eval(`Math.round(document.querySelector('.chat').getBoundingClientRect().width)`)
  ledger.rec('P0-4', '右栏统一 dock：单 tab 无 tab 条（保持产出区几何）；产出 + 谱系 → 多 tab 切换；全屏铺满 / 还原；按会话持久化与切回恢复；关 tab 降级 / 关空收起', Boolean(dockSingle.dock && dockSingle.kind === 'produced' && dockSingle.tabStrip === false && dockSingle.fullBtn && dockMulti.kind === 'lineage' && dockMulti.tabs.length === 2 && dockMulti.lineage && !dockMulti.overflowX && fullState.isFull && fullState.coversRow && restored && persisted.tabKinds.join(',') === 'produced,lineage' && persisted.activeId === 'lineage' && afterCloseOne.strip === false && afterCloseOne.kind === 'produced' && afterCloseOne.pane && chatWClosed > chatWWithDock), { dockSingle, dockMulti, fullState, restored, persisted, afterCloseOne, chatWWithDock, chatWClosed })

  // ── P0-3：子链 tab（子链 View tab → 点 S-child → dock subchain tab + chain-view；关闭）──
  await page.openSession('ws', 'S-main')
  await waitFor(api, `!!document.querySelector('[data-testid="chat-view-tab-subchains"]')`, 8000)
  await sleep(400)
  await api.clickSel('[data-testid="chat-view-tab-subchains"]')
  await waitFor(api, `!!document.querySelector('[data-testid="subchain-item"][data-child-id="S-child"]')`, 8000)
  await api.clickSel('[data-testid="subchain-item"][data-child-id="S-child"]')
  await waitFor(api, `!!document.querySelector('[data-testid="chain-view"]') && !!document.querySelector('[data-testid="right-dock"]')`, 15000)
  await sleep(600)
  const subchain = await api.eval(`(() => ({ kind: document.querySelector('[data-testid="right-dock"]')?.getAttribute('data-kind'), chain: !!document.querySelector('[data-testid="chain-view"]'), embedded: document.querySelector('[data-testid="chain-view"]')?.classList.contains('fv-embed') }))()`)
  await api.clickSel('[data-testid="chain-view"] .fv-close')
  await waitFor(api, `!document.querySelector('[data-testid="chain-view"]') && !document.querySelector('[data-testid="right-dock"]')`, 8000)
  await api.clickSel('[data-testid="chat-view-tab-chat"]')
  await sleep(250)
  ledger.rec('P0-5', '子链 View tab 列出本会话子链 → 点击打开右栏 subchain tab（ChainView embedded 保留 chain-view testid）→ 关闭收口', Boolean(subchain.kind === 'subchain' && subchain.chain && subchain.embedded), subchain)

  // ── P0-6：过程折叠档位 + 收起时机（S-main 多回合：标准档折过程段 / 点开可展开 / 完全展开零折叠 / 偏好按会话保持）──
  await waitFor(api, `!!document.querySelector('[data-testid="fold-mode-btn"]') || !!document.querySelector('[data-testid="fold-mode-standard"]')`, 8000)
  const beforeFold = await api.eval(`document.querySelectorAll('[data-testid="process-fold"]').length`)
  await api.clickSel('[data-testid="fold-mode-standard"]')
  await waitFor(api, `document.querySelectorAll('[data-testid="process-fold"]').length > 0`, 8000)
  const stdFold = await api.eval(`(() => { ${SQ};
    const folds = [...document.querySelectorAll('[data-testid="process-fold"]')]
    const first = folds[0]
    const head = first?.querySelector('[data-testid="process-fold-toggle"]')
    return { count: folds.length, summary: __sq(head?.textContent), expanded: first?.classList.contains('open'), hasBody: !!first?.querySelector('.pf-body'), timing: __sq(document.querySelector('[data-testid="fold-timing-toggle"]')?.textContent) }
  })()`)
  await shot('p0-fold-standard')
  // 点开第一段 → 出现过程体（思考 / 工具卡原文）；再点收起
  await api.eval(`document.querySelector('[data-testid="process-fold"] [data-testid="process-fold-toggle"]')?.click()`)
  await sleep(250)
  const unfolded = await api.eval(`(() => { const f = document.querySelector('[data-testid="process-fold"]'); return { open: f?.classList.contains('open'), body: !!f?.querySelector('.pf-body'), rows: f?.querySelectorAll('.pf-body > *').length ?? 0 } })()`)
  // 收起时机切到「下条消息时收起」
  await api.clickSel('[data-testid="fold-timing-toggle"]')
  await sleep(250)
  const timing2 = await api.eval(`(() => ({ text: document.querySelector('[data-testid="fold-timing-toggle"]')?.textContent ?? '', ls: Object.keys(localStorage).filter((x) => x.startsWith('car-desktop.sessionwindow.v1::')).map((k) => localStorage.getItem(k) ?? '').some((v) => v.includes('"collapseTiming":"onNextSend"')) }))()`)
  // 完全展开 → 不再有折叠段
  await api.clickSel('[data-testid="fold-mode-expanded"]')
  await waitFor(api, `document.querySelectorAll('[data-testid="process-fold"]').length === 0`, 8000)
  // 按会话保持：设回标准 → 切 S-other（缺省完全展开）→ 切回 S-main（标准档保持）
  await api.clickSel('[data-testid="fold-mode-standard"]')
  await waitFor(api, `document.querySelectorAll('[data-testid="process-fold"]').length > 0`, 8000)
  await page.openSession('ws', 'S-other')
  await sleep(500)
  const otherFold = await api.eval(`(() => { ${SQ}; return { on: __sq(document.querySelector('.fold-mode-btn.on')?.textContent), folds: document.querySelectorAll('[data-testid="process-fold"]').length } })()`)
  await page.openSession('ws', 'S-main')
  await waitFor(api, `document.querySelectorAll('[data-testid="process-fold"]').length > 0`, 8000)
  const mainFoldAgain = await api.eval(`(() => { ${SQ}; return __sq(document.querySelector('.fold-mode-btn.on')?.textContent) })()`)
  // 恢复完全展开（不污染后续场景语义——本场景最后一次）
  await api.clickSel('[data-testid="fold-mode-expanded"]')
  ledger.rec('P0-6', '过程折叠：缺省完全展开（零折叠段）；标准档折过程段并显示摘要（思考/工具）；点开可展开原文；收起时机可切「下条消息时收起」；按会话保持', Boolean(beforeFold === 0 && stdFold.count > 0 && stdFold.summary.includes('过程') && stdFold.summary.includes('思考') && stdFold.summary.includes('工具') && unfolded.open && unfolded.body && unfolded.rows > 0 && timing2.text.includes('下条消息时收起') && timing2.ls === true && otherFold.on === '完全展开' && otherFold.folds === 0 && mainFoldAgain === '标准'), { beforeFold, stdFold, unfolded, timing2, otherFold, mainFoldAgain })
  await sleep(200)
}
