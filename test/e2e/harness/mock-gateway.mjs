// CAR Desktop e2e · 假模型网关（OpenAI 兼容 SSE，动态端口；零依赖，端口 0 = 随机空闲）
// 台本词表沿用批 B mock-b.mjs（PERF:/MD/TOOLS/AUTHZ/EXIT3/THINK/TOOLFAIL/FAIL/LONG/TALL/其它 echo）。
import { createServer } from 'node:http'

const BIG = (name) => `以下是 ${name} 的内容摘要。` + '这一行是填充文本，用来把工具结果撑过折叠阈值。'.repeat(28)
const MD = [
  '## 改动摘要',
  '',
  '本次共调整 **3 个文件**，核心是 `buildChatItems` 的渲染分支：',
  '',
  '- `App.tsx`：接线新纯函数模块',
  '- `tool-rows.ts`：工具卡语义化（新增）',
  '- `chat-flow.ts`：折叠 / 分组 / 窗口化（新增）',
  '',
  '- [x] 已完成：纯函数面 + 单测',
  '- [ ] 未完成：CDP 终验',
  '- 普通列表项（应带圆点）',
  '',
  '> 引用块：屏面文字的事实本体仍是落链事件。',
  '',
  '| 文件 | 增 | 删 |',
  '|---|---|---|',
  '| App.tsx | 120 | 80 |',
  '| tool-rows.ts | 210 | 0 |',
  '',
  '```ts',
  'const rows = groupToolRuns(items, { enabled: true })',
  "console.log(rows.length, '行')",
  '```',
  '',
  '参考：[DOMPurify 文档](https://example.invalid/dompurify) · [相对路径](src/App.tsx) · [伪协议](javascript:alert(1))',
  '',
  '<img src=x onerror="window.__xss = (window.__xss || 0) + 1">',
  '<script>window.__xss = (window.__xss || 0) + 100</script>',
  '<button class="btn primary" onclick="window.__xss = 999">伪造的系统按钮</button>',
  '',
  'END-MD',
].join('\n')

/**
 * @param {{ port?: number, chunkMs?: number, verbose?: boolean }} opts
 * @returns {Promise<{ port:number, baseUrl:string, calls:()=>number, close:()=>Promise<void> }>}
 */
export function startMockGateway({ port = 0, chunkMs = 15, verbose = false } = {}) {
  let calls = 0
  let wikiGen = 0 // RepoWiki 生成代数（大纲请求计——页正文带代号）
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', async () => {
      const url = req.url ?? ''
      if (req.method === 'GET' && url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'mock' }] }))
        return
      }
      if (req.method === 'POST' && url.endsWith('/chat/completions')) {
        calls++
        let body = {}
        try { body = JSON.parse(raw) } catch { /* keep {} */ }
        const msgs = Array.isArray(body.messages) ? body.messages : []
        const textOf = (m) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((c) => c?.text ?? '').join(' ') : '')
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
        const lastText = textOf(lastUser)
        const autoContinuation = lastText.startsWith('[自动续跑')
        const autoAt = autoContinuation ? msgs.lastIndexOf(lastUser) : -1
        const toolResults = msgs.filter((m) => m.role === 'tool').length
        const autoToolResults = autoContinuation ? msgs.slice(autoAt + 1).filter((m) => m.role === 'tool').length : 0
        // TOOLFAIL 须排在 FAIL 前——'TOOLFAIL'.includes('FAIL')（批 B 实测踩坑）。
        // AGENT 只认用户首轮；自动续跑提示必须按 toolResult 进度执行，不能再次命中首轮台本。
        const script = ['PERF:', 'MD', 'KNOWLEDGE-READ', 'AGENT-WRAPUP', 'AGENT-PLAN', 'AGENT', 'TOOLS', 'AUTHZ', 'EXIT3', 'THINK', 'TOOLFAIL', 'FAIL', 'LONG', 'TALL', 'BGCHILD', 'BGSTREAM'].find((k) => lastText.includes(k)) ?? 'echo'
        if (verbose || lastText.includes('AGENT') || autoContinuation) console.log(`[mock] call #${calls} script=${script} msgs=${msgs.length} toolResults=${toolResults} auto=${autoContinuation} autoToolResults=${autoToolResults} last=${JSON.stringify(lastText).slice(0, 140)}`)
        // FAIL 的第二请求：不可重试的 4xx → 内核 error 收口（必须先于 SSE writeHead(200)）
        if (script === 'FAIL' && toolResults >= 3) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { type: 'invalid_request_error', message: 'mock: 第二请求被拒（zb27 场景复现）' } }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
        const send = (obj) => res.write('data: ' + JSON.stringify({ id: 'mock-' + calls, object: 'chat.completion.chunk', choices: [obj] }) + '\n\n')
        const finish = (reason) => {
          send({ index: 0, delta: {}, finish_reason: reason })
          res.write('data: [DONE]\n\n')
          res.end()
        }
        // LiveX-Wiki 随批 B（LX-5）：knowledge_read 台本——按 toolResults 进度连调 3 次：wiki 目录 → 读 00 总览页 → memory 目录；
        // 第 4 步收口（只有真正拿到 3 个工具结果才会出现 DONE 文本 → 行为证明 tool 全链真跑）。
        if (script === 'KNOWLEDGE-READ') {
          // 进度按「本回合」工具结果数算（会话前史可能有大量 role=tool，不能用全局 toolResults——首跑实测踩坑）。
          const krProgress = msgs.slice(msgs.lastIndexOf(lastUser) + 1).filter((m) => m.role === 'tool').length
          if (krProgress >= 3) {
            send({ index: 0, delta: { role: 'assistant', content: 'KNOWLEDGE-READ-DONE：已按需读取 RepoWiki 目录与总览页。' }, finish_reason: null })
            finish('stop')
            return
          }
          const krCalls = [
            { kind: 'wiki' },
            { kind: 'wiki', id: '00' },
            { kind: 'memory' },
          ]
          send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_kr_${calls}_${krProgress}`, type: 'function', function: { name: 'knowledge_read', arguments: JSON.stringify(krCalls[krProgress]) } }] }, finish_reason: null })
          finish('tool_calls')
          return
        }
        // LiveX-Wiki 随批 A：RepoWiki 生成台本——大纲提示词回大纲 JSON（每次大纲 = 一代，代数 +1），页面提示词回带代号的
        // 页正文（repo-wiki-batch-a 场景用：两代正文不同 → 版本历史回滚可观测）。
        if (lastText.includes('你是仓库文档助手。以下 JSON 是工作区文本文件清单')) {
          wikiGen++
          send({ index: 0, delta: { role: 'assistant', content: JSON.stringify([
            { id: '00', title: '项目总览', files: ['car.config.ts', 'a.txt'], focus: '总览' },
            { id: '01', title: '文本资料', files: ['b.txt', 'c.txt'], focus: '' },
          ]) }, finish_reason: null })
          finish('stop')
          return
        }
        if (lastText.includes('你是仓库文档助手。请为 RepoWiki 写页面「')) {
          send({ index: 0, delta: { role: 'assistant', content: `# 页面正文\n\n生成代号 RW-GEN-${wikiGen}：本页由假模型网关按台本生成。\n\n- 要点一（第 ${wikiGen} 代）\n- 要点二\n` }, finish_reason: null })
          finish('stop')
          return
        }
        // CR-3（收尾轮 / 【继续执行】）：收尾提示词只交代（纯文本收尾 → 收口落 stopped，不再续轮）；
        // 首轮与【继续执行】的消息各回一个 tool call → 步数上限 1 立刻触达 → 轮次预算止损 → 追加收尾轮
        if (lastText.startsWith('[收尾说明')) {
          send({ index: 0, delta: { role: 'assistant', content: 'AGENT-WRAPUP-DONE：收尾说明——已完成：读取 a.txt；未完成：其余；如何验证：链上工具结果；需要你做什么：决定是否继续。' }, finish_reason: null })
          finish('stop')
          return
        }
        if (lastText.startsWith('[继续执行') || script === 'AGENT-WRAPUP') {
          send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_wrapup_${calls}`, type: 'function', function: { name: 'fs_read', arguments: JSON.stringify({ path: 'a.txt' }) } }] }, finish_reason: null })
          finish('tool_calls')
          return
        }
        if (script.startsWith('PERF:')) {
          const n = Math.max(1, Math.min(2000, Number(script.slice(5)) || 300))
          send({ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null })
          for (let i = 1; i <= n; i++) {
            await new Promise((r) => setTimeout(r, chunkMs))
            send({ index: 0, delta: { content: `第 ${i} 段 流式文本 **加粗** 与 \`code${i}\`。` }, finish_reason: null })
          }
          finish('stop')
          return
        }
        if (script === 'TALL') {
          send({ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null })
          const lines = Array.from({ length: 170 }, (_, i) => `第 ${i + 1} 行：这是用来撑高消息流的填充文本行。`)
          for (let i = 0; i < lines.length; i += 10) {
            await new Promise((r) => setTimeout(r, 100))
            send({ index: 0, delta: { content: lines.slice(i, i + 10).join('\n') + (i + 10 < lines.length ? '\n' : '') }, finish_reason: null })
          }
          finish('stop')
          return
        }
        if (script === 'MD') {
          send({ index: 0, delta: { role: 'assistant', content: MD }, finish_reason: null })
          finish('stop')
          return
        }
        if (script === 'LONG') {
          send({ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null })
          for (let i = 1; i <= 70; i++) {
            await new Promise((r) => setTimeout(r, chunkMs))
            send({ index: 0, delta: { content: `第 ${i} 段：${'这是超长消息的填充段落，用来越过 6000 字符的预览阈值。'.repeat(3)}\n\n` }, finish_reason: null })
          }
          send({ index: 0, delta: { content: 'END-LONG' }, finish_reason: null })
          finish('stop')
          return
        }
        // 0.32.0 翻案⑧：子代理后台输出流——BGCHILD（子代理，先于 BGSTREAM 匹配）与 BGSTREAM（父会话）。
        // BGCHILD：一轮慢速长文本（约 3.5s）后收口；BGSTREAM：先派生 SA-SUB，下一次请求即收口（父回合不等子代理）
        if (script === 'BGCHILD') {
          const fill = '后台输出流实时跟随的填充文本，用来撑高子链视图。'.repeat(20)
          send({ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null })
          for (let i = 1; i <= 16; i++) {
            await new Promise((r) => setTimeout(r, 250))
            send({ index: 0, delta: { content: `子代理过程第 ${i} 段：${fill}\n` }, finish_reason: null })
          }
          send({ index: 0, delta: { content: '子代理结论行：后台调研完成。' }, finish_reason: null })
          finish('stop')
          return
        }
        if (script === 'BGSTREAM') {
          if (toolResults >= 1) {
            send({ index: 0, delta: { role: 'assistant', content: 'BGSTREAM-DONE：父回合已收口，子代理仍在后台运行。' }, finish_reason: null })
            finish('stop')
            return
          }
          send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_bg_spawn_${calls}`, type: 'function', function: { name: 'subagent_spawn', arguments: JSON.stringify({ task: 'BGCHILD 后台调研', id: 'SA-SUB' }) } }] }, finish_reason: null })
          finish('tool_calls')
          return
        }
        if (script === 'AGENT' || (script === 'AGENT-PLAN' && autoContinuation) || (script === 'echo' && autoContinuation)) {
          const progress = autoContinuation ? autoToolResults + 1 : toolResults
          // 首轮「计划已列出但尚未执行」不得伪装成已完成工作。
          if (progress >= 3) {
            send({ index: 0, delta: { reasoning_content: '两项实际工作均已完成，核对工具结果后交付。' }, finish_reason: null })
            send({ index: 0, delta: { role: 'assistant', content: 'AGENT-DONE：已读取文件并完成待办，不再需要追问。' }, finish_reason: null })
            finish('stop')
            return
          }
          if (progress >= 2) {
            send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_agent_todo2_${calls}`, type: 'function', function: { name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: '读取执行证据', status: 'done' }, { content: '执行并验证结果', status: 'done' }] }) } }] }, finish_reason: null })
            finish('tool_calls')
            return
          }
          if (progress >= 1) {
            send({ index: 0, delta: { reasoning_content: '待办不能代替执行，现在读取证据并验证。' }, finish_reason: null })
            send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_agent_read_${calls}`, type: 'function', function: { name: 'fs_read', arguments: JSON.stringify({ path: 'a.txt' }) } }] }, finish_reason: null })
            finish('tool_calls')
            return
          }
          send({ index: 0, delta: { reasoning_content: '先列两步计划，随后必须实际执行。' }, finish_reason: null })
          send({ index: 0, delta: { role: 'assistant', content: 'AGENT-PLAN-ONLY：计划已列出但尚未执行。' }, finish_reason: null })
          finish('stop')
          return
        }
        if (script === 'AGENT-PLAN' && !autoContinuation) {
          send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_agent_plan_${calls}`, type: 'function', function: { name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: '读取执行证据', status: 'pending' }, { content: '执行并验证结果', status: 'in_progress' }] }) } }] }, finish_reason: null })
          finish('tool_calls')
          return
        }
        if (script === 'TOOLS' || script === 'FAIL' || script === 'TOOLFAIL') {
          const need = 3
          if (toolResults >= need) {
            send({ index: 0, delta: { role: 'assistant', content: `工具环结束（mock call #${calls}）——${script}-DONE` }, finish_reason: null })
            finish('stop')
            return
          }
          const calls3 = script === 'TOOLFAIL' ? ['missing.txt', 'a.txt', 'b.txt'] : ['a.txt', 'b.txt', 'c.txt']
          calls3.forEach((f, i) =>
            send({ index: 0, delta: { tool_calls: [{ index: i, id: `call_${calls}_${i}`, type: 'function', function: { name: 'fs_read', arguments: JSON.stringify({ path: f }) } }] }, finish_reason: null }))
          finish('tool_calls')
          return
        }
        if (script === 'AUTHZ' || script === 'EXIT3') {
          if (toolResults >= 1) {
            send({ index: 0, delta: { role: 'assistant', content: `后台任务已启动（mock call #${calls}）——${script}-DONE` }, finish_reason: null })
            finish('stop')
            return
          }
          const command = script === 'AUTHZ' ? 'ping -n 4 127.0.0.1' : 'cmd /c exit 3'
          send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${script.toLowerCase()}_${calls}`, type: 'function', function: { name: 'bash_run', arguments: JSON.stringify({ command }) } }] }, finish_reason: null })
          finish('tool_calls')
          return
        }
        if (script === 'THINK') {
          const slow = lastText.includes('SLOW') ? (ms) => new Promise((r) => setTimeout(r, ms)) : () => Promise.resolve()
          if (toolResults >= 1) {
            for (const t of ['第二轮思考：文件读到了。', '组织答案。', '检查表格。', '收尾。']) {
              await slow(500)
              send({ index: 0, delta: { reasoning_content: t }, finish_reason: null })
            }
            send({ index: 0, delta: { role: 'assistant', content: '第二轮作答：`think.txt` 已读取。' }, finish_reason: null })
            finish('stop')
            return
          }
          for (const t of ['第一轮思考：需要先读文件。', '路径是 think.txt。', '只读操作。', '走 fs_read。', '参数已定。', '发出调用。']) {
            await slow(500)
            send({ index: 0, delta: { reasoning_content: t }, finish_reason: null })
          }
          send({ index: 0, delta: { tool_calls: [{ index: 0, id: `call_think_${calls}`, type: 'function', function: { name: 'fs_read', arguments: JSON.stringify({ path: 'think.txt' }) } }] }, finish_reason: null })
          finish('tool_calls')
          return
        }
        send({ index: 0, delta: { role: 'assistant', content: `确认：${lastText.slice(0, 40)}` }, finish_reason: null })
        finish('stop')
        return
      }
      res.writeHead(404).end()
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port
      resolve({
        port: actual,
        baseUrl: `http://127.0.0.1:${actual}/v1`,
        calls: () => calls,
        close: () => new Promise((r) => server.close(() => r())),
      })
    })
  })
}