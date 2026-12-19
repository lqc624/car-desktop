/**
 * zb31（0.26.0 批 C / 2026-12-08《ZCode会话交互借鉴与CAR桌面优化方案》ZS-9 / ZS-10 + C3~C5——用户
 * 逐项裁决全量立项；2026-12-13 四项口径裁决）：输入与导航——多行输入 + IME 保护 + 每会话草稿 +
 * 输入历史 + 拖拽/粘贴附件；快捷键最小集 + 重绑设置页；会话内查找（全事件域）；问题地图 + 气泡复制 +
 * 「改问法 = 分叉带原文」；斜杠命令菜单。
 *
 * 面：渲染层 + 端侧元数据（localStorage，不落链）——**内核 seam 零加法、零新 IPC**（唯一桥面加法 =
 * `pathForFile`：拖拽 / 粘贴文件取磁盘路径，无 IPC 通道——不进 zb19 配对门）。
 *
 * 判据：
 *  - C1（ZS-9）  Enter 发送 / Shift+Enter 换行；IME 合成态（isComposing / keyCode 229）Enter 既不发也不换行；
 *    草稿按 `ws::sid` 存取（渲染层 Map + localStorage 持久，端侧偏好不落链），切会话保存 / 恢复、发送成功清除；
 *    空输入 ↑ 逐条召回本会话链上 user 消息（零新存储）、↓ 回退、Esc 退出；拖拽 / 粘贴文件复用 attachmentAdd
 *    （路径取不到 = 显式列出跳过项，禁静默丢）。
 *  - C2（ZS-10） 快捷键最小集六组；重绑 = 冲突即拒（明示占用者，fail-visible）+ 默认键位不可被其它功能占用
 *    （2026-12-13 裁决）；单项【恢复默认】+ 整页【全部恢复默认】；偏好落 localStorage（2026-12-13 裁决）。
 *  - C3         查找域 = 全量事件（不只渲染窗口）：user / assistant 文本 + 工具参数与结果；命中按链序；
 *    定位 = 先扩窗口到目标 seq（keepTurnsForSeq 纯函数）再按 data-seq 锚点滚动。
 *  - C4         问题地图 = 各 user 消息摘要（纯派生；已撤回的排队消息不算「问」）；气泡【复制】仅 user /
 *    assistant 正文文本（2026-12-13 裁决）；【改问法】= sessionFork(upToSeq) + 原文带入子会话输入框——
 *    原链零改写、不新建 turnId、原文不落链。
 *  - C5         `/` 开头弹出既有动作映射（/compact /fork /model /policy /export /new）——零新语义。
 *
 * 【测试口径】仓库零 DOM 库（裁决新依赖零）——node 层钉纯函数面 + 静态门；真 DOM 行为（IME / 拖拽 /
 * 滚动定位 / 快捷键）由 CDP 终验打（落码记录 §验收）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ChatItem } from '../src/renderer/chat-items.ts'

const SRC = join(import.meta.dirname, '..', 'src')
const read = (...p: string[]): string => readFileSync(join(SRC, ...p), 'utf8')
/** 剥注释形态行（gates.spec 同款启发式——门禁扫代码不扫文档） */
const code = (text: string): string =>
  text
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return !(t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/'))
    })
    .join('\n')

/** 新模块按需装载：落码前因模块缺席而红（红证） */
const inputArea = (): Promise<typeof import('../src/renderer/input-area.ts')> => import('../src/renderer/input-area.ts')
const keybindings = (): Promise<typeof import('../src/renderer/keybindings.ts')> => import('../src/renderer/keybindings.ts')
const search = (): Promise<typeof import('../src/renderer/chat-search.ts')> => import('../src/renderer/chat-search.ts')
const slash = (): Promise<typeof import('../src/renderer/slash-commands.ts')> => import('../src/renderer/slash-commands.ts')
const flow = (): Promise<typeof import('../src/renderer/chat-flow.ts')> => import('../src/renderer/chat-flow.ts')

/** localStorage 形状的端侧存储替身（纯函数面注入——node 下无 localStorage） */
interface KV {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}
const kv = (): KV & { map: Map<string, string> } => {
  const map = new Map<string, string>()
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  }
}

const msg = (seq: number, role: 'user' | 'agent', text: string, extra: Record<string, unknown> = {}): ChatItem =>
  ({ kind: 'msg', seq, role, text, ...extra }) as ChatItem
const tool = (seq: number, name: string, args: Record<string, unknown> | null, result: string | null): ChatItem =>
  ({ kind: 'tool', seq, card: { callId: `c${seq}`, tool: name, args, argsPreview: '', authz: null, result, error: null, seq, turnId: `t${seq}`, callTs: 0, running: false } }) as ChatItem
const line = (seq: number, text: string): ChatItem => ({ kind: 'line', seq, tone: 'dim', text }) as ChatItem

// ────────────── C1（ZS-9）：输入区四件 ──────────────

test('C1a Enter 决策：Enter 发送 / Shift+Enter 换行 / IME 合成态两者皆不', async () => {
  const { enterDecision } = await inputArea()
  assert.equal(enterDecision({ key: 'Enter', shiftKey: false }, false), 'send')
  assert.equal(enterDecision({ key: 'Enter', shiftKey: true }, false), 'newline')
  // IME 合成中（中文输入法回车 = 选词上屏）：既不发也不换行
  assert.equal(enterDecision({ key: 'Enter', shiftKey: false }, true), 'none')
  assert.equal(enterDecision({ key: 'Enter', shiftKey: false, isComposing: true }, false), 'none')
  assert.equal(enterDecision({ key: 'Enter', shiftKey: true, isComposing: true }, true), 'none')
  // keyCode 229 = 合成期按键（旧内核 / Safari 形态，不带 isComposing）
  assert.equal(enterDecision({ key: 'Enter', shiftKey: false, keyCode: 229 }, false), 'none')
  // 非 Enter 键不归本函数管
  assert.equal(enterDecision({ key: 'a', shiftKey: false }, false), 'none')
  assert.equal(enterDecision({ key: 'ArrowUp', shiftKey: false }, false), 'none')
})

test('C1b 草稿按 ws::sid 隔离存取；发送成功清除；存储不可用降级不抛', async () => {
  const { draftKey, readDraft, writeDraft, clearDraft } = await inputArea()
  const store = kv()
  const a = draftKey('ws1', 's1')
  const b = draftKey('ws1', 's2')
  const c = draftKey('ws2', 's1')
  assert.notEqual(a, b)
  assert.notEqual(a, c)
  assert.ok(a.includes('ws1') && a.includes('s1'))
  assert.equal(readDraft(store, a), '', '无草稿 = 空串')
  writeDraft(store, a, '未发完的草稿')
  writeDraft(store, b, '另一个会话的草稿')
  assert.equal(readDraft(store, a), '未发完的草稿')
  assert.equal(readDraft(store, b), '另一个会话的草稿')
  assert.equal(readDraft(store, c), '', '跨工作区同 sid 不串')
  clearDraft(store, a)
  assert.equal(readDraft(store, a), '')
  assert.equal(readDraft(store, b), '另一个会话的草稿', '清一个会话不影响另一个')
  // 存储不可用（隐私模式 / 配额满）= 端侧偏好降级，不抛
  assert.doesNotThrow(() => writeDraft(null, a, 'x'))
  assert.equal(readDraft(null, a), '')
  const broken = { getItem: () => { throw new Error('quota') }, setItem: () => { throw new Error('quota') }, removeItem: () => { throw new Error('quota') } }
  assert.doesNotThrow(() => writeDraft(broken, a, 'x'))
  assert.equal(readDraft(broken, a), '')
  assert.doesNotThrow(() => clearDraft(broken, a))
})

test('C1c 输入历史：↑ 逐条召回链上 user 消息（最新在前）/ ↓ 回退 / Esc 退出 / 空输入才武装', async () => {
  const { userHistoryTexts, historyUp, historyDown, historyExit, historyInitial, shouldArmHistory } = await inputArea()
  const items: ChatItem[] = [
    line(1, '会话开始'),
    msg(2, 'user', '第一问'),
    msg(3, 'agent', '答一'),
    msg(4, 'user', '第二问'),
    tool(5, 'bash_run', { command: 'ls' }, 'ok'),
    msg(6, 'agent', '答二'),
    msg(7, 'user', '第三问'),
  ]
  const texts = userHistoryTexts(items)
  assert.deepEqual(texts, ['第三问', '第二问', '第一问'], '最新在前；agent / 工具 / 叙事行不入历史')
  // 空输入 + 不在历史态 = 可武装
  assert.equal(shouldArmHistory('', historyInitial()), true)
  assert.equal(shouldArmHistory('有字', historyInitial()), false)
  // ↑ 第一下 = 最近一条；继续 ↑ 往旧；到底不越界
  let s = historyInitial()
  let r = historyUp(s, texts, '')
  assert.deepEqual([r.state.idx, r.text], [0, '第三问'])
  r = historyUp(r.state, texts, r.text)
  assert.deepEqual([r.state.idx, r.text], [1, '第二问'])
  r = historyUp(r.state, texts, r.text)
  assert.deepEqual([r.state.idx, r.text], [2, '第一问'])
  r = historyUp(r.state, texts, r.text)
  assert.deepEqual([r.state.idx, r.text], [2, '第一问'], '最旧一条再按 ↑ 不越界')
  // ↓ 回退；退过第一条 = 回到进入历史态前的输入（空）
  r = historyDown(r.state, texts)
  assert.deepEqual([r.state.idx, r.text], [1, '第二问'])
  r = historyDown(r.state, texts)
  assert.deepEqual([r.state.idx, r.text], [0, '第三问'])
  r = historyDown(r.state, texts)
  assert.deepEqual([r.state.idx, r.text], [null, ''], '退到底 = 退出历史态并回到进入前的输入')
  // 不在历史态时 ↓ 不动输入
  const idle = historyDown(historyInitial(), texts)
  assert.deepEqual([idle.state.idx, idle.text], [null, ''])
  // Esc 退出历史态（文本保留——只是不再被 ↑/↓ 接管）
  r = historyUp(historyInitial(), texts, '')
  assert.equal(historyExit(r.state).idx, null)
  // 进入历史态前的输入被记住（↓ 退回时还原）
  r = historyUp(historyInitial(), texts, '')
  r = historyDown(r.state, texts)
  assert.equal(r.text, '', '进入前为空 → 退回为空')
  // 链上零 user 消息 = ↑ 不改输入
  const none = historyUp(historyInitial(), [], '现有输入')
  assert.deepEqual([none.state.idx, none.text], [null, '现有输入'])
})

test('C1e 多行自动增高：随内容长高，上限约 8 行（超出转滚动，不吃掉消息流）', async () => {
  const { inputHeight, MAX_INPUT_ROWS } = await inputArea()
  assert.equal(MAX_INPUT_ROWS, 8)
  assert.equal(inputHeight(20, 20), 20, '一行 = 一倍行高')
  assert.equal(inputHeight(60, 20), 60, '三行 = 三倍行高')
  assert.equal(inputHeight(400, 20), 160, '超上限 = 封顶 8 行')
  assert.equal(inputHeight(160, 20), 160, '恰好 8 行')
  assert.equal(inputHeight(0, 20), 20, '内容高不可得 = 至少一行')
  assert.equal(inputHeight(60, 0), 60, '行高不可得按 20px 兜底 → 60/20 = 3 行')
  assert.equal(inputHeight(400, 0), 160, '兜底行高同样受上限约束')
})

test('C1d 拖拽 / 粘贴取路径：取不到路径的文件显式列入跳过项（禁静默丢）', async () => {
  const { collectAttachPaths } = await inputArea()
  const r = collectAttachPaths([
    { name: 'a.txt', path: 'D:/w/a.txt' },
    { name: 'shot.png', path: '' }, // 剪贴板截图：非磁盘文件，桥面取不到路径
    { name: 'b.md', path: 'D:/w/b.md' },
    { name: 'dup.txt', path: 'D:/w/a.txt' },
  ])
  assert.deepEqual(r.paths, ['D:/w/a.txt', 'D:/w/b.md'], '按到达序去重')
  assert.deepEqual(r.skipped, ['shot.png'], '取不到路径 = 显式列出（图片多模态不在本篇）')
  assert.deepEqual(collectAttachPaths([]), { paths: [], skipped: [] })
})

// ────────────── C2（ZS-10）：快捷键 + 重绑 ──────────────

test('C2a 默认六组绑定与标签；组合键格式化 / 匹配', async () => {
  const { DEFAULT_BINDINGS, ACTION_ORDER, ACTION_LABEL, formatCombo, comboOf, matchAction } = await keybindings()
  assert.deepEqual([...ACTION_ORDER].sort(), ['findInSession', 'newSession', 'nextSession', 'prevSession', 'sessionSwitch', 'steerSend', 'stopTurn'].sort())
  const d = DEFAULT_BINDINGS
  assert.equal(formatCombo(d.newSession), 'Ctrl+N')
  assert.equal(formatCombo(d.sessionSwitch), 'Ctrl+K')
  assert.equal(formatCombo(d.findInSession), 'Ctrl+F')
  assert.equal(formatCombo(d.stopTurn), 'Esc')
  assert.equal(formatCombo(d.steerSend), 'Ctrl+Enter')
  assert.equal(formatCombo(d.prevSession), 'Ctrl+↑')
  assert.equal(formatCombo(d.nextSession), 'Ctrl+↓')
  for (const a of ACTION_ORDER) assert.ok(ACTION_LABEL[a].length > 0, `动作 ${a} 有中文标签`)
  // 事件 → 组合键（大小写不敏感）
  assert.equal(formatCombo(comboOf({ key: 'n', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false })), 'Ctrl+N')
  assert.equal(formatCombo(comboOf({ key: 'Escape', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false })), 'Esc')
  assert.equal(formatCombo(comboOf({ key: 'ArrowUp', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false })), 'Ctrl+↑')
  // 匹配：默认表逐键命中；修饰键多按不命中
  assert.equal(matchAction(d, { key: 'n', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }), 'newSession')
  assert.equal(matchAction(d, { key: 'N', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }), 'newSession')
  assert.equal(matchAction(d, { key: 'n', ctrlKey: true, altKey: false, shiftKey: true, metaKey: false }), null, 'Ctrl+Shift+N 不命中 Ctrl+N')
  assert.equal(matchAction(d, { key: 'n', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), null, '裸 N 不命中（不抢打字）')
  assert.equal(matchAction(d, { key: 'Enter', ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }), 'steerSend')
  assert.equal(matchAction(d, { key: 'Escape', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), 'stopTurn')
})

test('C2b 重绑：冲突即拒（明示占用者）+ 默认键位不可被其它功能占用 + 不得抢纯打字键', async () => {
  const { DEFAULT_BINDINGS, ACTION_LABEL, formatCombo, validateRebind, comboOf } = await keybindings()
  const base = { ...DEFAULT_BINDINGS }
  const c = (key: string, ctrl = false): ReturnType<typeof comboOf> => comboOf({ key, ctrlKey: ctrl, altKey: false, shiftKey: false, metaKey: false })
  // 1) 撞另一个功能的当前键位 → 拒并指出占用者（fail-visible，不静默覆盖）
  const clash = validateRebind(base, 'newSession', c('k', true))
  assert.equal(clash.ok, false)
  assert.equal(clash.occupant, 'sessionSwitch')
  assert.ok(clash.reason.includes(ACTION_LABEL.sessionSwitch), '拒绝理由点名占用者')
  // 2) 撞默认键位（即使占用者已改走）→ 仍拒（默认不可覆盖）
  const moved = validateRebind(base, 'sessionSwitch', c('j', true))
  assert.equal(moved.ok, true)
  const reserved = validateRebind(moved.bindings, 'newSession', c('k', true))
  assert.equal(reserved.ok, false, 'Ctrl+K 虽已空出，但仍是默认键位——不可被别的功能占用')
  assert.equal(reserved.occupant, 'sessionSwitch')
  // 3) 撞自己的默认键位 = 改回默认 → 允许
  const back = validateRebind(moved.bindings, 'sessionSwitch', c('k', true))
  assert.equal(back.ok, true)
  assert.equal(back.occupant, null)
  // 4) 纯打字键（无 ctrl/alt/meta）→ 拒（Esc 例外——停止回合本就无修饰键）
  assert.equal(validateRebind(base, 'newSession', c('n')).ok, false)
  assert.equal(validateRebind(base, 'newSession', c('N')).ok, false, 'Shift 不算修饰键')
  assert.equal(validateRebind(base, 'stopTurn', c('Escape')).ok, true)
  // 5) 合法新键位 → ok，且只改该动作
  const ok = validateRebind(base, 'newSession', c('j', true))
  assert.equal(ok.ok, true)
  assert.equal(ok.occupant, null)
  assert.equal(formatCombo(ok.bindings.newSession), 'Ctrl+J')
  assert.equal(ok.bindings.sessionSwitch, base.sessionSwitch)
  assert.equal(ok.bindings.stopTurn, base.stopTurn)
})

test('C2c 单项恢复默认 / 全部恢复默认；偏好落 localStorage 且非法值回落默认', async () => {
  const { DEFAULT_BINDINGS, validateRebind, resetAction, resetAll, isDefaultBinding, overridesOf, bindingsFromOverrides, readBindings, writeBindings, KEYBINDINGS_STORAGE_KEY, comboOf } = await keybindings()
  const c = (key: string, ctrl = false): ReturnType<typeof comboOf> => comboOf({ key, ctrlKey: ctrl, altKey: false, shiftKey: false, metaKey: false })
  const custom = validateRebind({ ...DEFAULT_BINDINGS }, 'newSession', c('j', true))
  assert.equal(custom.ok, true)
  assert.equal(isDefaultBinding('newSession', custom.bindings.newSession), false)
  assert.equal(isDefaultBinding('sessionSwitch', custom.bindings.sessionSwitch), true)
  const one = resetAction(custom.bindings, 'newSession')
  assert.deepEqual(one.newSession, DEFAULT_BINDINGS.newSession)
  assert.deepEqual(one.sessionSwitch, custom.bindings.sessionSwitch, '只恢复这一项')
  assert.deepEqual(resetAll(), { ...DEFAULT_BINDINGS })
  // 持久化：只存与默认不同的部分；读回非法 / 残缺值回落默认（不猜）
  const store = kv()
  const over = overridesOf(custom.bindings)
  assert.deepEqual(Object.keys(over), ['newSession'])
  assert.deepEqual(bindingsFromOverrides(over), custom.bindings)
  writeBindings(store, custom.bindings)
  assert.ok(store.map.has(KEYBINDINGS_STORAGE_KEY), '落 localStorage（端侧偏好，不落链）')
  assert.deepEqual(readBindings(store), custom.bindings)
  // 非法：未知动作 / 非法键位 / 撞默认键位 → 整项回落默认
  assert.deepEqual(bindingsFromOverrides({ newSession: { ctrl: false, alt: false, shift: false, meta: false, key: 'n' } }), { ...DEFAULT_BINDINGS }, '无修饰键回落默认')
  assert.deepEqual(bindingsFromOverrides({ bogusAction: c('j', true) }), { ...DEFAULT_BINDINGS }, '未知动作丢弃')
  assert.deepEqual(bindingsFromOverrides({ newSession: c('k', true) }), { ...DEFAULT_BINDINGS }, '撞默认键位回落默认')
  assert.deepEqual(bindingsFromOverrides(null), { ...DEFAULT_BINDINGS })
  assert.deepEqual(readBindings(null), { ...DEFAULT_BINDINGS }, '存储不可用 = 全默认')
  const broken = { getItem: () => '{not json', setItem: () => {}, removeItem: () => {} }
  assert.deepEqual(readBindings(broken), { ...DEFAULT_BINDINGS }, '坏 JSON 回落默认')
})

test('C2d 输入框内冲突键除外：编辑态只放行不与打字冲突的动作', async () => {
  const { allowedInEditable } = await keybindings()
  // 编辑态（输入框 / 文本域）里 Ctrl+↑/↓ 是光标移动、Ctrl+N / Ctrl+K 抢键——不放行
  assert.equal(allowedInEditable('prevSession'), false)
  assert.equal(allowedInEditable('nextSession'), false)
  assert.equal(allowedInEditable('newSession'), false)
  assert.equal(allowedInEditable('sessionSwitch'), false)
  // 明确要求在输入框内生效的：Ctrl+Enter（忙时引导发出）/ Esc（停止）/ Ctrl+F（会话内查找）
  assert.equal(allowedInEditable('steerSend'), true)
  assert.equal(allowedInEditable('stopTurn'), true)
  assert.equal(allowedInEditable('findInSession'), true)
})

// ────────────── C3：会话内查找（全事件域） ──────────────

test('C3a 查找域 = 全量事件：user / assistant 文本 + 工具参数与结果；命中按链序、每行一条', async () => {
  const { searchChatItems } = await search()
  const items: ChatItem[] = [
    msg(1, 'user', '帮我看日志'),
    msg(2, 'agent', '好的'),
    tool(3, 'bash_run', { command: 'tail -n 20 app.log' }, 'ERROR boom'),
    tool(4, 'fs_read', { path: 'src/App.tsx' }, 'no match here'),
    msg(5, 'agent', '日志里有 ERROR'),
    line(6, 'ERROR 叙事行不进查找域'),
  ]
  assert.deepEqual(searchChatItems(items, ''), [], '空查询 = 无命中')
  assert.deepEqual(searchChatItems(items, '   '), [], '纯空白 = 无命中')
  const hits = searchChatItems(items, 'error')
  assert.deepEqual(hits.map((h) => h.seq), [3, 5], '工具结果与 assistant 文本命中；叙事行不在域内；大小写不敏感')
  assert.deepEqual(hits.map((h) => h.kind), ['tool', 'agent'])
  const argHits = searchChatItems(items, 'app.log')
  assert.deepEqual(argHits.map((h) => h.seq), [3], '工具参数命中')
  assert.equal(argHits[0]!.label, 'bash_run')
  assert.ok(argHits[0]!.snippet.includes('app.log'), '摘要带命中上下文')
  const pathHits = searchChatItems(items, 'src/app.tsx')
  assert.deepEqual(pathHits.map((h) => h.seq), [4], '路径参数命中（大小写不敏感）')
  // 同一行参数与结果都命中 = 一条命中（不重复）
  const both = searchChatItems([tool(9, 'bash_run', { command: 'grep foo' }, 'foo bar')], 'foo')
  assert.equal(both.length, 1)
  // 思考块 / 叙事行不在域内
  const think = [{ kind: 'think', seq: 7, turnId: 't', text: 'secret keyword', chars: 14, blocks: 1, durationMs: null }] as ChatItem[]
  assert.deepEqual(searchChatItems(think, 'keyword'), [], '思考块不在查找域（口径：user/assistant/工具参数与结果）')
  // 长文本摘要不整段返回
  const long = msg(11, 'agent', 'x'.repeat(500) + ' needle ' + 'y'.repeat(500))
  const lh = searchChatItems([long], 'needle')
  assert.equal(lh.length, 1)
  assert.ok(lh[0]!.snippet.length <= 200, '摘要有上限（不整段回传）')
  assert.ok(lh[0]!.snippet.includes('needle'))
})

test('C3b 定位前扩窗口到目标 seq（keepTurnsForSeq）——窗口化下任意历史 seq 可达', async () => {
  const { keepTurnsForSeq, windowStartIndex, CHAT_WINDOW_TURNS } = await flow()
  // 30 个回合：seq 1..60（每回合 user + agent）
  const items: ChatItem[] = []
  for (let i = 0; i < 30; i++) {
    items.push(msg(i * 2 + 1, 'user', `问 ${i}`, { turnId: `t${i}` }))
    items.push(msg(i * 2 + 2, 'agent', `答 ${i}`, { turnId: `t${i}` }))
  }
  // 默认窗口（最近 20 回合）看不到最早一条
  assert.ok(windowStartIndex(items, CHAT_WINDOW_TURNS) > 0)
  const need = keepTurnsForSeq(items, 1)
  assert.ok(need !== null)
  assert.equal(windowStartIndex(items, need!), 0, '按需扩窗后目标行在窗口内')
  // 目标在窗口外但不需要全量
  const mid = keepTurnsForSeq(items, 21)
  assert.ok(mid !== null && mid < 30, '只扩到需要为止（不无脑全量）')
  assert.ok(windowStartIndex(items, mid!) <= 20, '目标行下标在窗口起点之后')
  // 目标不存在 → null（调用方显式提示，不静默）
  assert.equal(keepTurnsForSeq(items, 999), null)
  // 首段叙事行（无 user 起点）→ 扩到全量
  const withPre: ChatItem[] = [line(0, '会话开始'), ...items]
  assert.equal(keepTurnsForSeq(withPre, 0), 30)
  // 窗口起点恒为回合首 user 行（沿既有判据）
  const start = windowStartIndex(items, mid!)
  assert.equal(items[start]!.kind === 'msg' && (items[start] as { role?: string }).role === 'user', true)
})

// ────────────── C4：问题地图 / 气泡复制 / 改问法 ──────────────

test('C4a 问题地图 = 各 user 消息摘要（纯派生；已撤回的排队消息不算问）', async () => {
  const { questionMapOf, QUESTION_SUMMARY_CHARS } = await search()
  const items: ChatItem[] = [
    line(1, '会话开始'),
    msg(2, 'user', '第一问'),
    msg(3, 'agent', '答'),
    msg(4, 'user', '这是一条非常长的问题，需要被截断成摘要显示在问题地图里', { turnId: 't2' }),
    msg(5, 'user', '已撤回的排队消息', { pending: true, retracted: true, turnId: 't3' }),
    tool(6, 'bash_run', { command: 'ls' }, 'ok'),
    msg(7, 'user', '第二问'),
  ]
  const map = questionMapOf(items)
  assert.deepEqual(map.map((q) => q.seq), [2, 4, 7], '按链序；已撤回的排队消息不算「问」')
  assert.deepEqual(map.map((q) => q.index), [1, 2, 3], '序号从 1 起')
  assert.equal(map[0]!.summary, '第一问')
  assert.ok(map[1]!.summary.length <= QUESTION_SUMMARY_CHARS + 1, '摘要有上限')
  assert.ok(map[1]!.summary.endsWith('…'), '截断带省略号')
  assert.equal(map[1]!.text, '这是一条非常长的问题，需要被截断成摘要显示在问题地图里', '原文完整保留（定位用）')
  assert.deepEqual(questionMapOf([]), [])
})

test('C4b 气泡复制范围 = 仅 user / assistant 正文（静态门：工具结果 / 思考块不加气泡复制钮）', () => {
  const stream = code(read('renderer', 'ChatStream.tsx'))
  // user 气泡与 assistant 气泡各有复制入口（CopyButton 渲染 data-testid={testid}——CDP 终验锚点）
  assert.match(stream, /data-testid=\{testid\}/, 'CopyButton 把 testid 渲染成 data-testid')
  assert.match(stream, /testid=\{`msg-copy-user-\$\{item\.seq\}`\}/, 'user 气泡复制钮（testid 带 seq）')
  assert.match(stream, /testid=\{`msg-copy-agent-\$\{item\.seq\}`\}/, 'assistant 气泡复制钮（testid 带 seq）')
  // 复制源 = 正文文本本身（item.text），不得拼工具结果 / 思考原文
  assert.match(stream, /<CopyButton text=\{item\.text\}/, '复制源 = 气泡正文')
  // 改问法入口在 user 行、既有分叉钮旁
  assert.match(stream, /data-testid=\{`rephrase-at-\$\{item\.seq\}`\}/, '【改问法】入口（user 行）')
  assert.match(stream, /actions\.rephrase\(item\.seq, item\.text\)/, '改问法 = 分叉 + 原文（不改写原链）')
})

test('C4c 改问法 = sessionFork(upToSeq) + 原文带入子会话输入框；原链零改写', () => {
  const app = code(read('renderer', 'App.tsx'))
  assert.match(app, /const rephrase = async/, 'App 提供改问法实现')
  // 断言限定在 rephrase 函数体内（不借别处的同名调用过关）
  const body = app.split('const rephrase')[1]?.split('\n  const ')[0] ?? ''
  assert.match(body, /sessionFork\(selected\.id, openId, seq\)/, '分叉到该 user 事件（子会话不含该条）')
  assert.match(body, /setComposerText\(text\)/, '原文带入子会话输入框（不落链）')
  // 不得出现原地改写链的调用（append-only 红线）
  assert.ok(!/turnRetract\(/.test(body), '改问法不得撤回 / 改写原链事件')
})

// ────────────── C5：斜杠命令菜单 ──────────────

test('C5a 斜杠触发 = 输入以 / 开头且无空格；六项映射既有动作', async () => {
  const { slashQuery, SLASH_COMMANDS, filterSlashCommands } = await slash()
  assert.deepEqual(SLASH_COMMANDS.map((c) => c.id).sort(), ['compact', 'export', 'fork', 'model', 'new', 'policy'])
  assert.equal(slashQuery('/'), '')
  assert.equal(slashQuery('/com'), 'com')
  assert.equal(slashQuery('/COMPACT'), 'COMPACT', '大小写不敏感匹配')
  assert.equal(slashQuery('帮我 /fork'), null, '句中 / 不触发（与 @ 尾触发不同源）')
  assert.equal(slashQuery('/fork now'), null, '带空格 = 已是正文')
  assert.equal(slashQuery('//x'), null)
  assert.equal(slashQuery(''), null)
  assert.deepEqual(filterSlashCommands('co').map((c) => c.id), ['compact'], '前缀过滤')
  assert.equal(filterSlashCommands('').length, 6, '空查询 = 全量')
  assert.deepEqual(filterSlashCommands('zzz'), [], '无匹配 = 空')
  for (const c of SLASH_COMMANDS) {
    assert.ok(c.label.length > 0 && c.hint.length > 0, `${c.id} 有标签与说明`)
  }
})

// ────────────── 静态门：渲染层接线（真 DOM 行为由 CDP 终验） ──────────────

test('接线门：输入区 = textarea + IME 保护 + 草稿 + 历史 + 拖拽/粘贴', () => {
  const app = code(read('renderer', 'App.tsx'))
  assert.match(app, /<textarea/, '输入区改多行 textarea')
  assert.match(app, /enterDecision\(/, 'Enter 决策走纯函数（含 IME 合成态）')
  assert.match(app, /onCompositionStart=/, 'IME 合成开始标记')
  assert.match(app, /onCompositionEnd=/, 'IME 合成结束标记')
  assert.match(app, /draftKey\(/, '草稿按 ws::sid 存取')
  assert.match(app, /historyUp\(/, '输入历史召回')
  assert.match(app, /onDrop=/, '拖拽附件入口')
  assert.match(app, /onDragOver=/, '拖拽悬停放行（否则浏览器直接打开文件）')
  assert.match(app, /onPaste=/, '粘贴附件入口')
  assert.match(app, /attachmentAdd\(/, '复用既有 attachmentAdd 通道（两态不变）')
  assert.match(app, /pathForFile\(/, '经桥面取磁盘路径（渲染层零 electron / require）')
})

test('接线门：快捷键全局 keydown + 查找 / 问题地图 / 斜杠菜单', () => {
  const app = code(read('renderer', 'App.tsx'))
  assert.match(app, /addEventListener\('keydown'/, '全局 keydown 监听')
  assert.match(app, /matchAction\(/, '按键 → 动作走纯函数')
  assert.match(app, /allowedInEditable\(/, '输入框内冲突键除外')
  assert.match(app, /searchChatItems\(/, '会话内查找（全事件域）')
  assert.match(app, /keepTurnsForSeq\(/, '定位前扩窗口到目标 seq')
  assert.match(app, /questionMapOf\(/, '问题地图派生')
  assert.match(app, /slashQuery\(/, '斜杠命令触发')
  assert.match(app, /data-testid="find-bar"/, '查找条')
  assert.match(app, /data-testid="question-map"/, '问题地图入口')
  assert.match(app, /data-testid="slash-menu"/, '斜杠命令菜单')
})

test('接线门：重绑设置页（冲突即拒 + 单项 / 全部恢复默认）', () => {
  const view = code(read('renderer', 'views', 'SettingsView.tsx'))
  assert.match(view, /validateRebind\(/, '保存走冲突检测')
  assert.match(view, /resetAction\(/, '单项恢复默认')
  assert.match(view, /resetAll\(/, '全部恢复默认')
  assert.match(view, /ACTION_LABEL/, '只读快捷键表')
  assert.match(view, /data-testid=\{`keybind-row-\$\{[\w.]+\}`\}/, '逐项行（testid 带动作 id）')
})

test('接线门：拖拽 / 粘贴取路径的桥面（无新 IPC 通道）', () => {
  const preload = code(read('main', 'preload.ts'))
  const contract = code(read('shared', 'ipc-contract.ts'))
  assert.match(preload, /pathForFile/, 'preload 暴露取路径面')
  assert.match(preload, /getPathForFile/, '走 electron webUtils（File.path 已移除）')
  assert.match(contract, /pathForFile\(/, '契约面登记')
  assert.ok(!/invoke\(\s*IpcChannel\.\w+[^)]*pathForFile/.test(preload), '不新增 IPC 通道（不进 zb19 配对门）')
  // 渲染层仍零 electron / require（gates.spec 同款断言不破）
  const renderer = code(read('renderer', 'App.tsx'))
  assert.ok(!renderer.includes("'electron'") && !renderer.includes('require('), '渲染层零逃逸')
})
