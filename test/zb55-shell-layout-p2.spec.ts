/**
 * zb55 · 会话窗口 P2（0.34.0）：外壳响应式（P2-10）与渲染层最小扩展点 registry（P2-11）
 *
 * 口径（对照《CAR桌面端会话窗口评估-2026-12-23》P2-10 / P2-11）：
 *  - 侧栏 264–420 / 默认 280 / 收起 56px 图标轨道；≥1024 宽屏手动折叠；768–1023 默认轨道、可窥视展开、打开右栏自动收起；
 *    <768 模态抽屉（不占主区宽度）+ 蒙层 + Esc 关闭；
 *  - 右栏 push 默认（首开 45% 视口 / 保留用户像素宽度 / 上限 70%），保中栏 400px 先缩到 300px 再报空间不足；<768 自动全屏；
 *    全屏沿用 .right-dock.full 覆盖 .chat-row；宽度偏好全局一份（localStorage）；
 *  - 最小 registry 3 个注册点：会话内 View / 会话头 action / 右栏 dock tab kind（内置项与扩展项同表；未知 view 归一仍回 chat）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { KV } from '../src/renderer/kv.ts'
import {
  CHAT_MIN_WIDTH,
  DOCK_INITIAL_VIEWPORT_RATIO,
  DOCK_MAX_VIEWPORT_RATIO,
  DOCK_MIN_WIDTH,
  DOCK_WIDTH_KEY,
  MAIN_HORIZONTAL_RESERVE,
  CHAT_ROW_GAP,
  SHELL_COMPACT_BREAKPOINT,
  SHELL_DRAWER_BREAKPOINT,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_RAIL_WIDTH,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  computeShellLayout,
  normalizeDockPreferredWidth,
  readDockWidth,
  readSidebarCollapsed,
  readSidebarWidth,
  shellModeOf,
  writeDockWidth,
  writeSidebarCollapsed,
  writeSidebarWidth,
} from '../src/renderer/shell-layout.ts'
import {
  dockKindIcon,
  dockKindLabel,
  getConversationView,
  getHeaderAction,
  isRegisteredConversationView,
  listConversationViews,
  listDockTabKinds,
  listExtraConversationViews,
  listHeaderActions,
  registerConversationView,
  registerDockTabKind,
  registerHeaderAction,
  resetUiRegistryForTests,
  subscribeUiRegistry,
  uiRegistryVersion,
  unregisterConversationView,
  unregisterDockTabKind,
  unregisterHeaderAction,
} from '../src/renderer/ui-registry.ts'
import {
  SESSION_VIEWS,
  SESSION_VIEW_IDS,
  normalizeSessionView,
  normalizeSessionWindowPrefs,
  withSessionView,
} from '../src/renderer/session-window.ts'
import { changesTab, lineageTab, producedTab, dockTabKindTitle, dockTabTitle, planTab } from '../src/renderer/right-dock.ts'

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

test('zb55-1 shell-layout 常量与侧栏宽度：264–420 / 默认 280 / rail 56 / 中栏 400 / 右栏 300', () => {
  assert.equal(SIDEBAR_MIN_WIDTH, 264)
  assert.equal(SIDEBAR_MAX_WIDTH, 420)
  assert.equal(SIDEBAR_DEFAULT_WIDTH, 280)
  assert.equal(SIDEBAR_RAIL_WIDTH, 56)
  assert.equal(SHELL_DRAWER_BREAKPOINT, 768)
  assert.equal(SHELL_COMPACT_BREAKPOINT, 1024)
  assert.equal(CHAT_MIN_WIDTH, 400)
  assert.equal(DOCK_MIN_WIDTH, 300)
  assert.equal(DOCK_INITIAL_VIEWPORT_RATIO, 0.45)
  assert.equal(DOCK_MAX_VIEWPORT_RATIO, 0.7)
  assert.equal(clampSidebarWidth(100), 264)
  assert.equal(clampSidebarWidth(263.4), 264)
  assert.equal(clampSidebarWidth(300), 300)
  assert.equal(clampSidebarWidth('360.6'), 361)
  assert.equal(clampSidebarWidth(999), 420)
  assert.equal(clampSidebarWidth('abc'), 280)
  assert.equal(clampSidebarWidth(NaN), 280)
  assert.equal(clampSidebarWidth(undefined), 280)
  assert.equal(normalizeDockPreferredWidth(0), null)
  assert.equal(normalizeDockPreferredWidth(-1), null)
  assert.equal(normalizeDockPreferredWidth('abc'), null)
  assert.equal(normalizeDockPreferredWidth('480.4'), 480)
})

test('zb55-2 shellModeOf：断点 768 / 1024 三档（<768 drawer / <1024 compact / 其余 wide）', () => {
  assert.equal(shellModeOf(767), 'drawer')
  assert.equal(shellModeOf(768), 'compact')
  assert.equal(shellModeOf(1023), 'compact')
  assert.equal(shellModeOf(1024), 'wide')
  assert.equal(shellModeOf(1280), 'wide')
  assert.equal(shellModeOf(0), 'drawer')
  assert.equal(shellModeOf(Number.NaN), 'wide', '非有限视口降级 1280')
})

test('zb55-3 computeShellLayout 宽屏：侧栏默认 280 / 折叠 rail 56 / 右栏首开 45% 视口但保中栏 400', () => {
  const base = { viewportWidth: 1280, sidebarWidth: 280, sidebarCollapsed: false, sidebarOpen: false, dockVisible: false, dockPreferredWidth: null, dockFullscreen: false }
  const hidden = computeShellLayout(base)
  assert.equal(hidden.mode, 'wide')
  assert.equal(hidden.sidebarRail, false)
  assert.equal(hidden.sidebarWidthPx, 280)
  assert.equal(hidden.dockMode, 'hidden')
  assert.equal(hidden.dockWidthPx, 0)
  assert.equal(hidden.spaceShort, false)
  assert.equal(hidden.sidebarDrawer, false, '宽屏不进抽屉态')
  assert.equal(hidden.showBackdrop, false)

  const rail = computeShellLayout({ ...base, sidebarCollapsed: true })
  assert.equal(rail.sidebarRail, true)
  assert.equal(rail.sidebarWidthPx, 56)

  // 1440 宽屏：首开 45% = 648，中栏仍 ≥ 400（1440-280-60-648=452）
  const first1440 = computeShellLayout({ ...base, viewportWidth: 1440, dockVisible: true })
  assert.equal(first1440.dockMode, 'push')
  assert.equal(first1440.dockWidthPx, 648)

  // 1280 宽屏：45% = 576 会挤压中栏到 364（<400），回落到既有 42% 会话行几何（(1280-280-48)*0.42=400），
  // 产出栏保持 0.42 行宽（P0 PROD-2 几何回归），中栏 540 ≥ 400
  const first1280 = computeShellLayout({ ...base, dockVisible: true })
  assert.equal(first1280.dockWidthPx, 400)
  assert.equal(first1280.spaceShort, false)
  assert.equal(1280 - 280 - MAIN_HORIZONTAL_RESERVE - CHAT_ROW_GAP - first1280.dockWidthPx >= 400, true)
  // 折叠 rail 后 45% 视口可容纳中栏 400 → 仍按 45%
  const first1280Rail = computeShellLayout({ ...base, sidebarCollapsed: true, dockVisible: true })
  assert.equal(first1280Rail.dockWidthPx, 576)
  // 1266 实机窗口：45% 会挤压中栏 → 回落 42% 行宽 ≈ 394（PROD-2 比例 0.42）
  const first1266 = computeShellLayout({ ...base, viewportWidth: 1266, dockVisible: true })
  assert.equal(first1266.dockWidthPx, Math.round((1266 - 280 - MAIN_HORIZONTAL_RESERVE) * 0.42))

  // 保留用户像素宽度
  const kept = computeShellLayout({ ...base, viewportWidth: 1440, dockVisible: true, dockPreferredWidth: 360 })
  assert.equal(kept.dockWidthPx, 360)

  // 上限：70% 视口与中栏 400 取较小者
  const cramped = computeShellLayout({ ...base, viewportWidth: 1440, dockVisible: true, dockPreferredWidth: 1200 })
  assert.equal(cramped.dockWidthPx, 1440 - 280 - 60 - 400)
  assert.equal(cramped.dockWidthPx <= Math.floor(1440 * 0.7), true)
  const wideRail = computeShellLayout({ ...base, viewportWidth: 1440, sidebarCollapsed: true, dockVisible: true, dockPreferredWidth: 1200 })
  assert.equal(wideRail.dockWidthPx, 1440 - 56 - 60 - 400)
  // 70% 视口上限独立生效（超宽屏 + rail 时中栏约束更松）：3000 × 0.7 = 2100
  assert.equal(computeShellLayout({ ...base, viewportWidth: 3000, sidebarCollapsed: true, dockVisible: true, dockPreferredWidth: 5000 }).dockWidthPx, 2100, '上限 70% 视口')
  // 用户像素宽度低于下限 → 抬到 300；视口 ≤0 按非法降级 1280
  assert.equal(computeShellLayout({ ...base, viewportWidth: 1440, dockVisible: true, dockPreferredWidth: 100 }).dockWidthPx, 300, '下限 300')
  assert.equal(computeShellLayout({ ...base, viewportWidth: 0, dockVisible: true }).mode, 'wide', '视口 ≤0 降级 1280')

  // 全屏：不计算 push 宽度
  const full = computeShellLayout({ ...base, dockVisible: true, dockFullscreen: true })
  assert.equal(full.dockMode, 'fullscreen')
  assert.equal(full.dockWidthPx, 0)
  assert.equal(full.spaceShort, false)

  // 非法视口降级到 1280
  const fallback = computeShellLayout({ ...base, viewportWidth: NaN, dockVisible: true })
  assert.equal(fallback.mode, 'wide')
  assert.equal(fallback.dockWidthPx, 400)
})

test('zb55-4 computeShellLayout compact：默认 rail / 窥视展开 / 打开右栏自动 rail / 300 下限与空间不足', () => {
  const base = { viewportWidth: 900, sidebarWidth: 280, sidebarCollapsed: false, sidebarOpen: false, dockVisible: false, dockPreferredWidth: null, dockFullscreen: false }
  const compact = computeShellLayout(base)
  assert.equal(compact.mode, 'compact')
  assert.equal(compact.sidebarRail, true, '768–1023 默认收起为 56px 轨道')
  assert.equal(compact.sidebarWidthPx, 56)

  const peek = computeShellLayout({ ...base, sidebarOpen: true })
  assert.equal(peek.sidebarRail, false, '无右栏时允许窥视展开')
  assert.equal(peek.sidebarWidthPx, 280)

  const dockWithPeek = computeShellLayout({ ...base, sidebarOpen: true, dockVisible: true })
  assert.equal(dockWithPeek.sidebarRail, true, '打开右栏时自动 rail')
  assert.equal(dockWithPeek.sidebarWidthPx, 56)
  assert.equal(dockWithPeek.dockMode, 'push')
  // 900 - 56 - 48 - 12 - 400 = 384 ≥ 300 → 右栏 384，中栏恰 400
  assert.equal(dockWithPeek.dockWidthPx, 384)
  assert.equal(dockWithPeek.spaceShort, false)
  assert.equal(900 - 56 - MAIN_HORIZONTAL_RESERVE - CHAT_ROW_GAP - dockWithPeek.dockWidthPx, 400)

  // 768 compact + rail：中栏 400 与右栏 300 冲突 → 先压到 300，再报空间不足
  const short = computeShellLayout({ ...base, viewportWidth: 768, dockVisible: true })
  assert.equal(short.dockWidthPx, 300)
  assert.equal(short.spaceShort, true)
  // 300 恰好可行（816 - 56 - 60 = 300）→ 不报空间不足；首开 45% 超出则钳到 300
  const exact = computeShellLayout({ ...base, viewportWidth: 816, dockVisible: true })
  assert.equal(exact.dockWidthPx, 300)
  assert.equal(exact.spaceShort, false, '恰为 300 不算空间不足')

  // 用户拖过太宽：钳制到中栏保底上限
  const clamped = computeShellLayout({ ...base, dockVisible: true, dockPreferredWidth: 900 })
  assert.equal(clamped.dockWidthPx, 384)
})

test('zb55-5 computeShellLayout drawer（<768）：不占主区宽度 / 抽屉 + 蒙层 / 右栏自动全屏', () => {
  const base = { viewportWidth: 700, sidebarWidth: 280, sidebarCollapsed: false, sidebarOpen: false, dockVisible: false, dockPreferredWidth: null, dockFullscreen: false }
  const closed = computeShellLayout(base)
  assert.equal(closed.mode, 'drawer')
  assert.equal(closed.sidebarRail, false, '抽屉态不出图标轨道')
  assert.equal(closed.sidebarDrawer, true)
  assert.equal(closed.sidebarDrawerOpen, false)
  assert.equal(closed.sidebarWidthPx, 0)
  assert.equal(closed.showBackdrop, false)
  assert.equal(closed.dockMode, 'hidden')

  const open = computeShellLayout({ ...base, sidebarOpen: true })
  assert.equal(open.sidebarDrawerOpen, true)
  assert.equal(open.sidebarWidthPx, 280)
  assert.equal(open.showBackdrop, true)

  const dock = computeShellLayout({ ...base, sidebarOpen: false, dockVisible: true, dockFullscreen: false })
  assert.equal(dock.dockMode, 'fullscreen', '<768 右栏自动全屏（不写回会话偏好）')
  assert.equal(dock.dockWidthPx, 0)
  assert.equal(dock.spaceShort, false)

  const narrowOpen = computeShellLayout({ ...base, viewportWidth: 420, sidebarOpen: true })
  assert.equal(narrowOpen.sidebarWidthPx, 280, '抽屉宽度仍为像素偏好（CSS 侧再封顶 86vw）')
})

test('zb55-6 端侧布局偏好持久化：全局一份 / 坏值降级 / 写失败不抛', () => {
  const kv = makeKV()
  assert.equal(readSidebarWidth(null), 280)
  assert.equal(readSidebarWidth(kv), 280)
  writeSidebarWidth(kv, 360)
  assert.equal(kv.data.get(SIDEBAR_WIDTH_KEY), '360')
  assert.equal(readSidebarWidth(kv), 360)
  writeSidebarWidth(kv, 999)
  assert.equal(readSidebarWidth(kv), 420, '写入时钳制到 420')
  assert.equal(kv.data.get(SIDEBAR_WIDTH_KEY), '420', '落盘即钳制（原始存储值不带越界宽度）')
  kv.setItem(SIDEBAR_WIDTH_KEY, '200')
  assert.equal(readSidebarWidth(kv), 264)
  kv.setItem(SIDEBAR_WIDTH_KEY, 'not-a-number')
  assert.equal(readSidebarWidth(kv), 280)

  assert.equal(readSidebarCollapsed(kv), false)
  writeSidebarCollapsed(kv, true)
  assert.equal(kv.data.get(SIDEBAR_COLLAPSED_KEY), '1')
  assert.equal(readSidebarCollapsed(kv), true)
  writeSidebarCollapsed(kv, false)
  assert.equal(kv.data.has(SIDEBAR_COLLAPSED_KEY), false)
  assert.equal(readSidebarCollapsed(kv), false)
  kv.setItem(SIDEBAR_COLLAPSED_KEY, 'true')
  assert.equal(readSidebarCollapsed(kv), false, "折叠开关只认 '1'")
  kv.removeItem(SIDEBAR_COLLAPSED_KEY)

  assert.equal(readDockWidth(kv), null)
  assert.equal(writeDockWidth(kv, 480), true)
  assert.equal(kv.data.get(DOCK_WIDTH_KEY), '480')
  assert.equal(readDockWidth(kv), 480)
  kv.setItem(DOCK_WIDTH_KEY, '0')
  assert.equal(readDockWidth(kv), null)
  assert.equal(writeDockWidth(kv, 0), false)

  const broken = makeKV()
  broken.failWrites = true
  assert.equal(writeSidebarWidth(broken, 300), false)
  assert.equal(writeSidebarCollapsed(broken, true), false)
  assert.equal(writeDockWidth(broken, 400), false)
  assert.equal(writeSidebarWidth(null, 300), false)
  assert.equal(writeDockWidth(null, 400), false)
})

test('zb55-7 ui-registry 会话 View：内置 4 项 / 扩展注册接入 session-window / 注销回退 chat', () => {
  resetUiRegistryForTests()
  try {
    assert.deepEqual(listConversationViews().map((v) => v.id), ['chat', 'trace', 'files', 'subchains'])
    assert.deepEqual(listConversationViews().map((v) => v.label), ['对话', '轨迹', '文件', '子链'])
    assert.equal(listExtraConversationViews().length, 0)
    assert.equal(SESSION_VIEWS.length, 4)
    assert.deepEqual([...SESSION_VIEW_IDS], ['chat', 'trace', 'files', 'subchains'])
    assert.equal(normalizeSessionView('nope'), 'chat', '未注册 id 仍降级 chat（zb53-5 兼容）')
    assert.equal(normalizeSessionWindowPrefs({ view: 'nope' }).view, 'chat')

    const ok = registerConversationView({ id: 'stats', label: '统计', hint: '扩展统计视图', order: 15, render: () => null })
    assert.equal(ok, true)
    assert.equal(isRegisteredConversationView('stats'), true)
    assert.deepEqual(listExtraConversationViews().map((v) => v.id), ['stats'])
    assert.equal(getConversationView('stats')?.label, '统计')
    assert.equal(getConversationView('stats')?.hint, '扩展统计视图', 'hint 透传')
    assert.equal(normalizeSessionView('stats'), 'stats')
    assert.equal(withSessionView({ ...normalizeSessionWindowPrefs({}), view: 'chat' }, 'stats').view, 'stats')

    // 同 id 覆盖：保留注册序与 builtin 标记；内置 id 重注册不会进入扩展列表
    registerConversationView({ id: 'stats', label: '统计 2', order: 10 })
    assert.equal(getConversationView('stats')?.label, '统计 2')
    assert.equal(getConversationView('stats')?.render !== undefined, true, '未传 render 时保留既有 render')
    registerConversationView({ id: 'chat', label: 'Chat' })
    assert.equal(listExtraConversationViews().length, 1, '重注册内置 view 不进入扩展列表')
    assert.equal(unregisterConversationView('chat'), false, '内置 view 不可注销')
    // 再注册缺省沿用原 order（hint 不沿用——仅随本次定义透传）；带 builtin 的扩展项再注册不丢 builtin 标记
    registerConversationView({ id: 'stats', label: '统计 3' })
    assert.equal(getConversationView('stats')?.order, 10, '再注册缺省沿用原 order')
    assert.equal(getConversationView('stats')?.hint, undefined, 'hint 不跨注册沿用（只认本次定义）')
    registerConversationView({ id: 'core-x', label: 'X', builtin: true, order: 60 })
    registerConversationView({ id: 'core-x', label: 'X2' })
    assert.equal(listExtraConversationViews().some((v) => v.id === 'core-x'), false, 'builtin 扩展项再注册仍是 builtin')
    unregisterConversationView('core-x')
    // 标签截断 60 字；order 缺省 100、非有限回退 100
    assert.equal(registerConversationView({ id: 'long-label', label: '长'.repeat(80) }) && Array.from(getConversationView('long-label')!.label).length, 60, '标签截断 60')
    assert.equal(getConversationView('long-label')?.order, 100, '缺省 order 100')
    assert.equal(registerConversationView({ id: 'nan-order', label: 'N', order: Number.NaN }) && getConversationView('nan-order')!.order, 100, '非有限 order 回退 100')
    unregisterConversationView('long-label')
    unregisterConversationView('nan-order')
    // 同 order 按注册序；再注册不挪位（沿用原注册序）
    registerConversationView({ id: 'tie-a', label: 'A', order: 5 })
    registerConversationView({ id: 'tie-b', label: 'B', order: 5 })
    registerConversationView({ id: 'tie-a', label: 'A2' })
    const tie = listExtraConversationViews().map((v) => v.id)
    assert.ok(tie.indexOf('tie-a') < tie.indexOf('tie-b'), '同 order 按注册序（再注册不挪位）')
    unregisterConversationView('tie-a')
    unregisterConversationView('tie-b')

    // 排序：order 升序
    registerConversationView({ id: 'zeta', label: 'Z', order: 200 })
    registerConversationView({ id: 'alpha', label: 'A', order: 50 })
    assert.deepEqual(listExtraConversationViews().map((v) => v.id), ['stats', 'alpha', 'zeta'])

    // 非法定义拒绝
    assert.equal(registerConversationView({ id: 'Bad ID', label: 'x' }), false)
    assert.equal(registerConversationView({ id: 'okay', label: '   ' }), false)
    assert.equal(registerConversationView({ id: '', label: 'x' }), false)

    assert.equal(unregisterConversationView('stats'), true)
    assert.equal(normalizeSessionView('stats'), 'chat', '注销后已保存 view 归一回 chat')
    assert.equal(getConversationView('stats'), null)
  } finally {
    resetUiRegistryForTests()
  }
})

test('zb55-8 ui-registry 会话头 action / 右栏 dock kind / 订阅通知', () => {
  resetUiRegistryForTests()
  let calls = 0
  const unsub = subscribeUiRegistry(() => {
    calls++
  })
  // 订阅者抛错不得影响注册表写入
  const unsubBoom = subscribeUiRegistry(() => {
    throw new Error('订阅者炸了')
  })
  try {
    const actions = listHeaderActions()
    assert.equal(actions.length >= 1, true)
    assert.equal(actions[0].id, 'copy-session-id')
    assert.equal(actions[0].label, '复制会话 ID')
    assert.equal(getHeaderAction('copy-session-id')?.icon, '⧉')
    assert.equal(getHeaderAction('copy-session-id')?.title, '复制当前会话 ID')
    const v0 = uiRegistryVersion()
    let clicked = 0
    assert.equal(registerHeaderAction({ id: 'custom-act', label: '自定义动作', icon: '★', order: 20, onClick: () => { clicked++ } }), true)
    assert.equal(uiRegistryVersion() > v0, true)
    assert.equal(calls, 1, '注册触发订阅通知')
    assert.deepEqual(listHeaderActions().map((a) => a.id), ['copy-session-id', 'custom-act'])
    getHeaderAction('custom-act')?.onClick?.()
    assert.equal(clicked, 1)
    // 再注册缺省沿用原 onClick；图标截断 4 字
    registerHeaderAction({ id: 'custom-act', label: '自定义动作 2' })
    assert.equal(typeof getHeaderAction('custom-act')?.onClick, 'function', '再注册缺省沿用原 onClick')
    assert.equal(getHeaderAction('custom-act')?.order, 20, '再注册缺省沿用原 order')
    getHeaderAction('custom-act')?.onClick?.()
    assert.equal(clicked, 2)
    assert.equal(registerHeaderAction({ id: 'icon-long', label: '长图标', icon: '★★★★★' }) && Array.from(getHeaderAction('icon-long')!.icon ?? '').length, 4, '图标截断 4 字')
    unregisterHeaderAction('icon-long')
    // 同 order 按注册序；再注册不挪位
    registerHeaderAction({ id: 'tie-ha', label: 'HA', order: 5 })
    registerHeaderAction({ id: 'tie-hb', label: 'HB', order: 5 })
    registerHeaderAction({ id: 'tie-ha', label: 'HA2' })
    const acts = listHeaderActions().map((a) => a.id)
    assert.ok(acts.indexOf('tie-ha') < acts.indexOf('tie-hb'), '会话头 action：同 order 按注册序（再注册不挪位）')
    unregisterHeaderAction('tie-ha')
    unregisterHeaderAction('tie-hb')
    registerHeaderAction({ id: 'early-act', label: '提前动作', order: 1 })
    assert.deepEqual(listHeaderActions().map((a) => a.id), ['early-act', 'copy-session-id', 'custom-act'])
    assert.equal(registerHeaderAction({ id: 'bad id', label: 'x' }), false)
    assert.equal(registerHeaderAction({ id: 'no-label', label: '' }), false)
    assert.equal(unregisterHeaderAction('custom-act'), true)
    assert.equal(getHeaderAction('custom-act'), null)

    // 三个 dock kind 与 right-dock.ts 标题/图标接线
    assert.deepEqual(listDockTabKinds().map((k) => k.kind), ['produced', 'changes', 'lineage', 'file', 'subchain', 'plan'])
    assert.equal(dockKindLabel('produced'), '产出')
    assert.equal(dockKindLabel('changes'), '变更')
    assert.equal(dockKindLabel('lineage'), '谱系')
    assert.equal(dockKindLabel('plan'), '计划')
    assert.equal(dockKindIcon('produced'), '📄')
    assert.equal(dockKindIcon('changes'), '✎')
    assert.equal(dockKindIcon('lineage'), '⎇')
    assert.equal(dockKindIcon('subchain'), '⑂')
    assert.equal(dockKindLabel('unknown-kind'), 'unknown-kind')
    assert.equal(dockKindIcon('unknown-kind', '?'), '?')
    // 重注册内置 kind 的标签 → dockTabTitle 同步（标题读 registry，不写死）；reset 后回内置标签
    registerDockTabKind({ kind: 'plan', label: '方案' })
    registerDockTabKind({ kind: 'changes', label: '改动' })
    registerDockTabKind({ kind: 'produced', label: '成果' })
    registerDockTabKind({ kind: 'lineage', label: '血缘' })
    assert.equal(dockTabTitle(planTab()), '方案')
    assert.equal(dockTabTitle(changesTab()), '改动')
    assert.equal(dockTabTitle(producedTab()), '成果')
    assert.equal(dockTabTitle(lineageTab()), '血缘')
    // 同 order 按注册序；再注册不挪位
    registerDockTabKind({ kind: 'tie-ka', label: 'KA', order: 15 })
    registerDockTabKind({ kind: 'tie-kb', label: 'KB', order: 15 })
    registerDockTabKind({ kind: 'tie-ka', label: 'KA2' })
    const kinds = listDockTabKinds().map((k) => k.kind)
    assert.ok(kinds.indexOf('tie-ka') < kinds.indexOf('tie-kb'), 'dock kind：同 order 按注册序（再注册不挪位）')
    resetUiRegistryForTests()
    assert.equal(dockTabTitle(planTab()), '计划', 'reset 后回内置标签')
    assert.equal(registerDockTabKind({ kind: 'gallery', label: '图库', icon: '🖼', order: 70 }), true)
    assert.equal(dockKindLabel('gallery'), '图库')
    assert.equal(dockKindIcon('gallery'), '🖼')
    assert.equal(dockTabKindTitle('gallery'), '图库')
    assert.equal(listDockTabKinds().length, 7)
    assert.equal(registerDockTabKind({ kind: '1bad', label: 'x' }), false)
    assert.equal(registerDockTabKind({ kind: 'nolabel', label: '' }), false)
    assert.equal(unregisterDockTabKind('gallery'), true)
    assert.equal(dockKindLabel('gallery'), 'gallery')
    assert.equal(dockKindLabel('gallery', '回退'), '回退')
    assert.equal(dockTabTitle(planTab()).includes('计划'), true)
  } finally {
    unsub()
    unsubBoom()
    resetUiRegistryForTests()
  }
})

test('zb55-9 静态门 App / ChatHeader / RightDock / shell / registry：P2-10 与 P2-11 接线完整', () => {
  const app = srcText('../src/renderer/App.tsx')
  for (const snippet of [
    'data-sidebar-mode={shell.mode}',
    "data-sidebar-rail={shell.sidebarRail ? 'true' : 'false'}",
    "data-sidebar-open={shell.sidebarDrawerOpen ? 'true' : 'false'}",
    'data-dock-mode={shell.dockMode}',
    "style={{ '--sidebar-w': `${sidebarWidth}px` } as CSSProperties}",
    'data-testid="sidebar-collapse"',
    'data-testid="sidebar-resizer"',
    'data-testid="sidebar-drawer-btn"',
    'data-testid="sidebar-backdrop"',
    'computeShellLayout({',
    'readSidebarWidth(kvStore())',
    'writeSidebarWidth(kvStore(), sidebarWidthRef.current)',
    'readSidebarCollapsed(kvStore())',
    'writeSidebarCollapsed(kvStore(), next)',
    'readDockWidth(kvStore())',
    'writeDockWidth(kvStore(), w)',
    'startSidebarResize',
    'startDockResize',
    'toggleSidebar',
    'widthPx={shell.dockMode === \'push\' ? shell.dockWidthPx : undefined}',
    'forceFullscreen={shell.dockMode === \'fullscreen\'}',
    'spaceShort={shell.spaceShort}',
    'extraViews={extraViews}',
    'headerActions={headerActions}',
    'onHeaderAction={runHeaderAction}',
    'listExtraConversationViews()',
    'listHeaderActions()',
    'subscribeUiRegistry(',
    'getConversationView(sessionWindow.view)',
    'data-testid={`registry-view-${ext.id}`}',
    'const runHeaderAction = (id: string): void => {',
    "if (id === 'copy-session-id')",
    'getHeaderAction(id)',
    'window.addEventListener(\'resize\', onResize)',
  ]) {
    assert.ok(app.includes(snippet), `App 缺少 P2 接线：${snippet}`)
  }
  assert.match(app, /const \[viewportW, setViewportW\] = useState/, 'App 记录视口宽度')
  assert.match(app, /const shell = useMemo\(/, '壳布局由纯函数计算')

  const header = srcText('../src/renderer/ChatHeader.tsx')
  for (const snippet of ['data-testid="chat-header-actions"', 'data-testid={`ch-action-${a.id}`}', 'extraViews?: ConversationViewContribution[]', 'headerActions?: HeaderActionContribution[]', 'onHeaderAction?: (id: string) => void', '{(extraViews ?? []).map((v) =>', 'data-testid={`chat-view-tab-${v.id}`}']) {
    assert.ok(header.includes(snippet), `ChatHeader 缺少扩展点接线：${snippet}`)
  }
  assert.match(header, /SESSION_VIEWS\.map\(/, '内置 4 View 仍原生渲染')

  const dock = srcText('../src/renderer/RightDock.tsx')
  for (const snippet of ['widthPx?: number', 'forceFullscreen?: boolean', 'spaceShort?: boolean', 'onResizeStart?: (e: ReactMouseEvent<HTMLDivElement>) => void', 'data-space-short=', 'data-testid="right-dock-resizer"', 'data-testid="dock-space-short"', 'dockKindIcon(t.kind)']) {
    assert.ok(dock.includes(snippet), `RightDock 缺少 P2 接线：${snippet}`)
  }
  assert.match(dock, /const full = state\.fullscreen \|\| forceFullscreen === true/, '窄屏自动全屏不写回会话偏好')
  assert.match(dock, /dockKindIcon\(t\.kind\)/, 'dock 图标走 registry 内置读写')

  const dockTs = srcText('../src/renderer/right-dock.ts')
  assert.match(dockTs, /dockKindLabel\('produced', '产出'\)/)
  assert.match(dockTs, /export function dockTabKindTitle\(kind: string\): string/)
  const sw = srcText('../src/renderer/session-window.ts')
  assert.match(sw, /isRegisteredConversationView\(v\)/)
  assert.match(sw, /export const SESSION_VIEW_IDS/)
})

test('zb55-10 静态门 CSS：真实 @media 断点 / rail / drawer / 侧栏与右栏宽度覆盖 / resizer / 空间不足', () => {
  const css = srcText('../src/renderer/styles.css')
  assert.match(css, /\.app \.sidebar \{ width: var\(--sidebar-w, 280px\); position: relative; \}/)
  assert.match(css, /\.sidebar-resizer \{ position: absolute; top: 0; right: 0; bottom: 0; width: 6px;/, '侧栏调宽拖拽条（贴内侧避免触发 sidebar 横向滚动）')
  assert.match(css, /\.app\[data-sidebar-rail="true"\] \.sidebar \{ width: 56px;/, '56px 图标轨道')
  assert.match(css, /\.app\[data-sidebar-rail="true"\] \.side-nav \{ grid-template-columns: 1fr;/, 'rail 下导航单列')
  assert.match(css, /\.sidebar-drawer-btn \{ position: fixed; top: 12px; left: 12px;/, 'drawer 触发按钮')
  assert.match(css, /\.sidebar-backdrop \{ position: fixed; inset: 0;/, 'drawer 蒙层')
  assert.match(css, /\.app\[data-sidebar-mode="drawer"\]\[data-sidebar-open="false"\] \.sidebar \{ display: none; \}/)
  assert.match(css, /\.app \.chat-row > \.chat \{ min-width: 400px; \}/, '中栏保底 400px')
  assert.match(css, /\.app \.right-dock \{ flex: 0 0 var\(--dock-w, 45%\); min-width: 300px; max-width: 70%; \}/, '右栏下限 300 / 上限 70%')
  assert.match(css, /\.app \.right-dock\.full \{ flex: 1 1 auto; min-width: 0; max-width: none; width: auto; \}/, '全屏右栏覆盖 push 约束')
  assert.match(css, /\.rd-resizer \{ position: absolute; top: 0; left: 0; bottom: 0; width: 6px;/, '右栏左缘调宽拖拽条')
  assert.match(css, /\.rd-space-short \{/, '空间不足徽标')
  assert.match(css, /\.ch-actions \{ display: inline-flex;/, '会话头扩展动作容器')
  assert.match(css, /@media \(max-width: 1023px\) \{/, 'compact 断点 @media')
  assert.match(css, /@media \(max-width: 767px\) \{/, 'drawer 断点 @media')
  assert.ok((css.match(/@media/g) ?? []).length >= 2, '全仓不再是 0 个 @media')
  // 既有 P0 静态门规则不得被覆盖改写
  assert.match(css, /\.right-dock \{ flex: 0 0 42%; min-width: 320px; max-width: 680px;/, 'P0 原规则保留（追加更高特异性覆盖）')
  assert.match(css, /\.right-dock\.full \{ position: absolute; inset: 0;/, 'P0 全屏原规则保留')
})