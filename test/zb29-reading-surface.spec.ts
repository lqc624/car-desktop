/**
 * zb29（0.25.0 批 B / 2026-12-08《ZCode会话交互借鉴与CAR桌面优化方案》ZS-4 ~ ZS-8 + ZS-17②——用户逐项
 * 裁决全量立项）：消息流阅读面——Markdown 渲染 / 工具卡语义化与生命周期 / 结果折叠与分组摘要 /
 * 思考按响应轮 / 滚动跟随与窗口化 / 渲染分段与 memo。纯渲染层（内核 seam 零加法；宿主唯一加法 =
 * 授权卡 callId 载荷——桌面侧 ipc-contract，非内核）。
 *
 * 判据：
 *  - ZS-4  assistant 气泡 = marked + DOMPurify（白名单策略表）+ MdBody 链接门；代码块复制钮只以**常量标记**
 *          在消毒之后注入；伪协议 / 相对路径 / data: 链接在消毒层即摘除 href（链接门为纵深第二层）；
 *          class 不进白名单（模型输出不得借类名扮应用界面）；流式半截标记不抛；流式增量按窗口节流合并
 *          （尾沿必达）。用户消息维持纯文本（裁决）；首版无语法高亮（裁决）。
 *          【测试口径】仓库零 DOM 库（裁决新依赖零）、DOMPurify 在 node 下 isSupported=false——node 层钉
 *          管线纯函数 + 策略表 + 静态门；真 DOM 消毒与点击行为由 CDP 终验打（落码记录 §验收）。
 *  - ZS-5  参数摘要按工具分派（bash = 命令原文 / fs = 路径 / 计数文案 / 子代理任务 + 类型徽标 / 浏览器
 *          动作 + 域名 / 其余 = 键名清单）；标题动词化（进行时 / 完成时）；生命周期 = 等待授权 → 执行中
 *          → 成功 / 失败 / 授权拒绝 / 未派发 / 恢复补记 / 结果未落链；授权卡携带 callId（宿主载荷加法）。
 *  - ZS-6  结果 > 600 字符或 > 12 行默认折叠；同回合连续工具段成组（≥ 2 张），摘要 = 按类别计数；
 *          运行中的组不折叠；失败 / 被拒 / 结果不明的卡**永不被摘要吞掉**（fail-visible 红线）；
 *          超大消息预览 + 显示全文；个性化页总开关（localStorage 端侧偏好，不落链）。
 *  - ZS-7  思考按「连续 thinking 段」分块（与内核 1.27.3 同口径：非连续 thinking = 新响应轮），各段落在
 *          自己的链上位置；耗时 = 本轮耗时（上一事件 → 本轮响应落地——链上不记流式时刻，不单独计思考
 *          时长，折叠头写「本轮耗时」〔2026-12-13 裁决改措辞——时长不挂在「思考」名下〕）；**OFF 掩蔽态
 *          逐字节不变**（仍按 turn 聚合出一条计数行、零原文）。
 *  - ZS-8  仅贴底时跟随；上翻即暂停 + 计数；回到底部清零；窗口化（默认最近 K 回合，起点锚定回合首
 *          user 行而非下标）；新内容分隔线与阅读位（lastSeenSeq）同源——留屏时贴底 = 读到链头，否则
 *          停在脱钉锚点。
 *  - ZS-17② 渲染项 key = seq 稳定键（禁数组下标——方案 §13 风险 5）；buildChatItems 走 useMemo；
 *          回合段 memo 判据 = 按值比较（重建的等值行不重渲）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { type SessionHandle } from '../src/host-core/session-handle.ts'
import type { AuthzPendingPush, SessionEventPush, SessionRuntimeState, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'
import type { MdSanitizePolicy } from '../src/renderer/chat-markdown.ts'
import { thinkingTurnsFrom } from '../src/renderer/stream-thinking.ts'

const SRC = join(import.meta.dirname, '..', 'src')
const read = (...p: string[]): string => readFileSync(join(SRC, ...p), 'utf8')

/** 新模块按需装载：落码前因模块缺席而红（红证）；既有模块（stream-thinking）走顶层导入 */
const md = (): Promise<typeof import('../src/renderer/chat-markdown.ts')> => import('../src/renderer/chat-markdown.ts')
const throttle = (): Promise<typeof import('../src/renderer/stream-throttle.ts')> => import('../src/renderer/stream-throttle.ts')
const toolRows = (): Promise<typeof import('../src/renderer/tool-rows.ts')> => import('../src/renderer/tool-rows.ts')
const flow = (): Promise<typeof import('../src/renderer/chat-flow.ts')> => import('../src/renderer/chat-flow.ts')
const thinking = (): Promise<typeof import('../src/renderer/stream-thinking.ts')> => import('../src/renderer/stream-thinking.ts')

// ────────────── ZS-4：Markdown 管线 ──────────────

test('ZS-4a 消毒策略表：仅 GFM 正文标签；无脚本/样式/媒体/表单/按钮；属性白名单（无 class）；URI 仅 http(s)', async () => {
  const { AGENT_MD_SANITIZE_POLICY: P } = await md()
  for (const tag of ['p', 'br', 'strong', 'em', 'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'h1', 'h6', 'hr', 'del']) {
    assert.ok(P.ALLOWED_TAGS.includes(tag), `正文标签 ${tag} 在白名单`)
  }
  for (const tag of ['script', 'style', 'iframe', 'img', 'form', 'input', 'button', 'textarea', 'select', 'video', 'audio', 'object', 'embed', 'link', 'meta', 'base', 'svg', 'math', 'frame', 'noscript', 'template']) {
    assert.ok(!P.ALLOWED_TAGS.includes(tag), `危险/交互/媒体标签 ${tag} 不得进白名单`)
  }
  for (const attr of P.ALLOWED_ATTR) assert.ok(['href', 'title', 'start', 'align', 'data-lang'].includes(attr), `属性 ${attr} 不在许可集（data-lang = 代码块语言记号——消毒前由 class="language-X" 转写）`)
  assert.ok(P.ALLOWED_ATTR.includes('data-lang') && !P.ALLOWED_ATTR.includes('class'), '语言记号走 data-lang；class 恒不放行（模型输出不得借 .btn.primary 等类名扮应用界面）')
  assert.equal(P.ALLOW_DATA_ATTR, false, 'data-* 一律不放行（仅显式列名的 data-lang）')
  assert.equal(P.KEEP_CONTENT, true, '被禁标签剥壳留文（不吞正文）')
  for (const ok of ['https://example.invalid/a?b=1', 'http://example.invalid', 'HTTPS://EXAMPLE.INVALID/x']) {
    assert.ok(P.ALLOWED_URI_REGEXP.test(ok), `http(s) 放行：${ok}`)
  }
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<b>', 'file:///C:/x', 'vbscript:x', 'mailto:a@b.c', '//evil.invalid/x', '/relative', 'src/App.tsx', '#anchor', '', ' javascript:alert(1)', 'java\tscript:alert(1)', 'java\u0000script:x']) {
    assert.equal(P.ALLOWED_URI_REGEXP.test(bad), false, `非 http(s) 一律摘除：${JSON.stringify(bad)}`)
  }
})

test('ZS-4b 管线次序：marked → 消毒（恰一次、携策略表）→ 代码块复制钮（常量标记，消毒之后才出现）', async () => {
  const { renderAgentMd, AGENT_MD_SANITIZE_POLICY } = await md()
  const calls: Array<{ html: string; policy: unknown }> = []
  const mdText = [
    '## 标题',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '',
    '```ts',
    'const x = 1 < 2 && true',
    '```',
    '',
    '正文 `code` **粗** [文档](https://example.invalid/doc)',
  ].join('\n')
  const out = renderAgentMd(mdText, (html, policy) => {
    calls.push({ html, policy })
    return html.toUpperCase().replace(/<A HREF/g, '<a href') // 身份可辨识的假消毒器（证明输出取自消毒器返回值）
  })
  assert.equal(calls.length, 1, '消毒恰调用一次')
  assert.equal(calls[0]!.policy, AGENT_MD_SANITIZE_POLICY, '消毒携策略表')
  assert.match(calls[0]!.html, /<table>/, 'marked 表格')
  assert.match(calls[0]!.html, /<pre><code data-lang="ts">const x = 1 &lt; 2 &amp;&amp; true\n<\/code><\/pre>/, 'marked 代码块（语言记号已由 class 转写为 data-lang；代码体 HTML 已转义）')
  assert.doesNotMatch(calls[0]!.html, /class=/, 'class 不进消毒器（策略表不放行——转写在前）')
  assert.match(calls[0]!.html, /<a href="https:\/\/example\.invalid\/doc">文档<\/a>/, 'marked 链接')
  assert.doesNotMatch(calls[0]!.html, /code-copy/, '复制钮标记在消毒输入中不存在——只在其后注入')
  assert.match(out, /<PRE><CODE DATA-LANG="TS">/, '输出取自消毒器返回值（管线次序不可颠倒）')
  // 【落码期测试修正 ①，登记于落码记录】原期望写 <A HREF——与同一测试里的假消毒器自相矛盾（它把 <A HREF 换成
  // <a href），任何实现都过不了。期望改为假消毒器的真实返回形态：协议 / 主机大写化是其可辨识痕迹
  assert.match(out, /<a href="HTTPS:\/\/EXAMPLE\.INVALID\/DOC">文档<\/A>/, '链接经消毒器返回（输出取自其返回值，未被管线二次改写）')
})

test('ZS-4c 复制钮装饰：只加常量标记 + 语言标签；语言记号字符集受限；半截流式标记不抛', async () => {
  const { renderAgentMd, decorateCodeBlocks } = await md()
  const id = (h: string): string => h
  const BAR = '<div class="code-bar">'
  const BTN = '<button type="button" class="code-copy" data-code-copy title="复制代码">复制</button>'
  const two = renderAgentMd('```js\na\n```\n\n```\nb\n```', id)
  assert.equal((two.match(/data-code-copy/g) ?? []).length, 2, '每个代码块恰一个复制钮')
  assert.match(two, new RegExp(`<div class="code-wrap">${BAR}<span class="code-lang">js</span>${BTN}</div><pre><code data-lang="js">a\\n</code></pre></div>`), '复制钮 + 语言标签在 pre 之外、wrap 之内（不混进 code 文本——复制取 code.textContent 即纯代码）')
  assert.match(two, new RegExp(`<div class="code-wrap">${BAR}${BTN}</div><pre><code>b\\n</code></pre></div>`), '无语言的代码块不出空标签')
  for (const half of ['```ts\nconst a = 1', '**未闭合粗体', '| a | b |\n|---|---|', '[链接](https://e.invalid', '<div>未闭合', '```', '```js\n<script>alert(1)</script>\n```']) {
    assert.doesNotThrow(() => renderAgentMd(half, id), `半截标记不抛：${JSON.stringify(half)}`)
  }
  assert.equal(renderAgentMd('', id), '', '空文本零输出')
  // 语言记号字符集受限——消毒后残留的任意属性值不会被带进标签（DOMPurify 序列化会转义，这里按最坏形态钉）
  const evil = decorateCodeBlocks('<pre><code data-lang="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">ok</code></pre>')
  assert.doesNotMatch(evil, /code-lang/, '非法语言记号不出标签')
  assert.doesNotMatch(evil, /<img/, '属性值不透传成标记')
  // 【落码期测试修正 ②，登记于落码记录】原期望串漏了外壳收口的 </div>（与本测试上面两条断言的闭合形态不一致）——补齐
  assert.equal(evil, `<div class="code-wrap">${BAR}${BTN}</div><pre><code data-lang="&quot;&gt;&lt;img src=x onerror=alert(1)&gt;">ok</code></pre></div>`, '正文原样（仅包一层常量壳）')
  for (const ok of ['c++', 'c#', 'objective-c', 'ts', 'js']) {
    assert.match(decorateCodeBlocks(`<pre><code data-lang="${ok}">x</code></pre>`), new RegExp(`<span class="code-lang">${ok.replace('+', '\\+')}</span>`), `合法语言记号 ${ok}`)
  }
  assert.equal(decorateCodeBlocks('<p>无代码</p>'), '<p>无代码</p>', '无代码块 = 原样')
})

test('ZS-4d 任务清单标记：GFM 复选框在消毒前即换成文本记号（input 不进白名单也不丢状态）', async () => {
  const { renderAgentMd } = await md()
  const seen: string[] = []
  const out = renderAgentMd('- [x] 已完成\n- [ ] 未完成', (html) => {
    seen.push(html)
    return html
  })
  assert.doesNotMatch(seen[0]!, /<input/, '消毒器输入里已无 <input>')
  assert.match(out, /☑ 已完成/, '勾选项 → ☑')
  assert.match(out, /☐ 未完成/, '未勾选项 → ☐')
})

test('ZS-4h 任务项类名只在消毒之后注入（消毒器输入零 class；类名是管线常量——去列表圆点用）', async () => {
  const { renderAgentMd, taskListItems } = await md()
  const seen: string[] = []
  const out = renderAgentMd('- [x] 已完成\n- [ ] 未完成\n- 普通项', (html) => {
    seen.push(html)
    return html
  })
  assert.doesNotMatch(seen[0]!, /task-item/, '消毒器输入不带类名（class 恒不进消毒器）')
  assert.match(out, /<li class="task-item">☑ 已完成<\/li>/, '已完成项带 task-item')
  assert.match(out, /<li class="task-item">☐ 未完成<\/li>/, '未完成项带 task-item')
  assert.match(out, /<li>普通项<\/li>/, '普通列表项不带（圆点照常）')
  assert.equal(taskListItems('<li>☑ a</li>\n<li>x</li><li class="q">☐ b</li>'), '<li class="task-item">☑ a</li>\n<li>x</li><li class="q">☐ b</li>', '只认「<li> + 本管线记号」形态（既有属性的 li 不重复加类）')
  assert.equal(taskListItems('<li>✓ a</li>'), '<li>✓ a</li>', '非本管线记号不认')
})

/**
 * DOMPurify 属性校验的**策略消费模型**（非安全件——安全结论以真 DOMPurify + CDP 注入用例为准）。
 * 依据 = 真 DOMPurify 3.4.17 实测（批 B 终验探针）：属性要留下，须 ① 在 ALLOWED_ATTR 且
 * ② （在 URI-safe 名单 ∪ ADD_URI_SAFE_ATTR，或 值匹配 ALLOWED_URI_REGEXP）。默认 URI-safe 名单 =
 * alt/class/for/id/label/name/pattern/placeholder/role/summary/title/value/style/xmlns（①先判——
 * class 在默认 URI-safe 名单里也不放行）。node 下 DOMPurify isSupported=false、既有假消毒器是恒等函数：
 * 没有这个模型，「白名单属性被收紧的 URI 正则连坐摘除」这类策略缺陷在单测层是盲区。
 */
const DOMPURIFY_DEFAULT_URI_SAFE = new Set(['alt', 'class', 'for', 'id', 'label', 'name', 'pattern', 'placeholder', 'role', 'summary', 'title', 'value', 'style', 'xmlns'])
function modelSanitize(html: string, policy: MdSanitizePolicy): string {
  const tags = new Set(policy.ALLOWED_TAGS)
  const attrs = new Set(policy.ALLOWED_ATTR)
  const uriSafe = new Set([...DOMPURIFY_DEFAULT_URI_SAFE, ...(policy.ADD_URI_SAFE_ATTR ?? [])])
  return html
    // script / style 连壳带文删除（DOMPurify FORBID_CONTENTS 默认表）——其余被禁标签才是剥壳留文
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<([a-z][a-z0-9-]*)\b([^<>]*)>/gi, (_w, tag: string, attrText: string) => {
      if (!tags.has(tag.toLowerCase())) return ''
      const kept = [...attrText.matchAll(/([a-z][a-z0-9-]*)(?:="([^"]*)")?/gi)]
        .filter((m) => {
          const name = m[1]!.toLowerCase()
          return attrs.has(name) && (uriSafe.has(name) || policy.ALLOWED_URI_REGEXP.test((m[2] ?? '').replace(/[\u0000-\u0020]/g, '')))
        })
        .map((m) => m[0])
      return kept.length ? `<${tag} ${kept.join(' ')}>` : `<${tag}>`
    })
    .replace(/<\/([a-z][a-z0-9-]*)\s*>/gi, (w, tag: string) => (tags.has(tag.toLowerCase()) ? w : ''))
}

test('ZS-4i 真 DOMPurify 属性语义：白名单里的非 URI 属性须登记 URI-safe——否则收紧 URI 正则后 data-lang / ol start / align 被连坐摘除（终验真 DOM 抓出：代码块语言标签全丢；既有假消毒器是恒等函数故单测全绿）', async () => {
  const { renderAgentMd, AGENT_MD_SANITIZE_POLICY: P } = await md()
  // 策略形状：除 href（URI 属性，受 URI 正则管）外的白名单属性全部登记 URI-safe
  for (const a of P.ALLOWED_ATTR.filter((x) => x !== 'href')) {
    assert.ok(P.ADD_URI_SAFE_ATTR.includes(a) || DOMPURIFY_DEFAULT_URI_SAFE.has(a), `非 URI 属性 ${a} 须登记 URI-safe（否则其值要过 URI 正则——被连坐摘除）`)
  }
  assert.ok(!P.ADD_URI_SAFE_ATTR.includes('href'), 'href 恒不登记 URI-safe——链接门的消毒层第一道')
  assert.ok(!P.ADD_URI_SAFE_ATTR.includes('class') && !P.ALLOWED_ATTR.includes('class'), 'class 两处都不放行')
  const out = renderAgentMd('3. 第三项\n\n```ts\nconst x = 1\n```\n\n| a |\n|---:|\n| 1 |', modelSanitize)
  assert.match(out, /<code data-lang="ts">const x = 1/, '语言记号活着到装饰步')
  assert.match(out, /<span class="code-lang">ts<\/span>/, '语言标签出现（修前：真 DOM 里恒缺）')
  assert.match(out, /<ol start="3">/, '有序列表起始序号不丢')
  assert.match(out, /align="right"/, '表格列对齐不丢')
  // 模型不回退安全面（与真机探针 12 例同向）
  // 【落码期测试修正 ⑥，登记于落码记录】首版模型对 <script> 只剥壳留文——真 DOMPurify 是连壳带文删除
  // （FORBID_CONTENTS 默认表）；期望串按真机写是对的，改的是模型（补 script/style 整段删除）
  const bad = modelSanitize('<a href="javascript:alert(1)">x</a><a href="/rel">y</a><a href="data:text/html,z">d</a><a href="https://example.invalid/">z</a><p class="btn primary" onclick="x()" data-x="1">t</p><script>s</script>', P)
  assert.equal(bad, '<a>x</a><a>y</a><a>d</a><a href="https://example.invalid/">z</a><p>t</p>', '伪协议 / 相对 / data: 摘 href；class / on* / data-x 剥；script 剥壳')
})

test('ZS-4j 松散列表的任务项同样去圆点——marked 对项间带空行的列表输出 <li><p>…</p></li>（终验真 DOM 抓出：类名正则只认 <li>☑，松散列表漏注 → 任务项仍带圆点）', async () => {
  const { renderAgentMd, taskListItems } = await md()
  const out = renderAgentMd('- [x] 已完成\n\n- [ ] 未完成\n\n- 普通项', (h) => h)
  assert.match(out, /<li class="task-item"><p>☑ 已完成<\/p>/, '松散列表：勾选项带 task-item')
  assert.match(out, /<li class="task-item"><p>☐ 未完成<\/p>/, '松散列表：未勾选项带 task-item')
  assert.match(out, /<li><p>普通项<\/p>/, '松散列表的普通项不带')
  assert.equal(taskListItems('<li><p>☑ a</p></li>'), '<li class="task-item"><p>☑ a</p></li>', '<li><p> + 记号形态')
  assert.equal(taskListItems('<li><p><code>☑ a</code></p></li>'), '<li><p><code>☑ a</code></p></li>', '记号不在段首不认（行内代码里的 ☑ 不是任务项）')
})

test('ZS-4k 摘了 href 的链接不留空壳：消毒层摘 href 后的 <a>文字</a> 展开成纯文本（空链接看着可点、点了没反应——终验真 DOM 抓出）；只在消毒之后做（内文已消毒）', async () => {
  const { renderAgentMd, unwrapDeadLinks } = await md()
  const out = renderAgentMd('[外](https://example.invalid/a) · [相对](src/App.tsx) · [伪](javascript:alert(1))', modelSanitize)
  assert.match(out, /<a href="https:\/\/example\.invalid\/a">外<\/a>/, 'http(s) 链接保留')
  assert.doesNotMatch(out, /<a>/, '无空壳链接')
  // 【落码期测试修正 ⑦，登记于落码记录】原期望「伪协议」——链接文字是「伪」（[伪](javascript:…)）；期望串手误
  assert.match(out, / · 相对 · 伪<\/p>/, '被摘 href 的链接降为纯文本（文字不丢）')
  assert.equal(unwrapDeadLinks('<a>x</a><a href="https://e.invalid/">y</a><a><code>z</code></a>'), 'x<a href="https://e.invalid/">y</a><a><code>z</code></a>', '只展开「无属性的纯文本 <a>」')
})

test('ZS-4e 链接门单一事实源：mdLinkAction——http(s) 外开，其余（伪协议/相对/data/空）一律吞掉', async () => {
  const { mdLinkAction } = await md()
  assert.deepEqual(mdLinkAction('https://example.invalid/a'), { kind: 'external', href: 'https://example.invalid/a' })
  assert.deepEqual(mdLinkAction('HTTP://EXAMPLE.INVALID'), { kind: 'external', href: 'HTTP://EXAMPLE.INVALID' })
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///C:/x', 'mailto:a@b.c', '/rel', 'src/a.ts', '', '#x', '//host/x']) {
    assert.deepEqual(mdLinkAction(bad), { kind: 'block' }, `吞掉：${JSON.stringify(bad)}`)
  }
})

test('ZS-4f 流式节流：窗口内增量合并为一次应用；尾沿必达；全文事件即冲；换会话清空；窗口有上下限', async () => {
  const { createDeltaThrottle } = await throttle()
  const timers: Array<{ fn: () => void; ms: number }> = []
  const applied: Array<{ text: string; thinking: string; turnId: string } | null> = []
  const t = createDeltaThrottle({
    windowMs: 50,
    apply: (buf) => applied.push(buf ? { text: buf.text, thinking: buf.thinking, turnId: buf.turnId } : null),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length
    },
    clearTimer: (h) => {
      timers[Number(h) - 1]!.fn = () => {}
    },
  })
  const push = (textDelta?: string, thinkingDelta?: string, turnId = 'T1'): void =>
    t.push({ workspaceId: 'ws', sessionId: 's', turnId, ts: 0, ...(textDelta !== undefined ? { textDelta } : {}), ...(thinkingDelta !== undefined ? { thinkingDelta } : {}) })
  for (let i = 0; i < 100; i++) push(`第${i}段`)
  assert.equal(applied.length, 0, '窗口内不逐增量应用')
  assert.equal(timers.length, 1, '100 个增量只排一次冲刷')
  assert.equal(timers[0]!.ms, 50)
  assert.equal(t.pending(), true, '有在途冲刷')
  timers[0]!.fn()
  assert.equal(applied.length, 1, '到点一次应用')
  assert.equal(applied[0]!.text, Array.from({ length: 100 }, (_, i) => `第${i}段`).join(''), '之和 ≡ 逐增量拼接（零丢失零乱序）')
  assert.equal(t.pending(), false, '冲刷后无在途')
  push('继续')
  assert.equal(timers.length, 2, '尾随增量再排一次（尾沿必达）')
  timers[1]!.fn()
  assert.equal(applied[1]!.text.endsWith('继续'), true)
  assert.equal(applied[1]!.text.startsWith('第0段'), true, '缓冲跨窗口连续（同一回合不清零）')
  push('半截')
  t.flushNow() // assistant 全文事件到达 = 立即冲刷（不等窗口）
  assert.equal(applied.at(-1)!.text.endsWith('半截'), true)
  assert.equal(t.pending(), false)
  t.flushNow() // 无在途 = 空操作
  assert.equal(applied.length, 3, '空冲刷不重复应用')
  push('思考', '想一想')
  assert.equal(applied.length, 3, '思考增量同样入窗')
  timers.at(-1)!.fn()
  assert.equal(applied.at(-1)!.thinking, '想一想', '思考与正文独立流共存')
  t.reset() // 换会话 / 回合收口 = 清空
  assert.equal(applied.at(-1), null, 'reset 应用空缓冲')
  assert.equal(t.pending(), false, 'reset 清在途冲刷')
  push('新回合增量', undefined, 'T9')
  timers.at(-1)!.fn()
  assert.equal(applied.at(-1)!.turnId, 'T9', 'reset 后从干净缓冲起（不带上一回合残字）')
  // 窗口钳定：过小 = 每帧重渲（等于没节流），过大 = 可感卡顿
  for (const [ask, lo, hi] of [[1, 16, 40], [50, 40, 80], [10_000, 100, 250]] as const) {
    const c = createDeltaThrottle({ windowMs: ask, apply: () => {}, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length }, clearTimer: () => {} })
    c.push({ workspaceId: 'ws', sessionId: 's', turnId: 'T1', ts: 0, textDelta: 'x' })
    const got = timers.at(-1)!.ms
    assert.ok(got >= lo && got <= hi, `窗口 ${ask}ms → 实际 ${got}ms（须在 [${lo}, ${hi}]）`)
  }
})

test('ZS-4g 静态门：渲染层裸 innerHTML 仅 MdBody 一处；MdBody 链接门走 mdLinkAction；助手气泡只经 AgentBubble', async () => {
  const { readdirSync, statSync } = await import('node:fs')
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))
  const code = (p: string): string => readFileSync(p, 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
  const holders = walk(join(SRC, 'renderer'))
    .filter((p) => /\.(ts|tsx)$/.test(p))
    .filter((p) => code(p).includes('dangerouslySetInnerHTML'))
    .map((p) => p.split(/[\\/]/).slice(-1)[0])
  assert.deepEqual(holders, ['MdBody.tsx'], `dangerouslySetInnerHTML 仅 MdBody 持有（实际 ${holders.join(', ')}）`)
  const body = read('renderer', 'MdBody.tsx')
  assert.match(body, /mdLinkAction\(/, 'MdBody 点击门复用 mdLinkAction（单一事实源）')
  assert.doesNotMatch(body, /\^https\?:\\\/\\\//, 'MdBody 不再自持一份协议正则')
  const bind = read('renderer', 'agent-md.ts')
  assert.doesNotMatch(bind, /dangerouslySetInnerHTML/, '管线绑定文件不碰 DOM')
  assert.match(bind, /DOMPurify\.sanitize\(html, policy\)/, '消毒 = DOMPurify 携策略表')
  assert.match(bind, /isSupported/, 'DOMPurify 不可用时 fail-closed（不裸渲染）')
  const stream = read('renderer', 'ChatStream.tsx')
  assert.match(stream, /export const AgentBubble = memo\(/, '助手气泡组件在位（memo）')
  assert.match(stream, /renderAgentMdDom\(/, '气泡正文只经 Markdown 管线')
  assert.match(stream, /<MdBody /, '经 MdBody 链接门落 DOM')
  const app = read('renderer', 'App.tsx')
  assert.match(app, /<ChatStream\s/, 'App 接线聊天流组件')
  assert.doesNotMatch(app, /visibleItems\.map\(\(it, i\)/, 'App 不再内联渲染消息流')
})

// ────────────── ZS-5：工具卡语义化 + 生命周期 ──────────────

test('ZS-5a 参数摘要按工具分派——bash 命令原文 / fs 路径（内容不出现在摘要）/ 计数文案 / 子代理任务 + 类型徽标 / 浏览器动作 + 域名 / 其余键名', async () => {
  const { toolArgSummary } = await toolRows()
  assert.deepEqual(toolArgSummary('bash_run', { command: 'dir /b\r\necho hi', cwd: '.' }), { kind: 'command', text: 'dir /b\r\necho hi', lines: 2 }, 'bash = 命令原文等宽块（多行可折叠）')
  assert.deepEqual(toolArgSummary('bash_run', {}), { kind: 'command', text: '（无命令）', lines: 1 }, '缺命令显式标注（不显 JSON 噪声）')
  assert.deepEqual(toolArgSummary('fs_read', { path: 'src/a.ts' }), { kind: 'path', text: 'src/a.ts' })
  const w = toolArgSummary('fs_write', { path: 'out/x.txt', content: 'SECRET-CONTENT'.repeat(50) })
  assert.equal(w.kind, 'path')
  assert.equal(w.text, 'out/x.txt')
  assert.equal(JSON.stringify(w).includes('SECRET-CONTENT'), false, 'fs_write 全文内容不进摘要')
  assert.deepEqual(toolArgSummary('todo_write', { todos: [1, 2, 3] }), { kind: 'count', text: '待办清单全量覆写（3 项）' })
  assert.deepEqual(toolArgSummary('ask_user', { questions: [{}, {}] }), { kind: 'count', text: '提问 2 问（等待作答）' })
  assert.deepEqual(toolArgSummary('subagent_spawn', { task: '调研 X', type: 'ptc' }), { kind: 'task', text: '调研 X', badge: 'ptc' })
  assert.deepEqual(toolArgSummary('subagent_spawn', { task: '调研 X' }), { kind: 'task', text: '调研 X', badge: 'readonly' }, '缺省类型档 = readonly')
  const long = toolArgSummary('subagent_spawn', { task: '很长的任务描述'.repeat(40) })
  assert.ok(long.kind === 'task' && long.text.length <= 124 && long.text.endsWith('…'), '任务摘要截断（全文在审计页）')
  assert.deepEqual(toolArgSummary('subagent_join', { id: 'sa1' }), { kind: 'task', text: 'sa1', badge: '汇合' })
  assert.deepEqual(toolArgSummary('subagent_kill', { id: 'sa1' }), { kind: 'task', text: 'sa1', badge: '终止' })
  assert.deepEqual(toolArgSummary('browser_open', { url: 'https://example.com/path?q=1' }), { kind: 'action', text: '打开 example.com', detail: 'https://example.com/path?q=1' })
  assert.deepEqual(toolArgSummary('browser_open', { url: 'not a url' }), { kind: 'action', text: '打开页面' }, '非法 URL 不抛、不外显')
  assert.deepEqual(toolArgSummary('browser_act', { action: 'click', selector: '#go' }), { kind: 'action', text: '操作 click · #go' })
  assert.deepEqual(toolArgSummary('browser_act', { action: 'type', value: '很长的输入值'.repeat(10) }), { kind: 'action', text: '操作 type' }, '无选择器/文本时只显动作（输入值不外显）')
  assert.deepEqual(toolArgSummary('browser_read', {}), { kind: 'action', text: '读取页面' })
  assert.deepEqual(toolArgSummary('run_code', { code: 'x', timeout: 5 }), { kind: 'keys', text: '键：code, timeout' }, 'run_code 不外显代码体——键名清单')
  assert.deepEqual(toolArgSummary('mcp__srv__tool', { a: 1, b: [1], c: 'x' }), { kind: 'keys', text: '键：a, b, c' }, 'MCP / 未知工具 = 键名清单（展开看 JSON 由视图层给）')
  assert.deepEqual(toolArgSummary('whatever', { k1: 1, k2: 2, k3: 3, k4: 4, k5: 5, k6: 6, k7: 7, k8: 8 }), { kind: 'keys', text: '键：k1, k2, k3, k4, k5, k6 …' }, '键名多于 6 个截断')
  for (const args of [{}, null, undefined, 'str', 42, [1]]) assert.deepEqual(toolArgSummary('x', args), { kind: 'none', text: '（无参数）' })
  assert.deepEqual(toolArgSummary('fs_read', { path: 42 }), { kind: 'keys', text: '键：path' }, 'path 非字符串 = 回退键名清单')
})

test('ZS-5b 标题动词化：进行时 / 完成时 / 失败 / 被拒 / 未派发 / 结果不明——按工具名词派生，未知工具回退「调用」', async () => {
  const { toolVerb, ToolPhase: PH } = await toolRows()
  assert.equal(PH.running, 'running')
  const table: Array<[string, string, string]> = [
    ['fs_read', '读取中', '已读取'], ['fs_write', '写入中', '已写入'], ['fs_delete', '删除中', '已删除'],
    ['subagent_spawn', '派生中', '已派生'], ['subagent_join', '等待汇合', '已汇合'], ['subagent_kill', '终止中', '已终止'],
    ['browser_open', '打开中', '已打开'], ['browser_act', '操作中', '已操作'], ['browser_shot', '截图中', '已截图'],
    ['run_code', '执行中', '已执行'], ['todo_write', '更新待办中', '待办已更新'],
    ['mcp__srv__tool', '调用中', '已调用'], ['完全未知', '调用中', '已调用'],
  ]
  for (const [tool, running, done] of table) {
    assert.equal(toolVerb(tool, 'running'), running)
    assert.equal(toolVerb(tool, 'done'), done)
  }
  assert.equal(toolVerb('bash_run', 'running'), '执行中')
  assert.equal(toolVerb('fs_read', 'failed'), '读取失败')
  assert.equal(toolVerb('fs_read', 'denied'), '读取被拒')
  assert.equal(toolVerb('fs_read', 'aborted'), '读取未派发')
  assert.equal(toolVerb('fs_read', 'recovered'), '读取结果不明')
  assert.equal(toolVerb('fs_read', 'missing'), '读取结果未落链')
  assert.equal(toolVerb('fs_read', 'authz'), '读取中', '等待授权时动词仍是进行时（徽标另给）')
})

test('ZS-5c 生命周期：等待授权 → 执行中 → 成功 / 失败 / 授权拒绝 / 未派发 / 恢复补记；bash 后台退出事实随卡', async () => {
  const { toolLifecycle, toolNeedsAttention } = await toolRows()
  const base = { tool: 'fs_read', result: null, error: null, authz: null, running: true } as const
  type CardIn = Parameters<typeof toolLifecycle>[0]
  const card = (o: Record<string, unknown>): CardIn => ({ ...base, ...o }) as CardIn
  assert.deepEqual(toolLifecycle(card({}), { authzWaiting: true }), { phase: 'authz', title: '读取中', badge: '等待授权', detail: null, needsAttention: false }, '授权卡在途 = 等待授权')
  assert.deepEqual(toolLifecycle(card({}), { authzWaiting: false }), { phase: 'running', title: '读取中', badge: null, detail: null, needsAttention: false }, '无结果且回合在跑 = 执行中（秒表由视图给）')
  assert.equal(toolLifecycle(card({ result: '{}', running: false }), { authzWaiting: false }).phase, 'done')
  const failed = toolLifecycle(card({ error: 'ENOENT: no such file', running: false }), { authzWaiting: false })
  // detail 恒 null：错误文本只由 err-line 出一次（ZS-5g——detail 再带一遍 = 同段错误上下并排）
  assert.deepEqual([failed.phase, failed.title, failed.badge, failed.detail], ['failed', '读取失败', '失败', null])
  const denied = toolLifecycle(card({ error: 'authorization-denied', authz: 'denied', running: false }), { authzWaiting: false })
  assert.deepEqual([denied.phase, denied.title, denied.badge], ['denied', '读取被拒', '授权拒绝'])
  assert.equal(toolLifecycle(card({ error: 'authorization-denied', authz: 'denied', running: false }), { authzWaiting: true }).phase, 'denied', '已拒优先于在途判定')
  assert.equal(toolLifecycle(card({ error: 'aborted-before-dispatch', running: false }), { authzWaiting: false }).phase, 'aborted')
  assert.equal(toolLifecycle(card({ error: 'recovered: process interrupted before dispatch result', recovered: true, running: false }), { authzWaiting: false }).phase, 'recovered', '恢复补记（payload.recovered）= 结果不明，不是失败也不是成功')
  assert.equal(toolLifecycle(card({ authz: 'granted', running: false }), { authzWaiting: false }).phase, 'missing', '授权通过留痕在、结果不在且回合已收口 = 结果未落链（显式，不猜成功）')
  const grantedThenRunning = toolLifecycle(card({ authz: 'granted', running: true }), { authzWaiting: false })
  assert.equal(grantedThenRunning.phase, 'running', '授权通过留痕不是结果——批准后、出结果前 = 执行中')
  assert.deepEqual(grantedThenRunning.badge, null)
  const bashDone = toolLifecycle(card({ tool: 'bash_run', result: '{"ok":true,"taskId":"b1","state":"running"}', running: false }), { authzWaiting: false })
  assert.deepEqual([bashDone.phase, bashDone.title, bashDone.detail], ['done', '已启动', '后台运行中'], 'bash 工具即刻返回 = 已启动（后台运行中）')
  const bashExit = toolLifecycle(card({ tool: 'bash_run', result: '{"taskId":"b1"}', running: false, bgExit: { seq: 9, exitCode: 0, durationMs: 12_400, stopped: false } }), { authzWaiting: false })
  assert.deepEqual([bashExit.title, bashExit.detail], ['已执行', 'exit=0 · 12s'], 'bash/exit 叙事到位 = 已执行（exit=N · 耗时）')
  const bashFail = toolLifecycle(card({ tool: 'bash_run', result: '{"taskId":"b1"}', running: false, bgExit: { seq: 9, exitCode: 3, durationMs: 900, stopped: false } }), { authzWaiting: false })
  assert.deepEqual([bashFail.phase, bashFail.badge, bashFail.detail], ['done', '非零退出', 'exit=3 · 0s'], '非零退出显式徽标')
  const bashStopped = toolLifecycle(card({ tool: 'bash_run', result: '{"taskId":"b1"}', running: false, bgExit: { seq: 9, exitCode: null, durationMs: 900, stopped: true } }), { authzWaiting: false })
  assert.deepEqual([bashStopped.badge, bashStopped.detail, bashStopped.needsAttention], ['已停止', '已停止 · 0s', false], '手动停止不是失败')
  const ask = (a: { answered: boolean; count: number }): string => toolLifecycle(card({ tool: 'ask_user', result: 'x', ask: a, running: false }), { authzWaiting: false }).title
  assert.equal(ask({ answered: true, count: 2 }), '已作答')
  assert.equal(ask({ answered: false, count: 0 }), '未答')
  // 需关注判定（分组折叠时永不吞）：失败 / 被拒 / 未派发 / 结果不明 / 结果未落链
  assert.equal(toolNeedsAttention(card({ result: 'x', running: false })), false)
  assert.equal(toolNeedsAttention(card({})), false, '执行中不是「需关注」（运行中的组另有恒展开规则）')
  for (const c of [card({ error: 'x', running: false }), card({ authz: 'denied', error: 'authorization-denied', running: false }), card({ recovered: true, error: 'recovered: x', running: false }), card({ authz: 'granted', running: false }), card({ running: false })]) {
    assert.equal(toolNeedsAttention(c), true, `需关注：${JSON.stringify(c)}`)
  }
  assert.equal(toolNeedsAttention(card({ tool: 'bash_run', result: '{"taskId":"b"}', running: false, bgExit: { seq: 1, exitCode: 2, durationMs: 1, stopped: false } })), true, '非零退出需关注')
})

test('ZS-5d 工具分类（分组摘要计数口径）', async () => {
  const { toolCategory } = await toolRows()
  const expect: Record<string, string> = {
    fs_read: 'read', fileviewer_get_view: 'read', fs_write: 'write', fs_delete: 'write',
    bash_run: 'command', subagent_spawn: 'agent', subagent_join: 'agent', subagent_kill: 'agent',
    ask_user: 'ask', todo_write: 'todo', browser_open: 'browser', browser_act: 'browser', run_code: 'code', mcp__a__b: 'other', nope: 'other',
  }
  for (const [tool, cat] of Object.entries(expect)) assert.equal(toolCategory(tool), cat, tool)
})

test('ZS-5e 宿主 E2E：授权 pending 卡携带 callId（= 工具调用 id）——卡与工具卡互锚数据源；运行时快照同带', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'car-zb29-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb29-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({
    userDataDir: userData,
    authzTimeoutMs: 120_000,
    modelFnOverride: (h: SessionHandle): HostModelFn => {
      let lastTurn = ''
      return async (): Promise<HostModelStep> => {
        const t = h.currentTurnId()
        if (t !== lastTurn) {
          lastTurn = t
          return { stopReason: 'toolUse', toolCalls: [{ id: 'call-zb29-1', tool: 'fs_write', args: { path: 'out/a.txt', content: 'hello' } }] }
        }
        h.log.append('model', 'assistant', t, 'done')
        return { stopReason: 'stop', text: 'done' }
      }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    const sent = (await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: sess.sessionId, text: '写文件' })) as { turnId: string }
    const deadline = Date.now() + 5000
    let pending: AuthzPendingPush | undefined
    while (!pending && Date.now() < deadline) {
      pending = pushes.find((m) => m.topic === 'push:authz-pending')?.payload as AuthzPendingPush | undefined
      if (!pending) await new Promise((r) => setTimeout(r, 10))
    }
    assert.ok(pending, '授权 pending 推送到达')
    assert.equal(pending.callId, 'call-zb29-1', 'pending.callId = 本次工具调用 id')
    const call = pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event).find((e) => e.kind === 'toolCall')
    assert.equal((call!.payload as { id: string }).id, 'call-zb29-1', '与链上 toolCall.id 同值（渲染层据此互锚）')
    assert.ok(pending.requestId.endsWith(':fs_write:call-zb29-1'), `requestId 仍为内核 authorizationId（${pending.requestId}）`)
    const snapPush = pushes.filter((m) => m.topic === 'push:session-runtime').map((m) => m.payload as SessionRuntimeState).find((r) => r.pendingAuthz.length > 0)
    assert.ok(snapPush, '等待期间有快照推送')
    assert.equal(snapPush.pendingAuthz[0]!.callId, 'call-zb29-1', '运行时快照里的在途卡同带 callId（刷新/切回后互锚不丢）')
    await svc.dispatch('authz:respond', { workspaceId: ws.id, sessionId: sess.sessionId, requestId: pending.requestId, decision: 'deny' })
    const endDeadline = Date.now() + 5000
    while (Date.now() < endDeadline && !pushes.some((m) => m.topic === 'push:session-event' && (m.payload as SessionEventPush).event.kind === 'turnEnd' && (m.payload as SessionEventPush).event.turnId === sent.turnId)) {
      await new Promise((r) => setTimeout(r, 10))
    }
  } finally {
    svc.dispose()
  }
})

test('ZS-5f 静态门：授权卡载荷加法 + 执行中判定 + 渲染接线（工具卡可寻址 / 等待授权徽标 / 执行中秒表 / 授权卡回链）', async () => {
  assert.match(read('shared', 'ipc-contract.ts'), /export interface AuthzPendingPush[\s\S]*?callId\?: string/, '契约：可选 callId（加法——旧宿主缺键兼容）')
  const handle = read('host-core', 'session-handle.ts')
  const emitAt = handle.indexOf('this.deps.emitAuthzPending({')
  assert.ok(emitAt >= 0, '人审门 emit 点在册')
  assert.match(handle.slice(emitAt, emitAt + 400), /callId: call\.id/, '主会话授权卡携带 callId')
  assert.match(read('host-core', 'subagent.ts'), /emitAuthzPending\(\{[\s\S]{0,400}?callId: call\.id/, '子代理人审卡同带（父面卡——子链调用 id）')
  const app = read('renderer', 'App.tsx')
  assert.match(app, /card\.running = card\.result === null && card\.error === null && card\.turnId === runningTurnId/, '执行中判定 = 无结果且回合 = 运行时快照的运行回合（不靠「回合未收口」猜——steer 的 user 事件带独立 turnId，会误伤）')
  assert.match(app, /callTs: e\.ts,/, '卡带调用落链时刻（秒表起点 = 链上 ts）')
  assert.match(app, /data-testid="authz-card"/, '授权卡可寻址')
  assert.match(app, /data-testid="authz-jump-tool"/, '授权卡 → 工具卡回链入口')
  const stream = read('renderer', 'ChatStream.tsx')
  assert.match(stream, /data-testid=\{`tool-card-\$\{card\.callId\}`\}/, '工具卡按 callId 可寻址')
  assert.match(stream, /data-testid=\{`tool-authz-waiting-\$\{card\.callId\}`\}/, '等待授权徽标可寻址')
  assert.match(stream, /data-testid="tool-stopwatch"/, '执行中秒表可寻址')
  assert.match(stream, /toolLifecycle\(/, '生命周期走纯函数（禁散落推断）')
  assert.match(stream, /toolArgSummary\(/, '参数摘要按工具分派走纯函数')
  assert.doesNotMatch(stream, /nowTick/, '秒表走 tick 上下文——nowTick 不进回合段 props（500ms 一跳不得全流重渲）')
})

test('ZS-5g 卡头 / 卡体不重复呈现（终验截图抓出两处）：失败 / 恢复补记卡的 detail 恒 null——错误文本只由 err-line 出一次（detail 再带一遍 = 同段 ENOENT 灰字 + 红字上下并排）；等待授权的可点互锚钮在时不出同文案静态徽标（两个「等待授权」并排）', async () => {
  const { toolLifecycle } = await toolRows()
  const base = { tool: 'fs_read', result: null, authz: null, running: false } as const
  type CardIn = Parameters<typeof toolLifecycle>[0]
  const failed = toolLifecycle({ ...base, error: 'ENOENT: no such file' } as CardIn, { authzWaiting: false })
  assert.deepEqual([failed.phase, failed.badge, failed.detail], ['failed', '失败', null], '失败卡：detail 不复述错误')
  const recovered = toolLifecycle({ ...base, error: 'recovered: x', recovered: true } as CardIn, { authzWaiting: false })
  assert.deepEqual([recovered.phase, recovered.badge, recovered.detail], ['recovered', '恢复补记', null], '恢复补记卡同')
  const bashExit = toolLifecycle({ tool: 'bash_run', result: '{"taskId":"b1"}', error: null, authz: null, running: false, bgExit: { seq: 9, exitCode: 0, durationMs: 12_400, stopped: false } } as CardIn, { authzWaiting: false })
  assert.equal(bashExit.detail, 'exit=0 · 12s', '非错误的 detail（bash 退出事实行）不受影响')
  const stream = read('renderer', 'ChatStream.tsx')
  assert.equal((stream.match(/\{card\.error\}/g) ?? []).length, 1, '错误文本渲染位唯一 = err-line')
  assert.match(stream, /\{lc\.detail !== null && <div className="tc-detail-line">/, 'detail 行无条件渲染——去重口径在纯函数（视图不散落「detail 是否等于 error」的比较）')
  // 等待授权：可点钮（互锚入口）在时，同文案静态徽标不渲染；授权卡不在本流（子链调用等）才落回静态徽标
  const staticBadge = /\{lc\.badge !== null && ([^\n]+?) && \(\s*<span className=\{`tc-badge\$\{warn \? ' tc-warn' : ''\}`\}>\{lc\.badge\}<\/span>\s*\)/.exec(stream)
  assert.ok(staticBadge, '静态徽标渲染位可定位，且带第二个条件')
  assert.match(staticBadge[1]!, /lc\.phase === 'authz' && requestId !== undefined/, '等待授权 + 授权卡在途 = 可点钮已在卡头 → 静态徽标不出')
  assert.match(stream, /data-testid=\{`tool-authz-waiting-\$\{card\.callId\}`\}[\s\S]{0,400}?等待授权/, '可点钮文案 = 等待授权（互锚入口不撤）')
})

// ────────────── ZS-6：结果折叠 + 分组摘要 ──────────────

test('ZS-6a 结果折叠阈值：> 600 字符 或 > 12 行 → 折叠；头段不越阈值；短结果原样', async () => {
  const { foldToolResult, FOLD_RESULT_CHARS, FOLD_RESULT_LINES } = await flow()
  assert.equal(FOLD_RESULT_CHARS, 600)
  assert.equal(FOLD_RESULT_LINES, 12)
  const short = foldToolResult('{"ok":true}')
  // 【落码期测试修正 ④，登记于落码记录】原写 chars: 9——'{ "ok" : true }' 手数错了（11 个字符）；实现按 text.length 计是对的
  assert.deepEqual(short, { folded: false, head: '{"ok":true}', chars: '{"ok":true}'.length, lines: 1 })
  assert.equal(foldToolResult('x'.repeat(600)).folded, false, '恰 600 字符不折叠')
  const over = foldToolResult('x'.repeat(601))
  assert.deepEqual([over.folded, over.chars, over.head.length], [true, 601, 600], '超 1 字符即折叠；头段 = 前 600 字符')
  const lines13 = Array.from({ length: 13 }, (_, i) => `line-${i}`).join('\n')
  const l = foldToolResult(lines13)
  assert.deepEqual([l.folded, l.lines, l.head.split('\n').length], [true, 13, 12], '13 行折叠；头段 = 前 12 行')
  const both = foldToolResult(Array.from({ length: 30 }, () => 'y'.repeat(50)).join('\n'))
  assert.ok(both.folded && both.head.length <= 600 && both.head.split('\n').length <= 12, '双阈值同时满足的头段')
  assert.equal(foldToolResult('z'.repeat(1200)).head, 'z'.repeat(600), '单行超长：头段截 600（全文仍在链上）')
  assert.deepEqual(foldToolResult(''), { folded: false, head: '', chars: 0, lines: 1 })
})

const cardLite = (n: number, tool: string, o: Record<string, unknown> = {}, turnId = 'T1'): Record<string, unknown> =>
  ({ callId: `c${n}`, tool, args: { p: 1 }, argsPreview: 'p', authz: null, result: '{}', error: null, seq: n, turnId, callTs: 0, running: false, ...o })
const tool = (n: number, t: string, o: Record<string, unknown> = {}, turnId?: string): Record<string, unknown> => ({ kind: 'tool', seq: n, card: cardLite(n, t, o, turnId) })
const userMsg = (n: number, turnId: string, o: Record<string, unknown> = {}): Record<string, unknown> => ({ kind: 'msg', seq: n, role: 'user', text: 'q', turnId, ...o })
const agentMsg = (n: number, text = 'a'): Record<string, unknown> => ({ kind: 'msg', seq: n, role: 'agent', text })
const line = (n: number, text = 'l'): Record<string, unknown> => ({ kind: 'line', seq: n, tone: 'dim', text })

test('ZS-6b 连续工具段成组：≥ 2 张同回合相邻工具卡成一组；单卡不成组；被其它行 / 新回合打断即分段；开关关闭 = 零分组', async () => {
  const { groupToolRuns } = await flow()
  const items = [
    userMsg(1, 'T1'),
    tool(2, 'fs_read'), tool(3, 'fs_read'), tool(4, 'bash_run'),
    agentMsg(5, '先看到这些'),
    tool(6, 'fs_write'),
    line(7, 'turn 收口'),
    userMsg(8, 'T2'),
    tool(9, 'fs_read'),
    agentMsg(10),
  ]
  const rows = groupToolRuns(items, { enabled: true })
  assert.equal(rows.length, 8, '10 项 → 8 行（3 张 → 1 组；单张工具卡保持独立行）')
  const g = rows[1]!
  assert.equal(g.kind, 'group')
  if (g.kind !== 'group') return
  assert.deepEqual(g.items.map((i) => (i.kind === 'tool' ? i.card.callId : '')), ['c2', 'c3', 'c4'], '组内保链序')
  assert.deepEqual(g.counts, { read: 2, command: 1 }, '按类别计数（链上 toolCall 直接派生）')
  assert.deepEqual([g.running, g.attention, g.turnId, g.seq], [false, 0, 'T1', 2], '组态 + 锚（seq = 段首卡——稳定键）')
  assert.ok(rows[3]!.kind === 'item' && rows[3]!.item.kind === 'tool', '单张工具卡保持独立行（不成组）')
  assert.equal(rows.filter((r) => r.kind === 'group').length, 1, 'assistant 行 / 叙事行 / 新回合都会打断相邻性')
  const off = groupToolRuns(items, { enabled: false })
  assert.equal(off.length, items.length, '开关关闭 = 逐项原样')
  assert.ok(off.every((r) => r.kind === 'item'))
  const twoRuns = [userMsg(1, 'T1'), tool(2, 'fs_read'), tool(3, 'fs_read'), agentMsg(4), tool(5, 'fs_read'), tool(6, 'bash_run'), tool(7, 'fs_read'), agentMsg(8)]
  assert.equal(groupToolRuns(twoRuns, { enabled: true }).filter((r) => r.kind === 'group').length, 2, '缺省阈值 2：两段各成组')
  assert.equal(groupToolRuns(twoRuns, { enabled: true, minGroup: 3 }).filter((r) => r.kind === 'group').length, 1, '阈值可调：3 张才成组时 2 张段不成组')
  // 跨回合相邻（上一回合末卡 + 下一回合首卡之间必有 user 行——天然分段）；组内卡同回合
  const cross = groupToolRuns([tool(1, 'fs_read', {}, 'T1'), tool(2, 'fs_read', {}, 'T2')], { enabled: true })
  assert.equal(cross.filter((r) => r.kind === 'group').length, 0, '不同回合的相邻卡不成组（回合边界即段边界）')
})

test('ZS-6c 分组状态：运行中的组不折叠；失败 / 被拒 / 结果不明的卡计入「需关注」——摘要不得掩盖', async () => {
  const { groupToolRuns, groupSummaryText } = await flow()
  const running = groupToolRuns([userMsg(1, 'T1'), tool(2, 'fs_read'), tool(3, 'bash_run', { result: null, error: null, running: true })], { enabled: true })
  const rg = running[1]!
  assert.equal(rg.kind, 'group')
  if (rg.kind !== 'group') return
  assert.equal(rg.running, true, '任一卡执行中 = 组运行中（恒展开）')
  assert.equal(rg.attention, 0)
  const mixed = groupToolRuns([userMsg(1, 'T1'), tool(2, 'fs_read'), tool(3, 'fs_read', { error: 'ENOENT', result: null }), tool(4, 'bash_run'), tool(5, 'fs_read', { authz: 'denied', error: 'authorization-denied', result: null }), tool(6, 'fs_read', { result: null, running: false })], { enabled: true })
  const mg = mixed[1]!
  assert.equal(mg.kind, 'group')
  if (mg.kind !== 'group') return
  assert.equal(mg.attention, 3, '失败 + 被拒 + 结果未落链 = 3（折叠时这些卡照常全量呈现）')
  assert.equal(groupSummaryText({ read: 3, command: 1 }), '查阅 3 项 · 执行 1 条命令')
  assert.equal(groupSummaryText({ write: 2 }), '修改 2 个文件')
  assert.equal(groupSummaryText({ read: 1, write: 1, command: 2, agent: 1, ask: 1, todo: 1, browser: 1, code: 1, other: 2 }), '查阅 1 项 · 执行 2 条命令 · 修改 1 个文件 · 浏览器操作 1 次 · 代码执行 1 次 · 子代理 1 次 · 提问 1 次 · 更新待办 1 次 · 其它 2 项')
  assert.equal(groupSummaryText({}), '')
})

test('ZS-6d 超大消息预览：> 6000 字符 或 > 200 行 → 预览 + 显示全文；预览在段落边界截断', async () => {
  const { bigMessagePreview, BIG_MESSAGE_CHARS, BIG_MESSAGE_LINES } = await flow()
  assert.equal(BIG_MESSAGE_CHARS, 6000)
  assert.equal(BIG_MESSAGE_LINES, 200)
  // 【落码期测试修正 ⑤，登记于落码记录】原写 chars: 4——'短消息' 是 3 个字符；改为按表达式计（不再手数）
  assert.deepEqual(bigMessagePreview('短消息'), { previewed: false, head: '短消息', chars: '短消息'.length })
  const paras = Array.from({ length: 400 }, (_, i) => `第 ${i} 段：${'内容'.repeat(10)}`).join('\n\n')
  const big = bigMessagePreview(paras)
  assert.equal(big.previewed, true)
  assert.equal(big.chars, paras.length)
  assert.ok(big.head.length <= 1600, `预览有界（实际 ${big.head.length}）`)
  assert.ok(big.head.endsWith('\n\n…'), '预览尾带省略标记')
  assert.equal(paras.indexOf(big.head.slice(0, -3)), 0, '预览 = 原文前缀（到段落边界）')
  const onePara = '句。'.repeat(5000)
  const soft = bigMessagePreview(onePara)
  assert.equal(soft.previewed, true)
  assert.ok(onePara.startsWith(soft.head.slice(0, -3)) && soft.head.length <= 1600, '无段落可断 = 软边界（句号 / 换行）')
  assert.equal(bigMessagePreview(Array.from({ length: 201 }, () => 'x').join('\n')).previewed, true, '行数超限同样预览')
  assert.equal(bigMessagePreview('x'.repeat(6000)).previewed, false, '恰 6000 字符不预览')
})

test('ZS-6e 静态门：折叠 / 分组 / 预览 / 「再显示」可寻址；个性化页总开关（端侧偏好不落链）', async () => {
  const stream = read('renderer', 'ChatStream.tsx')
  assert.match(stream, /foldToolResult\(/, '折叠判定走纯函数')
  assert.match(stream, /bigMessagePreview\(/, '超大消息预览走纯函数')
  assert.match(stream, /data-testid="tool-result-expand"/, '展开钮可寻址')
  // 【落码期测试修正 ③，登记于落码记录】原门找字面量 data-testid="tool-result-copy"；实现里复制钮是通用 CopyButton、
  // testid 经入参下发——DOM 属性相同（CDP 终验按 DOM 打）。门改钉「入参字面量 + 组件把入参落到 data-testid」两处
  assert.match(stream, /testid="tool-result-copy"/, '复制结果钮可寻址（testid 入参）')
  assert.match(stream, /data-testid=\{testid\}/, 'CopyButton 把 testid 落到 DOM 的 data-testid')
  assert.match(stream, /data-testid="tool-group"/, '分组可寻址')
  assert.match(stream, /data-testid="tool-group-toggle"/, '分组展开/收起钮可寻址')
  assert.match(stream, /data-testid="tool-group-more"/, '「再显示 M 张」可寻址')
  assert.match(stream, /data-testid="msg-full-toggle"/, '显示全文可寻址')
  const app = read('renderer', 'App.tsx')
  assert.match(app, /car-desktop\.groupToolRuns/, '分组总开关 = localStorage 端侧偏好')
  // 【2026-12-13 裁决，登记于落码记录】调用形态加 activeTurnId（含用户批准卡的组保持展开到回合结束——ZS-6j）；开关仍直通
  assert.match(app, /groupToolRuns\(windowed, \{ enabled: groupTools, activeTurnId/, '开关直通分组纯函数')
  const persona = read('renderer', 'views', 'PersonalizationView.tsx')
  assert.match(persona, /连续工具段分组摘要/, '个性化页有开关')
  assert.match(persona, /不落链/, '文案明示端侧偏好')
})

test('ZS-6g 真实会话成组：策略自动放行的授权叙事行（APPROVED·decidedBy=policy）随段——不打断相邻性；人工 / 超时 / 拒绝决策行与其它叙事行照旧打断（终验同链抓出：默认安全策略下逐卡落一条「授权决策 APPROVED（policy）」，分组在真实会话里零触发——只有无授权叙事的合成夹具成组）', async () => {
  const { groupToolRuns } = await flow()
  const auto = (n: number): Record<string, unknown> => ({ ...line(n, '授权决策 APPROVED（policy）'), tone: 'ok', autoAuthz: true })
  // 同链实测形态（S-mxkhghav）：卡 → 放行叙事 → 卡 → 放行叙事 → 卡 → 放行叙事
  const items = [userMsg(1, 'T1'), tool(3, 'fs_read'), auto(4), tool(7, 'fs_read'), auto(8), tool(11, 'fs_read'), auto(12), agentMsg(15)]
  const rows = groupToolRuns(items, { enabled: true })
  assert.equal(rows.length, 3, 'user / 组 / assistant')
  const g = rows[1]!
  assert.equal(g.kind, 'group')
  if (g.kind !== 'group') return
  assert.deepEqual(
    g.items.map((i) => (i.kind === 'tool' ? `tool:${i.card.callId}` : `line:${i.seq}`)),
    ['tool:c3', 'line:4', 'tool:c7', 'line:8', 'tool:c11', 'line:12'],
    '放行叙事行并入段内、保持链序（展开时照常呈现）',
  )
  assert.deepEqual([g.counts, g.cardCount, g.attention, g.seq, g.turnId], [{ read: 3 }, 3, 0, 3, 'T1'], '摘要只数工具卡（叙事行不计入「N 张」）；锚 = 段首卡')
  // 有人工语义 / 非放行的决策行：留在外面，照旧打断
  for (const human of [
    { ...line(4, '授权决策 APPROVED（user）'), tone: 'ok' },
    { ...line(4, '授权决策 DENIED（policy）'), tone: 'warn' },
    { ...line(4, '授权决策 DENIED（timeout）'), tone: 'warn' },
    { ...line(4, '授权决策 APPROVED（policy）'), tone: 'ok', autoAuthz: false },
  ]) {
    const r = groupToolRuns([userMsg(1, 'T1'), tool(2, 'fs_read'), human, tool(7, 'fs_read'), agentMsg(9)], { enabled: true })
    assert.equal(r.filter((x) => x.kind === 'group').length, 0, `非自动放行的决策行打断相邻性：${human.text}`)
    assert.ok(r.some((x) => x.kind === 'item' && x.item.kind === 'line' && x.item.text === human.text), '该行原样独立可见')
  }
  // 孤儿放行行（前无卡——如 fs_write 卡被「显示文件修改过程」开关隐藏）：原样独立成行，不吞
  const orphan = groupToolRuns([userMsg(1, 'T1'), auto(4), agentMsg(9)], { enabled: true })
  assert.ok(orphan.length === 3 && orphan.every((x) => x.kind === 'item'), '孤儿放行叙事行不丢、不成组')
  // 单卡 + 放行行：不足成组阈值——逐项原样
  const single = groupToolRuns([userMsg(1, 'T1'), tool(2, 'fs_read'), auto(4), agentMsg(9)], { enabled: true })
  assert.ok(single.length === 4 && single.every((x) => x.kind === 'item'), '单卡段不成组')
  assert.equal(groupToolRuns(items, { enabled: false }).length, items.length, '开关关闭 = 零分组（放行行照常独立可见）')
  // App：叙事行按链上事实打标（decision + decidedBy），不靠文案匹配
  const app = read('renderer', 'App.tsx')
  assert.match(app, /\.\.\.\(decision === 'APPROVED' && by === 'policy' \? \{ autoAuthz: true \} : \{\}\)/, '授权决策叙事行按 decision/decidedBy 事实打 autoAuthz 标')
  // 值比较不漏标（memo 判据）
  const { sameItem } = await flow()
  assert.equal(sameItem(line(1) as never, { ...line(1), autoAuthz: true } as never), false, 'autoAuthz 变化 = 行变化')
})

test('ZS-6h 样式门：滚动容器是列向 flex——批 B 新增的直接子元素显式 flex-shrink: 0；凡设 overflow 的必带（overflow 项的 min-height:auto 归零，内容一溢出整行被压扁——终验截图抓出：组行被压成一道边框线、DOM 断言全绿而屏上不可见）', async () => {
  const css = read('renderer', 'styles.css')
  // 极简规则表（只看顶层规则的选择器组 → 声明块）
  // 【落码期测试修正 ⑧，登记于落码记录】首版没剥 /* */ 注释——规则前的注释被并进首个选择器，`.tool-group` 永远匹配不上
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selectors: m[1]!.split(',').map((s) => s.trim()).filter(Boolean), decls: m[2]!.trim() }))
  const declsOf = (cls: string): string[] => rules.filter((r) => r.selectors.includes(cls)).map((r) => r.decls)
  const noShrink = (cls: string): boolean => declsOf(cls).some((d) => /(?:^|;)\s*flex-shrink:\s*0\s*(?:;|$)/.test(d))
  // 批 B 新增的三类直接子元素
  assert.ok(noShrink('.tool-group'), '组行不收缩')
  assert.ok(noShrink('.new-content-divider'), '新内容分隔线不收缩')
  assert.ok(noShrink('.chat-load-earlier'), '「显示更早」行不收缩')
  // 机制门：普通行靠 flex 项默认 min-height:auto 挡收缩；设了 overflow（≠ visible）的项最小高度归零——必带 flex-shrink: 0
  // 【落码期测试修正 ⑨，登记于落码记录】首版断言「既有 .msg / .line 带 flex-shrink: 0」——读错了（346 行那条属于
  // 头像 .msg .who）；既有行不收缩靠的是 min-height:auto。基线断言撤掉，换成按真机制写的 overflow 门
  assert.ok(declsOf('.tool-group').some((d) => /(?:^|;)\s*overflow\s*:\s*hidden/.test(d)), '前提：.tool-group 设了 overflow:hidden（圆角裁切）——本门的适用对象')
  for (const cls of ['.tool-group', '.new-content-divider', '.chat-load-earlier']) {
    if (declsOf(cls).some((d) => /(?:^|;)\s*overflow(?:-y)?\s*:\s*(?!visible)/.test(d))) assert.ok(noShrink(cls), `${cls} 设了 overflow → 必须 flex-shrink: 0`)
  }
  assert.match(css, /\.chat-scroll\s*\{[^}]*flex-direction:\s*column/, '前提：滚动容器是列向 flex（本门的适用条件）')
})

test('ZS-6i 人工批准回写工具卡（2026-12-13 裁决「含用户批准卡的组保持展开到回合结束」的数据源）：授权决策事件 APPROVED · decidedBy=user → 按 authorizationId 里的调用 id 回写对应卡 userApproved；策略放行 / 超时 / 拒绝不回写', async () => {
  const { callIdOfAuthzId } = await flow()
  // 首跑 TOOLS 真链（S-mxklwtoo-31dd）上的三种 authorizationId 形态
  assert.equal(callIdOfAuthzId('authz:S-mxklwtoo-31dd:T1:bash_run:call_baa2b90dbd1c4e9dbeb31d1a'), 'call_baa2b90dbd1c4e9dbeb31d1a', '人工门（批准本次 / 本次会话内始终允许）')
  assert.equal(callIdOfAuthzId('authz:S-mxklwtoo-31dd:policy:bash_run:chatcmpl-tool-8b011468a9986e65'), 'chatcmpl-tool-8b011468a9986e65', '会话级始终允许命中')
  assert.equal(callIdOfAuthzId('authz:S-mxklwtoo-31dd:rule:fs_read:call_1f028b7b536b41539482675c'), 'call_1f028b7b536b41539482675c', '规则直判')
  assert.equal(callIdOfAuthzId('authz:S-x:T1:bash_run:call:with:colons'), 'call:with:colons', '调用 id 含冒号：工具名之后整体是调用 id')
  // 无 authz: 前缀的四段 id 也不认（前缀判定不是装饰——去掉它，这类 id 会被切掉头 6 个字符后「碰巧」解析出调用 id）
  for (const bad of ['', 'authz:', 'authz:S-x', 'authz:S-x:T1', 'authz:S-x:T1:bash_run', 'authz:S-x:T1:bash_run:', 'S-x:T1:bash_run:call_1', 'sess-id:T1:bash_run:call_1']) {
    assert.equal(callIdOfAuthzId(bad), null, `形态不符 → null（不猜）：${bad}`)
  }
  // App：回写按 decision / decidedBy 事实（不靠文案），只认人工批准
  const app = read('renderer', 'App.tsx')
  const at = app.indexOf("e.kind === 'turnEnd' && e.turnId.startsWith('authz:')")
  assert.ok(at > 0, '授权决策分支可定位')
  const branch = app.slice(at, app.indexOf("} else if (e.kind === 'turnEnd') {", at))
  assert.match(branch, /decision === 'APPROVED' && by === 'user'/, '只认 APPROVED · decidedBy=user')
  assert.match(branch, /callIdOfAuthzId\(e\.turnId\)/, '按 authorizationId 取调用 id')
  assert.match(branch, /userApproved = true/, '回写卡')
})

test('ZS-6j 含用户批准卡的组保持展开到回合结束（2026-12-13 裁决；真模型演练抓出：bash_run 启动即返回，用户刚批准的命令和退出码 6~20ms 内被折进组头）：回合内不自动收起、回合收口后照常收起；运行中的组恒展开；无人工批准卡的组行为不变；用户点过以用户为准', async () => {
  const { groupToolRuns, groupAutoOpen, sameCard, sameRows } = await flow()
  const auto = (n: number): Record<string, unknown> => ({ ...line(n, '授权决策 APPROVED（policy）'), tone: 'ok', autoAuthz: true })
  const human = (n: number): Record<string, unknown> => ({ ...line(n, '授权决策 APPROVED（user）'), tone: 'ok' })
  // 首跑 TOOLS 同款：读文件卡 + 放行叙事 + 人工批准的命令卡（已返回）；其后人工决策行打断相邻性
  const items = [userMsg(1, 'T1'), tool(2, 'fs_read'), auto(3), tool(4, 'bash_run', { userApproved: true }), human(5), agentMsg(9)]
  const ga = groupToolRuns(items, { enabled: true, activeTurnId: 'T1' })[1]!
  assert.equal(ga.kind, 'group', '前提：两卡成组（人工决策行在组之后）')
  if (ga.kind !== 'group') return
  assert.deepEqual([ga.userApproved, ga.turnActive, ga.running], [true, true, false], '组含人工批准卡、所属回合在跑、卡已返回')
  assert.equal(groupAutoOpen(ga), true, '回合内保持展开——刚批准的命令和退出码直接可见')
  const gc = groupToolRuns(items, { enabled: true })[1]!
  if (gc.kind !== 'group') return
  assert.deepEqual([gc.userApproved, gc.turnActive], [true, false], '不传运行回合（既有调用形态）= 回合不在跑')
  assert.equal(groupAutoOpen(gc), false, '回合收口后照常收起')
  const other = groupToolRuns(items, { enabled: true, activeTurnId: 'T2' })[1]!
  if (other.kind !== 'group') return
  assert.equal(groupAutoOpen(other), false, '别的回合在跑不算')
  // 对照（2026-12-17 自主 Agent 语义变更）：当前回合即使无人工批准卡也默认展开，
  // 让执行过程可见；回合收口后仍收起（由上方 gc 判据守住）。
  const pg = groupToolRuns([userMsg(1, 'T1'), tool(2, 'fs_read'), auto(3), tool(4, 'fs_read'), auto(5), agentMsg(9)], { enabled: true, activeTurnId: 'T1' })[1]!
  if (pg.kind !== 'group') return
  assert.deepEqual([pg.userApproved, pg.turnActive, groupAutoOpen(pg)], [false, true, true])
  // 运行中的组恒展开（与人工批准无关）
  const rg = groupToolRuns([userMsg(1, 'T1'), tool(2, 'fs_read'), tool(3, 'bash_run', { result: null, error: null, running: true })], { enabled: true, activeTurnId: 'T1' })[1]!
  if (rg.kind !== 'group') return
  assert.deepEqual([rg.running, rg.userApproved, groupAutoOpen(rg)], [true, false, true])
  // 值比较不漏（回合段 memo 判据）：userApproved / turnActive 任一变化 = 行变化；等值重建不判变化
  assert.equal(sameCard(cardLite(4, 'bash_run', { userApproved: true }), cardLite(4, 'bash_run')), false, '卡上的 userApproved 变化 = 卡变化')
  assert.equal(sameCard(cardLite(4, 'bash_run', { userApproved: true }), cardLite(4, 'bash_run', { userApproved: true })), true)
  assert.equal(sameRows(groupToolRuns(items, { enabled: true, activeTurnId: 'T1' }), groupToolRuns(items, { enabled: true, activeTurnId: 'T1' })), true, '等值重建不判变化')
  assert.equal(sameRows(groupToolRuns(items, { enabled: true, activeTurnId: 'T1' }), groupToolRuns(items, { enabled: true })), false, '回合收口（turnActive 翻转）= 行变化——组要重渲收起')
  // 渲染接线：自动态走纯函数；用户点过以用户为准
  const stream = read('renderer', 'ChatStream.tsx')
  assert.match(stream, /const open = userOpen \?\? groupAutoOpen\(row\)/, '组展开 = 用户点过 ? 用户 : 自动态纯函数')
  assert.doesNotMatch(stream, /userOpen \?\? row\.running/, '旧自动态（运行中才展开）不再直用')
  const app = read('renderer', 'App.tsx')
  assert.match(app, /groupToolRuns\(windowed, \{ enabled: groupTools, activeTurnId/, '分组拿到运行回合（与 card.running 同源的快照 activeTurnId）')
})

// ────────────── ZS-7：思考按响应轮 ──────────────

interface EvLite {
  kind: string
  turnId: string
  seq: number
  ts: number
  payload: unknown
  meta?: Record<string, unknown> | null
}
const ev = (seq: number, kind: string, turnId: string, payload: unknown, ts: number, meta?: Record<string, unknown>): EvLite => ({ kind, turnId, seq, payload, ts, ...(meta ? { meta } : {}) })
/** 同回合两轮响应：轮 1 [usage, thinking×2, toolCall] → toolResult → 轮 2 [usage, thinking, assistant] */
const twoRounds = (): EvLite[] => [
  ev(0, 'user', 'T1', '问', 1_000),
  ev(1, 'usage', 'T1', {}, 14_000),
  ev(2, 'thinking', 'T1', '第一轮思考甲', 14_000, { blockIndex: 0 }),
  ev(3, 'thinking', 'T1', '第一轮思考乙', 14_000, { blockIndex: 1 }),
  ev(4, 'toolCall', 'T1', { id: 'c1', tool: 'fs_read', args: {} }, 14_001),
  ev(5, 'toolResult', 'T1', { id: 'c1', result: {} }, 15_000),
  ev(6, 'usage', 'T1', {}, 27_000),
  ev(7, 'thinking', 'T1', '第二轮思考', 27_000, { blockIndex: 0 }),
  ev(8, 'assistant', 'T1', '答', 27_001),
  ev(9, 'user', 'T2', '再问', 60_000),
  ev(10, 'thinking', 'T2', '独立回合', 63_000),
  ev(11, 'assistant', 'T2', '答二', 63_000),
]

test('ZS-7a 分段：连续 thinking 段各成一块、落在各自链上位置（内核 1.27.3 同口径——非连续即新轮）', async () => {
  const { thinkingSegmentsFrom } = await thinking()
  const segs = thinkingSegmentsFrom(twoRounds())
  assert.deepEqual(
    segs.map((s) => [s.turnId, s.firstSeq, s.chars, s.blocks, s.text]),
    [
      ['T1', 2, '第一轮思考甲'.length + '第一轮思考乙'.length, 2, '第一轮思考甲第一轮思考乙'],
      ['T1', 7, '第二轮思考'.length, 1, '第二轮思考'],
      ['T2', 10, '独立回合'.length, 1, '独立回合'],
    ],
    '同轮多块聚合不破（块间无他事件）；被 assistant / toolCall / 异回合事件隔断即新段',
  )
  // 隔断事件置于两块之间 = 两段（内核 prevKind !== 'thinking' 即重置）
  const split = [ev(0, 'thinking', 'T1', 'a', 1), ev(1, 'assistant', 'T1', 'x', 2), ev(2, 'thinking', 'T1', 'b', 3)]
  assert.equal(thinkingSegmentsFrom(split).length, 2, '非连续 thinking = 新响应轮')
  // usage 是响应起点（chatStep 先落 usage 再落 thinking）——纯壳响应不得沿用上一轮
  const shell = [ev(0, 'thinking', 'T1', 'a', 1), ev(1, 'usage', 'T1', {}, 2), ev(2, 'thinking', 'T1', 'b', 3)]
  assert.equal(thinkingSegmentsFrom(shell).length, 2, 'usage 隔断：两段')
  assert.deepEqual(thinkingSegmentsFrom([ev(0, 'thinking', 'T3', '', 1, { redacted: true })]), [], '空 payload 不产段（既有口径）')
  assert.deepEqual(thinkingSegmentsFrom([]), [])
})

test('ZS-7b 耗时 = 本轮耗时（上一事件 → 本轮响应落地）；链首无前驱 / 时钟倒挂 = null（不编数）', async () => {
  const { thinkingSegmentsFrom } = await thinking()
  const segs = thinkingSegmentsFrom(twoRounds())
  assert.equal(segs[0]!.durationMs, 13_000, '轮 1：user(1000) → 响应落地(14000)')
  assert.equal(segs[1]!.durationMs, 12_000, '轮 2：toolResult(15000) → 响应落地(27000)——usage / thinking 自身不计入起点')
  assert.equal(segs[2]!.durationMs, 3_000, 'T2 首轮：user → 落地')
  assert.equal(segs[0]!.roundStartSeq, 0)
  assert.equal(segs[1]!.roundStartSeq, 5)
  assert.equal(thinkingSegmentsFrom([ev(0, 'thinking', 'T1', 'x', 5)])[0]!.durationMs, null, '链首无前驱')
  assert.equal(thinkingSegmentsFrom([ev(0, 'user', 'T1', 'q', 900), ev(1, 'thinking', 'T1', 'x', 500)])[0]!.durationMs, null, '时钟倒挂 = 不可得')
})

test('ZS-7c OFF 掩蔽态逐字节不变：关显示时的行数据 ≡ v0.20.0 turn 级聚合（一条计数行、零原文、零分段时间面）', async () => {
  const { thinkingRowsForDisplay } = await thinking()
  const events = twoRounds()
  const off = thinkingRowsForDisplay(events, false)
  const legacy = thinkingTurnsFrom(events).map(({ turnId, chars, blocks, firstSeq, text }) => ({ turnId, chars, blocks, firstSeq, text, durationMs: null, segment: false }))
  assert.deepEqual(off, legacy, 'OFF：turn 级聚合原样（firstSeq / chars / blocks / text 全同）——主面仍只出一条「已思考 ~N 字 · K 块」计数行')
  const on = thinkingRowsForDisplay(events, true)
  assert.equal(on.length, 3, 'ON：按段')
  assert.ok(on.every((r) => r.segment === true), 'ON：段标记')
  assert.deepEqual(on.map((r) => r.durationMs), [13_000, 12_000, 3_000], 'ON：逐段本轮耗时')
})

test('ZS-7d 静态门：OFF 计数行模板 / 实时掩蔽行不变；ON 折叠头给本轮耗时；不可得不编 0s', async () => {
  const app = read('renderer', 'App.tsx')
  assert.match(app, /已思考 ~\$\{row\.chars\} 字 · \$\{row\.blocks\} 块（原文审计可见）/, 'OFF 计数行模板不变')
  assert.match(app, /thinkingRowsForDisplay\(events, showThinking\)/, 'buildChatItems 的思考行数据走展示口径纯函数')
  const stream = read('renderer', 'ChatStream.tsx')
  assert.match(stream, /思考中…（思考过程显示已关闭——原文审计页可见）/, 'OFF 实时掩蔽行不变')
  // 【2026-12-13 裁决，登记于落码记录】折叠头文案迁到 thinkHeadText 纯函数并改措辞（ZS-7f）——本门的落点随迁
  const st = read('renderer', 'stream-thinking.ts')
  assert.match(st, /本轮耗时\$\{/, 'ON 折叠头给本轮耗时')
  assert.match(stream, /\{thinkHeadText\(item\)\}/, '折叠头走 thinkHeadText')
  assert.match(stream, /function ThinkBlockBody[\s\S]{0,100}?useState\(true\)/, '自主 Agent 主面：思考块默认展开（2026-12-17；用户仍可收起）')
  assert.doesNotMatch(stream, /durationMs\) : 0/, '不可得时不编 0s')
})

test('ZS-7f 折叠头措辞（2026-12-13 裁决）：时长标成「本轮耗时」、排在计数之后——不挂在「思考」名下（真模型演练抓出：停等 / 超时场景「思考 · 本轮 2m00s」读起来像思考了 2 分钟，实际只想了约 1 秒）；不可得 = 明说，不编 0s', async () => {
  const { thinkHeadText } = await thinking()
  assert.equal(thinkHeadText({ chars: 203, blocks: 1, durationMs: 120_000 }), '思考 · ~203 字 · 1 块 · 本轮耗时 2m00s')
  assert.equal(thinkHeadText({ chars: 3010, blocks: 3, durationMs: 45_000 }), '思考 · ~3010 字 · 3 块 · 本轮耗时 45s')
  assert.equal(thinkHeadText({ chars: 203, blocks: 1, durationMs: null }), '思考 · ~203 字 · 1 块 · 本轮耗时不可得', '不可得不编 0s')
  const stream = read('renderer', 'ChatStream.tsx')
  assert.doesNotMatch(stream, /思考 · 本轮 /, '旧措辞（时长紧跟「思考 · 本轮」）退役')
})

test('ZS-7e 落链即收口流式缓冲（终验时间线抓出）：thinking 事件到达 = 该段原文由落链块接管——实时条清零、在途增量作废（否则同段原文「落链块 + 实时条」重复上屏，且跨响应轮累加成「第一轮 + 第二轮」）；toolCall 事件到达 = 本响应轮收口（「正在调用工具…」不挂到回合结束）；缓冲属别的回合不动', async () => {
  const { createDeltaThrottle } = await throttle()
  const timers: Array<{ fn: () => void; ms: number }> = []
  const applied: Array<{ text: string; thinking: string; toolName: string | null; turnId: string } | null> = []
  const t = createDeltaThrottle({
    windowMs: 50,
    apply: (buf) => applied.push(buf ? { text: buf.text, thinking: buf.thinking, toolName: buf.toolName, turnId: buf.turnId } : null),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms })
      return timers.length
    },
    clearTimer: (h) => {
      timers[Number(h) - 1]!.fn = () => {}
    },
  })
  type Delta = Parameters<typeof t.push>[0]
  const push = (p: Record<string, unknown>, turnId = 'T1'): void => t.push({ workspaceId: 'ws', sessionId: 's', turnId, ts: 0, ...p } as Delta)
  const last = (): NonNullable<(typeof applied)[number]> => applied.at(-1)!
  // 第一轮：推理增量（已冲刷一窗 + 在途一窗）→ thinking 事件落链
  push({ thinkingDelta: '第一轮思考' })
  timers.at(-1)!.fn()
  assert.equal(last().thinking, '第一轮思考', '前提：已应用')
  push({ thinkingDelta: '。收尾' })
  assert.equal(t.pending(), true, '前提：在途')
  t.settle('T1', 'thinking')
  assert.deepEqual(last(), { text: '', thinking: '', toolName: null, turnId: 'T1' }, 'thinking 落链 = 实时条缓冲清零并立即应用')
  assert.equal(t.pending(), false, '在途增量同属该块——作废（不把已落链的原文再刷回实时条）')
  // 模型点名工具 → toolCall 事件落链 = 本响应轮收口
  push({ toolName: 'fs_read' })
  timers.at(-1)!.fn()
  assert.equal(last().toolName, 'fs_read', '前提：工具名入缓冲')
  push({ toolName: 'fs_read' })
  t.settle('T1', 'toolCall')
  assert.equal(applied.at(-1), null, 'toolCall 落链应用空缓冲（「正在调用工具…」指示撤——生命周期由工具卡承担）')
  assert.equal(t.pending(), false)
  // 第二轮：实时条只含本轮原文（不带第一轮）
  push({ thinkingDelta: '第二轮思考' })
  timers.at(-1)!.fn()
  assert.deepEqual(last(), { text: '', thinking: '第二轮思考', toolName: null, turnId: 'T1' }, '收口后从干净缓冲起')
  push({ textDelta: '作答' })
  timers.at(-1)!.fn()
  assert.deepEqual([last().thinking, last().text], ['第二轮思考', '作答'], '思考与正文独立流照旧')
  // 缓冲属别的回合：不动、不应用、在途保留
  push({ textDelta: '别的回合' }, 'T2')
  const n = applied.length
  t.settle('T1', 'thinking')
  t.settle('T1', 'toolCall')
  assert.equal(applied.length, n, '缓冲属别的回合 = 无应用')
  assert.equal(t.pending(), true, '在途冲刷保留')
  timers.at(-1)!.fn()
  assert.equal(last().text, '别的回合', '别的回合的缓冲完好')
  // 空缓冲上的 settle = 空操作（不凭空应用一次 null）
  t.reset()
  const m = applied.length
  t.settle('T1', 'thinking')
  t.settle('T2', 'toolCall')
  assert.equal(applied.length, m, '空缓冲 settle 不应用')
  // App 推送处理接线：落链事件到达即收口
  const app = read('renderer', 'App.tsx')
  assert.match(app, /p\.event\.kind === 'thinking'[\s\S]{0,700}?throttle\.settle\(p\.event\.turnId, 'thinking'\)/, 'thinking 事件 → settle(thinking)')
  assert.match(app, /p\.event\.kind === 'toolCall'[\s\S]{0,700}?throttle\.settle\(p\.event\.turnId, 'toolCall'\)/, 'toolCall 事件 → settle(toolCall)')
})

// ────────────── ZS-8 + ZS-17②：滚动跟随 / 窗口化 / 稳定键 ──────────────

test('ZS-8a 跟随状态机：贴底才跟随；离开贴底即脱钉（锚 = 此刻链头，其后新增 = 未读）；回到底部清零；未变不换引用', async () => {
  const { followOnScroll, followInitialState, FOLLOW_BOTTOM_PX } = await flow()
  const s0 = followInitialState()
  assert.deepEqual(s0, { pinned: true, anchorSeq: null }, '初始贴底')
  assert.ok(FOLLOW_BOTTOM_PX >= 8 && FOLLOW_BOTTOM_PX <= 80, `贴底判定合理（实际 ${FOLLOW_BOTTOM_PX}px）`)
  const up = followOnScroll(s0, false, 41)
  assert.deepEqual(up, { pinned: false, anchorSeq: 41 }, '离开贴底即脱钉；锚 = 此刻链头')
  assert.deepEqual(followOnScroll(up, false, 57), { pinned: false, anchorSeq: 41 }, '脱钉期间链在增长——锚不漂移（已读过的仍是已读）')
  assert.deepEqual(followOnScroll(up, true, 57), { pinned: true, anchorSeq: null }, '回到底部 = 重新贴底 + 清零')
  assert.equal(followOnScroll(s0, true, 41), s0, '贴底态的滚动事件不换引用（免重渲）')
  assert.equal(followOnScroll(up, false, 57), up, '脱钉态原引用')
  assert.deepEqual(followOnScroll(s0, false, null), { pinned: false, anchorSeq: null }, '空会话上翻（无链头）= 脱钉无锚')
})

test('ZS-8b 窗口化：默认只渲染最近 K 回合；起点锚定「回合首 user 行」而非下标；回合数不足 = 全量', async () => {
  const { windowStartIndex, countTurns, CHAT_WINDOW_TURNS } = await flow()
  assert.equal(CHAT_WINDOW_TURNS, 20)
  const items: Record<string, unknown>[] = []
  let n = 0
  for (let t = 1; t <= 30; t++) {
    items.push(userMsg(n++, `T${t}`))
    items.push(agentMsg(n++))
    items.push(agentMsg(n++))
  }
  assert.equal(countTurns(items), 30)
  assert.equal(windowStartIndex(items, 20), 30, '30 回合留 20：起点 = 第 11 回合的 user 行（30 个事件之后）')
  const startRow = items[windowStartIndex(items, 20)]!
  assert.ok(startRow.kind === 'msg' && startRow.role === 'user' && startRow.turnId === 'T11', '起点 = 第 11 回合的 user 行')
  assert.equal(windowStartIndex(items, 30), 0, 'K = 回合数 → 全量')
  assert.equal(windowStartIndex(items, 100), 0, 'K > 回合数 → 全量（不越界）')
  assert.equal(windowStartIndex([], 20), 0)
  const lead = [line(0, '会话已创建'), userMsg(1, 'T1'), agentMsg(2), userMsg(3, 'T2'), agentMsg(4)]
  assert.equal(windowStartIndex(lead, 1), 3, '留最近 1 回合 → 从 T2 的 user 行起（首回合前的叙事行随旧回合出窗，不单独悬空）')
  assert.equal(windowStartIndex(lead, 2), 0, '回合数 = K → 全量（会话首行叙事一并在内）')
  assert.equal(windowStartIndex(lead, 5), 0)
})

test('ZS-8c 新内容分隔线 + 阅读位：first-seen-after 锚定 seq（不按渲染下标）；贴底 = 读到链头，否则停在脱钉锚点', async () => {
  const { newContentIndex, lastSeenSeqOf, unreadCount } = await flow()
  const rows = [userMsg(1, 'T1'), agentMsg(2), userMsg(3, 'T2'), agentMsg(4)]
  assert.equal(newContentIndex(rows, null), -1, '无阅读位（首次打开）= 不插分隔线')
  assert.equal(newContentIndex(rows, 4), -1, '已读到链头 = 不插')
  assert.equal(newContentIndex(rows, 2), 2, '读到 seq2 → 分隔线插在 seq3 之前')
  assert.equal(newContentIndex(rows, 0), 0, '全未读 → 插在首行之前')
  assert.equal(newContentIndex(rows, 1), 1, '阅读位落在渲染窗口之前更早处也按 seq 判（不按渲染下标）')
  assert.equal(newContentIndex([], 3), -1)
  assert.equal(lastSeenSeqOf({ pinned: true, anchorSeq: null }, 41), 41, '贴底离开 = 读到链头')
  assert.equal(lastSeenSeqOf({ pinned: false, anchorSeq: 3 }, 41), 3, '上翻中离开 = 停在脱钉锚点')
  assert.equal(lastSeenSeqOf({ pinned: false, anchorSeq: null }, 41), 41, '空会话上翻离开（无锚）= 沿用链头')
  assert.equal(lastSeenSeqOf({ pinned: true, anchorSeq: null }, null), null, '空会话 = 无阅读位')
  assert.equal(unreadCount(rows, { pinned: false, anchorSeq: 2 }), 2, '未读 = 锚后的行数')
  assert.equal(unreadCount(rows, { pinned: true, anchorSeq: 2 }), 0, '贴底恒 0')
  assert.equal(unreadCount(rows, { pinned: false, anchorSeq: 4 }), 0, '上翻旧历史（无新内容）= 0')
})

test('ZS-8d 静态门（App）：贴底才滚底 / 回到底部钮 / 显示更早 / 阅读位 / 流式节流接线', async () => {
  const app = read('renderer', 'App.tsx')
  assert.match(app, /useMemo\(\(\) => buildChatItems\(events, activeTurnId \?\? \(sendInFlight \? optimisticRunningTurn\(events\) : undefined\), showThinking, runHeads\)/, 'buildChatItems 走 useMemo（流式增量不再全量重建）')
  assert.match(app, /if \(!followRef\.current\.pinned\) return/, '自动滚底以贴底态为闸')
  assert.match(app, /followOnScroll\(/, '滚动事件走纯函数状态机')
  assert.match(app, /lastSeenSeqOf\(/, '留屏阅读位走纯函数')
  assert.match(app, /newContentIndex\(/, '分隔线位置走纯函数')
  assert.match(app, /unreadCount\(/, '未读计数走纯函数')
  assert.match(app, /windowStartIndex\(/, '窗口起点走纯函数')
  assert.match(app, /data-testid="scroll-to-latest"/, '回到底部钮可寻址')
  assert.match(app, /data-testid="chat-load-earlier"/, '显示更早可寻址')
  assert.doesNotMatch(app, /\}, \[events, pendings\.length, stream\]\)/, '无条件滚底的旧 effect 退役')
  assert.match(app, /createDeltaThrottle\(/, '流式增量经节流器')
  assert.doesNotMatch(app, /setStream\(\(prev\) => applyStreamDelta\(prev, p\)\)/, '逐增量 setStream 退役（applyStreamDelta 由节流器内部归并）')
  assert.match(app, /readPosRef/, '会话级阅读位登记（批 D 持久化的接缝）')
})

test('ZS-8e 静态门（ChatStream）：分隔线可寻址 / seq 稳定键 / 回合段与行组件 memo / 行带 data-seq', async () => {
  const stream = read('renderer', 'ChatStream.tsx')
  assert.match(stream, /data-testid="new-content-divider"/, '新内容分隔线可寻址')
  assert.doesNotMatch(stream, /key=\{i\}/, '聊天流零数组下标 key')
  assert.match(stream, /data-seq=\{/, '行带链 seq（滚动位 → seq 的测量锚）')
  for (const name of ['TurnBlock', 'AgentBubble', 'ToolCardView', 'LineRow', 'ThinkBlock', 'ToolGroupView']) assert.match(stream, new RegExp(`export const ${name} = memo\\(`), `${name} 为 memo 组件`)
  assert.match(stream, /sameRows\(/, '回合段 memo 判据走按值比较纯函数')
})

test('ZS-8f 发送即回到最新：脱钉态下用户自己发送 → 重新贴底（锚清零）；贴底态发送 = 原引用（免重渲）。上翻保护只针对「自己来的新内容」——刚发出的消息不得落在视口外（终验实况抓出：脱钉后发送屏上无反应，只剩悬浮钮）', async () => {
  const { followOnSend, followInitialState } = await flow()
  const up = { pinned: false, anchorSeq: 42 }
  assert.deepEqual(followOnSend(up), followInitialState(), '脱钉态发送 → 贴底初态（未读锚清零）')
  assert.deepEqual(followOnSend({ pinned: false, anchorSeq: null }), followInitialState())
  const pinned = followInitialState()
  assert.equal(followOnSend(pinned), pinned, '贴底态发送 = 原引用（状态未变不换引用）')
  const app = read('renderer', 'App.tsx')
  const sendBody = app.slice(app.indexOf('const sendText = async'), app.indexOf('const retryTurn = async'))
  assert.ok(sendBody.length > 0, 'sendText 函数体可定位')
  assert.match(sendBody, /followOnSend\(/, '发送路径（输入框发送 / 入队并继续 / 【继续】/ 重发的共同入口）接入')
  assert.match(sendBody, /if \(!followRef\.current\.pinned\) scrollRef\.current\?\.scrollTo\(\{ top: scrollRef\.current\.scrollHeight \}\)/, '脱钉态发送即滚到当前底（用户消息落链后由贴底 effect 接续跟到新底）')
  // 审批 / 作答不在内：用户没离开正在读的东西——不得拽走视口
  const askAt = app.indexOf('const submitAsk = async')
  const askBody = app.slice(askAt, app.indexOf('\n  const ', askAt + 10))
  assert.doesNotMatch(askBody, /followOnSend\(/, '作答路径不接管视口')
  assert.equal((app.match(/followOnSend\(/g) ?? []).length, 1, '唯一接入点 = sendText')
})

test('ZS-8g 阅读位恢复的「不足一屏」收口（终验高频采样抓出）：未读内容从分隔线起不足一屏时，恢复滚动后同一布局帧内回到贴底态——不得先出「未读」标记（悬浮钮 + 分隔线）再被下一帧的滚动对账撤掉（闪一下）；超出视口则保持脱钉 + 标记', async () => {
  const { followOnScroll, followInitialState } = await flow()
  // 恢复 = 一次「滚到分隔线」后的滚动对账（状态机口径复用）：到底 = 重新贴底清锚；未到底 = 原引用
  const up = { pinned: false, anchorSeq: 18 }
  assert.deepEqual(followOnScroll(up, true, 21), followInitialState(), '不足一屏 = 分隔线贴到上沿即已在底部 → 贴底（新内容全在屏上，未读标记撤）')
  assert.equal(followOnScroll(up, false, 21), up, '超出视口 = 保持脱钉 + 标记')
  const app = read('renderer', 'App.tsx')
  const at = app.indexOf('scrollToDividerRef.current = false')
  assert.ok(at >= 0, '恢复 effect 可定位')
  const body = app.slice(at, app.indexOf('}, [flowRows])', at))
  assert.match(body, /divider\.getBoundingClientRect\(\)\.top - el\.getBoundingClientRect\(\)\.top/, '前提：先把分隔线滚到视口上沿')
  assert.match(body, /followOnScroll\(followRef\.current, el\.scrollHeight - el\.scrollTop - el\.clientHeight <= FOLLOW_BOTTOM_PX, events\.at\(-1\)\?\.seq \?\? null\)/, '恢复滚动后按同一贴底阈值对账（同一布局帧内——不等下一帧的 scroll 事件）')
  assert.match(body, /if \(next !== followRef\.current\) setFollow\(next\)/, '状态未变不换引用')
})

test('ZS-17 稳定键：行键 = 种类前缀 + seq（重排 / 插入不串键）；memo 判据按值比较', async () => {
  const { rowKey, sameRows } = await flow()
  assert.equal(rowKey({ kind: 'item', seq: 12, item: userMsg(12, 'T3') }), 'u12')
  assert.equal(rowKey({ kind: 'item', seq: 13, item: tool(13, 'fs_read') }), 't13')
  assert.equal(rowKey({ kind: 'item', seq: 14, item: agentMsg(14) }), 'a14')
  assert.equal(rowKey({ kind: 'item', seq: 15, item: line(15) }), 'l15')
  assert.equal(rowKey({ kind: 'item', seq: 5, item: { kind: 'think', seq: 5, turnId: 'T1', text: '', chars: 1, blocks: 1, durationMs: null } }), 'k5')
  assert.equal(rowKey({ kind: 'group', seq: 9, turnId: 'T1', items: [], counts: {}, running: false, attention: 0 }), 'g9')
  const keys = [userMsg(1, 'T1'), agentMsg(2), userMsg(3, 'T2'), agentMsg(4)].map((i, n) => rowKey({ kind: 'item', seq: n + 1, item: i }))
  assert.deepEqual(keys, ['u1', 'a2', 'u3', 'a4'])
  assert.equal(new Set(keys).size, keys.length, '键唯一')
  // memo 判据：buildChatItems 每次重建全量新对象——等值行必须判「未变」，否则 memo 形同虚设
  const a = [{ kind: 'item', seq: 1, item: userMsg(1, 'T1') }, { kind: 'item', seq: 2, item: tool(2, 'fs_read') }]
  const b = [{ kind: 'item', seq: 1, item: userMsg(1, 'T1') }, { kind: 'item', seq: 2, item: tool(2, 'fs_read') }]
  assert.equal(sameRows(a, b), true, '等值新对象 = 未变')
  assert.equal(sameRows(a, a), true)
  assert.equal(sameRows(a, [a[0]!]), false, '长度不同 = 变化')
  assert.equal(sameRows(a, [{ kind: 'item', seq: 1, item: userMsg(1, 'T1') }, { kind: 'item', seq: 2, item: tool(2, 'fs_read', { result: '{"ok":1}' }) }]), false, '结果到达 = 变化')
  assert.equal(sameRows(a, [{ kind: 'item', seq: 1, item: userMsg(1, 'T1') }, { kind: 'item', seq: 2, item: tool(2, 'fs_read', { running: false, callTs: 5 }) }]), false, '卡字段任一变化 = 变化')
  const g1 = [{ kind: 'group', seq: 3, turnId: 'T1', items: [tool(3, 'fs_read')], counts: { read: 1 }, running: true, attention: 0 }]
  const g2 = [{ kind: 'group', seq: 3, turnId: 'T1', items: [tool(3, 'fs_read')], counts: { read: 1 }, running: true, attention: 0 }]
  assert.equal(sameRows(g1, g2), true, '组行按值（含成员卡）')
  assert.equal(sameRows(g1, [{ ...g2[0]!, running: false }]), false, '组态变化 = 变化')
  assert.equal(sameRows(a, [agentMsg(1), b[1]!]), false, '种类不同 = 变化')
})
