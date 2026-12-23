// 0.34.0 会话窗口 P1（0.34 壳）：P1-6 会话列表增强（内容搜索 / 归档三态 / 手动拖拽 / 水位线 / 富 hover 卡）·
// P1-7 Composer 升级（@文件 / @目录 / @会话原子引用 · 本地 Queue dock · Enter 投递模式）·
// P1-8 消息操作（赞 / 踩反馈 · 选区引用 · 图片灯箱 · 轮次 token 用量行）·
// P1-9 交互完善（Plan 模式 + 右栏审阅 · 停止并归档对话框 · 会话头 Markdown 导出菜单）。
// 依赖夹具：ws 工作区 7 条顶层会话（S-main / S-other / S-sentinel / S-dock / S-prod / S-auto / S-diff）+ ws2。
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'
import { TA } from '../harness/page.mjs'

export const id = 'session-window-p1'
export const title = '会话窗口 P1：列表增强 / Composer / 消息操作 / 交互完善'

const SQ = "const __sq = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim()"
const GROUP = (name) => `([...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === ${JSON.stringify(name)}))`
const ROW = (name, sid) => `(${GROUP(name)} ? [...${GROUP(name)}.querySelectorAll('[data-testid="sess-row"]')].find((r) => r.getAttribute('data-session-id') === ${JSON.stringify(sid)}) : null)`
const wsRows = (api, name) =>
  api.eval(`(${GROUP(name)} ? [...${GROUP(name)}.querySelectorAll('[data-testid="sess-row"]')].map((r) => ({ id: r.getAttribute('data-session-id'), title: r.querySelector('.sess-title')?.textContent ?? '', archived: r.parentElement?.classList.contains('archived') === true, draggable: r.classList.contains('draggable'), hit: r.querySelector('[data-testid="sess-content-hit"]')?.textContent ?? null })) : null)`)
const clickRowBtn = (api, name, sid, testid) =>
  api.eval(`(() => { const row = ${ROW(name, sid)}; if (!row) return { ok: false, why: 'no-row' }; const b = row.querySelector('[data-testid="${testid}"]'); if (!b) return { ok: false, why: 'no-btn' }; b.click(); return { ok: true } })()`)
const ensureWsOpen = async (api, page, name) => {
  const st = await page.wsState(name)
  if (st && !st.open) {
    await page.clickWsHead(name)
    await sleep(200)
  }
}
const archiveBtnText = (api) => api.eval(`document.querySelector('[data-testid="sess-archived-toggle"]')?.textContent ?? ''`)
const normalizeArchiveHide = async (api) => {
  for (let i = 0; i < 4; i++) {
    const t = await archiveBtnText(api)
    if (!t.includes('全部') && !t.includes('仅归档')) break
    await api.clickSel('[data-testid="sess-archived-toggle"]')
    await sleep(200)
  }
}

export async function run(ctx) {
  const { api, page, ledger, shot, ws, wsId } = ctx

  // ── 准备：重载渲染层复位端侧 UI 态（水位线展开集合等仅在内存中）→ 回到对话视图 + 归一化列表工具栏状态（全量跑时 batch-d 可能把归档态留在「全部」）──
  await api.reload()
  await waitFor(api, `!!document.querySelector('.ws-group') && !!document.querySelector('[data-testid="sess-search"]')`, 20000)
  await sleep(900)
  await normalizeArchiveHide(api)
  // 排序归一到「按创建」
  if (await api.eval(`document.querySelector('[data-testid="sess-sort-manual"]')?.classList.contains('on')`)) {
    await api.clickSel('[data-testid="sess-sort-manual"]')
    await sleep(200)
  }
  if ((await api.eval(`document.querySelector('[data-testid="sess-sort"]')?.textContent ?? ''`)).includes('按更新')) {
    await api.clickSel('[data-testid="sess-sort"]')
    await sleep(200)
  }
  await page.setInput('[data-testid="sess-search"]', '')
  await sleep(250)

  // ── P1-6a 水位线：切到 ws2 会话使 ws 组非当前展开组 → ws 顶层默认只露 5 条 + 「显示其余 N 条」；点击展开全量 ──
  await ensureWsOpen(api, page, 'ws')
  await ensureWsOpen(api, page, 'ws2')
  await page.openSession('ws2', 'S-main')
  await sleep(400)
  await ensureWsOpen(api, page, 'ws')
  await sleep(300)
  const waterBefore = await wsRows(api, 'ws')
  const waterBtn = await api.eval(`(() => { ${SQ}; const b = document.querySelector('[data-testid="sess-waterline-toggle"]'); return b ? __sq(b.textContent) : null })()`)
  const hiddenMatch = /显示其余\s*(\d+)\s*条/.exec(waterBtn ?? '')
  const hiddenN = hiddenMatch ? Number(hiddenMatch[1]) : -1
  const fullTop = waterBefore?.length === 5 && hiddenN > 0 ? 5 + hiddenN : -1
  await api.clickSel('[data-testid="sess-waterline-toggle"]')
  await sleep(300)
  const waterAfter = await wsRows(api, 'ws')
  const waterBtnGone = await api.eval(`!document.querySelector('[data-testid="sess-waterline-toggle"]')`)
  const p16Water = waterBefore?.length === 5 && hiddenN > 0 && waterAfter?.length === fullTop && waterBtnGone === true
  ledger.rec('P1-6a', `会话列表水位线：默认 5 条 + 「显示其余 ${hiddenN} 条」；点击展开全部 ${fullTop} 条顶层会话且按钮消失`, Boolean(p16Water), { waterBeforeCount: waterBefore?.length, waterBtn, waterAfterCount: waterAfter?.length, waterBtnGone })
  await shot('p1-waterline')

  // ── P1-6a 富 hover 卡：悬停会话行 → 浮卡显示标题 / 工作区名与路径 / 会话 id / 创建与最近更新 / 事件数 ──
  await api.eval(`(() => { const r = ${ROW('ws', 'S-diff')}; r?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); return !!r })()`)
  await waitFor(api, `!!document.querySelector('[data-testid="sess-hovercard"]')`, 4000)
  const hover = await api.eval(`(() => { ${SQ}; const el = document.querySelector('[data-testid="sess-hovercard"]'); return { text: __sq(el?.textContent), rect: el ? { w: Math.round(el.getBoundingClientRect().width), h: Math.round(el.getBoundingClientRect().height) } : null } })()`)
  await shot('p1-hovercard')
  await api.eval(`(() => { const r = ${ROW('ws', 'S-diff')}; r?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); return true })()`)
  await sleep(200)
  const hoverGone = await api.eval(`!document.querySelector('[data-testid="sess-hovercard"]')`)
  const p16Hover = hover.text.includes('变更走查会话') && hover.text.includes('工作区：ws') && hover.text.includes('会话 id：S-diff') && hover.text.includes('事件数：') && hover.rect && hover.rect.w > 120 && hoverGone
  ledger.rec('P1-6a', '富 hover 卡：悬停显示标题 / 工作区名与路径 / 会话 id / 创建 / 最近更新 / 事件数；移出消失', Boolean(p16Hover), { hover, hoverGone })

  // ── P1-6a 内容搜索：仅正文里出现的关键词 → Host session:search 命中 → 行内显示内容命中摘要 ──
  await page.setInput('[data-testid="sess-search"]', '回合小结（MAIN')
  await waitFor(api, `document.querySelectorAll('[data-testid="sess-content-hit"]').length > 0`, 8000).catch(() => {})
  const contentSearch = await api.eval(`(() => { ${SQ}; const rows = ${GROUP('ws')} ? [...${GROUP('ws')}.querySelectorAll('[data-testid="sess-row"]')].map((r) => ({ id: r.getAttribute('data-session-id'), hit: __sq(r.querySelector('[data-testid="sess-content-hit"]')?.textContent) })) : []; const hits = [...document.querySelectorAll('[data-testid="sess-content-hit"]')].map((e) => __sq(e.textContent)); return { rows, hits } })()`)
  await shot('p1-content-search')
  await page.setInput('[data-testid="sess-search"]', '')
  await sleep(350)
  const contentSearchCleared = await api.eval(`document.querySelectorAll('[data-testid="sess-content-hit"]').length === 0 && ${GROUP('ws')}?.querySelectorAll('[data-testid="sess-row"]').length === ${fullTop}`)
  const p16Search = contentSearch.rows.some((r) => r.id === 'S-main') && contentSearch.rows.every((r) => r.hit.startsWith('命中：')) && contentSearch.hits.length > 0 && contentSearchCleared === true
  ledger.rec('P1-6a', '内容搜索：输入只在 AI 正文出现的关键词 → 经 Host session:search 防抖命中 S-main 并显示「命中：…」摘要；清空恢复全量行', Boolean(p16Search), { contentSearch, contentSearchCleared, fullTop })

  // ── P1-6a 归档三态：hide → all（主列表 + 归档区）→ only（仅归档）→ hide；归档 / 取消归档闭环 ──
  await clickRowBtn(api, 'ws', 'S-auto', 'sess-archive')
  await waitFor(api, `!${ROW('ws', 'S-auto')}`, 8000)
  const hideAfterArchive = await wsRows(api, 'ws')
  const btnHide = await archiveBtnText(api)
  await api.clickSel('[data-testid="sess-archived-toggle"]') // hide → all
  await waitFor(api, `!!document.querySelector('[data-testid="sess-archived-head"]')`, 5000)
  const allState = await wsRows(api, 'ws')
  const allHead = await api.eval(`document.querySelector('[data-testid="sess-archived-head"]')?.textContent ?? ''`)
  const btnAll = await archiveBtnText(api)
  const filterAllLs = await page.ls('car-desktop.archiveFilter')
  await api.clickSel('[data-testid="sess-archived-toggle"]') // all → only
  await sleep(350)
  const onlyState = await wsRows(api, 'ws')
  const btnOnly = await archiveBtnText(api)
  await shot('p1-archive-only')
  // 「仅归档」里取消归档 S-auto → 归档区清空
  await clickRowBtn(api, 'ws', 'S-auto', 'sess-archive')
  await waitFor(api, `!document.querySelector('[data-testid="sess-archived-head"]')`, 8000)
  await api.clickSel('[data-testid="sess-archived-toggle"]') // only → hide
  await waitFor(api, `!!${ROW('ws', 'S-auto')} && !(${ROW('ws', 'S-auto')}?.parentElement.classList.contains('archived'))`, 8000)
  const backHide = await wsRows(api, 'ws')
  const p16Archive = hideAfterArchive.length === fullTop - 1 && btnHide.includes('归档 1')
    && allState.some((r) => r.id === 'S-auto' && r.archived) && allHead.includes('已归档 1') && btnAll.includes('全部') && filterAllLs === 'all'
    && onlyState.length === 1 && onlyState[0].id === 'S-auto' && onlyState[0].archived === true && btnOnly.includes('仅归档')
    && backHide.length === fullTop && backHide.every((r) => !r.archived)
  ledger.rec('P1-6a', '归档三态：hide 隐藏归档 → all 主列表 + 归档区（已归档 1）→ only 仅归档；归档 / 取消归档闭环且偏好落 localStorage', Boolean(p16Archive), { hideCount: hideAfterArchive.length, btnHide, allCount: allState.length, allHead, btnAll, filterAllLs, onlyState, btnOnly, backCount: backHide.length, fullTop })
  await sleep(200)

  // ── P1-6b 手动排序：手动档可拖拽；拖放重排 → 落 manualOrder + localStorage；拖到目标前；恢复按创建 ──
  await api.clickSel('[data-testid="sess-sort-manual"]')
  await waitFor(api, `!!document.querySelector('[data-testid="sess-sort-manual"].on') && !!${ROW('ws', 'S-main')}?.classList.contains('draggable')`, 5000)
  const orderBefore = (await wsRows(api, 'ws')).map((r) => r.id)
  const dragId = orderBefore[orderBefore.length - 1]
  const targetId = orderBefore[1]
  await api.eval(`(() => { const r = ${ROW('ws', dragId)}; const dt = new DataTransfer(); r?.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt })); return !!r })()`)
  await sleep(200)
  await api.eval(`(() => { const r = ${ROW('ws', targetId)}; const dt = new DataTransfer(); r?.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })); r?.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); return !!r })()`)
  await sleep(350)
  const orderAfter = (await wsRows(api, 'ws')).map((r) => r.id)
  const manualLs = await page.ls('car-desktop.manualOrder')
  const manualParsed = manualLs ? JSON.parse(manualLs) : null
  const manualArr = manualParsed?.[wsId] ?? []
  const dragOk = dragId !== targetId && orderAfter.join(',') !== orderBefore.join(',') && orderAfter.indexOf(dragId) === orderAfter.indexOf(targetId) - 1 && manualArr.indexOf(dragId) >= 0 && manualArr.indexOf(dragId) === manualArr.indexOf(targetId) - 1
  await shot('p1-manual-order')
  // 恢复：手动 → updated → 按创建
  await api.clickSel('[data-testid="sess-sort-manual"]')
  await sleep(250)
  if ((await api.eval(`document.querySelector('[data-testid="sess-sort"]')?.textContent ?? ''`)).includes('按更新')) {
    await api.clickSel('[data-testid="sess-sort"]')
    await sleep(250)
  }
  await api.eval(`localStorage.removeItem('car-desktop.manualOrder')`)
  const manualOff = await api.eval(`!document.querySelector('[data-testid="sess-sort-manual"]')?.classList.contains('on') && document.querySelector('[data-testid="sess-sort"]')?.textContent === '按创建'`)
  ledger.rec('P1-6b', '手动拖拽排序：手动档行可拖拽；拖放到目标行前生效并持久化 manualOrder；恢复按创建', Boolean(dragOk && manualOff), { orderBefore, orderAfter, dragId, targetId, manualArr, dragOk, manualOff })

  // ── 打开 S-main：切回 ws 当前会话（forceExpand 全量 7 行），后续 P1-7 / P1-8 在此会话验 ──
  await page.openSession('ws', 'S-main')
  await waitFor(api, `!!document.querySelector('[data-testid="chat-header"]')`, 10000)
  await sleep(500)

  // ── P1-7a 原子引用胶囊：输入 @ 触发引用菜单 → @文件 / @目录 / @会话 → 胶囊落端侧 composerRefs + 移除 ──
  const refKey = `car-desktop.composerRefs.v1::${wsId}::S-main`
  await page.focusTa()
  await page.setInput(TA, '@')
  await waitFor(api, `!!document.querySelector('[data-testid="mention-file-0"]') && !!document.querySelector('[data-testid="mention-dir-0"]') && !!document.querySelector('[data-testid="mention-session-0"]')`, 8000)
  const mentionMenu = await api.eval(`(() => { const m = document.querySelector('.cap-menu'); return { files: [...document.querySelectorAll('[data-testid^="mention-file-"]')].map((b) => b.textContent.trim()), dirs: [...document.querySelectorAll('[data-testid^="mention-dir-"]')].map((b) => b.textContent.trim()), sessions: [...document.querySelectorAll('[data-testid^="mention-session-"]')].map((b) => b.textContent.trim()), hasBackslash: /\\\\/.test(m?.textContent ?? '') } })()`)
  await api.clickSel('[data-testid="mention-file-0"]')
  await waitFor(api, `!!document.querySelector('[data-testid="composer-ref-file"]')`, 4000)
  await page.setInput(TA, '@docs')
  await waitFor(api, `!!document.querySelector('[data-testid="mention-dir-0"]')`, 6000)
  await api.clickSel('[data-testid="mention-dir-0"]')
  await waitFor(api, `!!document.querySelector('[data-testid="composer-ref-dir"]')`, 4000)
  await page.setInput(TA, '@')
  await waitFor(api, `!!document.querySelector('[data-testid="mention-session-0"]')`, 6000)
  await api.clickSel('[data-testid="mention-session-0"]')
  await waitFor(api, `!!document.querySelector('[data-testid="composer-ref-session"]')`, 4000)
  await sleep(250)
  const refsUi = await api.eval(`(() => ({ chips: [...document.querySelectorAll('.cref-chip')].map((c) => ({ kind: c.getAttribute('data-testid'), text: c.textContent.trim().slice(0, 50) })), input: document.querySelector('${TA}')?.value ?? null, ls: localStorage.getItem(${JSON.stringify(refKey)}) }))()`)
  const refsLs = refsUi.ls ? JSON.parse(refsUi.ls) : []
  await shot('p1-composer-refs')
  // 移除三枚胶囊
  await api.eval(`(() => { [...document.querySelectorAll('.cref-chip .ref-x')].forEach((b) => b.click()); return true })()`)
  await sleep(250)
  const refsCleared = await api.eval(`document.querySelectorAll('.cref-chip').length === 0 && (JSON.parse(localStorage.getItem(${JSON.stringify(refKey)}) ?? '[]').length === 0)`)
  const p17Refs = mentionMenu.files.length > 0 && mentionMenu.dirs.length > 0 && mentionMenu.sessions.length > 0 && mentionMenu.hasBackslash === false
    && refsUi.chips.length === 3 && refsLs.length === 3 && refsLs.map((r) => r.kind).join(',') === 'file,dir,session' && refsUi.input === '' && refsCleared === true
  ledger.rec('P1-7a', '原子引用 @：输入 @ 弹出文件 / 目录 / 会话候选（POSIX 相对路径）；点选生成三类引用胶囊并落端侧；✕ 移除清空', Boolean(p17Refs), { mentionMenu, refsUi, refsLs, refsCleared })

  // ── P1-7b 投递模式胶囊 + Plan 开关（端侧会话级偏好持久化 / 切换）──
  const dmBefore = await api.eval(`document.querySelector('[data-testid="delivery-mode-toggle"]')?.textContent ?? ''`)
  await api.clickSel('[data-testid="delivery-mode-toggle"]')
  await sleep(200)
  const dmQueue = { text: await api.eval(`document.querySelector('[data-testid="delivery-mode-toggle"]')?.textContent ?? ''`), ls: await page.ls('car-desktop.deliveryMode') }
  await api.clickSel('[data-testid="delivery-mode-toggle"]')
  await sleep(200)
  const dmSteer = { text: await api.eval(`document.querySelector('[data-testid="delivery-mode-toggle"]')?.textContent ?? ''`), ls: await page.ls('car-desktop.deliveryMode') }
  await api.clickSel('[data-testid="plan-toggle"]')
  await sleep(200)
  const planOn = { pressed: await api.eval(`document.querySelector('[data-testid="plan-toggle"]')?.getAttribute('aria-pressed')`), text: await api.eval(`document.querySelector('[data-testid="plan-toggle"]')?.textContent ?? ''`), ls: await page.ls(`car-desktop.planMode.v1::${wsId}::S-main`) }
  await api.clickSel('[data-testid="plan-toggle"]')
  await sleep(200)
  const planOff = { pressed: await api.eval(`document.querySelector('[data-testid="plan-toggle"]')?.getAttribute('aria-pressed')`), ls: await page.ls(`car-desktop.planMode.v1::${wsId}::S-main`) }
  const p17Prefs = dmBefore.includes('投递·引导') && dmQueue.text.includes('投递·排队') && dmQueue.ls === 'queue' && dmSteer.text.includes('投递·引导') && dmSteer.ls === 'steer'
    && planOn.pressed === 'true' && planOn.text.includes('Plan·开') && planOn.ls === '1' && planOff.pressed === 'false' && planOff.ls === null
  ledger.rec('P1-7b', 'Composer 偏好：投递模式胶囊 引导 ↔ 排队 落 car-desktop.deliveryMode；Plan 开关端侧会话级键写 1 / 关删键', Boolean(p17Prefs), { dmBefore, dmQueue, dmSteer, planOn, planOff })

  // ── P1-8a 消息反馈：赞 → 踩 + 原因 → 换票 → 同票取消（端侧键，不落链）──
  await waitFor(api, `document.querySelectorAll('[data-testid^="msg-feedback-up-"]').length > 0`, 8000)
  const fbSeq = await api.eval(`(() => { const b = [...document.querySelectorAll('[data-testid^="msg-feedback-up-"]')].pop(); const m = b?.getAttribute('data-testid')?.match(/msg-feedback-up-(\\d+)/); return m ? Number(m[1]) : null })()`)
  const fbKey = `car-desktop.messageFeedback.v1::${wsId}::S-main::${fbSeq}`
  await api.clickSel(`[data-testid="msg-feedback-up-${fbSeq}"]`)
  await sleep(250)
  const fbUp = { pressed: await api.eval(`document.querySelector('[data-testid="msg-feedback-up-${fbSeq}"]')?.getAttribute('aria-pressed')`), ls: await page.ls(fbKey), status: await page.status() }
  await api.clickSel(`[data-testid="msg-feedback-down-${fbSeq}"]`)
  await waitFor(api, `!!document.querySelector('[data-testid="msg-feedback-input-${fbSeq}"]')`, 4000)
  await page.setInput(`[data-testid="msg-feedback-input-${fbSeq}"]`, 'P1 验收：回答不够具体')
  await api.clickSel(`[data-testid="msg-feedback-submit-${fbSeq}"]`)
  await sleep(250)
  const fbDown = { pressed: await api.eval(`document.querySelector('[data-testid="msg-feedback-down-${fbSeq}"]')?.getAttribute('aria-pressed')`), ls: await page.ls(fbKey) }
  const fbDownParsed = fbDown.ls ? JSON.parse(fbDown.ls) : null
  await api.clickSel(`[data-testid="msg-feedback-up-${fbSeq}"]`)
  await sleep(200)
  const fbSwitch = await page.ls(fbKey)
  await api.clickSel(`[data-testid="msg-feedback-up-${fbSeq}"]`)
  await sleep(200)
  const fbCancel = await page.ls(fbKey)
  const p18Fb = fbSeq !== null && fbUp.pressed === 'true' && (fbUp.ls ? JSON.parse(fbUp.ls).vote : null) === 'up'
    && fbDown.pressed === 'true' && fbDownParsed?.vote === 'down' && fbDownParsed?.note === 'P1 验收：回答不够具体'
    && (fbSwitch ? JSON.parse(fbSwitch).vote : null) === 'up' && fbCancel === null
  ledger.rec('P1-8a', '消息反馈：赞写入端侧键；踩展开原因输入并保存原因；异票换票；同票再点取消并删键（不落链）', Boolean(p18Fb), { fbSeq, fbUp, fbDown, fbDownParsed, fbSwitch, fbCancel })
  await shot('p1-feedback')

  // ── P1-8b 轮次 token 用量行：链上 turnEnd.meta.usage 派生（fixture 每回合 input/output）──
  const usageInfo = await api.eval(`(() => { const rows = [...document.querySelectorAll('[data-testid="turn-usage"]')]; return { count: rows.length, sample: rows.length ? { turn: rows[rows.length - 1].getAttribute('data-turn'), text: rows[rows.length - 1].textContent.trim() } : null } })()`)
  const p18Usage = usageInfo.count > 0 && usageInfo.sample && /^T\d+$/.test(usageInfo.sample.turn ?? '') && usageInfo.sample.text.includes('用量') && usageInfo.sample.text.includes('in') && usageInfo.sample.text.includes('out')
  ledger.rec('P1-8b', '轮次 token 用量行：每回合渲染「用量 in … · out …」（来自 turnEnd.meta.usage；缺失不估算）', Boolean(p18Usage), usageInfo)

  // ── P1-8c 选区引用：助手正文选区 mouseup → 浮钮「❝ 引用」→ 点击生成 quote 引用胶囊并聚焦输入框 ──
  const picked = await api.eval(`(() => {
    const wraps = [...document.querySelectorAll('.chat-scroll .md-wrap')]
    const w = wraps[wraps.length - 1]
    if (!w) return { ok: false, why: 'no-md-wrap' }
    const walker = document.createTreeWalker(w, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node && !(node.textContent || '').trim()) node = walker.nextNode()
    if (!node) return { ok: false, why: 'no-text-node' }
    const raw = node.textContent || ''
    const idx = raw.search(/\\S/)
    const range = document.createRange()
    range.setStart(node, Math.max(0, idx))
    range.setEnd(node, Math.min(raw.length, Math.max(0, idx) + 10))
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
    w.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
    return { ok: true, text: sel.toString().trim() }
  })()`)
  await waitFor(api, `!!document.querySelector('[data-testid="quote-btn"]')`, 4000).catch(() => {})
  const quoteBtnSeen = await api.eval(`!!document.querySelector('[data-testid="quote-btn"]')`)
  await api.clickSel('[data-testid="quote-btn"]')
  await waitFor(api, `!!document.querySelector('[data-testid="composer-ref-quote"]')`, 4000).catch(() => {})
  await sleep(250)
  const quoteState = await api.eval(`(() => ({ chip: document.querySelector('[data-testid="composer-ref-quote"]')?.textContent?.trim() ?? null, ls: localStorage.getItem(${JSON.stringify(refKey)}), focused: document.activeElement?.tagName === 'TEXTAREA' }))()`)
  const quoteRefs = quoteState.ls ? JSON.parse(quoteState.ls) : []
  await api.eval(`(() => { document.querySelector('[data-testid="composer-ref-quote"] .ref-x')?.click(); window.getSelection()?.removeAllRanges(); return true })()`)
  await sleep(200)
  const p18Quote = picked.ok === true && quoteBtnSeen === true && quoteState.chip !== null && quoteRefs.some((r) => r.kind === 'quote' && r.value === picked.text) && quoteState.focused === true
  ledger.rec('P1-8c', '选区引用：助手 Markdown 正文选区松手出浮钮；点击加入 quote 引用胶囊（原文进端侧引用列表），输入框获焦', Boolean(p18Quote), { picked, quoteBtnSeen, quoteState, quoteRefs })
  await shot('p1-quote')

  // ── P1-9 会话头导出菜单：⬇ 导出 → 菜单三项（Markdown 复制 / 下载 / 审计取证包）；Esc 关闭；复制动作回执 ──
  await api.clickSel('[data-testid="chat-header-export"]')
  await waitFor(api, `!!document.querySelector('[data-testid="chat-export-menu"]')`, 4000)
  const exportMenu = await api.eval(`(() => ({ items: [...document.querySelectorAll('[data-testid="chat-export-menu"] [role="menuitem"]')].map((b) => ({ id: b.getAttribute('data-testid'), text: b.textContent.trim() })) }))()`)
  await shot('p1-export-menu')
  await api.clickSel('[data-testid="export-md-copy"]')
  await sleep(300)
  const exportAfterCopy = await api.eval(`(() => ({ menuGone: !document.querySelector('[data-testid="chat-export-menu"]'), status: document.querySelector('.status')?.textContent ?? '' }))()`)
  await api.clickSel('[data-testid="chat-header-export"]')
  await waitFor(api, `!!document.querySelector('[data-testid="chat-export-menu"]')`, 3000)
  await api.press({ key: 'Escape', code: 'Escape' })
  await sleep(200)
  const exportEscClosed = await api.eval(`!document.querySelector('[data-testid="chat-export-menu"]')`)
  const p19Export = exportMenu.items.length === 4 && exportMenu.items.some((i) => i.id === 'export-md-copy') && exportMenu.items.some((i) => i.id === 'export-md-download') && exportMenu.items.some((i) => i.id === 'export-zip-download') && exportMenu.items.some((i) => i.id === 'export-audit')
    && exportAfterCopy.menuGone === true && (exportAfterCopy.status.includes('会话 Markdown') || exportAfterCopy.status.includes('复制失败')) && exportEscClosed === true
  ledger.rec('P1-9', '会话头导出菜单：四项（复制 Markdown / 下载 .md / 下载 ZIP / 审计取证包）；点复制关菜单并回执；Esc 关闭', Boolean(p19Export), { exportMenu, exportAfterCopy, exportEscClosed })

  // ── 打开 S-dock：P1-7 本地 Queue dock（排队模式下忙时暂存）+ P1-9 运行中归档 → 停止并归档对话框（取消）──
  await page.openSession('ws', 'S-dock')
  await waitFor(api, `!!document.querySelector('[data-testid="delivery-mode-toggle"]')`, 8000)
  await sleep(400)
  await api.clickSel('[data-testid="delivery-mode-toggle"]') // steer → queue
  await sleep(200)
  await page.setInput(TA, 'PERF:350')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  await waitFor(api, `!!document.querySelector('[data-testid="chat-status-busy"]')`, 8000)
  // 忙时输入第二条 → 排队模式：本地暂存进 Queue dock（不落链）
  await page.setInput(TA, 'P1 本地排队消息：等当前回合收口后自动发送')
  await sleep(150)
  const sendBtnText = await api.eval(`document.querySelector('.send-steer')?.textContent?.trim() ?? ''`)
  await api.clickSel('.send-steer')
  await waitFor(api, `!!document.querySelector('[data-testid="queue-dock-local-0"]')`, 4000)
  const dockLocal = await api.eval(`(() => ({ text: document.querySelector('[data-testid="queue-dock-local-0"]')?.textContent?.trim() ?? '', input: document.querySelector('${TA}')?.value ?? null, edit: !!document.querySelector('[data-testid="queue-dock-local-edit-0"]'), remove: !!document.querySelector('[data-testid="queue-dock-local-remove-0"]') }))()`)
  await shot('p1-queue-dock')
  // 运行中点击当前会话归档 → 弹「停止并归档」对话框 → 取消（继续运行）
  await clickRowBtn(api, 'ws', 'S-dock', 'sess-archive')
  await waitFor(api, `!!document.querySelector('[data-testid="archive-stop-dialog"]')`, 4000)
  const stopDialog = await api.eval(`(() => { ${SQ}; const d = document.querySelector('[data-testid="archive-stop-dialog"]'); return { text: __sq(d?.textContent), confirm: !!document.querySelector('[data-testid="archive-stop-confirm"]'), cancel: !!document.querySelector('[data-testid="archive-stop-cancel"]') } })()`)
  await shot('p1-archive-stop')
  await api.clickSel('[data-testid="archive-stop-cancel"]')
  await sleep(250)
  const stopCanceled = await api.eval(`!document.querySelector('[data-testid="archive-stop-dialog"]') && !!${ROW('ws', 'S-dock')}`)
  // 移除本地排队项（避免收口后自动发）→ 投递模式切回引导 → 等本回合收口
  await api.clickSel('[data-testid="queue-dock-local-remove-0"]')
  await sleep(200)
  const localRemoved = await api.eval(`!document.querySelector('[data-testid="queue-dock-local-0"]')`)
  await api.clickSel('[data-testid="delivery-mode-toggle"]') // queue → steer
  await sleep(150)
  await waitFor(api, `!document.querySelector('[data-testid="chat-status-busy"]')`, 20000)
  const dmBack = await page.ls('car-desktop.deliveryMode')
  const p17Queue = sendBtnText.includes('排队') && dockLocal.text.includes('P1 本地排队消息') && dockLocal.input === '' && dockLocal.edit && dockLocal.remove && localRemoved === true && dmBack === 'steer'
  ledger.rec('P1-7c', 'Queue dock（本地待发）：排队模式下忙时发送 → 暂存本地队列（编辑 / 移除按钮可见）· 输入框清空 · 移除后不自动发送 · 投递模式复原引导', Boolean(p17Queue), { sendBtnText, dockLocal, localRemoved, dmBack })
  const p19Stop = stopDialog.text.includes('停止并归档') && stopDialog.text.includes('运行中回合') && stopDialog.confirm && stopDialog.cancel && stopCanceled === true
  ledger.rec('P1-9', '停止并归档对话框：运行中归档当前会话 → 弹确认（列运行中回合）· 取消后继续运行、会话行仍在', Boolean(p19Stop), { stopDialog, stopCanceled })
  await sleep(300)

  // ── P1-8 图片灯箱：工作区写入 PNG → attachmentAdd 落链 → 附件芯片点开 FileViewer（图片）→ 点击放大灯箱 → Esc 仅关灯箱不关查看器 → ✕ 关闭 ──
  const pngPath = join(ws, 'p1-pixel.png')
  // 1x1 透明 PNG
  writeFileSync(pngPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'))
  const addRes = await api.eval(`window.car.attachmentAdd(${JSON.stringify(wsId)}, 'S-dock', [${JSON.stringify(pngPath)}])`)
  await waitFor(api, `[...document.querySelectorAll('.att-chip')].some((c) => (c.getAttribute('title') || '').includes('p1-pixel.png'))`, 8000).catch(() => {})
  const attChipSeen = await api.eval(`[...document.querySelectorAll('.att-chip')].some((c) => (c.getAttribute('title') || '').includes('p1-pixel.png'))`)
  await api.eval(`[...document.querySelectorAll('.att-chip')].find((c) => (c.getAttribute('title') || '').includes('p1-pixel.png'))?.click()`)
  await waitFor(api, `!!document.querySelector('[data-testid="fv-image"]')`, 12000).catch(() => {})
  const fvImageSeen = await api.eval(`!!document.querySelector('[data-testid="fv-image"]')`)
  await api.clickSel('[data-testid="fv-image"]')
  await waitFor(api, `!!document.querySelector('[data-testid="img-lightbox"]')`, 4000).catch(() => {})
  const lightboxOpen = await api.eval(`(() => { const lb = document.querySelector('[data-testid="img-lightbox"]'); const r = lb?.getBoundingClientRect(); return { present: !!lb, close: !!document.querySelector('[data-testid="img-lightbox-close"]'), full: !!r && r.width >= window.innerWidth - 2 && r.height >= window.innerHeight - 2 } })()`)
  await shot('p1-image-lightbox')
  await api.press({ key: 'Escape', code: 'Escape' })
  await sleep(250)
  const afterEsc = await api.eval(`({ lightbox: !!document.querySelector('[data-testid="img-lightbox"]'), viewerStillOpen: !!document.querySelector('[data-testid="fv-image"]') })`)
  await api.clickSel('[data-testid="fv-image"]')
  await waitFor(api, `!!document.querySelector('[data-testid="img-lightbox-close"]')`, 3000)
  await api.clickSel('[data-testid="img-lightbox-close"]')
  await sleep(200)
  const lightboxClosed = await api.eval(`!document.querySelector('[data-testid="img-lightbox"]') && !!document.querySelector('[data-testid="fv-image"]')`)
  // 收起 FileViewer（单 tab 无 tab 条，点查看器自身关闭钮）→ dock 空收起；撤销附件，保持链路整洁
  await api.clickSel('[data-testid="right-dock"] .fv-close')
  await waitFor(api, `!document.querySelector('[data-testid="right-dock"]')`, 5000).catch(() => {})
  const dockGoneAfterImage = await api.eval(`!document.querySelector('[data-testid="right-dock"]')`)
  await api.eval(`window.car.attachmentRemove(${JSON.stringify(wsId)}, 'S-dock', ${JSON.stringify(pngPath)}).catch(() => null)`)
  await waitFor(api, `![...document.querySelectorAll('.att-chip')].some((c) => (c.getAttribute('title') || '').includes('p1-pixel.png'))`, 5000).catch(() => {})
  const attGone = await api.eval(`![...document.querySelectorAll('.att-chip')].some((c) => (c.getAttribute('title') || '').includes('p1-pixel.png'))`)
  const p18Lightbox = Array.isArray(addRes) && attChipSeen === true && fvImageSeen === true && lightboxOpen.present && lightboxOpen.close && lightboxOpen.full && afterEsc.lightbox === false && afterEsc.viewerStillOpen === true && lightboxClosed && dockGoneAfterImage && attGone
  ledger.rec('P1-8', '图片灯箱：附件图片预览 → 点击放大全屏灯箱 · Esc 仅关灯箱且不误关 FileViewer · 点击 ✕ 关灯箱 · 关闭查看器后右栏收起', Boolean(p18Lightbox), { addRes, attChipSeen, fvImageSeen, lightboxOpen, afterEsc, lightboxClosed, dockGoneAfterImage, attGone })

  // ── P1-9 Plan 模式端到端：S-other 开 Plan → 发送 → 回合收口后右栏「计划」审阅（待审阅）→ 放弃计划 ──
  await page.openSession('ws', 'S-other')
  await waitFor(api, `!!document.querySelector('[data-testid="plan-toggle"]')`, 8000)
  await sleep(400)
  await api.clickSel('[data-testid="plan-toggle"]')
  await sleep(200)
  const planKeyOther = `car-desktop.planMode.v1::${wsId}::S-other`
  const planDocKeyOther = `car-desktop.plan.v1::${wsId}::S-other`
  const planArmed = { pressed: await api.eval(`document.querySelector('[data-testid="plan-toggle"]')?.getAttribute('aria-pressed')`), ls: await page.ls(planKeyOther) }
  await page.setInput(TA, 'P1-PLAN-CHECK：请给出执行计划')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  await waitFor(api, `!!document.querySelector('[data-testid="plan-pane"]')`, 20000).catch(() => {})
  const planPane = await api.eval(`(() => { ${SQ}; const p = document.querySelector('[data-testid="plan-pane"]'); return { present: !!p, status: __sq(document.querySelector('[data-testid="plan-status"]')?.textContent), body: __sq(document.querySelector('[data-testid="plan-body"]')?.textContent).slice(0, 160), dockKind: document.querySelector('[data-testid="right-dock"]')?.getAttribute('data-kind'), userBubble: __sq([...document.querySelectorAll('.chat-scroll .msg.user')].pop()?.textContent).slice(0, 200), planModeLs: localStorage.getItem(${JSON.stringify(planKeyOther)}), docLs: localStorage.getItem(${JSON.stringify(planDocKeyOther)}) } })()`)
  await shot('p1-plan-pane')
  const planDocParsed = planPane.docLs ? JSON.parse(planPane.docLs) : null
  await api.clickSel('[data-testid="plan-dismiss"]')
  await sleep(300)
  const planDismissed = await api.eval(`(() => ({ status: document.querySelector('[data-testid="plan-status"]')?.textContent?.trim() ?? '', approveGone: !document.querySelector('[data-testid="plan-approve"]'), ls: localStorage.getItem(${JSON.stringify(planDocKeyOther)}) }))()`)
  const planDocDismissed = planDismissed.ls ? JSON.parse(planDismissed.ls) : null
  await api.clickSel('[data-testid="chat-header-dock"]')
  await waitFor(api, `!document.querySelector('[data-testid="right-dock"]')`, 4000).catch(() => {})
  const planDockHidden = await api.eval(`!document.querySelector('[data-testid="right-dock"]')`)
  await api.eval(`localStorage.removeItem(${JSON.stringify(planDocKeyOther)}); localStorage.removeItem(${JSON.stringify(planKeyOther)}); localStorage.removeItem('car-desktop.rightdock.v1::' + ${JSON.stringify(wsId)} + '::S-other')`)
  const p19Plan = planArmed.pressed === 'true' && planArmed.ls === '1' && planPane.present && planPane.status === '待审阅' && planPane.body.length > 0 && planPane.dockKind === 'plan'
    && planPane.userBubble.includes('【计划模式】') && planPane.userBubble.includes('P1-PLAN-CHECK') && planPane.planModeLs === null
    && planDocParsed?.status === 'draft' && planDismissed.status === '已放弃' && planDismissed.approveGone === true && planDocDismissed?.status === 'dismissed' && planDockHidden === true
  ledger.rec('P1-9', 'Plan 模式：开关开启落端侧键 → 发送正文带「【计划模式】」指令（气泡可见）→ 收口后计划存端侧并自动开右栏「计划」页签（待审阅）→ 放弃计划转已放弃并收起右栏', Boolean(p19Plan), { planArmed, planPane, planDocParsed, planDismissed, planDocDismissed, planDockHidden })

  // ── 收尾：恢复列表工具栏与偏好，等待无运行中回合，避免影响后续场景（subagent-stream）──
  await normalizeArchiveHide(api)
  if (await api.eval(`document.querySelector('[data-testid="sess-sort-manual"]')?.classList.contains('on')`)) {
    await api.clickSel('[data-testid="sess-sort-manual"]')
    await sleep(200)
  }
  if ((await api.eval(`document.querySelector('[data-testid="sess-sort"]')?.textContent ?? ''`)).includes('按更新')) {
    await api.clickSel('[data-testid="sess-sort"]')
    await sleep(200)
  }
  await page.setInput('[data-testid="sess-search"]', '')
  await waitFor(api, `!document.querySelector('[data-testid="chat-status-busy"]')`, 8000).catch(() => {})
  await sleep(300)
}