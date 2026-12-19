// CAR Desktop e2e · CDP 驱动（零依赖：Node 22 内置 WebSocket / fetch）
// 合并自 tools/cdp/cdp.mjs 与批 C 证据目录 cdp-c.mjs（补：真实按键 press / insertText / setFiles / shot / reload）
export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 }
const VK = {
  Enter: 13, Escape: 27, Tab: 9, Backspace: 8, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Delete: 46, Home: 36, End: 35, Space: 32,
}

export async function connect(portOrOpts) {
  const PORT = String(typeof portOrOpts === 'object' && portOrOpts ? portOrOpts.port : portOrOpts ?? process.env.CDP_PORT ?? '')
  if (!PORT) throw new Error('connect: 需要 CDP 端口')
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
  const page = list.find((t) => t.type === 'page' && t.url.includes('index.html'))
  if (!page) throw new Error('未找到渲染页目标: ' + JSON.stringify(list.map((t) => t.url)))
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = () => rej(new Error('ws error'))
  })
  let id = 0
  const waiting = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id)
      waiting.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const mid = ++id
      waiting.set(mid, { resolve, reject })
      ws.send(JSON.stringify({ id: mid, method, params }))
    })
  await send('Runtime.enable')
  await send('Page.enable')
  await send('DOM.enable')

  const evalRaw = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true })
    if (r.exceptionDetails) throw new Error('EVAL: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text))
    return r.result.value
  }

  const vkOf = (key) => VK[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0)
  const modBits = (mods = {}) => (mods.alt ? MOD.alt : 0) | (mods.ctrl ? MOD.ctrl : 0) | (mods.meta ? MOD.meta : 0) | (mods.shift ? MOD.shift : 0)

  const api = {
    send,
    eval: evalRaw,
    /** 真实按键（keyDown + keyUp）；text 给定时按「会插入字符」派发（Enter → '\r'） */
    press: async ({ key, code, mods, text }) => {
      const vk = vkOf(key)
      const modifiers = modBits(mods)
      const base = { key, code: code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key), windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }
      await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    },
    /** 向焦点元素插入文本（触发 input 事件；不派发 keydown） */
    insertText: (text) => send('Input.insertText', { text }),
    /** 真实磁盘文件挂到 <input type=file>（files[0] 即带路径的 File 对象） */
    setFiles: async (sel, files) => {
      const { root } = await send('DOM.getDocument', { depth: 0 })
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: sel })
      if (!nodeId) throw new Error('setFiles: 找不到 ' + sel)
      await send('DOM.setFileInputFiles', { nodeId, files })
      return { ok: true, nodeId }
    },
    clickSel: (sel) =>
      evalRaw(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return { ok: false }; el.click(); return { ok: true, text: (el.textContent || '').trim().slice(0, 60) }; })()`),
    clickText: (text, scope = 'button, .item-main, a') =>
      evalRaw(`(() => {
        const els = [...document.querySelectorAll(${JSON.stringify(scope)})];
        const el = els.find((e) => e.offsetParent !== null && (e.textContent || '').trim().includes(${JSON.stringify(text)}));
        if (!el) return { ok: false, seen: els.filter((e) => e.offsetParent !== null).map((e) => (e.textContent || '').trim().slice(0, 40)).slice(0, 60) };
        el.click();
        return { ok: true, clicked: (el.textContent || '').trim().slice(0, 60) };
      })()`),
    shot: async (file) => {
      const r = await send('Page.captureScreenshot', { format: 'png' })
      const { mkdirSync, writeFileSync } = await import('node:fs')
      const { dirname } = await import('node:path')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, Buffer.from(r.data, 'base64'))
      return { ok: true, file }
    },
    reload: async () => {
      await send('Page.reload', { ignoreCache: false })
      return { ok: true }
    },
    close: () => ws.close(),
  }
  return api
}

export async function waitFor(api, expr, timeoutMs = 15000, interval = 200) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const v = await api.eval(expr)
    if (v) return v
    if (Date.now() > deadline) throw new Error('waitFor 超时: ' + expr.slice(0, 160))
    await new Promise((r) => setTimeout(r, interval))
  }
}

/** 软等待：超时返回 false（由调用方各项断言自己判 FAIL——基线跑要拿全量账） */
export async function waitSoft(api, expr, timeoutMs = 15000, interval = 200) {
  try {
    return await waitFor(api, expr, timeoutMs, interval)
  } catch {
    return false
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))