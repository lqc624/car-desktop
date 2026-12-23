// 0.33.0 会话窗口 P0-4：首次启动（无会话打开）→ 空会话 Hero（工作区选择 + Composer；发送即新建会话并落链首条消息）。
// 文件名以 `00-` 前缀排序在首位——e2e 同一 Electron 实例多场景共享 userData，只有首个场景能见到「未打开会话」的空态。
import { sleep, waitFor } from '../harness/cdp.mjs'

export const id = 'first-run-hero'
export const title = '会话窗口 P0-4：空会话 Hero → 新建会话 + 落链首条消息'

const SQ = "const __sq = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim()"

export async function run(ctx) {
  const { api, page, ledger, shot } = ctx
  await waitFor(api, `!!document.querySelector('[data-testid="empty-session-hero"]')`, 10000)
  const hero0 = await api.eval(`(() => {
    const h = document.querySelector('[data-testid="empty-session-hero"]')
    const sel = h?.querySelector('[data-testid="hero-ws-select"]')
    return {
      present: !!h,
      hasSelect: !!sel,
      wsOptions: sel ? [...sel.options].map((o) => o.textContent) : [],
      hasInput: !!h?.querySelector('[data-testid="hero-input"]'),
      hasSend: !!h?.querySelector('[data-testid="hero-send"]'),
      hasPolicy: !!h?.querySelector('[data-testid="hero-policy"]'),
      hasModel: !!h?.querySelector('[data-testid="hero-model"]'),
      sendDisabledEmpty: h?.querySelector('[data-testid="hero-send"]')?.disabled === true,
    }
  })()`)
  await shot('p0-hero')
  await page.setInput('[data-testid="hero-input"]', 'HERO-首条消息：你好')
  await sleep(120)
  const heroSendEnabled = await api.eval(`document.querySelector('[data-testid="hero-send"]')?.disabled === false`)
  await api.clickSel('[data-testid="hero-send"]')
  await waitFor(api, `!!document.querySelector('.chat-scroll .msg.user') && !!document.querySelector('[data-testid="chat-header"]')`, 20000)
  await sleep(800)
  const heroAfter = await api.eval(`(() => { ${SQ};
    return {
      heroGone: !document.querySelector('[data-testid="empty-session-hero"]'),
      openId: document.querySelector('.item.sess.sel')?.getAttribute('data-session-id') ?? null,
      firstUser: __sq(document.querySelector('.chat-scroll .msg.user .bubble')?.textContent),
      title: __sq(document.querySelector('[data-testid="chat-header-title"]')?.textContent),
      headerWs: __sq(document.querySelector('[data-testid="chat-header-ws"]')?.textContent),
    }
  })()`)
  await shot('p0-hero-sent')
  ledger.rec(
    'HERO-1',
    '空会话 Hero：无会话时渲染工作区选择 + Composer（空输入发送禁用）；发送即新建会话 → session-start 落链 → 宿主受理首条消息并上屏（自动标题）',
    Boolean(
      hero0.present && hero0.hasSelect && hero0.wsOptions.length > 0 && hero0.hasInput && hero0.hasSend && hero0.hasPolicy && hero0.hasModel && hero0.sendDisabledEmpty &&
        heroSendEnabled && heroAfter.heroGone && heroAfter.openId && heroAfter.firstUser.includes('HERO-首条消息') && heroAfter.title.includes('HERO-首条消息') && heroAfter.headerWs === 'ws',
    ),
    { hero0, heroSendEnabled, heroAfter },
  )
}