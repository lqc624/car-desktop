/**
 * zb53 · 会话窗口 P0（0.33.0 壳）——过程折叠 / 会话 View 偏好 / 右栏统一 dock / 会话头 / Hero / 嵌入面
 *
 * 口径（对照《CAR桌面端会话窗口评估-2026-12-23》P0 清单）：
 *  - P0-1 会话头：标题 / 工作区 / 状态摘要 / 导出 / 右栏开关；双击重命名；
 *  - P0-2 View tabs：对话 / 轨迹 / 文件 / 子链——按会话持久化（localStorage 端侧元数据，不落链）；
 *  - P0-3 右栏统一停靠面：产出 / 变更 / 文件预览 / diff / 谱系 / 子链统一登记为 dock tab；
 *    ≥2 tab 出 tab 条（单 tab 不出，保持产出区既有几何：与 chat 同高 · 宽 42%）；全屏 / 收起 / 按会话持久化；
 *    FileViewer / SessionChangesModal / ChainView 支持 embedded（保留 .fv-mask / data-testid 语义）以兼容既有 e2e；
 *  - P0-4 空会话 Hero：无会话时渲染工作区选择 + Composer；发送 = createSession → sendTurn（按权威会话 id）；
 *  - P0-5 过程折叠档位：简洁 / 标准 / 详细 / 仅最终回答 / 完全展开（缺省 expanded = 逐行不折，兼容既有行为）；
 *    收起时机：onComplete（完成即收起）/ onNextSend（最新回合保持展开，下条消息出现再收起）；
 *    需关注项恒展开（fail-visible）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { FlowRow } from '../src/renderer/chat-flow.ts'
import {
  COLLAPSE_TIMINGS,
  DEFAULT_COLLAPSE_TIMING,
  DEFAULT_FOLD_MODE,
  FOLD_MODES,
  FOLD_MODE_LABEL,
  foldHasAttention,
  foldProcessRows,
  isProcessRow,
  normalizeCollapseTiming,
  normalizeFoldMode,
  type FoldMode,
} from '../src/renderer/chat-fold.ts'
import {
  DEFAULT_SESSION_WINDOW_PREFS,
  SESSION_VIEWS,
  SESSION_WINDOW_KEY_PREFIX,
  normalizeSessionWindowPrefs,
  readSessionWindowPrefs,
  sessionWindowKey,
  withSessionView,
  writeSessionWindowPrefs,
} from '../src/renderer/session-window.ts'
import {
  DOCK_KEY_PREFIX,
  EMPTY_DOCK,
  activateDockTab,
  activeDockTabOf,
  changesTab,
  closeDockTab,
  collapseDock,
  dockStorageKey,
  dockTabTitle,
  fileTab,
  isDockTabShown,
  isDockVisible,
  lineageTab,
  normalizeDock,
  openDockTab,
  producedTab,
  readDock,
  subchainTab,
  toggleDockCollapsed,
  toggleDockFullscreen,
  writeDock,
} from '../src/renderer/right-dock.ts'
import type { KV } from '../src/renderer/kv.ts'

const srcText = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')

function makeKV(): KV & { data: Map<string, string>; failWrites?: boolean } {
  const data = new Map<string, string>()
  const kv = {
    data,
    failWrites: false,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (kv.failWrites) throw new Error('quota')
      data.set(k, v)
    },
    removeItem: (k: string) => {
      data.delete(k)
    },
  }
  return kv
}

let seqCounter = 0
const card = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  callId: `c-${++seqCounter}`,
  tool: 'fs_read',
  args: null,
  argsPreview: '',
  authz: null,
  result: 'ok',
  error: null,
  seq: seqCounter,
  turnId: 't1',
  callTs: 0,
  running: false,
  ...over,
})
const toolRow = (over: Record<string, unknown> = {}): FlowRow =>
  ({ kind: 'item', seq: ++seqCounter, item: { seq: seqCounter, kind: 'tool', card: card(over) } }) as unknown as FlowRow
const thinkRow = (): FlowRow => ({ kind: 'item', seq: ++seqCounter, item: { seq: seqCounter, kind: 'think', text: '为什么', turnId: 't1', live: false } }) as unknown as FlowRow
const userRow = (): FlowRow =>
  ({ kind: 'item', seq: ++seqCounter, item: { seq: seqCounter, kind: 'msg', role: 'user', text: '做点事', turnId: 't1' } }) as unknown as FlowRow
const agentRow = (): FlowRow =>
  ({ kind: 'item', seq: ++seqCounter, item: { seq: seqCounter, kind: 'msg', role: 'agent', text: '完成', turnId: 't1' } }) as unknown as FlowRow
const groupRow = (cardCount = 3, attention = 0, running = false): FlowRow =>
  ({ kind: 'group', seq: ++seqCounter, turnId: 't1', items: [], cardCount, counts: {}, running, attention, userApproved: false, turnActive: false }) as unknown as FlowRow
type FoldSegs = ReturnType<typeof foldProcessRows>
const foldOnly = (segs: FoldSegs) => segs.filter((s): s is Extract<FoldSegs[number], { kind: 'fold' }> => s.kind === 'fold')

test('zb53-1 chat-fold 档位与归一: 5 档标签 / 默认完全展开 / 非法值回退 / 收起时机两档', () => {
  assert.deepEqual([...FOLD_MODES], ['concise', 'standard', 'detailed', 'finalOnly', 'expanded'])
  assert.deepEqual(FOLD_MODES.map((m) => FOLD_MODE_LABEL[m]), ['简洁', '标准', '详细', '仅最终回答', '完全展开'])
  assert.equal(DEFAULT_FOLD_MODE, 'expanded', '缺省 = 完全展开（与既有逐行渲染一致）')
  assert.equal(DEFAULT_COLLAPSE_TIMING, 'onComplete')
  assert.deepEqual([...COLLAPSE_TIMINGS], ['onComplete', 'onNextSend'])
  assert.equal(normalizeFoldMode('standard'), 'standard')
  for (const bad of [undefined, null, '', 'bogus', 3, {}]) assert.equal(normalizeFoldMode(bad), 'expanded')
  assert.equal(normalizeCollapseTiming('onNextSend'), 'onNextSend')
  for (const bad of [undefined, null, 'later']) assert.equal(normalizeCollapseTiming(bad), 'onComplete')
})

test('zb53-2 foldProcessRows 完全展开: 不折任何过程行（逐行渲染保持 0.32.0 行为）', () => {
  const rows = [userRow(), thinkRow(), toolRow(), toolRow(), groupRow(2), agentRow()]
  const segs = foldProcessRows(rows, { mode: 'expanded' })
  assert.equal(foldOnly(segs).length, 0)
  assert.equal(segs.length, rows.length)
  assert.ok(segs.every((s) => s.kind === 'row'))
  assert.equal(segs.map((s) => (s.kind === 'row' ? s.row : null)).filter(Boolean).length, rows.length)
  assert.equal(isProcessRow(rows[1]!), true, '思考块 = 过程行')
  assert.equal(isProcessRow(rows[0]!), false, '用户消息不是过程行')
  assert.equal(isProcessRow(rows[5]!), false, '最终回答不是过程行')
  // 段键逐段唯一（React key 语义）：两次工具组 / 两张工具卡互不撞键
  const keyed = foldProcessRows([userRow(), groupRow(2), toolRow(), groupRow(1), toolRow(), agentRow()], { mode: 'expanded' })
  const keys = keyed.map((s) => s.key)
  assert.equal(new Set(keys).size, keys.length, 'expanded 下各段键互不相同')
})

test('zb53-3 foldProcessRows 标准/简洁/详细: 分组阈值与叙事行不吞', () => {
  const rows = [userRow(), thinkRow(), toolRow(), toolRow(), agentRow(), thinkRow(), agentRow()]
  // 标准：连续 ≥2 过程行折叠；单行思考/工具照常
  const std = foldProcessRows(rows, { mode: 'standard' })
  const stdFolds = foldOnly(std)
  assert.equal(stdFolds.length, 1, '仅前 3 行过程段成折（后面的单个 think 不成段）')
  assert.equal(stdFolds[0]!.rows.length, 3)
  assert.equal(stdFolds[0]!.summary.thinking, 1)
  assert.equal(stdFolds[0]!.summary.tools, 2)
  assert.match(stdFolds[0]!.summaryText, /过程 3 步/)
  assert.match(stdFolds[0]!.summaryText, /思考 1 段/)
  assert.match(stdFolds[0]!.summaryText, /工具 2 次/)
  // 简洁：单个过程行也折
  const conc = foldOnly(foldProcessRows(rows, { mode: 'concise' }))
  assert.equal(conc.length, 2)
  assert.equal(conc[1]!.rows.length, 1)
  // 详细：< 6 行过程段不折
  assert.equal(foldOnly(foldProcessRows(rows, { mode: 'detailed' })).length, 0)
  const long = [userRow(), thinkRow(), toolRow(), toolRow(), toolRow(), toolRow(), toolRow(), agentRow()]
  const det = foldOnly(foldProcessRows(long, { mode: 'detailed' }))
  assert.equal(det.length, 1)
  assert.equal(det[0]!.rows.length, 6)
  // 详细档阈值恰为 6：5 行过程段不折
  const five = [userRow(), thinkRow(), toolRow(), toolRow(), toolRow(), toolRow(), agentRow()]
  assert.equal(foldOnly(foldProcessRows(five, { mode: 'detailed' })).length, 0, '详细：5 行过程段不折')
  // 回合边界（agent 消息 / 叙事行）切段，不跨段合并
  const split = foldProcessRows([userRow(), toolRow(), toolRow(), agentRow(), toolRow(), toolRow()], { mode: 'standard' })
  assert.equal(foldOnly(split).length, 2)
  assert.notEqual(foldOnly(split)[0]!.key, foldOnly(split)[1]!.key, '两段折叠键互不相同（按首行 seq）')
  // 工具组计入 cardCount 且保留需关注计数
  const g = foldOnly(foldProcessRows([userRow(), groupRow(4, 2, false), toolRow(), agentRow()], { mode: 'standard' }))[0]!
  assert.equal(g.summary.tools, 5)
  assert.equal(g.summary.attention, 2)
  assert.equal(g.defaultOpen, true, '含需关注项 → 默认展开（折叠不吞失败事实）')
  assert.equal(foldHasAttention(g), true, '需关注徽标判定取自段摘要')
  assert.equal(foldHasAttention(stdFolds[0]!), false)
})

test('zb53-4 foldProcessRows 默认展开: 运行中 / 失败 / onNextSend 最新回合 / finalOnly 仅需关注展开', () => {
  const completed = [userRow(), toolRow(), toolRow(), agentRow()]
  const std = foldOnly(foldProcessRows(completed, { mode: 'standard' }))[0]!
  assert.equal(std.defaultOpen, false, '已完成且无异常 → 完成即收起')
  assert.equal(foldOnly(foldProcessRows(completed, { mode: 'standard', collapseTiming: 'onNextSend', latestTurn: true }))[0]!.defaultOpen, true, '下条消息时收起：最新回合保持展开')
  assert.equal(foldOnly(foldProcessRows(completed, { mode: 'standard', collapseTiming: 'onNextSend', latestTurn: false }))[0]!.defaultOpen, false, '新回合出现后收起')
  const running = foldOnly(foldProcessRows([userRow(), toolRow({ running: true }), toolRow()], { mode: 'standard' }))[0]!
  assert.equal(running.summary.running, true)
  assert.equal(running.defaultOpen, true, '运行中的过程段默认展开')
  const runningGroup = foldOnly(foldProcessRows([userRow(), groupRow(3, 0, true), toolRow()], { mode: 'standard' }))[0]!
  assert.equal(runningGroup.summary.running, true, '运行中的工具组 = 段运行中')
  assert.equal(runningGroup.defaultOpen, true)
  assert.equal(foldOnly(foldProcessRows([userRow(), toolRow({ running: true }), toolRow()], { mode: 'finalOnly' }))[0]!.defaultOpen, false, 'finalOnly：运行中也不自动展开')
  const failed = foldOnly(foldProcessRows([userRow(), toolRow({ error: '爆炸' }), toolRow()], { mode: 'finalOnly' }))[0]!
  assert.equal(failed.summary.attention, 1)
  assert.equal(failed.defaultOpen, true, 'finalOnly：失败 / 被拒等需关注项仍默认展开')
  const denied = foldOnly(foldProcessRows([userRow(), toolRow({ authz: 'denied', result: null }), toolRow()], { mode: 'standard' }))[0]!
  assert.equal(denied.summary.attention >= 1, true)
  assert.equal(denied.defaultOpen, true)
  assert.match(foldOnly(foldProcessRows([userRow(), toolRow(), toolRow()], { mode: 'finalOnly' }))[0]!.summaryText, /^仅最终回答/)
  // 显式 FoldMode 类型可赋值（编译期契约）
  const modes: FoldMode[] = [...FOLD_MODES]
  assert.equal(modes.length, 5)
})

test('zb53-5 session-window 纯函数与端侧偏好: 4 个 View / 默认值 / 读写 / 坏 JSON 降级 / 写失败不抛', () => {
  assert.deepEqual(SESSION_VIEWS.map((v) => v.id), ['chat', 'trace', 'files', 'subchains'])
  assert.deepEqual(SESSION_VIEWS.map((v) => v.label), ['对话', '轨迹', '文件', '子链'])
  assert.deepEqual(DEFAULT_SESSION_WINDOW_PREFS, { view: 'chat', foldMode: 'expanded', collapseTiming: 'onComplete' })
  assert.equal(normalizeSessionWindowPrefs({ view: 'trace', foldMode: 'concise', collapseTiming: 'onNextSend' }).view, 'trace')
  assert.deepEqual(normalizeSessionWindowPrefs({ view: 'nope', foldMode: 'x', collapseTiming: 'y' }), DEFAULT_SESSION_WINDOW_PREFS)
  assert.deepEqual(normalizeSessionWindowPrefs(null), DEFAULT_SESSION_WINDOW_PREFS)
  assert.equal(normalizeSessionWindowPrefs({ view: 3, foldMode: 'x', collapseTiming: 7 }).view, 'chat', '非字符串 view 回退 chat')
  assert.equal(withSessionView(DEFAULT_SESSION_WINDOW_PREFS, 'files').foldMode, 'expanded')
  assert.deepEqual(withSessionView({ view: 'chat', foldMode: 'detailed', collapseTiming: 'onNextSend' }, 'files'), { view: 'files', foldMode: 'detailed', collapseTiming: 'onNextSend' }, '切 View 不动折叠偏好')
  assert.equal(sessionWindowKey('w1', 's1'), `${SESSION_WINDOW_KEY_PREFIX}::w1::s1`)
  const kv = makeKV()
  assert.deepEqual(readSessionWindowPrefs(kv, 'w1', 's1'), DEFAULT_SESSION_WINDOW_PREFS, '缺省')
  const p = { view: 'files' as const, foldMode: 'standard' as const, collapseTiming: 'onNextSend' as const }
  assert.equal(writeSessionWindowPrefs(kv, 'w1', 's1', p), true)
  assert.deepEqual(readSessionWindowPrefs(kv, 'w1', 's1'), p)
  assert.deepEqual(readSessionWindowPrefs(kv, 'w1', 's2'), DEFAULT_SESSION_WINDOW_PREFS, '按会话隔离')
  kv.data.set(sessionWindowKey('w1', 's1'), '{bad json')
  assert.deepEqual(readSessionWindowPrefs(kv, 'w1', 's1'), DEFAULT_SESSION_WINDOW_PREFS, '坏 JSON 降级')
  assert.deepEqual(readSessionWindowPrefs(null, 'w1', 's1'), DEFAULT_SESSION_WINDOW_PREFS, '无存储降级')
  kv.failWrites = true
  assert.equal(writeSessionWindowPrefs(kv, 'w1', 's1', p), false, '写失败返回 false 不抛')
})

test('zb53-6 right-dock 状态机: 去重聚焦 / 关活动 tab 回退邻位 / 子链单活动替换 / 全屏收起 / 可见性', () => {
  assert.equal(DOCK_KEY_PREFIX, 'car-desktop.rightdock.v1')
  assert.equal(dockStorageKey('w1', 's1'), 'car-desktop.rightdock.v1::w1::s1')
  let d = { ...EMPTY_DOCK, tabs: [] }
  assert.equal(isDockVisible(d), false)
  assert.equal(activeDockTabOf(d), null)
  d = openDockTab(d, producedTab())
  assert.equal(d.tabs.length, 1)
  assert.equal(d.activeId, 'produced')
  assert.equal(isDockTabShown(d, 'produced'), true)
  d = openDockTab(d, fileTab({ path: 'C:\\ws\\a.md', source: 'produced', changeSeq: 12 }))
  assert.equal(d.tabs.length, 2)
  assert.equal(dockTabTitle(d.tabs[1]!), 'a.md')
  assert.equal(d.activeId, 'file:C:\\ws\\a.md')
  assert.equal((d.tabs[1] as { changeSeq?: number }).changeSeq, 12, '变更序号随 tab 保留')
  // 同文件重复打开：去重 + 参数覆盖 + 聚焦
  d = openDockTab(d, fileTab({ path: 'C:\\ws\\a.md', source: 'produced', changeSeq: 12, openDiffTab: true }))
  assert.equal(d.tabs.length, 2)
  assert.equal((d.tabs[1] as { openDiffTab?: boolean }).openDiffTab, true)
  assert.equal(dockTabTitle(d.tabs[1]!), 'a.md · 变更')
  // 打开变更 tab 并激活；关掉活动 tab 后回退邻位
  d = openDockTab(d, changesTab())
  assert.equal(d.activeId, 'changes')
  d = closeDockTab(d, 'changes')
  assert.equal(d.activeId, 'file:C:\\ws\\a.md', '关活动 tab 回退邻位（index clamp）')
  // 谱系 tab
  d = openDockTab(d, lineageTab())
  assert.equal(d.tabs.length, 3)
  // 子链单活动：新子链替换旧 subchain tab
  d = openDockTab(d, subchainTab('c1', 'p1'))
  d = openDockTab(d, subchainTab('c2', 'p1'))
  assert.equal(d.tabs.filter((t) => t.kind === 'subchain').length, 1)
  assert.equal(d.tabs.find((t) => t.kind === 'subchain')!.kind === 'subchain' && (d.tabs.find((t) => t.kind === 'subchain') as { childId: string }).childId, 'c2')
  assert.equal(activeDockTabOf(d)?.kind, 'subchain')
  assert.equal(subchainTab('c1', 'p1').id, 'subchain:c1')
  assert.equal(dockTabTitle(subchainTab('c1', 'p1')), '子链 c1')
  // 关非活动 tab → 活动项不变；关中间活动 tab → 右侧邻位接棒（同 index）
  let mid = { ...EMPTY_DOCK, tabs: [] }
  mid = openDockTab(mid, producedTab())
  mid = openDockTab(mid, lineageTab())
  mid = openDockTab(mid, changesTab())
  mid = closeDockTab(mid, 'lineage')
  assert.equal(mid.tabs.length, 2)
  assert.equal(mid.activeId, 'changes', '关非活动 tab → 活动项不变')
  mid = openDockTab(mid, lineageTab())
  mid = activateDockTab(mid, 'changes')
  mid = closeDockTab(mid, 'changes')
  assert.equal(mid.activeId, 'lineage', '关中间活动 tab → 右侧邻位接棒')
  // 关排在活动 tab 左侧的非活动 tab：邻位接棒只适用于关活动 tab——活动项仍不变
  let side = { ...EMPTY_DOCK, tabs: [] }
  side = openDockTab(side, producedTab())
  side = openDockTab(side, lineageTab())
  side = openDockTab(side, changesTab())
  side = closeDockTab(side, 'produced')
  assert.equal(side.activeId, 'changes', '关左侧非活动 tab → 活动项不变（不落到邻位 lineage）')
  // 活动 id 失效回退首枚
  assert.equal(activeDockTabOf({ ...EMPTY_DOCK, tabs: [producedTab(), lineageTab()], activeId: 'gone' })?.id, 'produced')
  // 全屏 / 收起
  const full = toggleDockFullscreen(d)
  assert.equal(full.fullscreen, true)
  const coll = toggleDockCollapsed(full)
  assert.equal(coll.collapsed, true)
  assert.equal(coll.fullscreen, false, '收起即退全屏')
  assert.equal(toggleDockFullscreen(full).fullscreen, false, '全屏再切回')
  const collapsedBySwitch = collapseDock(full)
  assert.equal(collapsedBySwitch.collapsed, true, '右栏开关：整栏收起')
  assert.equal(collapsedBySwitch.fullscreen, false, '收起同时退全屏')
  assert.equal(isDockVisible(coll), false)
  assert.equal(isDockTabShown(coll, 'produced'), false, '收起时 toolbar pill 不亮')
  const reopened = openDockTab(coll, producedTab())
  assert.equal(reopened.collapsed, false, '再开 tab 自动展开右栏')
  // 激活不存在的 id 不改状态；激活 tab 清收起
  assert.equal(activateDockTab(reopened, 'nope'), reopened)
  assert.equal(activateDockTab(coll, 'produced').collapsed, false)
  assert.equal(activateDockTab(coll, 'subchain:c2').collapsed, false, '重复激活当前活动 tab 仍清收起')
  assert.equal(toggleDockFullscreen(coll).collapsed, false, '进全屏即清收起')
  // 关到空 → activeId null / fullscreen false / collapsed false
  let empty = { ...EMPTY_DOCK, tabs: [] }
  empty = openDockTab(empty, producedTab())
  empty = toggleDockFullscreen(empty)
  empty = closeDockTab(empty, 'produced')
  assert.deepEqual(empty, { ...EMPTY_DOCK, tabs: [] })
  // 空 dock 上全屏 / 收起切换 no-op；收起态关到空 → collapsed 清零
  const bare = { ...EMPTY_DOCK, tabs: [] }
  assert.equal(toggleDockFullscreen(bare), bare, '空 dock 全屏切换 no-op')
  assert.equal(toggleDockCollapsed(bare), bare, '空 dock 收起切换 no-op')
  assert.equal(collapseDock(bare), bare, '空 dock 上右栏开关 no-op')
  let lone = { ...EMPTY_DOCK, tabs: [] }
  lone = openDockTab(lone, producedTab())
  lone = toggleDockCollapsed(lone)
  lone = closeDockTab(lone, 'produced')
  assert.deepEqual(lone, { ...EMPTY_DOCK, tabs: [] }, '收起态关到空 → collapsed 清零')
})

test('zb53-7 right-dock 持久化与校验: 按 ws::sid 隔离 / 读回 / 坏数据丢弃 / 写失败降级', () => {
  const kv = makeKV()
  assert.deepEqual(readDock(kv, 'w1', 's1'), { ...EMPTY_DOCK, tabs: [] })
  let d = { ...EMPTY_DOCK, tabs: [] }
  d = openDockTab(d, producedTab())
  d = openDockTab(d, fileTab({ path: 'C:\\ws\\a.md', source: 'attach' }))
  d = openDockTab(d, subchainTab('c1', 'p1'))
  assert.equal(writeDock(kv, 'w1', 's1', d), true)
  assert.deepEqual(readDock(kv, 'w1', 's1'), d)
  assert.deepEqual(readDock(kv, 'w1', 's2'), { ...EMPTY_DOCK, tabs: [] }, '会话隔离')
  // 全屏位 / 收起位读写往返
  assert.equal(writeDock(kv, 'w1', 's3', { ...EMPTY_DOCK, tabs: [producedTab()], activeId: 'produced', fullscreen: true }), true)
  assert.equal(writeDock(kv, 'w1', 's4', { ...EMPTY_DOCK, tabs: [producedTab()], activeId: 'produced', collapsed: true }), true)
  assert.equal(readDock(kv, 'w1', 's3').fullscreen, true, '全屏位持久化')
  assert.equal(readDock(kv, 'w1', 's4').collapsed, true, '收起位持久化')
  // 校验：非法 tab 丢弃 / 重复 id 去重 / 活动 id 失效回退首枚
  const norm = normalizeDock({
    tabs: [
      { id: 'produced', kind: 'produced' },
      { id: 'x', kind: 'bogus' },
      { id: 'f', kind: 'file', path: '' },
      { id: 'file:C:\\ws\\a.md', kind: 'file', path: 'C:\\ws\\a.md', source: 'attach' },
      { id: 'file:C:\\ws\\a.md', kind: 'file', path: 'C:\\ws\\a.md', source: 'attach' },
      { id: 'subchain:c1', kind: 'subchain', childId: 'c1', parentSessionId: 'p1' },
      null,
    ],
    activeId: 'missing',
    fullscreen: 'yes',
    collapsed: true,
  })
  assert.equal(norm.tabs.length, 3)
  assert.equal(norm.activeId, 'produced', '活动 id 失效回退首枚')
  assert.equal(norm.fullscreen, false)
  assert.equal(norm.collapsed, true)
  assert.equal(normalizeDock('nope').tabs.length, 0)
  // 更多校验：子链缺 parentSessionId 丢弃 / openDiffTab 只认 === true / 空 tabs 清全屏与收起 / 全屏优先于收起 / tabs 非数组
  assert.equal(normalizeDock({ tabs: [{ id: 'subchain:c9', kind: 'subchain', childId: 'c9' }] }).tabs.length, 0, '子链缺 parentSessionId 丢弃')
  assert.equal('openDiffTab' in (normalizeDock({ tabs: [{ id: 'file:C:\\ws\\b.md', kind: 'file', path: 'C:\\ws\\b.md', openDiffTab: 'yes' }] }).tabs[0] ?? {}), false, 'openDiffTab 只认 === true')
  assert.deepEqual(normalizeDock({ tabs: [], activeId: 'x', fullscreen: true, collapsed: true }), { ...EMPTY_DOCK, tabs: [] }, '空 tabs：全屏 / 收起 / 活动 id 全清')
  assert.equal(normalizeDock({ tabs: [{ id: 'produced', kind: 'produced' }], activeId: 'produced', fullscreen: true, collapsed: true }).collapsed, false, '全屏优先于收起')
  assert.equal(normalizeDock({}).tabs.length, 0)
  assert.equal(normalizeDock({ tabs: 'x' }).tabs.length, 0, 'tabs 非数组 = 空')
  // 文件 tab 来源读盘不变（查看器的来源标注依赖它：fs_write 产出 / file 附件）；缺来源 = 产出
  const attach = normalizeDock({ tabs: [{ id: 'file:C:\\ws\\notes.md', kind: 'file', path: 'C:\\ws\\notes.md', source: 'attach' }] })
  assert.equal((attach.tabs[0] as { source: string }).source, 'attach', '附件来源的文件 tab 读盘后仍是 attach')
  const untagged = normalizeDock({ tabs: [{ id: 'file:C:\\ws\\out.md', kind: 'file', path: 'C:\\ws\\out.md' }] })
  assert.equal((untagged.tabs[0] as { source: string }).source, 'produced', '缺来源 = 产出')
  kv.data.set(dockStorageKey('w1', 's1'), 'not-json')
  assert.deepEqual(readDock(kv, 'w1', 's1'), { ...EMPTY_DOCK, tabs: [] }, '坏 JSON 降级空 dock')
  kv.failWrites = true
  assert.equal(writeDock(kv, 'w1', 's1', d), false, '写失败返回 false 不抛')
  assert.deepEqual(readDock(null, 'w1', 's1'), { ...EMPTY_DOCK, tabs: [] }, '无存储降级')
})

test('zb53-8 静态门 App: 会话头 / View tabs / 右栏 dock / Hero / 会话按需载入 / 旧内联谱系移除', () => {
  const app = srcText('../src/renderer/App.tsx')
  // 会话头 + View tabs + 折叠偏好
  assert.match(app, /<ChatHeader\n\s+workspaceName=\{selected\.name\}/, 'ChatHeader 挂载在会话窗口顶部')
  assert.match(app, /view=\{sessionWindow\.view\}/)
  assert.match(app, /onViewChange=\{\(v\) => updateSessionWindow\(\{ view: v \}\)\}/)
  assert.match(app, /foldMode=\{sessionWindow\.foldMode\}\n\s+onFoldModeChange=\{\(m\) => updateSessionWindow\(\{ foldMode: m \}\)\}/)
  assert.match(app, /collapseTiming=\{sessionWindow\.collapseTiming\}/)
  // 三个会话内 alt 视图（对话视图仍挂载，靠 CSS alt-view 隐藏——不卸载 ChatStream）
  assert.match(app, /<section className=\{`chat\$\{sessionWindow\.view !== 'chat' \? ' alt-view' : ''\}`\}>/)
  assert.match(app, /sessionWindow\.view === 'trace' && \(\n\s+<div className="session-altpane trace-pane" data-testid="session-trace-view">\n\s+<AuditView selected=\{selected\} sessions=\{sessions\} focusSid=\{openId\} \/>/)
  assert.match(app, /sessionWindow\.view === 'files' && \(\n\s+<SessionFilesView/)
  assert.match(app, /sessionWindow\.view === 'subchains' && \(/, '子链 tab：列出本会话子链')
  // 右栏 dock 统一承载
  assert.match(app, /const producedOpen = isDockTabShown\(dock, 'produced'\)/)
  assert.match(app, /const changesOpen = isDockTabShown\(dock, 'changes'\)/)
  assert.match(app, /const showLineage = isDockTabShown\(dock, 'lineage'\)/)
  assert.equal(app.includes("const [showLineage, setShowLineage] = useState"), false, '旧内联谱系开关已移除')
  assert.equal(app.includes("const [viewer, setViewer] = useState"), false, '旧全局 viewer state 已改为 dock 派生')
  assert.match(app, /<RightDock\n\s+state=\{dock\}/, '右栏容器')
  for (const kind of ['produced', 'changes', 'lineage', 'file', 'subchain']) {
    assert.match(app, new RegExp(`activeDockTab\\?\\.kind === '${kind}'`), `dock 渲染分支：${kind}`)
  }
  assert.match(app, /<SessionChangesModal\n\s+embedded/, '变更清单嵌入 dock')
  assert.match(app, /<FileViewer target=\{viewer\} onClose=\{\(\) => setViewer\(null\)\} onRestored=\{onFileRestored\} embedded \/>/, '查看器嵌入 dock')
  assert.match(app, /<ChainView\n\s+embedded/, '子链视图嵌入 dock')
  assert.equal(app.includes('<LineagePanel\n                sessions={sessionsByWs[selected.id] ?? []}'), false, '旧 chat 列内联谱系块已迁走')
  // dock 持久化 / 会话载入 / 子链播种
  assert.match(app, /const loaded = readDock\(kvStore\(\), wsId, sid\)/, '打开会话按 ws::sid 读 dock')
  assert.match(app, /if \(key\) writeDock\(kvStore\(\), key\.wsId, key\.sid, next\)/, 'dock 变更写端侧')
  assert.match(app, /const loadedDock = loadSessionWindowState\(ws\.id, sessionId\)/, 'openSessionById 载入 dock + 会话偏好')
  assert.match(app, /const t = activeDockTabOf\(dockRef\.current\)\n\s+if \(!t \|\| t\.kind !== 'subchain'\) return/, '子链 tab 恢复播种 effect')
  assert.match(app, /commitDock\(\(prev\) => openDockTab\(prev, subchainTab\(childId, parentSessionId\)\)\)/, 'openChainView 登记 subchain tab')
  assert.match(app, /const closeDockTabById = \(id: string\): void => \{/, '关子链 tab 同步收口 chain-live')
  // 空会话 Hero：发送即 createSession → sendTurn（不依赖旧闭包 openId）
  assert.match(app, /<EmptySessionHero\n\s+workspaces=\{workspaces\}/, '空会话 Hero 替代静态卡')
  assert.match(app, /const newSession = async \(ws: WorkspaceInfo, initialText\?: string\): Promise<boolean> => \{/, 'newSession 支持首条消息')
  assert.match(app, /await window\.car\.sendTurn\(ws\.id, info\.sessionId, text, memOn\)/, '首条消息按权威 sessionId 发送')
  assert.match(app, /setInput\(text\)\n\s+return false/, '首条消息失败 fail-visible + 回填输入')
  assert.equal(app.includes('会话主旅程</h2>'), false, '旧静态空态卡已移除')
  // ChatStream 折叠档位透传 + 前缀/顺序兼容
  assert.match(app, /<ChatStream rows=\{flowRows\} key=\{openId \?\? ''\} dividerIndex=\{dividerIndex\} stream=\{stream\} showThinking=\{showThinking\} actions=\{streamActions\} pendingAuthz=\{pendingAuthz\} focus=\{focus\} turnChanges=\{turnChanges\} foldMode=\{sessionWindow\.foldMode\} collapseTiming=\{sessionWindow\.collapseTiming\} \/>/)
  // 既有 testid 仍在（e2e 兼容）
  for (const tid of ['produced-toggle', 'changes-toggle', 'lineage-btn', 'fork-session-btn', 'forkpoint-line']) {
    assert.ok(app.includes(`data-testid="${tid}"`), `既有 testid 保留：${tid}`)
  }
})

test('zb53-9 静态门 组件/样式: 头部 testid / 折叠渲染 / 嵌入面 fv-embed / 布局 CSS 几何', () => {
  const header = srcText('../src/renderer/ChatHeader.tsx')
  for (const tid of ['chat-header', 'chat-header-title', 'chat-header-ws', 'chat-header-status', 'chat-header-export', 'chat-header-dock', 'chat-view-tabs', 'chat-view-tab-', 'fold-mode-bar', 'fold-mode-', 'fold-timing-toggle', 'chat-status-busy', 'chat-status-queue', 'chat-status-authz', 'chat-status-ask']) {
    assert.ok(header.includes(tid), `ChatHeader 带 testid/片段：${tid}`)
  }
  assert.match(header, /SESSION_VIEWS\.map\(/, 'View tabs 来自 session-window 单一数据源')
  assert.match(header, /FOLD_MODES\.map\(/, '折叠档位来自 chat-fold 单一数据源')
  const dock = srcText('../src/renderer/RightDock.tsx')
  assert.match(dock, /data-testid="right-dock"/)
  assert.match(dock, /const multi = tabs\.length > 1\n/, '单 tab 不出 tab 条（保持产出区几何）')
  assert.match(dock, /data-testid="right-dock-fullscreen"/)
  const hero = srcText('../src/renderer/EmptySessionHero.tsx')
  for (const tid of ['empty-session-hero', 'hero-ws-select', 'hero-input', 'hero-send']) assert.ok(hero.includes(tid), `Hero testid：${tid}`)
  assert.match(hero, /onSend: \(ws: WorkspaceInfo, text: string\) => Promise<boolean>/)
  const stream = srcText('../src/renderer/ChatStream.tsx')
  assert.match(stream, /foldProcessRows\(rows, \{ mode: foldMode, collapseTiming, latestTurn \}\)/, 'TurnBlock 渲染层调用纯函数切段')
  assert.match(stream, /a\.foldMode === b\.foldMode &&\n\s+a\.collapseTiming === b\.collapseTiming &&\n\s+a\.latestTurn === b\.latestTurn &&/, 'TurnBlock memo 判据纳入折叠档位')
  assert.match(stream, /data-testid="process-fold"/)
  assert.match(stream, /data-testid="process-fold-toggle"/)
  assert.match(stream, /const latestUserTurnIdOf = /, 'onNextSend：最近用户回合判定')
  for (const rel of ['../src/renderer/FileViewer.tsx', '../src/renderer/ChangesList.tsx', '../src/renderer/ChainView.tsx']) {
    const t = srcText(rel)
    assert.match(t, /className=\{`fv-mask\$\{embedded \? ' fv-embed' : ''\}`\}/, `${rel}: embedded 保留 .fv-mask / 追加 fv-embed`)
    assert.ok(t.includes('embedded?: boolean'), `${rel}: embedded prop`)
  }
  assert.match(srcText('../src/renderer/ChangesList.tsx'), /data-testid="changes-modal"/, '变更清单 testid 保留')
  assert.match(srcText('../src/renderer/ChainView.tsx'), /data-testid="chain-view"/, '子链视图 testid 保留')
  assert.match(srcText('../src/renderer/FileViewer.tsx'), /fv-tab-preview|fv-tab-diff/, '查看器页签保留')
  const css = srcText('../src/renderer/styles.css')
  assert.match(css, /\.right-dock \{ flex: 0 0 42%; min-width: 320px; max-width: 680px;/, '右栏宽度沿用产出区 42% / 320~680（e2e 比例断言）')
  assert.match(css, /\.fv-mask\.fv-embed \{ position: relative; inset: auto;/, '嵌入面取消 fixed 遮罩')
  assert.match(css, /\.fv-mask\.fv-embed \.fv \{ flex: 1 1 auto; width: 100%; max-width: none; height: auto; max-height: none; border: none; border-radius: 0; box-shadow: none; \}/)
  assert.match(css, /\.chat\.alt-view > :not\(\.chat-header\):not\(\.session-altpane\) \{ display: none !important; \}/, '会话 View tab 切换不卸载 ChatStream')
  assert.match(css, /\.process-fold \{/)
  assert.match(css, /\.right-dock\.full \{ position: absolute; inset: 0;/, '右栏全屏态')
})