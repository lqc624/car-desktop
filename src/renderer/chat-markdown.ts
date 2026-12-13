/**
 * 0.25.0 批 B（ZS-4）：assistant 气泡 Markdown 管线——纯函数面（零 DOM 依赖，node 可测）。
 *
 * 次序（每一步都可单测，消毒器由调用方注入）：
 *   marked → 任务清单标记 → 语言记号转写 → **消毒（携策略表）** → 空链接展开 / 代码块装饰 / 任务项类名
 *
 * 安全口径（H-1 链接门为纵深第二层，本层是第一层）：
 *  - 策略表白名单制：只放行 GFM 正文标签；script/style/iframe/img/form/input/button/svg/math 等
 *    一律不在表内（剥壳留文）；属性仅 href/title/start/align + data-lang；URI 仅 http(s)——
 *    伪协议 / 相对路径 / data: 在消毒层即摘 href（摘了 href 的 <a> 随即展开成纯文本——不留空壳链接）；
 *  - `class` 恒不放行：模型输出（含被提示注入的工具结果转述）不得借 .btn.primary 等类名扮应用界面；
 *    代码块语言记号因此在消毒**前**由 `class="language-X"` 转写为 `data-lang`；
 *  - 非 URI 属性（start/align/data-lang…）必须登记 `ADD_URI_SAFE_ATTR`：DOMPurify 判属性 = 「在白名单
 *    **且**（URI-safe 或 值过 URI 正则）」——URI 正则收紧成只认 http(s) 后，不登记的属性会被连坐摘除
 *    （批 B 终验真 DOM 抓出：语言标签 / 有序起始序号 / 表格对齐全丢；node 下 isSupported=false 测不到）；
 *  - 复制钮 / 语言标签 / 外壳是**常量标记**，只在消毒之后注入（永不进消毒器输入）；语言记号字符集受限。
 *
 * 渲染提示面纪律（1.19.0 延续）：不落链、不持久；屏面文字的事实本体仍是落链 assistant 事件。
 * 用户消息维持纯文本、首版无语法高亮（2026-12-08 裁决）。
 */
import { marked } from 'marked'

export interface MdSanitizePolicy {
  ALLOWED_TAGS: string[]
  ALLOWED_ATTR: string[]
  ALLOW_DATA_ATTR: false
  ALLOWED_URI_REGEXP: RegExp
  /** 值不受 URI 正则检的属性（DOMPurify 语义）——白名单里的**非 URI 属性全部登记**；href 恒不在内 */
  ADD_URI_SAFE_ATTR: string[]
  KEEP_CONTENT: true
}

export type MdSanitizer = (html: string, policy: MdSanitizePolicy) => string

export const AGENT_MD_SANITIZE_POLICY: MdSanitizePolicy = {
  ALLOWED_TAGS: [
    'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr',
    'li', 'ol', 'p', 'pre', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
  ],
  ALLOWED_ATTR: ['href', 'title', 'start', 'align', 'data-lang'],
  ALLOW_DATA_ATTR: false,
  // 与 DOMPurify 默认表不同：相对路径 / mailto / 协议相对一律不放（气泡里的链接只有「外开」一种去向）
  ALLOWED_URI_REGEXP: /^https?:\/\//i,
  // 非 URI 属性登记 URI-safe（title 也在 DOMPurify 默认名单里——显式列出，不依赖默认表）
  ADD_URI_SAFE_ATTR: ['title', 'start', 'align', 'data-lang'],
  KEEP_CONTENT: true,
}

/** 与 DOMPurify ATTR_WHITESPACE 同向：链接门判定前先剥空白 / 控制字符（「 javascript:」绕过形态） */
const URI_JUNK = /[\u0000-\u0020\u00A0\u1680\u180E\u2000-\u2029\u205F\u3000]/g
const EXTERNAL_URL = /^https?:\/\//i

/**
 * 链接门单一事实源（MdBody 点击门复用）：http(s) = 系统浏览器外开；其余（伪协议 / 相对 / data / 空）
 * 一律吞掉——用户点击有「无反应」的可见语义，不赌主进程导航守卫。
 */
export function mdLinkAction(href: string): { kind: 'external'; href: string } | { kind: 'block' } {
  const v = href.replace(URI_JUNK, '')
  return EXTERNAL_URL.test(v) ? { kind: 'external', href: v } : { kind: 'block' }
}

/** GFM 任务清单复选框 → 文本记号（input 不进白名单也不丢勾选态；消毒前完成） */
export function taskListMarkers(html: string): string {
  return html.replace(/<input\b[^>]*\btype="checkbox"[^>]*>/g, (tag) => (/\schecked\b/.test(tag) ? '☑' : '☐'))
}

const LANG_TOKEN = /^[\w#+.-]{1,24}$/

/**
 * 任务项类名——**消毒之后**才注入（与代码块装饰同纪律：类名是本管线常量，永不进消毒器输入）。
 * 只认「`<li>`（紧隔一个 `<p>`）+ 本管线自己产出的 ☑/☐ 记号」形态；用途 = 去掉列表圆点（纯排版，无行为）。
 * `<p>` = 松散列表（项间带空行）——marked 把项内容包进段落。
 */
export function taskListItems(html: string): string {
  return html.replace(/<li>(<p>)?([☑☐]) /g, '<li class="task-item">$1$2 ')
}

/**
 * 摘了 href 的链接不留空壳（消毒**之后**做——内文已消毒；只展开「无属性的纯文本 <a>」）：
 * 空 `<a>` 被 .md-body a 样式染成链接样、点击却无任何反应——不如直接是纯文本。
 */
export function unwrapDeadLinks(html: string): string {
  return html.replace(/<a>([^<]*)<\/a>/g, '$1')
}

/** `<code class="language-X">` → `<code data-lang="X">`（记号非法 = 只摘 class，不出记号） */
export function langToDataAttr(html: string): string {
  return html.replace(/<code\b([^>]*)>/g, (whole: string, attrs: string) => {
    const cm = /\bclass="([^"]*)"/.exec(attrs)
    if (!cm) return whole
    const token = cm[1]!
      .split(/\s+/)
      .find((c) => c.startsWith('language-') && LANG_TOKEN.test(c.slice('language-'.length)))
    const rest = attrs.replace(/\s*class="[^"]*"/, '')
    return `<code${rest}${token ? ` data-lang="${token.slice('language-'.length)}"` : ''}>`
  })
}

export const CODE_COPY_BUTTON = '<button type="button" class="code-copy" data-code-copy title="复制代码">复制</button>'

const codeBar = (lang: string): string =>
  `<div class="code-bar">${lang ? `<span class="code-lang">${lang}</span>` : ''}${CODE_COPY_BUTTON}</div>`

/**
 * 代码块装饰（只作用于**消毒后**的 HTML）：每个 `<pre>` 包一层常量壳 + 复制钮 + 语言标签。
 * 钮与标签在 `<code>` 之外——复制取 `pre code` 的 textContent 即纯代码。
 * 语言记号取自 `<code data-lang>`，字符集受限（不满足 = 不出标签，原样保留属性）。
 */
export function decorateCodeBlocks(html: string): string {
  return html.replace(/<pre(\s[^>]*)?>([\s\S]*?)<\/pre>/g, (_whole: string, preAttrs: string | undefined, body: string) => {
    const open = /<code\b([^>]*)>/.exec(body)
    const raw = open ? /\bdata-lang="([^"]*)"/.exec(open[1]!) : null
    const lang = raw && LANG_TOKEN.test(raw[1]!) ? raw[1]! : ''
    return `<div class="code-wrap">${codeBar(lang)}<pre${preAttrs ?? ''}>${body}</pre></div>`
  })
}

const escapeHtml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export { escapeHtml }

/**
 * 气泡正文渲染：marked（GFM + 软换行成行——聊天口径）→ 消毒 → 装饰（空链接展开 / 代码块壳 / 任务项类名）。
 * 任何一步不得抛：解析失败退回转义纯文本（fail-visible：文字不丢，只是不成文）。
 */
export function renderAgentMd(md: string, sanitize: MdSanitizer): string {
  let html: string
  try {
    html = marked.parse(md, { async: false, gfm: true, breaks: true }) as string
  } catch {
    return `<pre class="md-plain">${escapeHtml(md)}</pre>`
  }
  return taskListItems(decorateCodeBlocks(unwrapDeadLinks(sanitize(langToDataAttr(taskListMarkers(html)), AGENT_MD_SANITIZE_POLICY))))
}
