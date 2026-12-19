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
  await waitFor(api, `document.querySelector('.item.sess.sel')?.textContent?.includes('未命名会话') && document.querySelectorAll('.chat-scroll .msg.user').length === 0`, 10000)
  await page.setInput(TA, 'AGENT-PLAN：达到步数边界后续跑')
  await page.focusTa()
  await api.clickText('发送', '.chat-input button')
  await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.agent')].some((e) => (e.textContent || '').includes('AGENT-DONE'))`, 20000)
  await sleep(700)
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
  await api.clickSel('[title="在此工作区新建会话"]')
  await waitFor(api, `document.querySelector('.item.sess.sel')?.textContent?.includes('未命名会话') && document.querySelectorAll('.chat-scroll .msg.user').length === 0`, 10000)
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
    thinking: dom.thinks >= 2 && dom.thinkOpen,
    bounded: scheduled.length === 0 && stopped.length === 0 && !dom.failed && dom.queueLeft === 0,
  }
  ledger.rec('AGENT-2B', '独立正常工具环完成且不额外续段（零 continuation）', checks.executed && checks.bounded, { dom, scheduled, stopped, turns: turns.map((e) => ({ turnId: e.turnId, reason: e.meta?.reason })) })
  ledger.rec('AGENT-3', '待办面板默认展开（过程可见；具体行以链上最后一次 todo_write 为准）', checks.todo, { dom })
  ledger.rec('AGENT-4', '思考原文块默认展开，执行过程不只显示一问一答', checks.thinking, { dom })
  ledger.rec('AGENT-5', '自动续跑有界：完成即停，无 stopped / 遗留待执行', checks.bounded, { dom, stopped })
}
