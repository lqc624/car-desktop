// 自主 Agent：列待办后自然收尾 → 自动续段 → 真实工具执行 → 待办全部完成。
// 验证真实 renderer / IPC / host / FIFO / OpenAI 兼容流，不用 DOM 注入伪造结果。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, waitFor } from '../harness/cdp.mjs'
import { TA } from '../harness/page.mjs'

export const id = 'agent-continuation'
export const title = '自主 Agent：自动续跑、待办推进、思考与工具过程可见'

export async function run(ctx) {
  const { api, page, ledger, shot, ws } = ctx
  await page.openSession('ws', 'S-other')
  await api.clickSel('[title="在此工作区新建会话"]')
  await waitFor(api, `/会话 \\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}/.test(document.querySelector('.item.sess.sel')?.textContent || '') && document.querySelectorAll('.chat-scroll .msg.user').length === 0`, 10000)
  await page.setInput(TA, 'AGENT-PLAN：达到步数边界后续跑')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.agent')].some((e) => (e.textContent || '').includes('AGENT-DONE'))`, 20000)
  await sleep(700)
  // 0.28：待办面板缺省收起（浮动停靠坞的头）——先记缺省态，再点开核对明细
  const todoDefaultClosed = await api.eval(`(() => { const t = document.querySelector('[data-testid="todo-panel"]'); return !!t && !t.querySelector('.sp-body') })()`)
  await api.clickSel('[data-testid="todo-panel"] .sp-head')
  await sleep(250)
  // CR-2 可读进度（设计 §6.11）：检查点行取代「自动续跑：… → T12」旧文案；续轮 user 事件 = 段内细分隔线（不出气泡）；
  // 多轮 Run 归一个视觉段（段头）；紧随续轮的 max-steps 收口不出失败块（断点改判）
  const dom = await api.eval(`(() => {
    const scroll = document.querySelector('.chat-scroll')
    const text = scroll?.textContent ?? ''
    const todo = document.querySelector('[data-testid="todo-panel"]')
    const thinks = [...document.querySelectorAll('[data-testid^="think-block-"]')]
    const checkpoints = [...document.querySelectorAll('[data-testid="run-checkpoint"]')]
    const dividers = [...document.querySelectorAll('[data-testid="run-divider"]')]
    const heads = [...document.querySelectorAll('[data-testid="run-head"]')]
    return {
      checkpoint: checkpoints.length === 2 && text.includes('✓ 检查点') && text.includes('✓ 连续执行完成'),
      checkpointOutcomes: checkpoints.map((e) => e.dataset.outcome),
      checkpointText: checkpoints.map((e) => e.textContent),
      divider: dividers.length === 1 && (dividers[0]?.textContent ?? '').includes('第 2 轮'),
      dividerText: dividers.map((e) => e.textContent),
      head: heads.length === 1 && (heads[0]?.textContent ?? '').startsWith('已完成 · 第 2 轮'),
      headText: heads.map((e) => e.textContent),
      userBubbles: scroll?.querySelectorAll('.msg.user').length ?? 0,
      resumedException: scroll?.querySelectorAll('.turn-failed').length === 0,
      legacyText: text.includes('自动续跑：达到单回合步数上限'),
      done: text.includes('AGENT-DONE'),
      read: false, // 链上 fs_read 在下方 firstEvents 独立核对，不把 Node 变量带进浏览器表达式
      todoOpen: !!todo?.querySelector('.sp-body'),
      todoRows: todo?.querySelectorAll('.todo-row.done').length ?? 0,
      thinks: thinks.length,
      thinkOpen: thinks.length > 0 && thinks.every((e) => !!e.querySelector('.think-body')),
      queueLeft: document.querySelectorAll('.pending-badge').length,
      failed: text.includes('自动续跑已停止'),
      statusText: document.querySelector('.status')?.textContent ?? null,
    }
  })()`)
  await shot('agent-continuation-done')
  const firstSid = await page.openId()
  const firstEvents = readFileSync(join(ws, '.car', 'sessions', firstSid + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const firstScheduled = firstEvents.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation' && e.payload?.outcome === 'scheduled')
  const firstStopped = firstEvents.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation' && e.payload?.outcome === 'stopped')
  const firstFinished = firstEvents.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation' && e.payload?.outcome === 'finished')
  const firstTurns = firstEvents.filter((e) => e.kind === 'turnEnd' && !e.turnId.startsWith('authz:'))
  ledger.rec('AGENT-2', '续跑真实读取文件并完成（max-steps → completed）', dom.done && firstEvents.some((e) => e.kind === 'toolCall' && e.turnId === 'T2' && e.payload?.tool === 'fs_read' && e.payload?.args?.path === 'a.txt') && firstTurns.length === 2 && firstTurns[0].meta?.detail === 'max-steps' && firstTurns[1].meta?.reason === 'completed', { dom, turns: firstTurns.map((e) => ({ turnId: e.turnId, reason: e.meta?.reason })) })
  ledger.rec('AGENT-5', '续跑完成后待办全 done、无 stopped / 遗留待执行', dom.todoRows === 2 && firstStopped.length === 0 && !dom.failed && dom.queueLeft === 0, { dom, firstStopped })
  ledger.rec('AGENT-6', 'CR-2 可读进度：检查点行 + Run 收口行（链上 finished 叙事）、续轮细分隔线不出气泡、段头、断点改判不出失败块', dom.checkpoint && dom.divider && dom.head && dom.userBubbles === 1 && dom.resumedException && !dom.legacyText && firstFinished.length === 1, { dom, firstFinished: firstFinished.map((e) => e.payload?.progress) })
  ledger.rec('AGENT-7', 'CR-2：段头 / 检查点行 / 细分隔线的屏面数字 = 链上末检查点', dom.headText[0]?.includes(`第 ${firstFinished[0]?.payload?.round} 轮`) && dom.headText[0]?.includes(`${firstFinished[0]?.payload?.progress?.stepsTotal} 步`) && dom.checkpointText[1]?.includes(`${firstFinished[0]?.payload?.progress?.stepsTotal} 步`) && dom.checkpointText[0]?.includes(`第 ${firstScheduled[0]?.payload?.progress?.stepsTotal} 步`), { dom, scheduledProgress: firstScheduled[0]?.payload?.progress, finishedProgress: firstFinished[0]?.payload?.progress })
  // CR-3 修「顶部状态条滞后」：续轮中途的 max-steps 收口由 scheduled 叙事承接——失败状态条不上屏 / 被取消（.status 不含「回合中止」）
  ledger.rec('AGENT-10', 'CR-3 修：续轮中途的 max-steps 收口不挂失败状态条（.status 不含「回合中止」；失败块仍由 R4 改判不出）', dom.resumedException && !String(dom.statusText ?? '').includes('回合中止'), { statusText: dom.statusText })
  await api.clickSel('[title="在此工作区新建会话"]')
  await waitFor(api, `/会话 \\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}/.test(document.querySelector('.item.sess.sel')?.textContent || '') && document.querySelectorAll('.chat-scroll .msg.user').length === 0`, 10000)
  await page.setInput(TA, 'AGENT：正常连续工具环')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.agent')].some((e) => (e.textContent || '').includes('AGENT-PLAN-ONLY'))`, 20000)
  const normalDom = await api.eval(`(() => { const t = document.querySelector('.chat-scroll')?.textContent ?? ''; return { done: t.includes('AGENT-PLAN-ONLY'), thinking: document.querySelectorAll('.think-body').length } })()`)
  await sleep(500)
  await shot('agent-normal-no-extra-continuation')
  const sid = await page.openId()
  const events = readFileSync(join(ws, '.car', 'sessions', sid + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const scheduled = events.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation' && e.payload?.outcome === 'scheduled')
  const stopped = events.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation' && e.payload?.outcome === 'stopped')
  const turns = events.filter((e) => e.kind === 'turnEnd' && !e.turnId.startsWith('authz:'))
  const checks = {
    auto: dom.auto && scheduled.length === 1 && scheduled[0].payload.reason === 'max-steps',
    executed: normalDom.done && turns.length === 1 && turns[0].meta?.reason === 'completed',
    todo: dom.todoOpen && dom.todoRows >= 0,
    todoDefaultClosed,
    thinking: dom.thinks >= 2 && dom.thinkOpen,
    bounded: scheduled.length === 0 && stopped.length === 0 && !dom.failed && dom.queueLeft === 0,
  }
  ledger.rec('AGENT-2B', '独立正常工具环完成且不额外续段（零 continuation）', checks.executed && checks.bounded, { dom, scheduled, stopped, turns: turns.map((e) => ({ turnId: e.turnId, reason: e.meta?.reason })) })
  ledger.rec('AGENT-3', '待办面板缺省收起（0.28 浮动停靠坞的头）；点开可见过程（具体行以链上最后一次 todo_write 为准）', checks.todo && checks.todoDefaultClosed === true, { dom })
  ledger.rec('AGENT-4', '思考原文块默认展开，执行过程不只显示一问一答', checks.thinking, { dom })
  ledger.rec('AGENT-5', '自动续跑有界：完成即停，无 stopped / 遗留待执行', checks.bounded, { dom, stopped })

  // ── CR-3 收尾与恢复（§6.8 收尾轮 / §6.11 R7 收口汇总 / R9 止损动作条 / §6.2.2【继续执行】）──
  // 设置：轮次上限 1、检查点间隔 1（一步即步数边界）→ 天然触发「预算止损 → 收尾轮 → stopped 带动作条」
  const saved = await api.eval(`window.car.continuationSettingsGet()`)
  const changed = await api.eval(`window.car.continuationSettingsSet({ budget: { maxRounds: 1, checkpointEverySteps: 1 }, wrapup: true })`)
  await api.clickSel('[title="在此工作区新建会话"]')
  await waitFor(api, `/会话 \\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}/.test(document.querySelector('.item.sess.sel')?.textContent || '') && document.querySelectorAll('.chat-scroll .msg.user').length === 0`, 10000)
  await page.setInput(TA, 'AGENT-WRAPUP：达到预算边界后收尾')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  await waitFor(api, `document.querySelectorAll('.chat-scroll [data-testid="run-stop"]').length === 1 && document.querySelectorAll('.chat-scroll [data-testid="run-wrapup"]').length === 1 && (document.querySelector('.chat-scroll')?.textContent ?? '').includes('AGENT-WRAPUP-DONE')`, 25000)
  await sleep(600)
  const wrapDom = await api.eval(`(() => {
    const scroll = document.querySelector('.chat-scroll')
    const text = scroll?.textContent ?? ''
    const wrapups = [...scroll.querySelectorAll('[data-testid="run-wrapup"]')]
    const stops = [...scroll.querySelectorAll('[data-testid="run-stop"]')]
    const actions = [...scroll.querySelectorAll('[data-testid="run-stop-actions"]')]
    const dividers = [...scroll.querySelectorAll('[data-testid="run-divider"]')]
    const heads = [...scroll.querySelectorAll('[data-testid="run-head"]')]
    return {
      wrapupCount: wrapups.length,
      wrapupText: wrapups[0]?.textContent ?? '',
      wrapupSummaryToggle: !!wrapups[0]?.querySelector('[data-testid="run-summary-toggle"]'),
      stopCount: stops.length,
      stopText: stops[0]?.textContent ?? '',
      stopCode: stops[0]?.dataset.code,
      stopAtTail: stops[0]?.dataset.atTail,
      actionsCount: actions.length,
      actionLabels: actions[0] ? [...actions[0].querySelectorAll('button')].map((b) => (b.textContent ?? '').trim()) : [],
      dividerCount: dividers.length,
      dividerSources: dividers.map((d) => d.dataset.source),
      dividerText: dividers.map((d) => d.textContent),
      headText: heads.map((h) => h.textContent),
      headState: heads.map((h) => h.dataset.state),
      userBubbles: scroll?.querySelectorAll('.msg.user').length ?? 0,
      closeLabels: scroll?.querySelectorAll('[data-testid="run-close-label"]').length ?? 0,
      failed: text.includes('自动续跑已停止'),
      done: text.includes('AGENT-WRAPUP-DONE'),
      statusText: document.querySelector('.status')?.textContent ?? null,
    }
  })()`)
  await api.eval(`(() => { const b = document.querySelector('.chat-scroll [data-testid="run-stop"] [data-testid="run-summary-toggle"]'); if (b) b.click(); return !!b })()`)
  await sleep(250)
  const summaryText = await api.eval(`document.querySelector('.chat-scroll [data-testid="run-stop"] [data-testid="run-summary"]')?.textContent ?? ''`)
  await shot('agent-wrapup-stop-bar')
  const sid2 = await page.openId()
  const wrapEvents = readFileSync(join(ws, '.car', 'sessions', sid2 + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const conts2 = wrapEvents.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation')
  const wrapUsers = wrapEvents.filter((e) => e.kind === 'user' && e.meta?.source === 'wrapup')
  const wrapNarr = conts2.find((e) => e.payload?.outcome === 'wrapup')
  const stopNarr = conts2.find((e) => e.payload?.outcome === 'stopped')
  const turns2 = wrapEvents.filter((e) => e.kind === 'turnEnd' && !e.turnId.startsWith('authz:'))
  ledger.rec('AGENT-8', 'CR-3 收尾轮：预算止损 → 追加收尾轮（提示词以「[收尾说明」开头）→ stopped 带原因码与收口汇总；收尾行 / 收尾分隔线 / 段头「已止损」上屏', changed?.wrapup === true && wrapDom.wrapupCount === 1 && wrapDom.wrapupText.includes('收尾轮 · 第 2 轮：连续执行已自动停止——已达到连续执行的轮次上限（1/1 轮）') && wrapDom.wrapupText.includes('不再自动续轮') && wrapDom.wrapupSummaryToggle && wrapDom.stopCount === 1 && wrapDom.stopCode === 'budget-rounds' && wrapDom.stopText.includes('自动续跑已停止（预算触达）：已达到连续执行的轮次上限（1/1 轮）（需要时手动继续）') && wrapDom.dividerCount === 1 && wrapDom.dividerSources[0] === 'wrapup' && wrapDom.dividerText[0].includes('收尾说明（连续执行已自动停止，其后不再自动续轮）') && wrapDom.headState[0] === '已止损' && wrapDom.headText[0].includes('第 2 轮') && wrapDom.userBubbles === 1 && wrapDom.done && turns2.length === 2 && turns2[0].meta?.detail === 'max-steps' && turns2[1].meta?.reason === 'completed' && wrapUsers.length === 1 && String(wrapUsers[0].payload).startsWith('[收尾说明') && wrapUsers[0].meta?.round === 2 && wrapNarr?.payload?.code === 'budget-rounds' && wrapNarr?.payload?.cause === 'max-steps' && stopNarr?.payload?.code === 'budget-rounds' && stopNarr?.payload?.round === 2 && stopNarr?.payload?.summary?.byTool?.fs_read === 1 && stopNarr?.payload?.summary?.verified === 0, { wrapDom, summaryText, conts: conts2.map((e) => ({ outcome: e.payload?.outcome, code: e.payload?.code, runId: e.payload?.runId, round: e.payload?.round })), turns: turns2.map((e) => ({ turnId: e.turnId, reason: e.meta?.reason, detail: e.meta?.detail })) })
  ledger.rec('AGENT-8B', 'CR-3 收口汇总（R7）：查看汇总展开事实（工具调用 / 用量 / 失败汇总 / 验证证据——最后写入之后无成功测试命令 = 无独立验证证据）；收口行不带完成标注', wrapDom.actionsCount === 1 && wrapDom.actionLabels.join(',') === '继续执行,调整预算,停止' && wrapDom.stopAtTail === 'true' && wrapDom.closeLabels === 0 && summaryText.includes('工具调用 1：fs_read 1') && summaryText.includes('用量 in 0 / out 0（0 次请求）') && summaryText.includes('失败汇总：无工具失败、无授权被拒') && summaryText.includes('验证证据：链上没有独立验证证据（没有成功退出的测试命令）'), { summaryText, wrapDom })
  ledger.rec('AGENT-10B', 'CR-3 修：止损收口（wrapup 承接）后 .status 不含「回合中止」（延迟窗内被收尾叙事取消）', !String(wrapDom.statusText ?? '').includes('回合中止'), { statusText: wrapDom.statusText })

  // 【继续执行】= 发一条固定短消息开新 Run（预算重新计算）：新 Run 同样走「止损 → 收尾轮」，原 Run 叙事不改写
  const contClick = await api.clickSel('[data-testid="run-stop-continue"]')
  await waitFor(api, `document.querySelectorAll('.chat-scroll [data-testid="run-stop"]').length === 2 && document.querySelectorAll('.chat-scroll [data-testid="run-wrapup"]').length === 2 && document.querySelectorAll('.chat-scroll .msg.user').length === 2 && (document.querySelector('.chat-scroll')?.textContent ?? '').split('AGENT-WRAPUP-DONE').length >= 3`, 25000)
  await sleep(600)
  const afterDom = await api.eval(`(() => {
    const scroll = document.querySelector('.chat-scroll')
    const stops = [...scroll.querySelectorAll('[data-testid="run-stop"]')]
    const actions = [...scroll.querySelectorAll('[data-testid="run-stop-actions"]')]
    const bubbles = [...scroll.querySelectorAll('.msg.user .bubble')].map((b) => (b.textContent ?? '').slice(0, 12))
    return {
      stopCount: stops.length,
      stopAtTail: stops.map((s) => s.dataset.atTail),
      stopSeq: stops.map((s) => s.dataset.seq),
      actionsVisible: actions.length,
      actionsHostSeq: actions[0]?.closest('[data-testid="run-stop"]')?.dataset.seq ?? null,
      bubbles,
    }
  })()`)
  await shot('agent-continue-new-run')
  const events3 = readFileSync(join(ws, '.car', 'sessions', sid2 + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const conts3 = events3.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation')
  const userT3 = events3.find((e) => e.kind === 'user' && String(e.payload ?? '').startsWith('[继续执行]'))
  const runs3 = [...new Set(conts3.map((e) => e.payload?.runId))]
  const stops3 = conts3.filter((e) => e.payload?.outcome === 'stopped')
  const wraps3 = conts3.filter((e) => e.payload?.outcome === 'wrapup')
  ledger.rec('AGENT-9', 'CR-3【继续执行】：用户动作 = 一条固定短消息（真实 user 事件、无 meta.source）→ 开新 Run（新 runId、预算重新计算）；原 Run 叙事不改写；动作条只留链尾一条', contClick?.ok === true && afterDom.stopCount === 2 && afterDom.stopAtTail.join(',') === 'false,true' && afterDom.actionsVisible === 1 && afterDom.actionsHostSeq === afterDom.stopSeq[1] && afterDom.bubbles.length === 2 && afterDom.bubbles[1].startsWith('[继续执行]') && String(userT3?.payload ?? '').startsWith('[继续执行] 按上一轮的收尾说明继续') && userT3?.meta?.source === undefined && runs3.length === 2 && runs3[0] === 'T1' && runs3[1] === 'T3' && wraps3.map((e) => e.payload.runId).join(',') === 'T1,T3' && stops3.map((e) => e.payload.runId).join(',') === 'T1,T3' && conts3.filter((e) => e.payload?.runId === 'T1').length === 2 && conts3.filter((e) => e.payload?.runId === 'T3').length === 2 && stops3.every((e) => e.payload?.code === 'budget-rounds' && e.payload?.round === 2), { afterDom, conts: conts3.map((e) => ({ outcome: e.payload?.outcome, runId: e.payload?.runId, round: e.payload?.round, code: e.payload?.code })) })
  // 还原设置：后续场景 / 之后的台本仍按出厂值（16 轮 / 检查点 32 / 收尾轮开）
  await api.eval(`window.car.continuationSettingsSet(${JSON.stringify({ budget: { maxRounds: saved.budget.maxRounds, checkpointEverySteps: saved.budget.checkpointEverySteps }, wrapup: saved.wrapup })})`)

  // CR-3 修反例（AGENT-11）：没被驱动器承接的失败（白名单外 error）照 0.23.1 仍上失败状态条 + 失败块（无续段叙事 / 无止损行）
  await api.clickSel('[title="在此工作区新建会话"]')
  await waitFor(api, `/会话 \\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}/.test(document.querySelector('.item.sess.sel')?.textContent || '') && document.querySelectorAll('.chat-scroll .msg.user').length === 0`, 10000)
  await page.setInput(TA, 'FAIL：触发一次不可重试的失败（状态条面）')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  let failDom = null
  try {
    await waitFor(api, `(document.querySelector('.status')?.textContent ?? '').includes('回合失败') && document.querySelectorAll('.chat-scroll .turn-failed').length >= 1`, 25000)
    await sleep(400)
    failDom = await api.eval(`(() => ({ status: document.querySelector('.status')?.textContent ?? null, failedBlock: document.querySelectorAll('.chat-scroll .turn-failed').length, stopRow: document.querySelectorAll('.chat-scroll [data-testid="run-stop"]').length }))()`)
  } catch { /* 下面的 ledger.rec 记 FAIL */ }
  const failSid = await page.openId()
  const failEvents = readFileSync(join(ws, '.car', 'sessions', failSid + '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const failNarr = failEvents.filter((e) => e.kind === 'system' && e.payload?.type === 'turn/continuation')
  ledger.rec('AGENT-11', 'CR-3 修反例：没被驱动器承接的失败（白名单外 error）照 0.23.1 仍上失败状态条 + 失败块（无续段叙事 / 无止损行）', !!failDom && failDom.stopRow === 0 && failNarr.length === 0 && failDom.failedBlock >= 1 && (failDom.status ?? '').includes('回合失败'), { failDom, narr: failNarr.length })
}
