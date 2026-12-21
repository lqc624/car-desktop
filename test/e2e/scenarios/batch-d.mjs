// 批 D（0.29.0 / ZS-11 ~ ZS-14）：跨会话注意力与编排——侧栏徽标 / 搜索 / 置顶 / 归档 / 自动标题 /
// 子链归父 + 只读对话视图 / 删除确认与撤销 / 后台回合「运行中 → 未读」/ 通知开关。
// 依赖夹具：S-child（父 = S-main）、S-auto（索引无标题）。系统通知的点击直达走 main 侧 Electron Notification，
// CDP 无法点系统通知——该路径由 zb47 单测（裁决纯函数）+ 接线静态门覆盖，本场景只验开关落端侧偏好。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'

export const id = 'batch-d'
export const title = '批 D：跨会话注意力与编排'

const GROUP = `([...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === 'ws'))`
const ROW = (sid) => `(${GROUP} ? [...${GROUP}.querySelectorAll('[data-testid="sess-row"]')].find((r) => r.getAttribute('data-session-id') === ${JSON.stringify(sid)}) : null)`
const clickIn = (api, sid, testid) =>
  api.eval(`(() => { const row = ${ROW(sid)}; if (!row) return { ok: false, why: 'no-row' }; const b = row.querySelector('[data-testid="${testid}"]'); if (!b) return { ok: false, why: 'no-btn' }; b.click(); return { ok: true } })()`)
const rowsOf = (api) =>
  api.eval(`(${GROUP} ? [...${GROUP}.querySelectorAll('[data-testid="sess-row"]')].map((r) => ({ id: r.getAttribute('data-session-id'), title: r.querySelector('b')?.textContent ?? '', auto: !!r.querySelector('[data-testid="sess-auto"]'), kids: r.querySelector('[data-testid="sess-kids"]')?.textContent ?? null, badges: [...r.querySelectorAll('[data-testid^="sess-badge-"]')].map((b) => b.textContent), pinned: r.classList.contains('pinned'), archived: r.parentElement.classList.contains('archived'), time: r.querySelector('[data-testid="sess-time"]')?.textContent ?? null })) : null)`)
const index = (ctx) => JSON.parse(readFileSync(join(ctx.ws, '.car', 'session-index.json'), 'utf8')).sessions
const lastChainEvent = (ctx, sid) => {
  const text = readFileSync(join(ctx.ws, '.car', 'sessions', `${sid}.jsonl`), 'utf8').trim().split('\n')
  return JSON.parse(text[text.length - 1])
}

export async function run(ctx) {
  const { api, page, ledger, shot } = ctx

  // ── D-1 侧栏派生：子链归父（不单独成行）· 自动标题（索引无标题 → 首条 user 前 24 字 + …，标「自动」）· 组头聚合 ──
  await waitFor(api, `!!${ROW('S-main')}`, 15000)
  await sleep(300)
  const initial = await rowsOf(api)
  const summary = await api.eval(`${GROUP}.querySelector('[data-testid="ws-head-summary"]')?.textContent ?? null`)
  // 后台回合「运行中 / 未读」徽标的截图时刻（D-8 再验行为）
  await shot('batch-d-sidebar')
  const autoRow = initial.find((r) => r.id === 'S-auto')
  const mainRow = initial.find((r) => r.id === 'S-main')
  // 本场景在其它场景之后跑（同一实例）：顶层行数不钉绝对值——以组头「N 会话」与行数互证
  const baseCount = initial?.length ?? -1
  const summaryCount = typeof summary === 'string' ? Number((summary.match(/(\d+) 会话/) ?? [])[1] ?? -1) : -1
  const d1 = !!initial
    && baseCount >= 6
    && !initial.some((r) => r.id === 'S-child')
    && mainRow?.kids === '1 子链'
    && autoRow?.auto === true
    && autoRow?.title.startsWith('这是批D自动标题夹具的首条消息，长度明显超过二十…')
    && summaryCount === baseCount
    && initial.every((r) => typeof r.time === 'string' && /^更新 (今天 \d{2}:\d{2}|昨天 \d{2}:\d{2}|\d{2}-\d{2} \d{2}:\d{2}|\d{4}-\d{2}-\d{2})$/.test(r.time))
  ledger.rec('D-1', '侧栏：子链归父（S-child 不单独成行，父行「1 子链」）· 无索引标题会话自动标题 = 首条 user 前 24 字 + … 并标「自动」· 组头「N 会话」只计顶层（与行数互证）· 每行显示最新更新日期（更新 今天 HH:mm / 昨天 HH:mm / MM-DD HH:mm / YYYY-MM-DD）', d1, { initial, summary, baseCount, summaryCount })
  await shot('batch-d-sidebar')

  // ── D-2 搜索：标题 / id 子串；子链不因父标题命中而浮出；清空恢复 ──
  await page.setInput('[data-testid="sess-search"]', 'dock')
  await sleep(250)
  const searchTitle = await rowsOf(api)
  await page.setInput('[data-testid="sess-search"]', 'S-MAIN')
  await sleep(250)
  const searchId = await rowsOf(api)
  await page.setInput('[data-testid="sess-search"]', '')
  await sleep(250)
  const searchClear = await rowsOf(api)
  const d2 = searchTitle.length === 1 && searchTitle[0].id === 'S-dock'
    && searchId.length === 1 && searchId[0].id === 'S-main' && searchId[0].kids === '1 子链'
    && searchClear.length === baseCount
  ledger.rec('D-2', '搜索：标题子串 / id 子串（大小写不敏感）；子链不随父命中浮出；清空恢复原行数', d2, { searchTitle, searchId, searchClear, baseCount })
  await shot('batch-d-search')

  // ── D-3 置顶：置顶行恒排前（索引 pinned）；取消置顶回到原序 ──
  await clickIn(api, 'S-other', 'sess-pin')
  await waitFor(api, `(${ROW('S-other')}?.classList.contains('pinned')) === true`, 8000)
  const pinned = await rowsOf(api)
  const idxPinned = index(ctx)['S-other']?.pinned
  await clickIn(api, 'S-other', 'sess-pin')
  await waitFor(api, `(${ROW('S-other')}?.classList.contains('pinned')) === false`, 8000)
  const unpinned = await rowsOf(api)
  const d3 = pinned[0]?.id === 'S-other' && idxPinned === true && unpinned.some((r) => r.id === 'S-other' && !r.pinned)
  ledger.rec('D-3', '置顶：置顶行恒排前 + 索引 pinned=true（端侧列表态不落链）；取消置顶回到时间序', d3, { pinned, unpinned })
  await shot('batch-d-pinned')

  // ── D-4 排序切换：按更新（localStorage 落 car-desktop.sessionSort）──
  await api.clickSel('[data-testid="sess-sort"]')
  await sleep(300)
  const sortBtn = await api.eval(`document.querySelector('[data-testid="sess-sort"]')?.textContent ?? null`)
  const sortLs = await page.ls('car-desktop.sessionSort')
  const sortedByUpdated = await rowsOf(api)
  await api.clickSel('[data-testid="sess-sort"]')
  await sleep(200)
  const d4 = sortBtn === '按更新' && sortLs === 'updated' && sortedByUpdated.length === baseCount
  ledger.rec('D-4', '排序：切换「按更新」落端侧偏好 car-desktop.sessionSort=updated，列表行数不变', d4, { sortBtn, sortLs, baseCount })

  // ── D-5 归档：主列表隐藏 · 归档区可见（archived 类）· 取消归档回到主列表；运行中禁归档由 zb47 宿主级钉 ──
  await clickIn(api, 'S-prod', 'sess-archive')
  await waitFor(api, `!${ROW('S-prod')}`, 8000)
  const afterArchive = await rowsOf(api)
  const toggleText = await api.eval(`document.querySelector('[data-testid="sess-archived-toggle"]')?.textContent ?? ''`)
  await api.clickSel('[data-testid="sess-archived-toggle"]')
  await sleep(300)
  const archivedRows = await rowsOf(api)
  const archivedHead = await api.eval(`document.querySelector('[data-testid="sess-archived-head"]')?.textContent ?? null`)
  const idxArchived = index(ctx)['S-prod']?.archived
  await shot('batch-d-archived')
  await clickIn(api, 'S-prod', 'sess-archive')
  await waitFor(api, `!!${ROW('S-prod')} && !(${ROW('S-prod')}?.parentElement.classList.contains('archived'))`, 8000)
  const afterUnarchive = await rowsOf(api)
  const d5 = afterArchive.length === baseCount - 1 && toggleText.includes('归档 1')
    && archivedRows.some((r) => r.id === 'S-prod' && r.archived) && typeof archivedHead === 'string' && archivedHead.includes('已归档 1')
    && idxArchived === true && afterUnarchive.filter((r) => !r.archived).length === baseCount
  ledger.rec('D-5', '归档：主列表隐藏 · 归档区列出（已归档 N）· 索引 archived=true · 取消归档回到主列表', d5, { afterArchive, toggleText, archivedRows, afterUnarchive })

  // ── D-6 子链归父：父行「N 子链」展开 → 子链行（对话 / 审计）→ 只读对话视图（快照时刻 + 刷新 + 关闭）──
  await clickIn(api, 'S-main', 'sess-kids')
  await waitFor(api, `!!document.querySelector('[data-testid="sess-children"] [data-testid="sess-child-row"]')`, 8000)
  const childRows = await api.eval(`[...document.querySelectorAll('[data-testid="sess-child-row"]')].map((r) => ({ id: r.getAttribute('data-session-id'), title: r.querySelector('b')?.textContent, chat: !!r.querySelector('[data-testid="sess-child-chat"]'), audit: !!r.querySelector('[data-testid="sess-child-audit"]'), time: r.querySelector('[data-testid="sess-time"]')?.textContent ?? null }))`)
  await api.eval(`document.querySelector('[data-testid="sess-child-row"] [data-testid="sess-child-chat"]').click()`)
  await waitFor(api, `!!document.querySelector('[data-testid="chain-view"] [data-testid="chain-snapshot-at"]') && !document.querySelector('[data-testid="chain-snapshot-at"]')?.textContent?.includes('读取中')`, 15000)
  const chain1 = await api.eval(`(() => { const v = document.querySelector('[data-testid="chain-view"]'); return {
    child: v.getAttribute('data-child-id'),
    snapshot: v.querySelector('[data-testid="chain-snapshot-at"]')?.textContent ?? '',
    users: [...v.querySelectorAll('.chain-msg.user')].map((m) => m.textContent),
    agents: v.querySelectorAll('.chain-msg.agent').length,
    tools: v.querySelectorAll('.chain-tool').length,
    status: v.querySelector('[data-testid="chain-status"]')?.textContent ?? null,
    foot: v.querySelector('.fv-foot')?.textContent ?? '',
  } })()`)
  await shot('batch-d-chain-view')
  await api.eval(`[...document.querySelectorAll('[data-testid="chain-view"] .fv-foot button')].find((b) => b.textContent === '刷新').click()`)
  await sleep(600)
  const chain2 = await api.eval(`(() => { const v = document.querySelector('[data-testid="chain-view"]'); return { present: !!v, snapshot: v?.querySelector('[data-testid="chain-snapshot-at"]')?.textContent ?? '', users: v?.querySelectorAll('.chain-msg.user').length ?? 0 } })()`)
  await api.eval(`[...document.querySelectorAll('[data-testid="chain-view"] .fv-foot button')].find((b) => b.textContent === '关闭').click()`)
  await sleep(250)
  const chainClosed = await api.eval(`!document.querySelector('[data-testid="chain-view"]')`)
  await clickIn(api, 'S-main', 'sess-kids') // 收起子链列表（不留展开态给后续场景）
  await sleep(150)
  const d6 = childRows.length === 1 && childRows[0].id === 'S-child' && childRows[0].chat && childRows[0].audit
    && typeof childRows[0].time === 'string' && childRows[0].time.startsWith('更新 ')
    && chain1.child === 'S-child' && chain1.snapshot.includes('只读快照')
    && chain1.users.length === 1 && chain1.users[0].includes('CHILD-Q1') && chain1.agents >= 1 && chain1.tools >= 1
    && chain1.foot.includes('不订阅增量')
    && chain2.present && chain2.users === 1 && chainClosed
  ledger.rec('D-6', '子链归父：父行「1 子链」展开出子链行（对话 / 审计）· 只读对话视图 = session:open 快照（buildChatItems 投影：user / agent / 工具行）· 快照时刻明示 · 刷新重拉 · 关闭', d6, { childRows, chain1, chain2, chainClosed })

  // ── D-7 删除确认 + 撤销：✕ 先弹确认条（事件数 / JSONL 保留）；取消不删；确认删除 → 10 秒撤销条 → 撤销 = 索引翻回 + session/restore 落链 ──
  await clickIn(api, 'S-auto', 'sess-delete')
  await waitFor(api, `!!document.querySelector('[data-testid="sess-confirm"]')`, 8000)
  const confirmText = await api.eval(`document.querySelector('[data-testid="sess-confirm"]')?.textContent ?? ''`)
  await api.eval(`document.querySelector('[data-testid="sess-confirm-cancel"]').click()`)
  await sleep(200)
  const afterCancel = await api.eval(`!!${ROW('S-auto')} && !document.querySelector('[data-testid="sess-confirm"]')`)
  await clickIn(api, 'S-auto', 'sess-delete')
  await waitFor(api, `!!document.querySelector('[data-testid="sess-confirm-ok"]')`, 8000)
  await shot('batch-d-confirm')
  await api.eval(`document.querySelector('[data-testid="sess-confirm-ok"]').click()`)
  await waitFor(api, `!${ROW('S-auto')} && !!document.querySelector('[data-testid="sess-undo"]')`, 10000)
  const undoText = await api.eval(`document.querySelector('[data-testid="sess-undo"]')?.textContent ?? ''`)
  const idxDeleted = index(ctx)['S-auto']?.deleted
  await shot('batch-d-undo')
  await api.eval(`document.querySelector('[data-testid="sess-undo-btn"]').click()`)
  await waitFor(api, `!!${ROW('S-auto')} && !document.querySelector('[data-testid="sess-undo"]')`, 10000)
  const restoredRow = await rowsOf(api)
  const statusText = await page.status()
  const tail = lastChainEvent(ctx, 'S-auto')
  const d7 = confirmText.includes('JSONL 保留') && afterCancel && idxDeleted === true && undoText.includes('已删除')
    && restoredRow.some((r) => r.id === 'S-auto' && r.auto) && index(ctx)['S-auto']?.deleted !== true
    && typeof statusText === 'string' && statusText.includes('已撤销删除')
    && tail.kind === 'system' && tail.payload?.type === 'session/restore'
  ledger.rec('D-7', '删除确认条（事件数 / JSONL 保留 / 可撤销）→ 取消不删 · 确认删除（索引 deleted）→ 撤销条 → 撤销 = 索引翻回 + 自动标题行回来 + session/restore 叙事落链 + 状态条', d7, { confirmText, undoText, idxDeleted, restoredIds: restoredRow.map((r) => r.id), statusText, tail })

  // ── D-8 后台回合：别的会话在跑 → 侧栏「运行中」徽标 + 组头「1 运行」；收口后 → 「未读」；再打开即清 ──
  await page.openSession('ws', 'S-other')
  await page.setInput('.chat-input textarea', 'PERF:150')
  await page.focusTa()
  await api.press({ key: 'Enter', code: 'Enter', text: '\r' })
  await sleep(400)
  await api.eval(`(${ROW('S-main')}).querySelector('.item-main').click()`)
  const runningSeen = await waitFor(api, `(${ROW('S-other')}?.querySelector('[data-testid="sess-badge-running"]') ? true : null)`, 8000).then(() => true).catch(() => false)
  const summaryRunning = await api.eval(`${GROUP}.querySelector('[data-testid="ws-head-summary"]')?.textContent ?? ''`)
  await shot('batch-d-running')
  const unreadSeen = await waitFor(api, `(${ROW('S-other')}?.querySelector('[data-testid="sess-badge-unread"]') && !${ROW('S-other')}?.querySelector('[data-testid="sess-badge-running"]') ? true : null)`, 20000).then(() => true).catch(() => false)
  const unreadRow = await api.eval(`(${ROW('S-other')} ? [...${ROW('S-other')}.querySelectorAll('[data-testid^="sess-badge-"]')].map((b) => b.textContent) : null)`)
  await shot('batch-d-unread')
  await page.openSession('ws', 'S-other')
  await sleep(500)
  const afterReopen = await api.eval(`(${ROW('S-other')} ? [...${ROW('S-other')}.querySelectorAll('[data-testid^="sess-badge-"]')].map((b) => b.textContent) : [])`)
  const seenLs = await page.ls('car-desktop.seen::' + ctx.wsId + '::S-other')
  const d8 = runningSeen && summaryRunning.includes('1 运行') && unreadSeen && afterReopen.length === 0 && typeof seenLs === 'string'
  ledger.rec('D-8', '后台回合：全会话 runtime 映射 → 别的会话在跑时侧栏「运行中」+ 组头「1 运行」· 收口 → 清单刷新 headSeq 推进 → 「未读」· 打开即清（阅读位落 localStorage）', d8, { runningSeen, summaryRunning, unreadSeen, unreadRow, afterReopen, seenLs })

  // ── D-9 通知开关：个性化页「系统通知」缺省勾选；取消勾选落 car-desktop.notify=0 ──
  await api.eval(`[...document.querySelectorAll('.side-nav .item')].find((b) => b.getAttribute('title')?.startsWith('个性化'))?.click()`)
  await waitFor(api, `!!document.querySelector('[data-testid="pref-notify"]')`, 8000)
  const notifyBefore = await api.eval(`document.querySelector('[data-testid="pref-notify"]')?.checked`)
  const lsBefore = await page.ls('car-desktop.notify')
  await api.clickSel('[data-testid="pref-notify"]')
  await sleep(250)
  const notifyAfter = await api.eval(`document.querySelector('[data-testid="pref-notify"]')?.checked`)
  const lsAfter = await page.ls('car-desktop.notify')
  await api.clickSel('[data-testid="pref-notify"]')
  await sleep(150)
  const d9 = notifyBefore === true && lsBefore === null && notifyAfter === false && lsAfter === '0'
  ledger.rec('D-9', '系统通知开关：缺省开（无记录）· 个性化页可关 · 落端侧偏好 car-desktop.notify=0', d9, { notifyBefore, lsBefore, notifyAfter, lsAfter })
  await shot('batch-d-notify-pref')
}
