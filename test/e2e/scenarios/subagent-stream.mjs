// 0.32.0 翻案⑧：子代理后台输出流——子代理在后台跑时，子链对话视图实时跟随（不用刷新）/ 上翻暂停与回到最新 /
// 收口转徽标；任务面板子代理行尾部输出（末行 + 计数）；父会话消息流不被子链内容污染；面板「活跃 N」收口回落。
// 依赖假模型台本：BGSTREAM（父：派生 SA-SUB 后收口）· BGCHILD（子：两轮慢速长文本 + fs_read，约 4s）。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'
import { TA } from '../harness/page.mjs'

export const id = 'subagent-stream'
export const title = '0.32.0：子代理后台输出流'

const CHILD = 'SA-SUB'

const chainInfo = (api) =>
  api.eval(`(() => { const v = document.querySelector('[data-testid="chain-view"]'); if (!v) return null; const body = v.querySelector('[data-testid="chain-body"]'); return { mode: v.getAttribute('data-mode'), badge: v.querySelector('[data-testid="chain-live-badge"]')?.textContent ?? '', latest: !!v.querySelector('[data-testid="chain-live-latest"]'), streamBubble: !!v.querySelector('[data-testid="chain-stream-bubble"]'), streamText: v.querySelector('[data-testid="chain-stream-bubble"]')?.textContent?.length ?? 0, agentMsgs: v.querySelectorAll('.chain-msg.agent').length, agentFirst: [...v.querySelectorAll('.chain-msg.agent')].some((m) => (m.textContent || '').includes('子代理过程第 1 段')), agentConclusion: [...v.querySelectorAll('.chain-msg.agent')].some((m) => (m.textContent || '').includes('子代理结论行：后台调研完成。')), rows: body?.querySelectorAll('.chain-msg,.chain-tool,.chain-line,.chain-think').length ?? 0, textLen: (body?.textContent ?? '').length, scrollTop: body?.scrollTop ?? -1, scrollHeight: body?.scrollHeight ?? -1, clientHeight: body?.clientHeight ?? -1, text: (body?.textContent ?? '').slice(-400) } })()`)

export async function run(ctx) {
  const { api, page, ledger, shot, ws } = ctx

  // ── 准备：新会话 + 发送 BGSTREAM ──
  await page.openSession('ws', 'S-other')
  await api.clickSel('[title="在此工作区新建会话"]')
  await waitFor(api, `/会话 \\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}/.test(document.querySelector('.item.sess.sel')?.textContent || '') && document.querySelectorAll('.chat-scroll .msg.user').length === 0`, 10000)
  await page.setInput(TA, 'BGSTREAM：派生后台子代理并继续输出')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  // subagent_spawn 走 M3 授权门：批准本次
  await waitFor(api, `[...document.querySelectorAll('[data-testid="authz-card"]')].some((c) => c.textContent.includes('subagent_spawn'))`, 15000)
  const approved = await api.eval(`(() => { const c = [...document.querySelectorAll('[data-testid="authz-card"]')].find((x) => x.textContent.includes('subagent_spawn')); const b = [...c.querySelectorAll('button')].find((x) => x.textContent.includes('批准本次')); if (!b) return false; b.click(); return true })()`)
  await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.agent')].some((e) => (e.textContent || '').includes('BGSTREAM-DONE'))`, 15000)
  const parentSid = await page.openId()
  await sleep(150)

  // ── S-1 父回合先收口、子代理后台续跑：任务面板子代理行「运行中」（此时子链尚无落链文本 → 尾部行未出）──
  const panelExists = await api.eval(`!!document.querySelector('[data-testid="task-panel"]')`)
  if (panelExists && !(await api.eval(`!!document.querySelector('[data-testid="task-panel"] .sp-body')`))) {
    await api.clickSel('[data-testid="task-panel"] .sp-head')
    await sleep(120)
  }
  const rowNow = await api.eval(`(() => { const r = [...document.querySelectorAll('[data-testid="task-panel"] .sp-row')].find((x) => x.textContent.includes('子代理')); return r ? { cls: r.className, text: r.textContent.slice(0, 120) } : null })()`)
  const tailEarly = await api.eval(`!!document.querySelector('[data-testid="sp-tail"][data-subagent-id="${CHILD}"]')`)
  const s1 = !!approved && panelExists && rowNow !== null && rowNow.cls.includes('active') && rowNow.text.includes('运行中') && tailEarly === false
  ledger.rec('S-1', '父回合先收口（BGSTREAM-DONE 已上屏）· 子代理仍在后台跑：任务面板子代理行「运行中」· 流式阶段尚无落链文本 → 尾部行不出（事实源 = 落链 assistant，不拿增量充数）', s1, { approved, rowNow, tailEarly })
  await shot('subagent-stream-panel-running')

  // ── S-2 打开子链对话视图：实时跟随（不点刷新输出持续增长）──
  await api.clickSel('[data-testid="sp-chain-chat"]')
  await waitFor(api, `document.querySelector('[data-testid="chain-view"]')?.getAttribute('data-mode') === 'live'`, 10000)
  const live0 = await chainInfo(api)
  await sleep(600)
  const live1 = await chainInfo(api)
  await shot('subagent-stream-live')
  const s2 = live0?.badge === '实时 · 跟随中' && live1?.badge === '实时 · 跟随中' && live1.textLen > live0.textLen
  ledger.rec('S-2', '打开子代理运行中的子链视图 = 「实时 · 跟随中」；不点刷新，600ms 后屏上文本自动增长（事件 + 流式增量经推送并入）', s2, { live0, live1 })

  // ── S-3 上翻暂停跟随 + 回到最新（等流式把内容撑出滚动条）──
  await waitFor(api, `(() => { const b = document.querySelector('[data-testid="chain-body"]'); return !!b && b.scrollHeight > b.clientHeight + 80 })()`, 15000).catch(() => {})
  const canScroll = await api.eval(`(() => { const b = document.querySelector('[data-testid="chain-body"]'); if (!b) return null; b.scrollTop = 0; b.dispatchEvent(new Event('scroll')); return { sh: b.scrollHeight, ch: b.clientHeight, st: b.scrollTop } })()`)
  await sleep(200)
  const paused = await chainInfo(api)
  const latestClicked = await api.eval(`(() => { const b = document.querySelector('[data-testid="chain-live-latest"]'); if (!b) return false; b.click(); return true })()`)
  await sleep(250)
  const backLive = await chainInfo(api)
  const s3 = canScroll !== null && canScroll.sh > canScroll.ch && paused?.mode === 'paused' && paused.badge === '已暂停跟随' && paused.latest === true && latestClicked && backLive?.mode === 'live' && backLive.badge === '实时 · 跟随中' && backLive.latest === false
  ledger.rec('S-3', '上翻（滚动到顶）= 「已暂停跟随」+【回到最新】出现；点【回到最新】→ 「实时 · 跟随中」且按钮消失', s3, { canScroll, paused, latestClicked, backLive })

  // ── S-4 收口：徽标转「已收口」· 全文与落链一致 · 关闭视图 ──
  await waitFor(api, `document.querySelector('[data-testid="chain-view"]')?.getAttribute('data-mode') === 'settled'`, 30000)
  await sleep(300)
  const settled = await chainInfo(api)
  const childFile = readFileSync(join(ws, '.car', 'sessions', `${CHILD}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const chainAssistant = childFile.filter((e) => e.kind === 'assistant')
  const childBytesOk = childFile.some((e) => e.kind === 'turnEnd' && !String(e.turnId).startsWith('authz:'))
  const s4 = settled?.badge.startsWith('已收口 · ') === true
    && settled.latest === false && settled.streamBubble === false
    && settled.agentMsgs === 1 && settled.agentFirst === true && settled.agentConclusion === true
    && childBytesOk && chainAssistant.length === 1
  ledger.rec('S-4', '子代理收口 → 徽标「已收口 · 时刻」· 增量气泡清空（无第二事实源）· 实时期间屏上内容 ⊇ 落链全文', s4, { settled, childAssistant: chainAssistant.length })
  await shot('subagent-stream-settled')
  const closed = await api.eval(`(() => { const b = document.querySelector('[data-testid="chain-view"] .fv-close'); if (!b) return false; b.click(); return true })()`)
  await sleep(250)
  const gone = await api.eval(`!document.querySelector('[data-testid="chain-view"]')`)

  // ── S-5 收口后任务面板：行状态已收口 · 尾部计数「共 2 条输出」· 末行 = 结论行；父消息流无子链内容 ──
  await waitFor(api, `[...document.querySelectorAll('[data-testid="sp-tail"][data-subagent-id="${CHILD}"] .sp-tail-count')].some((e) => e.textContent === '最近 1 行 / 共 1 条输出')`, 15000)
  const rowEnd = await api.eval(`(() => { const r = [...document.querySelectorAll('[data-testid="task-panel"] .sp-row')].find((x) => x.textContent.includes('子代理')); return r ? { cls: r.className, text: r.textContent.slice(0, 140) } : null })()`)
  const tail2 = await api.eval(`(() => { const t = document.querySelector('[data-testid="sp-tail"][data-subagent-id="${CHILD}"]'); return { line: t.querySelector('.sp-tail-line')?.textContent ?? '', count: t.querySelector('.sp-tail-count')?.textContent ?? '' } })()`)
  const polluted = await api.eval(`[...document.querySelectorAll('.chat-scroll .msg.agent')].some((e) => (e.textContent || '').includes('子代理结论')) || [...document.querySelectorAll('.chat-scroll .msg.user')].some((e) => (e.textContent || '').includes('子代理结论'))`)
  const exitOnParent = readFileSync(join(ws, '.car', 'sessions', `${parentSid}.jsonl`), 'utf8').includes('"subagent/exit"')
  const s5 = closed && gone && tail2.count === '最近 1 行 / 共 1 条输出' && tail2.line.includes('子代理结论行：后台调研完成。')
    && rowEnd !== null && !rowEnd.cls.includes('active') && (rowEnd.text.includes('已收口') || rowEnd.text.includes('已汇合'))
    && !polluted && exitOnParent
  ledger.rec('S-5', '收口后任务行转「已收口·未汇合」（exit 落父链）· 尾部行出现：末行 = 结论行 + 「最近 1 行 / 共 1 条输出」· 父会话消息流无子链文本', s5, { tail2, rowEnd, polluted, exitOnParent, closed, gone })
  await shot('subagent-stream-final')
}