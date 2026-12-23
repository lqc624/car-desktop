/**
 * 0.34.0 会话窗口 P1（0.34 壳）验收：P1-6 会话列表增强 / P1-7 Composer 升级 / P1-8 消息操作 / P1-9 交互完善。
 *
 * 纯函数面（node 直测）+ Host 侧只读函数（临时目录）+ 渲染层静态门；真 DOM 行为由 e2e 场景
 * `session-window-p1.mjs` 终验。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  applyWaterline,
  contentHitIdSet,
  filteredSessionGroups,
  nextArchiveFilter,
  normalizeArchiveFilter,
  normalizeSortMode,
  readManualOrders,
  reorderSessionIds,
  sessionHoverInfo,
  sortSessionsMode,
  writeManualOrders,
  type ArchiveFilter,
} from '../src/renderer/session-list-p1.ts'
import {
  addComposerRef,
  composeSendText,
  makeRef,
  normalizeComposerRefs,
  normalizeDeliveryMode,
  readComposerRefs,
  readDeliveryMode,
  removeComposerRef,
  writeComposerRefs,
  writeDeliveryMode,
} from '../src/renderer/composer-refs.ts'
import { normalizeFeedback, readFeedback, toggleVote, writeFeedback } from '../src/renderer/message-feedback.ts'
import { formatTokens, totalUsageOf, turnUsageOf, turnUsageText } from '../src/renderer/turn-usage.ts'
import { buildSessionMarkdown, buildSessionZip, exportFileName } from '../src/renderer/session-export.ts'
import { applyPlanMode, normalizePlanDoc, PLAN_PROMPT_PREFIX, planDocKey, planModeKey, planStatusLabel, readPlanDoc, readPlanMode, writePlanDoc, writePlanMode } from '../src/renderer/plan-mode.ts'
import { queuedEntriesOf } from '../src/renderer/queue-rows.ts'
import { DOCK_PLAN_ID, dockTabTitle, normalizeDock, openDockTab, planTab, readDock, writeDock } from '../src/renderer/right-dock.ts'
import { searchSessionContents, snippetAround } from '../src/host-core/sessions.ts'
import { listWorkspaceEntries } from '../src/host-core/workspace-files.ts'
import type { KV } from '../src/renderer/kv.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (...p: string[]): string => readFileSync(join(ROOT, ...p), 'utf8')

class MemKV implements KV {
  map = new Map<string, string>()
  getItem(k: string): string | null {
    return this.map.get(k) ?? null
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v)
  }
  removeItem(k: string): void {
    this.map.delete(k)
  }
}

// ────────────── P1-6 会话列表增强 ──────────────

test('zb54-P1-6a 归档三态 / 排序三档 / 手动重排 / 内容命中过滤', () => {
  assert.equal(nextArchiveFilter('hide'), 'all')
  assert.equal(nextArchiveFilter('all'), 'only')
  assert.equal(nextArchiveFilter('only'), 'hide')
  assert.equal(normalizeArchiveFilter('only'), 'only')
  assert.equal(normalizeArchiveFilter('bogus'), 'hide')
  assert.equal(normalizeSortMode('manual'), 'manual')
  assert.equal(normalizeSortMode('x'), 'created')

  const base = (id: string, o: Partial<{ title: string; pinned: boolean; archived: boolean; updatedAt: number; createdAt: number; parentSessionId: string }> = {}) => ({
    sessionId: id,
    title: o.title ?? id,
    createdAt: o.createdAt ?? 1,
    updatedAt: o.updatedAt ?? 1,
    eventCount: 1,
    ...(o.pinned ? { pinned: true } : {}),
    ...(o.archived ? { archived: true } : {}),
    ...(o.parentSessionId ? { parentSessionId: o.parentSessionId } : {}),
  })
  const list = [base('a', { title: '甲', updatedAt: 10 }), base('b', { title: '乙', pinned: true, updatedAt: 5 }), base('c', { title: '丙', updatedAt: 30 }), base('d', { archived: true, title: '归档丁' }), base('kid', { parentSessionId: 'a' })]
  // 手动序：c → a（b 置顶恒前；未登记的按更新降序追尾；子链不出现）
  const manual = sortSessionsMode(list.filter((s) => !s.parentSessionId && s.archived !== true), 'manual', ['c', 'a']).map((s) => s.sessionId)
  assert.deepEqual(manual, ['b', 'c', 'a'])
  assert.deepEqual(reorderSessionIds(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'], '拖拽插到目标之前')
  assert.deepEqual(reorderSessionIds(['a', 'b', 'c'], 'a', null), ['b', 'c', 'a'], '落空 → 末尾')
  assert.deepEqual(reorderSessionIds(['a', 'b'], 'a', 'b'), ['a', 'b'], '插到原后继之前 = 不变')
  assert.deepEqual(reorderSessionIds(['b', 'a'], 'a', 'b'), ['a', 'b'], '从后插到目标之前')

  // hide：主列表只有非归档；all：主列表 + 归档区；only：仅归档
  const hitSet = contentHitIdSet([{ sessionId: 'a' }])
  const hide = filteredSessionGroups(list, { query: '', sort: 'created', archive: 'hide' })
  assert.deepEqual(hide.top.map((s) => s.sessionId).sort(), ['a', 'b', 'c'])
  assert.equal(hide.archived.length, 0)
  assert.equal(hide.archivedTotal, 1)
  const all = filteredSessionGroups(list, { query: '', sort: 'created', archive: 'all' })
  assert.equal(all.archived.length, 1)
  const only = filteredSessionGroups(list, { query: '', sort: 'created', archive: 'only' })
  assert.equal(only.top.length, 0)
  assert.deepEqual(only.archived.map((s) => s.sessionId), ['d'])
  // 内容命中：标题不中但内容命中集里有 → 命中
  const byContent = filteredSessionGroups(list, { query: '隐秘内容', sort: 'created', archive: 'hide', contentHitIds: hitSet })
  assert.deepEqual(byContent.top.map((s) => s.sessionId), ['a'], '标题不中但内容命中仍进结果')
  const noHit = filteredSessionGroups(list, { query: '查无此词', sort: 'created', archive: 'hide', contentHitIds: hitSet })
  assert.deepEqual(noHit.top.map((s) => s.sessionId), ['a'], '内容命中集本身已由 Host 过滤——不在集合的会话不进')
})

test('zb54-P1-6b 水位线：默认 5 条 + 隐藏其余；展开 / 强制展开全量', () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i }))
  const w6 = applyWaterline(mk(6), false)
  assert.equal(w6.visible.length, 5)
  assert.equal(w6.hiddenCount, 1)
  assert.equal(w6.beyond, true)
  assert.equal(applyWaterline(mk(6), true).visible.length, 6)
  assert.equal(applyWaterline(mk(6), false, true).visible.length, 6, 'forceExpand（搜索 / 当前会话组 / 仅归档）全量')
  assert.equal(applyWaterline(mk(5), false).beyond, false)
  assert.equal(applyWaterline(mk(3), false, false, 2).hiddenCount, 1)
})

test('zb54-P1-6c 手动序持久化 / 富 hover 卡数据', () => {
  const kv = new MemKV()
  assert.deepEqual(readManualOrders(kv), {})
  assert.equal(writeManualOrders(kv, { ws1: ['b', 'a'] }), true)
  assert.deepEqual(readManualOrders(kv), { ws1: ['b', 'a'] })
  kv.setItem('car-desktop.manualOrder', '{bad json')
  assert.deepEqual(readManualOrders(kv), {}, '坏 JSON 降级空序')
  const info = sessionHoverInfo(
    { sessionId: 's1', title: '长标题', createdAt: 1700000000000, updatedAt: 1700000100000, eventCount: 7 },
    { name: 'ws', path: 'D:/repo' },
    { short: '1m', full: '2023-11-15 06:15:00', fromCreate: false },
  )
  assert.equal(info.title, '长标题')
  assert.equal(info.wsPath, 'D:/repo')
  assert.equal(info.eventCount, 7)
  assert.ok(info.createdFull.startsWith('2023-'))
})

// ────────────── P1-7 Composer 升级 ──────────────

test('zb54-P1-7a 原子引用胶囊：去重 / 持久化 / composeSendText 拼装 / 坏数据降级', () => {
  const kv = new MemKV()
  const quote = makeRef('quote', '  这是被引用的句子\n第二行 ')
  const file = makeRef('file', 'src/app.ts')
  const dir = makeRef('dir', 'src/renderer')
  const sess = makeRef('session', 'S-main', '主会话', '主会话')
  let refs = addComposerRef([], quote)
  refs = addComposerRef(refs, file)
  refs = addComposerRef(refs, dir)
  refs = addComposerRef(refs, sess)
  refs = addComposerRef(refs, makeRef('file', 'src/app.ts')) // 重复 → 去重
  assert.equal(refs.length, 4)
  assert.equal(refs[0]!.kind, 'quote')
  assert.ok(refs[0]!.label.includes('这是被引用的句子'))
  assert.equal(removeComposerRef(refs, 'dir:src/renderer').length, 3)

  assert.equal(writeComposerRefs(kv, 'ws', 's', refs), true)
  assert.equal(readComposerRefs(kv, 'ws', 's').length, 4)
  assert.equal(readComposerRefs(kv, 'ws', 'other').length, 0, '按会话隔离')
  kv.setItem('car-desktop.composerRefs.v1::ws::s', '[{"kind":"bogus"}, 3, null]')
  assert.deepEqual(readComposerRefs(kv, 'ws', 's'), [], '坏条目丢弃')

  // 发送拼装：无引用原样；有引用正文 + --- + 引用块
  assert.equal(composeSendText('  你好  ', []), '你好')
  const composed = composeSendText('帮我看看', [quote, file, dir, sess])
  assert.ok(composed.startsWith('帮我看看\n\n---\n引用：'))
  assert.ok(composed.includes('> 这是被引用的句子\n> 第二行'))
  assert.ok(composed.includes('@文件 src/app.ts'))
  assert.ok(composed.includes('@目录 src/renderer'))
  assert.ok(composed.includes('@会话 主会话（S-main）'))
  assert.equal(composeSendText('', [file]), '引用：\n@文件 src/app.ts')
  assert.equal(normalizeComposerRefs([{ kind: 'quote', value: ' x ', label: 'q' }, { kind: 'quote', value: 'x' }]).length, 1)
})

test('zb54-P1-7b Enter 投递模式：normalize / 读写 / 缺省 steer', () => {
  assert.equal(normalizeDeliveryMode('queue'), 'queue')
  assert.equal(normalizeDeliveryMode('weird'), 'steer')
  const kv = new MemKV()
  assert.equal(readDeliveryMode(kv), 'steer')
  writeDeliveryMode(kv, 'queue')
  assert.equal(readDeliveryMode(kv), 'queue')
  kv.setItem('car-desktop.deliveryMode', 'bogus')
  assert.equal(readDeliveryMode(kv), 'steer')
})

test('zb54-P1-7c Queue dock 数据源：宿主队列按 runtime.queue 序 + 撤回置灰 + 缺文本跳过', () => {
  const events = [
    { kind: 'user', turnId: 'T2', seq: 10, payload: '第二问' },
    { kind: 'user', turnId: 'T3', seq: 11, payload: '第三问' },
    { kind: 'system', turnId: 'T3', seq: 12, payload: { type: 'turn/retract' } },
  ]
  const rows = queuedEntriesOf(events, { queue: [{ turnId: 'T2' }, { turnId: 'T3' }, { turnId: 'T-missing' }] })
  assert.deepEqual(rows.map((r) => r.turnId), ['T2', 'T3'])
  assert.equal(rows[1]!.retracted, true)
  assert.equal(rows[0]!.retracted, false)
})

// ────────────── P1-8 消息操作 ──────────────

test('zb54-P1-8a 消息反馈：赞 / 踩 + 原因 / 同票取消 / 异票换票 / 坏 JSON 降级', () => {
  assert.equal(normalizeFeedback({ vote: 'maybe' }), null)
  assert.deepEqual(normalizeFeedback({ vote: 'up', ts: 1 }), { vote: 'up', ts: 1 })
  const kv = new MemKV()
  assert.equal(readFeedback(kv, 'ws', 's', 12), null)
  const up = writeFeedback(kv, 'ws', 's', 12, 'up', undefined, 100)
  assert.equal(up?.vote, 'up')
  assert.equal(readFeedback(kv, 'ws', 's', 12)?.vote, 'up')
  const down = writeFeedback(kv, 'ws', 's', 12, 'down', '论据不足', 101)
  assert.equal(down?.note, '论据不足')
  assert.equal(readFeedback(kv, 'ws', 's', 12)?.note, '论据不足')
  assert.equal(toggleVote(down, 'down', '论据不足'), null, '同票同原因 = 取消')
  assert.equal(toggleVote(down, 'up')?.vote, 'up', '异票 = 换票')
  writeFeedback(kv, 'ws', 's', 12, null)
  assert.equal(readFeedback(kv, 'ws', 's', 12), null)
  kv.setItem('car-desktop.messageFeedback.v1::ws::s::12', 'not json')
  assert.equal(readFeedback(kv, 'ws', 's', 12), null)
})

test('zb54-P1-8b 轮次 token 用量：turnEnd.meta.usage 派生 / 累加 / 格式化 / 缺失不估算', () => {
  const events = [
    { kind: 'turnEnd', turnId: 'T1', meta: { usage: { input: 1200, output: 340, cacheRead: 500 } } },
    { kind: 'turnEnd', turnId: 'T1', meta: { usage: { input: 300, output: 60, cacheCreation: 80 } } },
    { kind: 'turnEnd', turnId: 'T2', meta: { reason: 'completed' } },
    { kind: 'turnEnd', turnId: 'T3', meta: { usage: { input: 0, output: 0 } } },
    { kind: 'user', turnId: 'T4', meta: { usage: { input: 999 } } },
  ]
  const map = turnUsageOf(events)
  assert.equal(map.size, 1)
  const u = map.get('T1')!
  assert.deepEqual(u, { input: 1500, output: 400, cacheRead: 500, cacheCreation: 80, requests: 2 })
  assert.equal(turnUsageText(null), '')
  assert.equal(turnUsageText(u), '用量 in 1.5k · out 400 · 缓存读 500 · 缓存写 80 · 2 请求')
  assert.equal(formatTokens(2_400_000), '2.4M')
  assert.equal(totalUsageOf(map).input, 1500)
})

test('zb54-P1-8c 会话导出 Markdown：仅 user/assistant 正文、跳过续轮 / 收尾、文件名安全化', () => {
  const md = buildSessionMarkdown('会话/标题:1', [
    { seq: 1, kind: 'user', payload: '你好' },
    { seq: 2, kind: 'assistant', payload: '你好！' },
    { seq: 3, kind: 'user', payload: '继续', meta: { source: 'continuation' } },
    { seq: 4, kind: 'toolCall', payload: { name: 'fs_read' } },
    { seq: 5, kind: 'assistant', payload: { text: '对象正文' } },
    { seq: 6, kind: 'turnEnd', payload: null },
  ], 1700000000000)
  assert.ok(md.startsWith('# 会话/标题:1\n'))
  assert.ok(md.includes('## 用户\n\n你好'))
  assert.ok(md.includes('## 助手\n\n你好！'))
  assert.ok(!md.includes('继续'), '续轮 user 不导出')
  assert.ok(md.includes('对象正文'))
  assert.ok(!md.includes('fs_read'))
  assert.ok(buildSessionMarkdown('空', []).includes('暂无可导出的对话正文'))
  assert.equal(exportFileName('a/b:c*d?e"f<g>h|i'), 'a_b_c_d_e_f_g_h_i.md')
  assert.equal(exportFileName('a/b:c', 'zip'), 'a_b_c.zip')
  assert.ok(exportFileName('x'.repeat(100)).length <= 63)
  // ZIP 导出：store + transcript.md / meta.json + 标准 local/central/EOCD 结构
  const zipEvents = [{ seq: 1, kind: 'user', payload: '你好' }, { seq: 2, kind: 'assistant', payload: '你好！' }]
  const zip = Buffer.from(buildSessionZip('会话/标题:1', zipEvents, 1700000000000))
  assert.equal(zip.readUInt32LE(0), 0x04034b50, 'local header 签名')
  assert.ok(zip.includes(Buffer.from('transcript.md')), '含 transcript.md')
  assert.ok(zip.includes(Buffer.from('meta.json')), '含 meta.json')
  assert.ok(zip.includes(Buffer.from('你好！')), '含会话正文')
  const eocd = zip.length - 22
  assert.equal(zip.readUInt32LE(eocd), 0x06054b50, 'EOCD 签名')
  assert.equal(zip.readUInt16LE(eocd + 10), 2, '2 个文件项')
  assert.equal(zip.readUInt32LE(eocd + 16), zip.length - 22 - (zip.readUInt32LE(eocd + 12)), '中央目录偏移闭合')
})

// ────────────── P1-9 Plan 模式 / 提问计时 / 右栏计划 tab ──────────────

test('zb54-P1-9a Plan 模式：前缀注入 / 端侧读写 / 计划文档校验 / 状态文案', () => {
  const kv = new MemKV()
  assert.equal(applyPlanMode('做一件事', false), '做一件事')
  assert.equal(applyPlanMode('做一件事', true), PLAN_PROMPT_PREFIX + '做一件事')
  assert.equal(applyPlanMode(PLAN_PROMPT_PREFIX + 'x', true), PLAN_PROMPT_PREFIX + 'x', '不重复加前缀')
  assert.equal(applyPlanMode('  ', true), '')
  assert.equal(readPlanMode(kv, 'ws', 's'), false)
  writePlanMode(kv, 'ws', 's', true)
  assert.equal(readPlanMode(kv, 'ws', 's'), true)
  writePlanMode(kv, 'ws', 's', false)
  assert.equal(kv.getItem(planModeKey('ws', 's')), null, '关闭即删键')
  assert.equal(readPlanDoc(kv, 'ws', 's'), null)
  writePlanDoc(kv, 'ws', 's', { text: '1. 读代码\n2. 改代码', status: 'draft', updatedAt: 1 })
  assert.equal(readPlanDoc(kv, 'ws', 's')?.status, 'draft')
  assert.equal(normalizePlanDoc({ text: 'x', status: 'bogus', updatedAt: 'bad' })?.status, 'draft')
  assert.equal(normalizePlanDoc({ text: '' }), null)
  assert.equal(planStatusLabel('approved'), '已批准')
  assert.equal(planStatusLabel('dismissed'), '已放弃')
  assert.equal(planStatusLabel('draft'), '待审阅')
  kv.setItem(planDocKey('ws', 's'), '{oops')
  assert.equal(readPlanDoc(kv, 'ws', 's'), null)
})

test('zb54-P1-9b right-dock 支持 plan tab：构建 / 标题 / 打开 / 持久化 / 校验', () => {
  const kv = new MemKV()
  const s0 = { tabs: [], activeId: null, fullscreen: false, collapsed: false }
  const s1 = openDockTab(s0, planTab())
  assert.equal(s1.activeId, DOCK_PLAN_ID)
  assert.equal(s1.tabs[0]?.kind, 'plan')
  assert.equal(dockTabTitle(planTab()), '计划')
  writeDock(kv, 'ws', 's', s1)
  const back = readDock(kv, 'ws', 's')
  assert.equal(back.tabs[0]?.kind, 'plan')
  const norm = normalizeDock({ tabs: [{ id: 'plan', kind: 'plan' }], activeId: 'plan' })
  assert.equal(norm.tabs.length, 1)
})

// ────────────── Host 侧只读函数（临时目录） ──────────────

test('zb54-Host 内容搜索：JSONL user/assistant 命中片段 / 每会话上限 / 删除会话跳过 / 大小写不敏感', () => {
  const root = mkdtempSync(join(tmpdir(), 'car-zb54-'))
  try {
    const dir = join(root, '.car', 'sessions')
    mkdirSync(dir, { recursive: true })
    const line = (o: unknown): string => JSON.stringify(o)
    writeFileSync(join(dir, 's1.jsonl'), [line({ seq: 1, kind: 'user', payload: '帮我查一下 Dock Layout 的问题' }), line({ seq: 2, kind: 'assistant', payload: '好的，dock layout 是右栏统一停靠面' }), line({ seq: 3, kind: 'toolCall', payload: 'dock layout raw args' })].join('\n') + '\n')
    writeFileSync(join(dir, 's2.jsonl'), [line({ seq: 1, kind: 'user', payload: '另一个会话' })].join('\n') + '\n')
    writeFileSync(join(dir, 's3.jsonl'), 'not-json\n{broken\n' + line({ seq: 1, kind: 'user', payload: 'dock layout 坏行后仍能命中' }) + '\n')
    writeFileSync(join(root, '.car', 'session-index.json'), JSON.stringify({ sessions: { s2: { deleted: true } } }))
    const plan = { primary: dir, scanDirs: [dir], fileFor: (id: string) => join(dir, `${id}.jsonl`), dirFor: () => dir }
    const hits = searchSessionContents(root, 'ws1', plan, 'dock layout')
    const s1hits = hits.filter((h) => h.sessionId === 's1')
    assert.equal(s1hits.length, 2, 'user + assistant 各一；toolCall 不搜')
    assert.equal(s1hits[0]!.kind, 'user')
    assert.ok(s1hits[0]!.snippet.toLowerCase().includes('dock layout'))
    assert.ok(hits.some((h) => h.sessionId === 's3'), '坏行跳过、后续行仍命中')
    assert.ok(!hits.some((h) => h.sessionId === 's2'), '已删除会话不进搜索')
    assert.deepEqual(searchSessionContents(root, 'ws1', plan, '   '), [])
    assert.equal(snippetAround('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaTARGETbbbbbb', 'target').includes('TARGET'), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('zb54-Host 工作区文件列举：只读相对路径 / 跳过噪声目录 / 查询过滤 / 限深', () => {
  const root = mkdtempSync(join(tmpdir(), 'car-zb54-files-'))
  try {
    mkdirSync(join(root, 'src', 'renderer'), { recursive: true })
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(join(root, '.car'), { recursive: true })
    writeFileSync(join(root, 'src', 'renderer', 'App.tsx'), 'x')
    writeFileSync(join(root, 'README.md'), 'x')
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'x')
    writeFileSync(join(root, '.git', 'HEAD'), 'x')
    writeFileSync(join(root, '.car', 'workspaces.json'), '{}')
    const all = listWorkspaceEntries(root, '')
    const paths = all.map((e) => `${e.kind}:${e.path}`)
    assert.ok(paths.includes('file:src/renderer/App.tsx'))
    assert.ok(paths.includes('dir:src/renderer'))
    assert.ok(paths.includes('file:README.md'))
    assert.ok(!paths.some((p) => p.includes('node_modules') || p.includes('.git') || p.includes('.car')), '噪声目录跳过')
    assert.ok(!paths.some((p) => p.startsWith('/') || p.includes('\\')), '相对 POSIX 路径')
    const q = listWorkspaceEntries(root, 'renderer')
    assert.ok(q.some((e) => e.path === 'src/renderer/App.tsx'))
    assert.ok(!q.some((e) => e.path === 'README.md'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ────────────── 静态门：渲染层 / 组件 / 样式 / IPC 接线 ──────────────

test('zb54-STATIC 静态门：App / ChatHeader / ChatStream / 组件 / CSS / IPC 全链路接线', () => {
  const app = read('src', 'renderer', 'App.tsx')
  for (const s of [
    'searchSessionContent(',
    'listWorkspaceFiles(',
    'filteredSessionGroups(',
    'applyWaterline(',
    'reorderSessionIds(',
    'sessionHoverInfo(',
    'data-testid="sess-hovercard"',
    'data-testid="sess-sort-manual"',
    'data-testid="sess-waterline-toggle"',
    'data-testid="sess-content-hit"',
    'composeSendText(',
    'applyPlanMode(',
    'addComposerRef(',
    'attachmentAdd(',
    'attach-queue-item-',
    '<QueueDock',
    'data-testid="plan-toggle"',
    'data-testid="delivery-mode-toggle"',
    '<PlanPane',
    '<QuestionTimer',
    'data-testid="archive-stop-dialog"',
    'confirmArchiveStop',
    'buildSessionMarkdown(',
    'downloadSessionMarkdown',
    'downloadSessionZip',
    'buildSessionZip(',
    'onCopyMarkdown=',
    'onDownloadZip=',
  ]) assert.ok(app.includes(s), `App 接线：${s}`)

  const header = read('src', 'renderer', 'ChatHeader.tsx')
  for (const s of ['chat-header-export', 'chat-export-menu', 'export-md-copy', 'export-md-download', 'export-zip-download', 'export-audit', 'onExportAudit', 'onCopyMarkdown', 'onDownloadMarkdown', 'onDownloadZip']) {
    assert.ok(header.includes(s), `ChatHeader 导出菜单：${s}`)
  }
  const stream = read('src', 'renderer', 'ChatStream.tsx')
  for (const s of ['FeedbackButtons', 'msg-feedback-up-', 'msg-feedback-down-', 'msg-feedback-input-', 'quote-btn', 'actions.quote?.(', 'turn-usage', 'turnUsageText', 'toggleVote(']) {
    assert.ok(stream.includes(s), `ChatStream 消息操作：${s}`)
  }
  const fv = read('src', 'renderer', 'FileViewer.tsx')
  for (const s of ['img-lightbox', 'fv-image', 'setLightbox(true)', 'stopImmediatePropagation']) assert.ok(fv.includes(s), `FileViewer 灯箱：${s}`)
  for (const [file, ids] of [
    ['src/renderer/QueueDock.tsx', ['queue-dock', 'queue-dock-item-', 'queue-dock-edit-', 'queue-dock-retract-', 'queue-dock-local-']],
    ['src/renderer/PlanPane.tsx', ['plan-pane', 'plan-status', 'plan-body', 'plan-approve', 'plan-revise-input', 'plan-revise', 'plan-dismiss']],
    ['src/renderer/QuestionTimer.tsx', ['ask-timer', 'ask-timer-${', '不会自动关闭']],
  ] as const) {
    const src = read(file)
    for (const id of ids) assert.ok(src.includes(id), `${file} 含 ${id}`)
  }
  const css = read('src', 'renderer', 'styles.css')
  for (const sel of ['.sess-hovercard', '.sess-waterline', '.sess-hit', '.queue-dock', '.cref-chip', '.attq-chip', '.fb-btn', '.quote-pop', '.turn-usage', '.img-lightbox', '.ch-export-menu', '.plan-pane', '.ask-timer', '.archive-stop']) {
    assert.ok(css.includes(sel), `样式：${sel}`)
  }
  // IPC 契约 / preload / main / service 四点配对
  const contract = read('src', 'shared', 'ipc-contract.ts')
  const preload = read('src', 'main', 'preload.ts')
  const main = read('src', 'main', 'main.ts')
  const service = read('src', 'host-core', 'service.ts')
  assert.ok(contract.includes("SessionSearch: 'session:search'") && contract.includes("WorkspaceListFiles: 'workspace:list-files'"))
  assert.ok(preload.includes('IpcChannel.SessionSearch') && preload.includes('IpcChannel.WorkspaceListFiles'))
  assert.ok(main.includes('ipcMain.handle(IpcChannel.SessionSearch') && main.includes('ipcMain.handle(IpcChannel.WorkspaceListFiles'))
  assert.ok(service.includes('case IpcChannel.SessionSearch') && service.includes('case IpcChannel.WorkspaceListFiles'))
})