// v0.26 批 C（输入与导航）CDP 终验场景：落码记录 §6 十一项逐项驱动 + 留证。
// 由 .tmp-batchC-evidence/scripts/drill-c.ts 迁入仓库（一次性脚本 → 常驻 e2e 场景）。
// 可用 --only C3,C4Q,... 只跑指定阶段（阶段名：C3 / C4Q / C4C / C1H / C1D / C1I / C1A / C2K / C2R / C5 / C4R / BUSY）。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep } from '../harness/cdp.mjs'
import { K, TA } from '../harness/page.mjs'

export const id = 'batch-c-input-nav'
export const title = '批 C 会话交互十一项（输入 / 导航 / 附件 / 快捷键 / 改问法 / 斜杠 / 忙时）'

export async function run(ctx) {
  const { api, page, ledger, ws, ws2, wsId, ws2Id, shot, waitSoft: waitFor, only } = ctx
  const want = (id) => only.length === 0 || only.includes(id)

  // ── 链侧（node）──────────────────────────────
  const chainPath = (dir, sid) => join(dir, '.car', 'sessions', `${sid}.jsonl`)
  const readChain = (dir, sid) => readFileSync(chainPath(dir, sid), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const seqOfCardWith = (evs, needle) => {
    const res = evs.find((e) => e.kind === 'toolResult' && JSON.stringify(e.payload ?? '').includes(needle))
    const callId = res?.payload?.id
    const call = evs.find((e) => e.kind === 'toolCall' && e.payload?.id === callId)
    return call ? call.seq : null
  }
  const seqOfMsg = (evs, kind, turnId) => evs.find((e) => e.kind === kind && e.turnId === turnId).seq
  const textOfMsg = (evs, kind, turnId) => String(evs.find((e) => e.kind === kind && e.turnId === turnId).payload)

  const main = readChain(ws, 'S-main')
  const NEEDLE_OLD_SEQ = seqOfCardWith(main, 'NEEDLE-OLD-2')
  const NEEDLE_GROUP_SEQ = seqOfCardWith(main, 'NEEDLE-GROUP-25')
  const T30_USER_SEQ = seqOfMsg(main, 'user', 'T30')
  const T30_AGENT_SEQ = seqOfMsg(main, 'assistant', 'T30')
  const T30_USER_TEXT = textOfMsg(main, 'user', 'T30')
  const T30_AGENT_TEXT = textOfMsg(main, 'assistant', 'T30')
  const T29_USER_TEXT = textOfMsg(main, 'user', 'T29')
  const T20_USER_SEQ = seqOfMsg(main, 'user', 'T20')
  const T20_USER_TEXT = textOfMsg(main, 'user', 'T20')
  const T5_USER_SEQ = seqOfMsg(main, 'user', 'T5')

  // ── 0 打开主会话 ───────────────────────────
  await page.openSession('ws', 'S-main')
  ledger.rec('BOOT', '打开 ws/S-main（30 回合 / 365 事件）', (await page.openId()) === 'S-main', {
    openId: await page.openId(),
    rows: await api.eval(`document.querySelectorAll('.chat-scroll [data-seq]').length`),
    loadEarlier: await page.text('[data-testid="chat-load-earlier"]'),
    qmap: await page.text('[data-testid="question-map"]'),
  })

  // ── C3 会话内查找 ──────────────────────────
  if (want('C3')) {
    const pre = { old: await page.anchor(NEEDLE_OLD_SEQ), group: await page.anchor(NEEDLE_GROUP_SEQ) }
    const loadEarlierBefore = await page.text('[data-testid="chat-load-earlier"]')
    await page.blur()
    await api.press(K.ctrlF)
    await waitFor(api, `!!document.querySelector('[data-testid="find-bar"] input')`, 8000)
    const focused = await api.eval(`document.activeElement === document.querySelector('[data-testid="find-bar"] input')`)
    const findbarGeo = await api.eval(`(() => { const el = document.querySelector('[data-testid="find-bar"]'); const r = el.getBoundingClientRect(); const inp = el.querySelector('input').getBoundingClientRect(); const btn = el.querySelector('button').getBoundingClientRect(); return { h: Math.round(r.height), w: Math.round(r.width), inputW: Math.round(inp.width), sameRow: Math.abs(btn.top - inp.top) <= 8, display: getComputedStyle(el).display } })()`)
    await api.insertText('NEEDLE-OLD-2')
    await sleep(250)
    const countOld = await page.text('[data-testid="find-count"]')
    await api.press(K.enterRaw)
    await waitFor(api, `!!document.querySelector('.chat-scroll [data-seq="${NEEDLE_OLD_SEQ}"]')`, 8000)
    await sleep(400)
    const afterOld = await page.anchor(NEEDLE_OLD_SEQ)
    const loadEarlierAfter = await page.text('[data-testid="chat-load-earlier"]')
    await shot('c3-find-old')
    ledger.rec('C3-1', '查找命中窗口外事件（先扩窗再按 data-seq 定位；查找条单行 ≤44px）', pre.old.present === false && afterOld.present === true && afterOld.visible === true && countOld === '1/1' && findbarGeo.h <= 44 && findbarGeo.sameRow === true, {
      needleSeq: NEEDLE_OLD_SEQ,
      beforePresent: pre.old.present,
      after: afterOld,
      findCount: countOld,
      findInputFocused: focused,
      findbarGeo,
      loadEarlierBefore,
      loadEarlierAfter,
    })

    await page.setInput('[data-testid="find-bar"] input', '')
    await api.insertText('NEEDLE-GROUP-25')
    await sleep(250)
    const countGroup = await page.text('[data-testid="find-count"]')
    const groupClosedBefore = await api.eval(`!!document.querySelector('.chat-scroll [data-seq="${NEEDLE_GROUP_SEQ}"]')`)
    await api.press(K.enterRaw)
    await waitFor(api, `!!document.querySelector('.chat-scroll [data-seq="${NEEDLE_GROUP_SEQ}"]')`, 8000)
    await sleep(400)
    const afterGroup = await page.anchor(NEEDLE_GROUP_SEQ)
    const groupOpen = await api.eval(`!!document.querySelector('.tool-group.open')`)
    await shot('c3-find-group')
    ledger.rec('C3-2', '命中折在收起分组里的工具卡（分组自动展开 + 定位）', groupClosedBefore === false && afterGroup.present === true && afterGroup.visible === true && groupOpen === true, {
      needleSeq: NEEDLE_GROUP_SEQ,
      anchorBeforeJump: groupClosedBefore,
      after: afterGroup,
      groupOpen,
      findCount: countGroup,
    })

    await page.setInput('[data-testid="find-bar"] input', '')
    await api.insertText('NEEDLE-THINK-26')
    await sleep(300)
    const countThink = await page.text('[data-testid="find-count"]')
    ledger.rec('C3-3', '思考块不在查找域（无命中明示）', countThink === '无命中', { findCount: countThink })

    await page.setInput('[data-testid="find-bar"] input', '')
    await api.insertText('src/mod4.ts')
    await sleep(300)
    const n0 = await page.text('[data-testid="find-count"]')
    const total = Number((n0 ?? '').split('/')[1] ?? 0)
    const seqs = [n0 ?? '']
    for (let i = 0; i < total; i++) {
      await api.press(K.enterRaw)
      await sleep(120)
      seqs.push((await page.text('[data-testid="find-count"]')) ?? '')
    }
    const wrapOk = seqs[0] === `1/${total}` && seqs[total] === `1/${total}` && seqs[1] === `2/${total}`
    await api.press({ key: 'Enter', code: 'Enter', mods: { shift: true } })
    await sleep(200)
    const afterShift = await page.text('[data-testid="find-count"]')
    ledger.rec('C3-4', 'n / N 循环（Enter 下一个、Shift+Enter 上一个、末位回卷）', total === 3 && wrapOk && afterShift === `${total}/${total}`, {
      total,
      first: seqs[0],
      second: seqs[1],
      afterFullCycle: seqs[total],
      afterShiftEnter: afterShift,
    })

    await api.press(K.esc)
    await sleep(200)
    ledger.rec('C3-5', 'Esc 关查找条', (await page.has('[data-testid="find-bar"]')) === false, { findBar: await page.has('[data-testid="find-bar"]') })
  }

  // ── C4 问题地图 ────────────────────────────
  if (want('C4Q')) {
    await api.clickSel('[data-testid="question-map"]')
    await waitFor(api, `!!document.querySelector('[data-testid^="question-map-item-"]')`, 8000)
    const items = await api.eval(`[...document.querySelectorAll('[data-testid^="question-map-item-"]')].map((e) => ({ seq: Number(e.getAttribute('data-testid').replace('question-map-item-', '')), text: e.textContent.trim() }))`)
    const first = items[0]
    const last = items[items.length - 1]
    await shot('c4-qmap')
    await api.clickSel(`[data-testid="question-map-item-${T5_USER_SEQ}"]`)
    await waitFor(api, `!!document.querySelector('.chat-scroll [data-seq="${T5_USER_SEQ}"]')`, 8000)
    await sleep(400)
    const anchor5 = await page.anchor(T5_USER_SEQ)
    const popClosed = (await page.has('[data-testid^="question-map-item-"]')) === false
    ledger.rec('C4Q-1', '问题地图：计数 / 摘要（含截断）/ 点击定位', items.length === 30 && (first?.text ?? '').includes('…') && (last?.text ?? '').includes('Q30：请读取 src/mod30.ts 并总结') && anchor5.visible === true && popClosed, {
      count: items.length,
      first: first?.text,
      last: last?.text,
      jumpSeq: T5_USER_SEQ,
      anchor: anchor5,
      popoverClosed: popClosed,
    })
  }

  // ── C4 气泡复制 ────────────────────────────
  if (want('C4C')) {
    await api.eval(`(() => { window.__clip = null; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__clip = t; return Promise.resolve() } } }); return true })()`)
    await page.anchor(T30_USER_SEQ)
    await api.eval(`document.querySelector('[data-testid="msg-copy-user-${T30_USER_SEQ}"]')?.scrollIntoView({ block: 'center' })`)
    await api.clickSel(`[data-testid="msg-copy-user-${T30_USER_SEQ}"]`)
    await sleep(300)
    const clipUser = await api.eval(`window.__clip`)
    await api.eval(`document.querySelector('[data-testid="msg-copy-agent-${T30_AGENT_SEQ}"]')?.scrollIntoView({ block: 'center' })`)
    await api.clickSel(`[data-testid="msg-copy-agent-${T30_AGENT_SEQ}"]`)
    await sleep(300)
    const clipAgent = await api.eval(`window.__clip`)
    const scope = await api.eval(`(() => {
      const all = [...document.querySelectorAll('[data-testid^="msg-copy-"]')];
      const bad = all.filter((b) => { const row = b.closest('.msg'); return !row || !(row.classList.contains('user') || (row.classList.contains('agent') && !row.classList.contains('think-block'))); });
      return { total: all.length, bad: bad.map((b) => b.getAttribute('data-testid')), inThink: document.querySelectorAll('.think-block [data-testid^="msg-copy-"]').length, inTool: document.querySelectorAll('.toolcard [data-testid^="msg-copy-"]').length };
    })()`)
    ledger.rec('C4C-1', '气泡复制 = 正文文本（user / assistant Markdown 源；思考块与工具卡无气泡复制钮）', clipUser === T30_USER_TEXT && clipAgent === T30_AGENT_TEXT && scope.bad.length === 0 && scope.inThink === 0, {
      clipUserOk: clipUser === T30_USER_TEXT,
      clipAgentOk: clipAgent === T30_AGENT_TEXT,
      agentHasMarkdownSource: String(clipAgent).includes('```'),
      scope,
    })
    await sleep(1800) // 等上一轮「已复制」态的 1500ms 复位定时器走完
    await api.eval(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('denied')) } })`)
    await api.clickSel(`[data-testid="msg-copy-agent-${T30_AGENT_SEQ}"]`)
    await sleep(400)
    const failText = await page.text(`[data-testid="msg-copy-agent-${T30_AGENT_SEQ}"]`)
    ledger.rec('C4C-2', '复制失败明示（剪贴板不可用）', (failText ?? '').includes('复制失败'), { buttonText: failText })
    // 布局回归（0.26.0 现场修复）：动作钮原先塞在 28×28 头像盒里被挤成竖排溢出
    const layout = await api.eval(`(() => {
      const inWho = document.querySelectorAll('.msg .who button, .msg .who [data-testid^="msg-copy-"]').length;
      const rows = [];
      for (const b of document.querySelectorAll('.msg .msg-actions > *')) {
        const r = b.getBoundingClientRect(); if (r.width === 0 && r.height === 0) continue; // hover 才显影的钮
        const who = b.closest('.msg')?.querySelector('.who');
        const w = who ? who.getBoundingClientRect() : null;
        const overlap = w ? !(r.right <= w.left + 0.5 || r.left >= w.right - 0.5 || r.bottom <= w.top + 0.5 || r.top >= w.bottom - 0.5) : false;
        rows.push({ id: b.getAttribute('data-testid') ?? b.className, w: Math.round(r.width), h: Math.round(r.height), overlapWho: overlap });
      }
      return { inWho, n: rows.length, bad: rows.filter((x) => x.overlapWho || x.h < 16 || x.w < 16), sample: rows.slice(0, 5) };
    })()`)
    ledger.rec('C4C-3', '气泡动作条布局：动作钮不在 28×28 头像盒内 / 与头像不重叠 / 不被挤成竖排', layout.inWho === 0 && layout.n >= 2 && layout.bad.length === 0, layout)
  }

  // ── C1 输入历史 ────────────────────────────
  if (want('C1H')) {
    await page.setInput(TA, '')
    await page.focusTa()
    await api.press(K.up)
    await sleep(200)
    const v1 = await page.taValue()
    await api.press(K.up)
    await sleep(200)
    const v2 = await page.taValue()
    await api.press(K.down)
    await sleep(200)
    const v3 = await page.taValue()
    await api.press(K.down)
    await sleep(200)
    const v4 = await page.taValue()
    await api.press(K.up)
    await sleep(150)
    await api.press(K.esc)
    await sleep(150)
    const vEsc = await page.taValue()
    await api.press(K.up)
    await sleep(200)
    const vAfterEsc = await page.taValue()
    await page.caretEnd()
    await api.insertText('X')
    await sleep(150)
    const vTyped = await page.taValue()
    await api.press(K.up)
    await sleep(200)
    const vAfterTypeUp = await page.taValue()
    await shot('c1-history')
    ledger.rec('C1H-1', '↑ 召回链上 user 消息（最新在前）/ ↓ 回退 / Esc 退历史态 / 打字即退', v1 === T30_USER_TEXT && v2 === T29_USER_TEXT && v3 === T30_USER_TEXT && v4 === '' && vEsc === T30_USER_TEXT && vAfterEsc === T30_USER_TEXT && vTyped === T30_USER_TEXT + 'X' && vAfterTypeUp === vTyped, {
      up1: v1,
      up2: v2,
      down1: v3,
      down2: v4,
      afterEsc: vEsc,
      afterEscThenUp: vAfterEsc,
      afterType: vTyped,
      afterTypeThenUp: vAfterTypeUp,
      expectedNewest: T30_USER_TEXT,
    })
    await page.setInput(TA, '')
  }

  // ── C1 草稿 ────────────────────────────────
  if (want('C1D')) {
    // P2：侧栏草稿徽标查询（按工作区名 + 会话 id 定位行——跨工作区同 sid 不混）
    const badgeOf = (wsName, sid) =>
      api.eval(`(() => {
        const g = [...document.querySelectorAll('.ws-group')].find((x) => (x.querySelector('.ws-head b')?.textContent ?? '').trim() === ${JSON.stringify(wsName)});
        const rows = g ? [...g.querySelectorAll('.item.sess')] : [];
        const row = rows.find((r) => {
          const sm = r.querySelector('small');
          return sm ? (sm.textContent ?? '').trim().startsWith(${JSON.stringify(sid + ' ·')}) : false;
        });
        const b = row?.querySelector('.sess-draft');
        return { rowFound: !!row, has: !!b, text: b?.textContent ?? null, title: b?.getAttribute('title') ?? null };
      })()`)
    await page.focusTa()
    await api.insertText('DRAFT-MAIN')
    await sleep(250)
    const keyMain = `car-desktop.draft::${wsId}::S-main`
    const storedMain = await page.ls(keyMain)
    const badgeMain = await badgeOf('ws', 'S-main')
    const badgeOther0 = await badgeOf('ws', 'S-other')
    await page.openSession('ws', 'S-other')
    const vOther = await page.taValue()
    const keyOther = `car-desktop.draft::${wsId}::S-other`
    const storedOtherBefore = await page.ls(keyOther)
    await page.focusTa()
    await api.insertText('DRAFT-OTHER')
    await sleep(250)
    const badgeOther = await badgeOf('ws', 'S-other')
    const badgeMainStill = await badgeOf('ws', 'S-main')
    await page.openSession('ws', 'S-main')
    const vBackMain = await page.taValue()
    await page.openSession('ws', 'S-other')
    const vBackOther = await page.taValue()
    // 跨工作区同 sid
    let ws2State = await page.wsState('ws2')
    if (ws2State !== null && (!ws2State.open || ws2State.ids.length === 0)) {
      if (ws2State.open) {
        await page.clickWsHead('ws2')
        await sleep(700)
      }
      await page.clickWsHead('ws2')
      await sleep(1000)
      ws2State = await page.wsState('ws2')
    }
    const ws2Open = ws2State?.open === true
    await page.clickSession('ws2', 'S-main')
    await waitFor(api, `!!document.querySelector('.chat-scroll')`, 15000)
    await sleep(500)
    const vWs2 = await page.taValue()
    const storedWs2 = await page.ls(`car-desktop.draft::${ws2Id}::S-main`)
    const ws2IdOpen = await page.openId()
    const ws2Rows = await page.userRows()
    const badgeWs2 = await badgeOf('ws2', 'S-main')
    await shot('c1-draft-ws2')
    await page.openSession('ws', 'S-main')
    const vBackFromWs2 = await page.taValue()
    ledger.rec('C1D-1', '草稿按会话隔离（切走保存 / 切回恢复 / 跨工作区同 sid 不串）+ 侧栏草稿徽标（P2）', storedMain === 'DRAFT-MAIN' && vOther === '' && storedOtherBefore === null && vBackMain === 'DRAFT-MAIN' && vBackOther === 'DRAFT-OTHER' && vWs2 === '' && storedWs2 === null && vBackFromWs2 === 'DRAFT-MAIN' && badgeMain.has === true && (badgeMain.text ?? '').includes('草稿') && (badgeMain.title ?? '').includes('草稿') && badgeOther0.has === false && badgeOther.has === true && badgeMainStill.has === true && badgeWs2.has === false, {
      storedMain,
      otherOnOpen: vOther,
      otherStoredBefore: storedOtherBefore,
      backMain: vBackMain,
      backOther: vBackOther,
      ws2Open,
      ws2Ids: ws2State?.ids ?? null,
      ws2SameSid: ws2IdOpen,
      ws2Composer: vWs2,
      ws2Stored: storedWs2,
      ws2FirstUserRow: ws2Rows[0]?.text ?? null,
      backFromWs2: vBackFromWs2,
      draftBadges: { badgeMain, badgeOther0, badgeOther, badgeMainStill, badgeWs2 },
    })
    // 发送成功清除草稿
    await page.openSession('ws', 'S-other')
    await page.setInput(TA, '')
    await page.focusTa()
    await api.insertText('SEND-CLEAR')
    await sleep(200)
    const beforeSend = await page.ls(keyOther)
    await api.press(K.enter)
    await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.user .bubble')].some((b) => b.textContent.includes('SEND-CLEAR'))`, 15000)
    await sleep(600)
    const afterSend = await page.ls(keyOther)
    const composerAfterSend = await page.taValue()
    const badgeOtherAfterSend = await badgeOf('ws', 'S-other')
    const badgeMainAfterOtherSend = await badgeOf('ws', 'S-main')
    ledger.rec('C1D-2', '发送成功后草稿清除（localStorage 键移除 + 侧栏草稿徽标同步摘除）', beforeSend === 'SEND-CLEAR' && afterSend === null && composerAfterSend === '' && badgeOtherAfterSend.has === false && badgeMainAfterOtherSend.has === true, {
      beforeSend,
      afterSend,
      composerAfterSend,
      draftBadgesAfterSend: { other: badgeOtherAfterSend, main: badgeMainAfterOtherSend },
    })
    await page.openSession('ws', 'S-main')
  }

  // ── C1 IME / Enter / 自动增高 ───────────────
  if (want('C1I')) {
    const rowsBefore = (await page.userRows()).length
    await page.setInput(TA, 'IME-测试')
    await page.focusTa()
    const noSend = async () => {
      const n = (await page.userRows()).length
      const v = await page.taValue()
      return n === rowsBefore && v === 'IME-测试'
    }
    // (a) 合成态 + 普通 Enter
    await api.eval(`(() => { const el = document.querySelector('${TA}'); el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true })()`)
    await sleep(300)
    const a = await noSend()
    // (b) 合成结束 + keyCode 229
    await api.eval(`(() => { const el = document.querySelector('${TA}'); el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'IME-测试' })); const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); Object.defineProperty(ev, 'keyCode', { value: 229 }); el.dispatchEvent(ev); return true })()`)
    await sleep(300)
    const b = await noSend()
    // (c) 真 Enter → 发送
    await api.press(K.enter)
    await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.user .bubble')].some((b) => b.textContent.includes('IME-测试'))`, 15000)
    await sleep(500)
    const cSent = (await page.userRows()).some((r) => r.text.includes('IME-测试'))
    const cComposer = await page.taValue()
    // (d) Shift+Enter 换行
    await page.setInput(TA, 'A')
    await page.focusTa()
    await api.press(K.shiftEnter)
    await sleep(250)
    const d1 = await page.taValue()
    await api.press(K.shiftEnter)
    await sleep(250)
    const d2 = await page.taValue()
    const dNoSend = (await page.userRows()).filter((r) => r.text === 'A').length === 0
    // (e) 自动增高封顶
    await page.setInput(TA, Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行`).join('\n'))
    await sleep(350)
    const grow = await api.eval(`(() => { const el = document.querySelector('${TA}'); const cs = getComputedStyle(el); return { styleHeight: el.style.height, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, lineHeight: cs.lineHeight, lh: parseFloat(cs.lineHeight) || 20, resize: cs.resize, overflowY: cs.overflowY, padding: cs.padding, border: cs.border, width: Math.round(el.getBoundingClientRect().width) } })()`)
    await shot('c1-grow-12')
    await page.setInput(TA, '一行')
    await sleep(300)
    const shrink = await api.eval(`(() => { const el = document.querySelector('${TA}'); return { styleHeight: el.style.height, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight } })()`)
    const lh = Number(grow.lh)
    const perLine = (Number(grow.scrollHeight) - Number(shrink.scrollHeight)) / 11
    const rowsVisible = perLine > 0 ? Number(grow.clientHeight) / perLine : Infinity
    const capped = rowsVisible <= 8.2 && Number(grow.scrollHeight) > Number(grow.clientHeight)
    const grew = rowsVisible >= 6
    ledger.rec('C1I-1', 'IME 合成态 Enter 不误发（composing / keyCode 229 两态）', a && b, { composingEnter: a, keyCode229: b, rowsBefore })
    ledger.rec('C1I-2', 'Enter 发送（合成结束后真 Enter 发出）', cSent && cComposer === '', { sent: cSent, composerAfter: cComposer })
    ledger.rec('C1I-3', 'Shift+Enter 换行且不发送', d1 === 'A\n' && d2 === 'A\n\n' && dNoSend, { after1: d1, after2: d2, noUserRow: dNoSend })
    ledger.rec('C1I-4', '多行自动增高封顶约 8 行（超出转滚动）', capped && grew, { grow, shrink, computedLineHeight: lh, perLinePx: Number(perLine.toFixed(2)), rowsVisible: Number(rowsVisible.toFixed(2)) })
    await page.setInput(TA, '')
  }

  // ── C1 拖拽 / 粘贴附件 ─────────────────────
  if (want('C1A')) {
    const dropA = join(ws, 'drop-a.txt')
    const dropBin = join(ws, 'drop-big.bin')
    await api.eval(`(() => { const i = document.createElement('input'); i.type = 'file'; i.id = '__cfile'; i.multiple = true; i.style.display = 'none'; document.body.appendChild(i); return true })()`)
    await api.setFiles('#__cfile', [dropA, dropBin])
    await sleep(300)
    const paths = await api.eval(`[...document.getElementById('__cfile').files].map((f) => ({ name: f.name, path: window.car.pathForFile(f) }))`)
    await api.eval(`(() => { const dt = new DataTransfer(); for (const f of document.getElementById('__cfile').files) dt.items.add(f); const el = document.querySelector('.chat-input'); el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt })); el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); return true })()`)
    await waitFor(api, `document.querySelectorAll('.att-chip').length >= 2`, 10000)
    await sleep(400)
    const chips = await api.eval(`[...document.querySelectorAll('.att-chip')].map((c) => ({ text: c.textContent.trim(), ref: c.classList.contains('att-ref'), title: c.getAttribute('title') }))`)
    const attachLayout = await api.eval(`(() => { const ci = document.querySelector('.chat-input'); const cr = ci.getBoundingClientRect(); const ta = ci.querySelector('textarea'); const tr = ta.getBoundingClientRect(); const cs = [...ci.querySelectorAll('.att-chip')]; const first = cs[0]?.getBoundingClientRect(); return { inComposer: cs.length === 2 && cs.every((c) => c.closest('.chat-input') === ci), aboveTextarea: first ? first.bottom <= tr.top + 1 : false, widthRatio: Number((tr.width / cr.width).toFixed(3)) } })()`)
    const st = await page.status()
    await shot('c1-attach')
    const chainAfter = readChain(ws, 'S-main')
    const attachEvents = chainAfter.filter((e) => e.kind === 'system' && e.payload?.type === 'file/attach').map((e) => e.payload)
    ledger.rec('C1A-1', '拖入真实文件 → 附件两态（全文注入 / 路径登记）+ 落链（chips 在输入卡内、不压窄输入框）', paths.every((p) => p.path !== '') && chips.length === 2 && chips.some((c) => !c.ref) && chips.some((c) => c.ref) && attachEvents.length === 2 && (st ?? '').includes('全文注入 1 个') && attachLayout.inComposer && attachLayout.aboveTextarea && attachLayout.widthRatio >= 0.88, {
      bridgePaths: paths,
      chips,
      attachLayout,
      status: st,
      attachEvents,
    })
    // 非磁盘文件（剪贴板截图）→ 显式跳过
    await api.eval(`(() => { const f = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' }); const dt = new DataTransfer(); dt.items.add(f); const el = document.querySelector('${TA}'); el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })); return true })()`)
    await waitFor(api, `(document.querySelector('.status')?.textContent ?? '').includes('未登记任何附件')`, 8000)
    const st2 = await page.status()
    const chipsAfter = await api.eval(`document.querySelectorAll('.att-chip').length`)
    ledger.rec('C1A-2', '粘贴非磁盘文件 → 显式列出跳过项（禁静默丢）', (st2 ?? '').includes('shot.png') && chipsAfter === 2, { status: st2, chipsAfter })
  }

  // ── C2 快捷键 ──────────────────────────────
  if (want('C2K')) {
    const before = await page.sessionsOf('ws')
    await page.blur()
    await api.press(K.ctrlN)
    await waitFor(api, `(() => { const r = document.querySelector('.item.sess.sel small'); return !!r && !r.textContent.includes('S-main') && !r.textContent.includes('S-other'); })()`, 15000)
    await sleep(500)
    const afterNew = await page.sessionsOf('ws')
    const newId = await page.openId()
    ledger.rec('C2K-1', 'Ctrl+N 新建会话', (afterNew?.length ?? 0) === (before?.length ?? 0) + 1 && newId !== 'S-main' && newId !== 'S-other', { before, afterNew, newId })

    // Ctrl+↓ / Ctrl+↑ 上下一条（按宿主会话序；不循环——走到端再按同向键 = no-op）
    await page.openSession('ws', 'S-main')
    const order = (await page.sessionsOf('ws')) ?? []
    const idx = order.indexOf('S-main')
    const dir = idx >= 0 && idx + 1 < order.length ? 1 : -1
    const stepKey = dir === 1 ? K.ctrlDown : K.ctrlUp
    const backKey = dir === 1 ? K.ctrlUp : K.ctrlDown
    await page.blur()
    await api.press(stepKey)
    await sleep(900)
    const afterStep = await page.openId()
    await page.blur()
    await api.press(backKey)
    await sleep(900)
    const afterBack = await page.openId()
    const endIdx = dir === 1 ? order.length - 1 : 0
    for (let i = idx; i !== endIdx; i += dir) {
      await page.blur()
      await api.press(stepKey)
      await sleep(800)
    }
    const atEnd = await page.openId()
    await page.blur()
    await api.press(stepKey)
    await sleep(800)
    const edgeNoop = await page.openId()
    ledger.rec('C2K-2', 'Ctrl+↓ / Ctrl+↑ 上下一条会话（按序、不循环）', idx >= 0 && order.length > 1 && afterStep === (order[idx + dir] ?? null) && afterBack === 'S-main' && atEnd === (order[endIdx] ?? null) && edgeNoop === atEnd, {
      order,
      idx,
      dir,
      afterStep,
      expectStep: order[idx + dir] ?? null,
      afterBack,
      atEnd,
      expectEnd: order[endIdx] ?? null,
      edgeNoop,
    })

    // Ctrl+K 切换器 + 过滤 + 选择
    await page.blur()
    await api.press(K.ctrlK)
    await waitFor(api, `!!document.querySelector('[data-testid="session-switcher"]')`, 8000)
    await api.insertText('批C主会话')
    await sleep(300)
    const switcherItems = await api.eval(`[...document.querySelectorAll('[data-testid="session-switcher"] .mm-pick')].map((b) => b.textContent.trim())`)
    await api.eval(`document.querySelector('[data-testid="session-switcher"] .mm-pick').click()`)
    await waitFor(api, `(document.querySelector('.item.sess.sel small')?.textContent ?? '').includes('S-main')`, 15000)
    await sleep(400)
    const switcherGone = (await page.has('[data-testid="session-switcher"]')) === false
    ledger.rec('C2K-3', 'Ctrl+K 会话切换器（按标题过滤 + 选中即切）', Array.isArray(switcherItems) && switcherItems.length === 1 && (await page.openId()) === 'S-main' && switcherGone, { switcherItems, openId: await page.openId(), switcherGone })

    // Ctrl+F / Esc 序 / Esc 停回合（空闲态）
    await page.blur()
    await api.press(K.ctrlF)
    await waitFor(api, `!!document.querySelector('[data-testid="find-bar"]')`, 8000)
    const findOpen = await page.has('[data-testid="find-bar"]')
    const statusBefore = await page.status()
    await api.press(K.esc)
    await sleep(300)
    const findClosed = (await page.has('[data-testid="find-bar"]')) === false
    const statusAfterEsc = await page.status()
    await api.press(K.esc)
    await sleep(600)
    const statusIdleStop = await page.status()
    ledger.rec('C2K-4', 'Ctrl+F 开查找；Esc 先关弹层（不误停回合）；无弹层时 Esc = 停止（空闲态明示无回合）', findOpen && findClosed && statusAfterEsc === statusBefore && (statusIdleStop ?? '').includes('当前无运行中回合'), {
      findOpen,
      findClosed,
      statusBefore,
      statusAfterEsc,
      statusIdleStop,
    })

    // 输入框内不抢键
    await page.setInput(TA, '打字中')
    await page.focusTa()
    const sessionsBefore = await page.sessionsOf('ws')
    await api.press(K.ctrlK)
    await sleep(300)
    const swInEditable = await page.has('[data-testid="session-switcher"]')
    await api.press(K.ctrlN)
    await sleep(700)
    const sessionsAfterCtrlN = await page.sessionsOf('ws')
    const openAfterCtrlN = await page.openId()
    await api.press(K.ctrlUp)
    await sleep(700)
    const openAfterCtrlUp = await page.openId()
    await api.press(K.ctrlF)
    await sleep(400)
    const findInEditable = await page.has('[data-testid="find-bar"]')
    await api.press(K.esc)
    await sleep(300)
    const composerKept = await page.taValue()
    ledger.rec('C2K-5', '输入框内 Ctrl+K / Ctrl+N / Ctrl+↑ 不抢键；Ctrl+F 照常', swInEditable === false && (sessionsAfterCtrlN?.length ?? 0) === (sessionsBefore?.length ?? 0) && openAfterCtrlN === 'S-main' && openAfterCtrlUp === 'S-main' && findInEditable === true && composerKept === '打字中', {
      switcherInEditable: swInEditable,
      sessionsBefore,
      sessionsAfterCtrlN,
      openAfterCtrlN,
      openAfterCtrlUp,
      findInEditable,
      composerKept,
    })
    await page.setInput(TA, '')
  }

  // ── C2 重绑 ────────────────────────────────
  if (want('C2R')) {
    await api.clickText('设置 / 诊断')
    await waitFor(api, `!!document.querySelector('[data-testid="keybind-row-newSession"]')`, 10000)
    const rowText = (a) => page.text(`[data-testid="keybind-row-${a}"]`)
    const banner = () => api.eval(`[...document.querySelectorAll('[role="alert"]')].map((e) => e.textContent).join(' ｜ ')`)
    const rebind = async (a, combo) => {
      await api.eval(`(() => { const row = document.querySelector('[data-testid="keybind-row-${a}"]'); row.querySelector('button.btn').click(); return true })()`)
      await sleep(250)
      await api.press(combo)
      await sleep(350)
      return { row: await rowText(a), banner: await banner() }
    }
    const initial = await rowText('newSession')
    const r1 = await rebind('newSession', K.ctrlJ)
    const stored1 = await page.ls('car-desktop.keybindings')
    const r2 = await rebind('sessionSwitch', K.ctrlJ)
    const r3 = await rebind('sessionSwitch', K.ctrlN)
    const r4 = await rebind('findInSession', K.plainJ)
    await shot('c2-rebind')
    ledger.rec('C2R-1', '改绑生效 + 冲突即拒（点名占用者）+ 撞默认键位仍拒 + 纯打字键拒', (r1.row ?? '').includes('Ctrl+J') && (r2.banner ?? '').includes('新建会话') && (r3.banner ?? '').includes('默认') && (r4.banner ?? '').length > 0 && (r2.row ?? '').includes('Ctrl+K') && (r3.row ?? '').includes('Ctrl+K'), {
      initial,
      afterRebind: r1,
      stored: stored1,
      conflictWithOccupant: r2,
      conflictWithVacatedDefault: r3,
      plainKey: r4,
    })
    // 单项恢复默认
    await api.eval(`(() => { const row = document.querySelector('[data-testid="keybind-row-newSession"]'); const btns = [...row.querySelectorAll('button')]; btns[btns.length - 1].click(); return true })()`)
    await sleep(350)
    const afterResetOne = await rowText('newSession')
    const storedAfterReset = await page.ls('car-desktop.keybindings')
    // 再绑一次 → 重载渲染层验持久化
    const r5 = await rebind('newSession', K.ctrlJ)
    await api.reload()
    await waitFor(api, `!!document.querySelector('.ws-group')`, 20000)
    await sleep(1200)
    await api.clickText('设置 / 诊断')
    await waitFor(api, `!!document.querySelector('[data-testid="keybind-row-newSession"]')`, 10000)
    const afterReload = await rowText('newSession')
    await page.openSession('ws', 'S-main')
    const sessBefore = await page.sessionsOf('ws')
    await page.blur()
    await api.press(K.ctrlJ)
    await waitFor(api, `(() => { const r = document.querySelector('.item.sess.sel small'); return !!r && !r.textContent.includes('S-main'); })()`, 15000)
    await sleep(500)
    const sessAfter = await page.sessionsOf('ws')
    ledger.rec('C2R-2', '单项恢复默认 + 偏好落 localStorage + 重载后保持且改绑键生效', (afterResetOne ?? '').includes('Ctrl+N') && storedAfterReset === '{}' && (afterReload ?? '').includes('Ctrl+J') && (sessAfter?.length ?? 0) === (sessBefore?.length ?? 0) + 1, {
      afterResetOne,
      storedAfterReset,
      rebindAgain: r5.row,
      afterReload,
      sessBefore,
      sessAfter,
    })
    // 全部恢复默认
    await api.clickText('设置 / 诊断')
    await waitFor(api, `!!document.querySelector('[data-testid="keybind-row-newSession"]')`, 10000)
    await api.clickText('全部恢复默认')
    await sleep(400)
    const storedAll = await page.ls('car-desktop.keybindings')
    const allRows = await api.eval(`[...document.querySelectorAll('[data-testid^="keybind-row-"]')].map((r) => r.textContent.trim())`)
    ledger.rec('C2R-3', '全部恢复默认（存储回到零覆盖）', storedAll === '{}' && allRows.every((t) => !t.includes('已改绑')), { storedAll, allRows })
    await page.openSession('ws', 'S-main')
  }

  // ── C5 斜杠命令 ────────────────────────────
  if (want('C5')) {
    // /compact 会把保护回合之外的事件折起来——不在 S-main 上跑（后头 C4R 要用 T20 的改问法钮）
    await page.openSession('ws', 'S-other')
    await page.setInput(TA, '')
    await page.focusTa()
    await api.insertText('/')
    await waitFor(api, `!!document.querySelector('[data-testid="slash-menu"]')`, 8000)
    const all = await api.eval(`[...document.querySelectorAll('[data-testid^="slash-item-"]')].map((b) => b.getAttribute('data-testid').replace('slash-item-', ''))`)
    const slashGeo = await api.eval(`(() => { const el = document.querySelector('[data-testid="slash-menu"]'); const r = el.getBoundingClientRect(); const ci = document.querySelector('.chat-input').getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height), inViewport: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && r.width > 0 && r.height > 0, aboveInput: r.bottom <= ci.top + 2 } })()`)
    await api.insertText('co')
    await sleep(250)
    const filtered = await api.eval(`[...document.querySelectorAll('[data-testid^="slash-item-"]')].map((b) => b.getAttribute('data-testid').replace('slash-item-', ''))`)
    // P3：短会话上 /compact 菜单项置灰 + 标原因（仍可 Enter 执行——内核 fail-visible 兜底）
    const compactBlocked = await api.eval(`(() => { const b = document.querySelector('[data-testid="slash-item-compact"]'); return b ? { ariaDisabled: b.getAttribute('aria-disabled'), cls: b.className, text: (b.textContent || '').trim(), title: b.getAttribute('title') } : null })()`)
    await shot('c5-slash')
    await api.press(K.enter)
    await waitFor(api, `!!document.querySelector('.error[role="alert"]')`, 20000).catch(() => undefined)
    const stCompact = await page.status()
    const errCompact = await page.err()
    const menuAfterRun = (await page.has('[data-testid="slash-menu"]')) === false
    const composerAfterRun = await page.taValue()
    // 句中 / 不触发
    await page.setInput(TA, '帮我 /fork 一下')
    await sleep(300)
    const midSlash = await page.has('[data-testid="slash-menu"]')
    // S-other 只有 2 回合 = 全在保护段 → /compact 必须 fail-visible（CAR-E-COMPACT-NORANGE），禁静默成功；错误主文案友好化
    const failVisible = (errCompact ?? '').includes('CAR-E-COMPACT-NORANGE')
    const friendlyErr = (errCompact ?? '').includes('当前会话太短，暂无可压缩区间')
    const staleStatusCleared = stCompact === null
    const blockedUi = compactBlocked?.ariaDisabled === 'true' && (compactBlocked?.cls ?? '').includes('slash-blocked') && (compactBlocked?.text ?? '').includes('会话太短，暂无可压缩区间')
    ledger.rec('C5-1', '斜杠菜单六项 + 前缀过滤 + Enter 执行（/compact 短会话菜单置灰提示 + fail-visible 友好主文案 + 清旧状态）+ 句中 / 不触发（菜单在视口内、锚输入卡上沿）', all.length === 6 && filtered.length === 1 && filtered[0] === 'compact' && menuAfterRun && composerAfterRun === '' && midSlash === false && failVisible && friendlyErr && staleStatusCleared && blockedUi && slashGeo.inViewport === true && slashGeo.aboveInput === true, {
      all,
      filtered,
      slashGeo,
      compactBlocked,
      blockedUi,
      statusAfterCompact: stCompact,
      staleStatusCleared,
      errorAfterCompact: errCompact,
      failVisibleNoRange: failVisible,
      friendlyErr,
      menuAfterRun,
      composerAfterRun,
      midSlashMenu: midSlash,
    })
    const runCmd = async (cmd) => {
      await page.setInput(TA, '')
      await page.focusTa()
      await api.insertText('/' + cmd)
      await sleep(250)
      await api.press(K.enter)
      await sleep(900)
      return { status: await page.status(), openId: await page.openId(), composer: await page.taValue() }
    }
    const rModel = await runCmd('model')
    const modelMenu = await api.eval(`!!document.querySelector('.model-menu')`)
    await api.press(K.esc)
    await sleep(250)
    const rPolicy = await runCmd('policy')
    const policyMenu = await api.eval(`!!document.querySelector('.policy-menu')`)
    await api.press(K.esc)
    await sleep(250)
    const rExport = await runCmd('export')
    await sleep(2500)
    const stExport = await page.status()
    const rNew = await runCmd('new')
    await sleep(800)
    const afterNew = await page.openId()
    const rFork = await runCmd('fork')
    await sleep(1200)
    const afterFork = await page.openId()
    ledger.rec('C5-2', '六项命令各自落到既有动作（model / policy / export / new / fork）+ 菜单类命令即时状态回执（P3）', modelMenu === true && policyMenu === true && (stExport ?? '').includes('取证包') && afterNew !== 'S-main' && afterFork !== afterNew && (rModel.status ?? '').includes('模型菜单') && (rPolicy.status ?? '').includes('授权策略菜单'), {
      model: { ...rModel, modelMenu },
      policy: { ...rPolicy, policyMenu },
      export: { ...rExport, statusAfter: stExport },
      new: { ...rNew, openIdAfter: afterNew },
      fork: { ...rFork, openIdAfter: afterFork },
    })
    await page.openSession('ws', 'S-main')
  }

  // ── C4 改问法 ──────────────────────────────
  if (want('C4R')) {
    const parentBefore = readFileSync(chainPath(ws, 'S-main'), 'utf8')
    await api.eval(`document.querySelector('[data-testid="rephrase-at-${T20_USER_SEQ}"]')?.scrollIntoView({ block: 'center' })`)
    await api.clickSel(`[data-testid="rephrase-at-${T20_USER_SEQ}"]`)
    await waitFor(api, `(document.querySelector('.status')?.textContent ?? '').includes('已按 seq')`, 20000)
    await sleep(800)
    const childId = await page.openId()
    const composer = await page.taValue()
    const forkLine = await page.text('[data-testid="forkpoint-line"]')
    const sidebarTitle = await api.eval(`(() => { const r = document.querySelector('.item.sess.sel'); return r ? r.querySelector('b')?.textContent ?? null : null })()`)
    await shot('c4-rephrase')
    const childPath = chainPath(ws, childId ?? '')
    const childExists = existsSync(childPath)
    const child = childExists ? readChain(ws, childId) : []
    const childHasText = child.some((e) => e.kind === 'user' && String(e.payload) === T20_USER_TEXT)
    const forkIn = child.find((e) => e.kind === 'fork' && e.payload?.type === 'branch')
    const parentAfter = readFileSync(chainPath(ws, 'S-main'), 'utf8')
    const appendOnly = parentAfter.startsWith(parentBefore)
    const appended = parentAfter.slice(parentBefore.length).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const appendedKinds = appended.map((e) => `${e.kind}:${e.payload?.type ?? ''}`)
    ledger.rec('C4R-1', '改问法 = 分叉带原文（子会话不含该条 / 原文进输入框 / 父链 append-only 零改写）', childId !== 'S-main' && composer === T20_USER_TEXT && childExists && childHasText === false && forkIn !== undefined && forkIn?.payload?.upToSeq === T20_USER_SEQ && appendOnly && appendedKinds.every((k) => k === 'fork:branch-out') && (forkLine ?? '').includes('从父会话'), {
      rephraseSeq: T20_USER_SEQ,
      childId,
      composer,
      forkLine,
      sidebarTitle,
      childEvents: child.length,
      childHasRephrasedText: childHasText,
      forkInPayload: forkIn?.payload ?? null,
      parentAppendOnly: appendOnly,
      parentAppended: appendedKinds,
      parentBytesBefore: parentBefore.length,
      parentBytesAfter: parentAfter.length,
    })
    await page.openSession('ws', 'S-main')
  }

  // ── 忙时引导 / 停止 / Esc 序 ────────────────
  if (want('BUSY')) {
    await page.setInput(TA, '')
    await page.focusTa()
    await api.insertText('PERF:900')
    await sleep(200)
    await api.press(K.enter)
    await waitFor(api, `!!document.querySelector('.live')`, 15000).catch(() => undefined)
    const busyOn = await api.eval(`!!document.querySelector('.live')`)
    await page.setInput(TA, 'STEER-1')
    await page.focusTa()
    await api.press(K.ctrlEnter)
    await sleep(1600)
    const steerRow = (await page.userRows()).some((r) => r.text.includes('STEER-1'))
    const confirmBar = await page.has('[data-testid="send-queue-confirm"]')
    const pendingBadge = await api.eval(`!!document.querySelector('.pending-badge')`)
    const stSteer = await page.status()
    // Esc 先关弹层
    await page.setInput(TA, '/')
    await sleep(300)
    const slashOpen = await page.has('[data-testid="slash-menu"]')
    await api.press(K.esc)
    await sleep(400)
    const slashClosed = (await page.has('[data-testid="slash-menu"]')) === false
    const stillBusy = await api.eval(`!!document.querySelector('.live')`)
    await api.press(K.esc)
    await sleep(1500)
    const stStop = await page.status()
    const pausedBanner = await page.has('[data-testid="queue-paused-banner"]')
    await shot('busy-stop')
    ledger.rec('BUSY-1', '忙时 Ctrl+Enter 引导入队（不打断）+ Esc 先关弹层再停回合 + 停后队列暂停横幅', busyOn && steerRow && confirmBar === false && pendingBadge === true && slashOpen && slashClosed && stillBusy === true && (stStop ?? '').includes('停止') && pausedBanner === true, {
      busyOn,
      steerRow,
      sendQueueConfirmBar: confirmBar,
      pendingBadge,
      statusAfterSteer: stSteer,
      slashOpen,
      slashClosed,
      stillBusyAfterFirstEsc: stillBusy,
      statusAfterStop: stStop,
      queuePausedBanner: pausedBanner,
    })
  }

  // ── C5-3 /compact 在长会话上真跑通（S-other 只有 2 回合 → NORANGE fail-visible 是对的） ────
  if (want('C5')) {
    await page.openSession('ws', 'S-main')
    const before = readFileSync(chainPath(ws, 'S-main'), 'utf8')
    await page.setInput(TA, '')
    await page.focusTa()
    await api.insertText('/compact')
    await sleep(300)
    // P3：长会话上 /compact 菜单项不得置灰（预检判可压缩）
    const longCompactItem = await api.eval(`(() => { const b = document.querySelector('[data-testid="slash-item-compact"]'); return b ? { ariaDisabled: b.getAttribute('aria-disabled'), cls: b.className, text: (b.textContent || '').trim() } : null })()`)
    await api.press(K.enter)
    await waitFor(api, `(document.querySelector('.status')?.textContent ?? '').includes('历史已压缩')`, 20000)
    const stCompact2 = await page.status()
    const after = readFileSync(chainPath(ws, 'S-main'), 'utf8')
    const appendOnly = after.startsWith(before)
    const appended = after.slice(before.length).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    const compactEv = appended[0]
    const payload = compactEv?.payload ?? null
    // 重开才看得到压缩行（压缩是投影语义——落链后需重新投影）
    await page.openSession('ws', 'S-other')
    await page.openSession('ws', 'S-main')
    const line = await api.eval(`[...document.querySelectorAll('.chat-scroll .line')].map((e) => e.textContent).filter((t) => t.includes('历史已压缩'))`)
    // P1：压缩行升级为可展开分隔条（计数文案取 payload + 点击展开摘要 + 展开全文）
    // 链上可能已有自动压缩事件（发送触发 threshold）——选最新一条（= 本次 /compact 追加）验证
    const dividerBefore = await api.eval(`(() => {
      const all = [...document.querySelectorAll('[data-testid="compact-divider"]')];
      const d = all[all.length - 1];
      if (!d) return null;
      const r = d.getBoundingClientRect(); const cr = document.querySelector('.chat-scroll')?.getBoundingClientRect();
      d.scrollIntoView({ block: 'center' });
      return {
        count: all.length,
        text: (d.querySelector('.compact-label')?.textContent ?? '').trim(),
        title: d.getAttribute('title'),
        toggle: d.querySelector('[data-testid="compact-toggle"]')?.textContent ?? null,
        summaryOpen: !!d.querySelector('[data-testid="compact-summary"]'),
        w: Math.round(r.width),
        ratio: cr && cr.width ? +(r.width / cr.width).toFixed(2) : null,
      };
    })()`)
    await sleep(250)
    await api.eval(`(() => { const all = [...document.querySelectorAll('[data-testid="compact-divider"]')]; all[all.length - 1]?.querySelector('[data-testid="compact-toggle"]')?.click(); })()`)
    await sleep(350)
    const dividerOpen = await api.eval(`(() => {
      const s = document.querySelector('[data-testid="compact-summary"]'); const m = document.querySelector('[data-testid="compact-summary-more"]');
      if (!s) return null;
      const t = s.textContent || '';
      const cs = getComputedStyle(s);
      const all = [...document.querySelectorAll('[data-testid="compact-divider"]')];
      return { summaryLen: t.length, summaryHead: t.slice(0, 120), previewEndsEllipsis: t.endsWith('…'), whiteSpace: cs.whiteSpace, maxHeight: cs.maxHeight, moreVisible: !!m, moreText: m ? m.textContent : null, toggleText: all[all.length - 1]?.querySelector('[data-testid="compact-toggle"]')?.textContent ?? null };
    })()`)
    await shot('c5-compact-open')
    let dividerFull = null
    if (dividerOpen?.moreVisible) {
      await api.clickSel('[data-testid="compact-summary-more"]')
      await sleep(300)
      dividerFull = await api.eval(`(() => {
        const s = document.querySelector('[data-testid="compact-summary"]'); const m = document.querySelector('[data-testid="compact-summary-more"]');
        if (!s) return null;
        const t = s.textContent || '';
        return { summaryLen: t.length, summaryTail: t.slice(-60), moreText: m ? m.textContent : null };
      })()`)
    }
    const expectedCounts = `折叠 ${payload?.compactedTurns} 回合 / ${payload?.compactedEvents} 条事件`
    const dividerOk = dividerBefore !== null && dividerBefore.text.includes('历史已压缩：') && dividerBefore.text.includes(expectedCounts) && (dividerBefore.title ?? '').includes('seq=') && (dividerBefore.toggle ?? '').includes('查看摘要') && dividerBefore.summaryOpen === false && (dividerBefore.ratio ?? 0) >= 0.85
    const openOk = dividerOpen !== null && dividerOpen.summaryLen > 0 && dividerOpen.summaryHead.includes('[会话压缩摘要]') && dividerOpen.previewEndsEllipsis === true && dividerOpen.whiteSpace === 'pre-wrap' && dividerOpen.maxHeight !== 'none' && dividerOpen.moreVisible === true && (dividerOpen.moreText ?? '').includes('展开全文') && (dividerOpen.toggleText ?? '').includes('收起摘要')
    const fullOk = dividerFull !== null && dividerFull.summaryLen > (dividerOpen?.summaryLen ?? 0) && (dividerFull.moreText ?? '').includes('收起全文')
    ledger.rec('C5-3', '长会话 /compact 真跑通（append-only 落 compact 事件 + 状态明示 + 重开后可展开压缩分隔条：计数文案/摘要预览/全文展开）', (stCompact2 ?? '').includes('历史已压缩') && appendOnly && appended.length === 1 && compactEv?.kind === 'compact' && (payload?.compactedEvents ?? 0) > 0 && (payload?.compactedUpTo ?? 0) > 0 && typeof payload?.summary === 'string' && payload.summary.length > 0 && line.length >= 1 && line.some((t) => t.includes(expectedCounts)) && longCompactItem !== null && longCompactItem.ariaDisabled === null && !(longCompactItem.cls ?? '').includes('slash-blocked') && dividerOk && openOk && fullOk, {
      status: stCompact2,
      parentAppendOnly: appendOnly,
      appendedKinds: appended.map((e) => e.kind),
      compactPayload: { compactedUpTo: payload?.compactedUpTo, compactedEvents: payload?.compactedEvents, compactedTurns: payload?.compactedTurns, summaryHead: (payload?.summary ?? '').slice(0, 120) },
      longCompactItem,
      expectedCounts,
      dividerBefore,
      dividerOpen,
      dividerFull,
      dividerOk,
      openOk,
      fullOk,
      linesAfterReopen: line,
    })
  }
}