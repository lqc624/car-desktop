/**
 * zb45 · 浮动停靠坞（2026-12-20 用户令「待办和状态默认缩起，并且浮在右上角，只占会话窗口 3 分之 1」）
 *
 * 变更：
 *  - 待办面板缺省收起（此前缺省展开）；状态面板 auto 策略缺省收起、不再随忙态自动展开（此前有回合在跑即展开）。
 *    always / collapsed 两策略语义不变；面板头照常可见（待办完成数 / 进行中、状态轮次步数 / 后台 / 授权等待）。
 *  - 两面板落入消息区右上角的浮层（.chat-body > .dock-layer > .dock-float）：宽 = 会话窗口 1/3，高不越过消息区
 *    （永不盖住输入卡），层上空白处点击穿透——消息流不被挤压（0.27 及之前是流内条带，挤占消息区高度）。
 *
 * 覆盖：
 *  - zb45-1 展开态纯函数：auto 缺省收起 / 跟随手动开合；always 恒开；collapsed 恒收
 *  - zb45-2 渲染接线静态门：待办缺省收起；展开态走纯函数；缺省策略文案；开合回调；DOM 层级与闭合
 *  - zb45-3 样式静态门：浮层绝对定位盖在消息区、右对齐、宽 1/3、不越界、内部滚动、点击穿透、面板不透明
 * 屏上几何（1/3 宽、不盖输入卡、点击可达）由 e2e dock-layout LAYOUT-1 / 2 / 8 在真窗口里量。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { taskPanelExpandedOf } from '../src/renderer/panel-expand.ts'

const srcText = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

test('zb45-1 展开态纯函数：auto 缺省收起、跟随手动开合；always 恒开（手动点不动）；collapsed 恒收', () => {
  assert.equal(taskPanelExpandedOf('auto', null), false, 'auto + 从未点过 = 收起（0.28 缺省）')
  assert.equal(taskPanelExpandedOf('auto', true), true, 'auto + 用户点开 = 展开（跨回合保持——两轮之间不翻回收起）')
  assert.equal(taskPanelExpandedOf('auto', false), false, 'auto + 用户点收 = 收起')
  for (const open of [null, true, false] as const) {
    assert.equal(taskPanelExpandedOf('always', open), true, `always × ${String(open)} = 恒开`)
    assert.equal(taskPanelExpandedOf('collapsed', open), false, `collapsed × ${String(open)} = 恒收`)
  }
})

test('zb45-2 渲染接线静态门：待办缺省收起；状态展开态走纯函数；缺省策略文案；开合回调；浮层层级与闭合', () => {
  const app = srcText('../src/renderer/App.tsx')
  assert.match(app, /const \[todoOpen, setTodoOpen\] = useState\(false\)\n/, '待办面板缺省收起')
  assert.match(app, /const taskPanelExpanded = taskPanelExpandedOf\(taskPanelPolicy, taskPanelOpen\)\n/, '状态展开态 = 纯函数（不再随忙态自动展开）')
  assert.equal(app.includes('taskPanelOpen ?? (busy ||'), false, '旧的「有回合在跑即展开」判据已退场')
  assert.match(app, /\{ auto: '默认收起', always: '始终展开', collapsed: '始终收起' \}/, '缺省策略文案如实（不再叫自动展开）')
  assert.match(app, /onClick=\{\(\) => setTodoOpen\(!todoOpen\)\}/, '待办面板头点击开合')
  assert.match(app, /onClick=\{\(\) => setTaskPanelOpen\(!taskPanelExpanded\)\}/, '状态面板头点击开合')
  // DOM 层级：消息区容器 → 等大浮层 → 右上角浮块；待办 / 状态面板都在浮块里；查找条与消息流在容器内、浮层外
  const seq = [
    '<div className="chat-body">',
    '<div className="dock-layer" data-testid="side-dock-layer">',
    '<div className="dock-float" data-testid="side-dock">',
    'data-testid="todo-panel"',
    'data-testid="task-panel"',
    '{/* 0.26.0 批 C（C3）：会话内查找条',
    'className="chat-scroll" ref={scrollRef} onScroll={onChatScroll}',
    '<button className="jump-latest" data-testid="scroll-to-latest"',
  ]
  let at = -1
  for (const marker of seq) {
    const next = app.indexOf(marker)
    assert.ok(next > at, `顺序：${marker}（出现在前一个之后）`)
    at = next
  }
  const floatOpen = app.indexOf('<div className="dock-float" data-testid="side-dock">')
  const todoAt = app.indexOf('data-testid="todo-panel"')
  const taskAt = app.indexOf('data-testid="task-panel"')
  assert.ok(floatOpen < todoAt && todoAt < taskAt, '浮块开标签在两面板之前')
  // 闭合：状态面板的收尾 → 浮块 / 浮层两个 </div> → 查找条；消息区容器的收尾在消息流之后、回到最新按钮之前
  assert.match(app, /\n              <\/div>\n            \)\}\n            <\/div>\n            <\/div>\n            \{\/\* 0\.26\.0 批 C（C3）：会话内查找条/, '浮块与浮层在状态面板之后、查找条之前闭合')
  assert.match(app, /<\/ChatTickContext\.Provider>\n            <\/div>\n            <\/div>\n            \{!follow\.pinned && \(/, '消息区容器在消息流之后闭合（回到最新按钮仍在容器外）')
  assert.match(app, /title=\{`状态面板展开策略：\$\{TASK_PANEL_LABEL\[taskPanelPolicy\]\}（点击切换）`\}/, '策略按钮文案随登记值')
})

test('zb45-3 样式静态门：消息区容器定位上下文；浮层等大绝对定位 + 点击穿透；浮块右贴边、宽 1/3、不越界、内部滚动；面板不透明', () => {
  const css = srcText('../src/renderer/styles.css')
  assert.match(css, /\.chat-body \{ position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; \}/, '消息区容器 = 定位上下文（占满消息区）')
  assert.match(css, /\.dock-layer \{ position: absolute; inset: 0; z-index: 6; display: flex; justify-content: flex-end; align-items: flex-start; padding: 6px 12px 6px 0; pointer-events: none; \}/, '浮层：等大绝对定位、右对齐顶对齐、点击穿透')
  assert.match(css, /\.dock-float \{ pointer-events: auto; width: calc\(\(100% \+ 12px\) \/ 3\); min-width: 300px; max-width: 100%; max-height: 100%; overflow-y: auto; overscroll-behavior: contain; display: flex; flex-direction: column; background: var\(--panel, #fff\); border: 1px solid rgba\(127, 127, 127, 0\.25\); border-radius: 10px; box-shadow: 0 6px 18px rgba\(23, 23, 28, 0\.14\); \}/, '浮块：可点、宽 = 会话窗口 1/3、窄窗 300px 且不越界、高不越过消息区、内部滚动、整张不透明卡片')
  assert.match(css, /\.dock-float:empty \{ display: none; \}/, '没有面板时浮块不占位')
  assert.match(css, /\.dock-float \.subagent-panel \{ margin: 0; border: none; border-radius: 0; background: transparent; \}/, '面板是卡片内的段：无外边距、无自带边框底色（卡片不透明——缝隙不透出底下的消息）')
  assert.match(css, /\.dock-float \.subagent-panel \+ \.subagent-panel \{ border-top: 1px dashed rgba\(127, 127, 127, 0\.25\); \}/, '两段之间虚线分隔')
  assert.match(css, /\.dock-float \.sp-head \{ flex-wrap: wrap; row-gap: 2px; \}/, '面板头窄宽可换行')
  assert.match(css, /\.dock-float \.task-panel \.sp-body \{ max-height: 40vh; overflow-y: auto; padding-right: 4px; \}/, '状态面板明细限高滚动')
  assert.match(css, /\.todo-panel \.sp-body \{ max-height: 26vh; overflow-y: auto; padding-right: 4px; \}/, '待办明细限高滚动（既有）')
})
