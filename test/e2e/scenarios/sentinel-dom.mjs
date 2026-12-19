// 真 DOM 哨兵场景（补批 B §7 抓出的三类单测盲区）：
//  - DOM-1/2：真实会话「默认策略逐卡放行叙事行」下工具段成组 + 组头几何可见（防 §7-1 / §7-5 回退）
//  - DOM-3：Markdown 渲染后真 DOMPurify 结果（注入不生效 / 属性保留 data-lang / 任务项与普通项区分；防 §7-2 §7-3 §7-4 回退）
//  - DOM-4：应用外壳关键容器的可见性 / 几何哨兵（getBoundingClientRect + checkVisibility）
import { sleep } from '../harness/cdp.mjs'
import { expectVisible } from '../harness/assert.mjs'
import { K, TA } from '../harness/page.mjs'

export const id = 'sentinel-dom'
export const title = '真 DOM 哨兵（消毒金样 / 策略叙事行分组 / 可见性几何）'

export async function run(ctx) {
  const { api, page, ledger, shot, waitSoft: waitFor } = ctx

  // ── DOM-1/2 策略放行叙事行 → 工具段成组 ──
  await page.openSession('ws', 'S-sentinel')
  await waitFor(api, `!!document.querySelector('.chat-scroll [data-seq]')`, 12000)
  await sleep(600)
  const geom = await api.eval(`(() => {
    const g = document.querySelector('.tool-group');
    const head = g?.querySelector('.tg-head');
    const r = g?.getBoundingClientRect(); const hr = head?.getBoundingClientRect();
    const cs = g ? getComputedStyle(g) : null;
    return {
      exists: !!g,
      open: !!g?.classList.contains('open'),
      headText: (head?.textContent || '').trim(),
      groupRect: r ? { w: Math.round(r.width), h: Math.round(r.height) } : null,
      headRect: hr ? { w: Math.round(hr.width), h: Math.round(hr.height) } : null,
      flexShrink: cs?.flexShrink ?? null,
      headVisible: !!head && (head.checkVisibility ? head.checkVisibility() : hr.height > 0),
    };
  })()`)
  await shot('sentinel-group')
  ledger.rec('DOM-1', '真实会话（默认策略逐卡放行叙事行）→ 工具段成组且组头几何可见（防 §7-1 / §7-5；P4 组头文案分隔）', geom.exists && geom.open === false && geom.headText === '▸ 查阅 3 项 · 3 张' && geom.groupRect.h >= 24 && geom.headRect.h >= 24 && geom.headRect.w >= 120 && geom.flexShrink === '0' && geom.headVisible, geom)

  await api.clickSel('[data-testid="tool-group-toggle"]')
  await sleep(450)
  const opened = await api.eval(`(() => {
    const g = document.querySelector('.tool-group');
    const cards = [...g.querySelectorAll('.toolcard')].map((c) => ({ h: Math.round(c.getBoundingClientRect().height), w: Math.round(c.getBoundingClientRect().width) }));
    const lines = [...g.querySelectorAll('.line')].filter((e) => (e.textContent || '').includes('授权决策'));
    const outside = [...document.querySelectorAll('.chat-scroll .line')].filter((e) => !e.closest('.tool-group') && (e.textContent || '').includes('授权决策'));
    return { open: g.classList.contains('open'), n: cards.length, allVisible: cards.every((c) => c.h > 8 && c.w > 40), authzInGroup: lines.length, authzOutside: outside.length };
  })()`)
  await shot('sentinel-group-open')
  ledger.rec('DOM-2', '点开工具组：3 张工具卡全部展开、3 条策略放行叙事行在组内（组外 0）、几何非零', opened.open && opened.n === 3 && opened.allVisible && opened.authzInGroup === 3 && opened.authzOutside === 0, opened)

  // ── DOM-3 真 DOM 消毒 / Markdown 渲染 ──
  await page.setInput(TA, 'MD')
  await page.focusTa()
  await api.press(K.enter)
  await waitFor(api, `[...document.querySelectorAll('.chat-scroll .msg.agent')].some((b) => (b.textContent || '').includes('END-MD'))`, 15000)
  await sleep(500)
  const dom = await api.eval(`(() => {
    const b = [...document.querySelectorAll('.chat-scroll .msg.agent')].reverse().find((x) => (x.textContent || '').includes('END-MD'));
    if (!b) return { found: false };
    const bubble = b.querySelector('.bubble') ?? b;
    const anchors = [...bubble.querySelectorAll('a')].map((a) => ({ href: a.getAttribute('href'), text: a.textContent.trim().slice(0, 24) }));
    const normalLi = [...bubble.querySelectorAll('li:not(.task-item)')].map((li) => getComputedStyle(li).listStyleType);
    return {
      found: true,
      xss: typeof window.__xss === 'undefined' ? null : window.__xss,
      scripts: bubble.querySelectorAll('script').length,
      inlineHandlers: bubble.querySelectorAll('[onerror],[onclick],[onload]').length,
      jsHref: anchors.filter((a) => /^javascript:/i.test(a.href || '')).length,
      anchors,
      table: bubble.querySelectorAll('table').length,
      codeLang: bubble.querySelector('pre code')?.getAttribute('data-lang') ?? null,
      taskItems: bubble.querySelectorAll('li.task-item').length,
      checkboxes: bubble.querySelectorAll('input[type=checkbox]').length,
      normalLi,
      bubbleH: Math.round(bubble.getBoundingClientRect().height),
    };
  })()`)
  await shot('sentinel-md')
  ledger.rec('DOM-3', 'Markdown 真 DOM 消毒（注入不生效 / 死链摘除 / data-lang 保留 / 任务项与普通项分样式）', dom.found === true && dom.xss === null && dom.scripts === 0 && dom.inlineHandlers === 0 && dom.jsHref === 0 && dom.table === 1 && dom.codeLang === 'ts' && dom.taskItems === 2 && dom.normalLi.length >= 1 && dom.normalLi.every((t) => t !== 'none') && dom.bubbleH > 100, dom)

  // ── DOM-4 外壳关键容器可见性（expectVisible 几何助手） ──
  const shell = []
  for (const s of ['.ws-group', '.chat-scroll', '.chat-input textarea', '.item.sess.sel']) {
    shell.push(await expectVisible(api, s, { minW: s.includes('textarea') ? 120 : 20, minH: s.includes('textarea') ? 20 : 8 }))
  }
  ledger.rec('DOM-4', '外壳关键容器可见性几何哨兵（侧栏 / 消息流 / 输入框 / 选中会话行）', shell.every((r) => r.ok), { shell })
}