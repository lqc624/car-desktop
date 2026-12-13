/**
 * 0.25.0 批 B（ZS-4）：assistant 气泡 Markdown 管线——渲染进程绑定面（DOMPurify 在此，且仅在此）。
 *
 * 纯管线在 chat-markdown.ts（node 可测——那里不碰 DOM）；本文件只做两件事：
 *  - 把 DOMPurify 接成消毒器（携策略表）；
 *  - LRU：同一文本（assistant 全文事件与末帧流式文本同值）不重复解析消毒。
 *
 * fail-closed：DOMPurify 不可用（isSupported=false——渲染进程不应出现）= 退回转义纯文本，
 * 绝不把未消毒 HTML 交给 MdBody。
 */
import DOMPurify from 'dompurify'
import { renderAgentMd, escapeHtml, type MdSanitizer } from './chat-markdown'

const sanitize: MdSanitizer = (html, policy) => DOMPurify.sanitize(html, policy)

const CACHE_MAX = 120
const CACHE_MAX_CHARS = 20_000
const cache = new Map<string, string>()

/**
 * @param opts.cache 流式中间帧（每帧唯一、只用一次）不进缓存；缺省缓存
 */
export function renderAgentMdDom(md: string, opts: { cache?: boolean } = {}): string {
  if (!DOMPurify.isSupported) return `<pre class="md-plain">${escapeHtml(md)}</pre>`
  if (opts.cache === false) return renderAgentMd(md, sanitize)
  const hit = cache.get(md)
  if (hit !== undefined) {
    cache.delete(md)
    cache.set(md, hit) // LRU：命中挪到队尾
    return hit
  }
  const out = renderAgentMd(md, sanitize)
  if (md.length <= CACHE_MAX_CHARS) {
    cache.set(md, out)
    if (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
  }
  return out
}
