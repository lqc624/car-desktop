// CAR Desktop e2e · 页内助手（选择器与批 C 终验同口径）
import { sleep, waitFor } from './cdp.mjs'

export const TA = '.chat-input textarea'

export const K = {
  enter: { key: 'Enter', code: 'Enter', text: '\r' },
  enterRaw: { key: 'Enter', code: 'Enter' },
  esc: { key: 'Escape', code: 'Escape' },
  up: { key: 'ArrowUp', code: 'ArrowUp' },
  down: { key: 'ArrowDown', code: 'ArrowDown' },
  ctrlN: { key: 'n', code: 'KeyN', mods: { ctrl: true } },
  ctrlK: { key: 'k', code: 'KeyK', mods: { ctrl: true } },
  ctrlF: { key: 'f', code: 'KeyF', mods: { ctrl: true } },
  ctrlJ: { key: 'j', code: 'KeyJ', mods: { ctrl: true } },
  ctrlUp: { key: 'ArrowUp', code: 'ArrowUp', mods: { ctrl: true } },
  ctrlDown: { key: 'ArrowDown', code: 'ArrowDown', mods: { ctrl: true } },
  ctrlEnter: { key: 'Enter', code: 'Enter', mods: { ctrl: true } },
  shiftEnter: { key: 'Enter', code: 'Enter', mods: { shift: true }, text: '\r' },
  plainJ: { key: 'j', code: 'KeyJ' },
  slash: { key: '/', code: 'Slash', text: '/' },
}

export function makePage(api) {
  const page = {
    taValue: () => api.eval(`document.querySelector('${TA}')?.value ?? null`),
    focusTa: () => api.eval(`(() => { const el = document.querySelector('${TA}'); if (!el) return false; el.focus(); return document.activeElement === el })()`),
    caretEnd: () => api.eval(`(() => { const el = document.querySelector('${TA}'); if (!el) return false; el.focus(); el.setSelectionRange(el.value.length, el.value.length); return true })()`),
    blur: () => api.eval(`(() => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); return true })()`),
    setInput: (sel, v) =>
      api.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype; const s = Object.getOwnPropertyDescriptor(proto, 'value').set; s.call(el, ${JSON.stringify(v)}); el.dispatchEvent(new Event('input', { bubbles: true })); return el.value })()`),
    status: () => api.eval(`document.querySelector('.status')?.textContent ?? null`),
    err: () => api.eval(`document.querySelector('.error[role="alert"]')?.textContent ?? null`),
    openId: () => api.eval(`document.querySelector('.item.sess.sel')?.getAttribute('data-session-id') ?? null`),
    sessionsOf: (wsName) =>
      api.eval(`(() => { const g = [...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === ${JSON.stringify(wsName)}); return g ? [...g.querySelectorAll('[data-testid="sess-row"]')].map((s) => s.getAttribute('data-session-id')) : null })()`),
    clickSession: async (wsName, sid) => {
      const doClick = () => api.eval(`(() => { const g = [...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === ${JSON.stringify(wsName)}); if (!g) return { ok: false, why: 'no-group' }; const row = [...g.querySelectorAll('.item.sess')].find((s) => s.getAttribute('data-session-id') === ${JSON.stringify(sid)}); if (!row) return { ok: false, why: 'no-row' }; row.querySelector('.item-main').click(); return { ok: true } })()`)
      let res = await doClick()
      // 0.34.0 P1-6 水位线：非当前工作区默认只露 5 条；点会话前若行被水位线隐藏则先展开其余
      if (!res?.ok && res?.why === 'no-row') {
        const expanded = await api.eval(`(() => { const g = [...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === ${JSON.stringify(wsName)}); const b = g?.querySelector('[data-testid="sess-waterline-toggle"]'); if (!b) return false; b.click(); return true })()`)
        if (expanded) {
          await waitFor(api, `(() => { const g = [...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === ${JSON.stringify(wsName)}); return !!g && [...g.querySelectorAll('.item.sess')].some((s) => s.getAttribute('data-session-id') === ${JSON.stringify(sid)}) })()`, 5000).catch(() => {})
          res = await doClick()
        }
      }
      return res
    },
    clickWsHead: (wsName) =>
      api.eval(`(() => { const g = [...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === ${JSON.stringify(wsName)}); if (!g) return { ok: false }; g.querySelector('.ws-head .item-main').click(); return { ok: true, open: !!g.querySelector('.ws-sessions') } })()`),
    has: (sel) => api.eval(`!!document.querySelector(${JSON.stringify(sel)})`),
    text: (sel) => api.eval(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`),
    ls: (key) => api.eval(`localStorage.getItem(${JSON.stringify(key)})`),
    lsKeys: (prefix) => api.eval(`Object.keys(localStorage).filter((k) => k.startsWith(${JSON.stringify(prefix)}))`),
    // 定位判定：行顶落在滚动视口内即算可见（折起的工具分组行可能比视口高）；flash 看 data-flash 属性
    anchor: (seq) =>
      api.eval(`(() => { const el = document.querySelector('.chat-scroll [data-seq="${seq}"]'); if (!el) return { present: false }; const sc = document.querySelector('.chat-scroll'); const r = el.getBoundingClientRect(); const s = sc.getBoundingClientRect(); return { present: true, visible: r.top >= s.top - 2 && r.top < s.bottom, fullyInside: r.top >= s.top - 2 && r.bottom <= s.bottom + 2, top: Math.round(r.top), h: Math.round(r.height), scTop: Math.round(s.top), scBottom: Math.round(s.bottom), flash: el.getAttribute('data-flash') === '1' } })()`),
    userRows: () => api.eval(`[...document.querySelectorAll('.chat-scroll .msg.user')].map((e) => ({ seq: Number(e.getAttribute('data-seq')), text: e.querySelector('.bubble')?.textContent ?? '' }))`),
    openSession: async (wsName, sid) => {
      const before = await page.openId()
      await page.clickSession(wsName, sid)
      await waitFor(api, `[...document.querySelectorAll('.item.ws-head.sel b')].some((b) => b.textContent === ${JSON.stringify(wsName)})`, 15000)
      await waitFor(api, `!!document.querySelector('.chat-scroll')`, 15000)
      await sleep(800)
      return { before, after: await page.openId() }
    },
    wsState: (wsName) =>
      api.eval(`(() => { const g = [...document.querySelectorAll('.ws-group')].find((x) => x.querySelector('.ws-head b')?.textContent === ${JSON.stringify(wsName)}); if (!g) return null; return { open: !!g.querySelector('.ws-sessions'), ids: [...g.querySelectorAll('[data-testid="sess-row"]')].map((s) => s.getAttribute('data-session-id')) } })()`),
  }
  return page
}