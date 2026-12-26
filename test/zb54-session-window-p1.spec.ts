/**
 * 0.34.0 会话窗口 P1（0.34 壳）验收：P1-6 会话列表增强 / P1-7 Composer 升级 / P1-8 消息操作 / P1-9 交互完善。
 *
 * 纯函数面（node 直测）+ Host 侧只读函数（临时目录）+ 渲染层静态门；真 DOM 行为由 e2e 场景
 * `session-window-p1.mjs` 终验。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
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
  deliveryModeLabel,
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
import { createHostService } from '../src/host-core/service.ts'
import type { WorkspaceInfo } from '../src/shared/ipc-contract.ts'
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
  // 手动序：未登记会话按更新降序追尾（「更新」= lastEventAt ?? createdAt，与 sessionUpdatedAt 同源——fixture 的 updatedAt 字段不参与排序）；拖拽目标不在序内 → 末尾
  const extra = [...list, base('e', { title: '戊', createdAt: 20 }), base('f', { title: '己', createdAt: 25 })]
  assert.deepEqual(sortSessionsMode(extra.filter((s) => !s.parentSessionId && s.archived !== true), 'manual', ['c', 'a']).map((s) => s.sessionId), ['b', 'c', 'a', 'f', 'e'], '未登记的按更新降序追尾')
  // 已登记在前与输入顺序无关：未登记会话排在输入前部时，已登记的仍要排到它们前面
  const late = [base('f', { title: '己', createdAt: 25 }), base('e', { title: '戊', createdAt: 20 }), base('c', { title: '丙' }), base('a', { title: '甲' })]
  assert.deepEqual(sortSessionsMode(late, 'manual', ['c', 'a']).map((s) => s.sessionId), ['c', 'a', 'f', 'e'], '已登记在前、未登记追尾——不随输入顺序变化')
  assert.deepEqual(reorderSessionIds(['a', 'b'], 'c', 'zzz'), ['a', 'b', 'c'], '目标不在序内 → 末尾')
  // 归档徽标计数不受查询影响；空查询不靠内容命中集过滤
  assert.equal(filteredSessionGroups(list, { query: '查无此词', sort: 'created', archive: 'all' }).archivedTotal, 1, '归档徽标计数不被查询过滤')
  const stale = filteredSessionGroups(list, { query: '', sort: 'created', archive: 'hide', contentHitIds: hitSet })
  assert.deepEqual(stale.top.map((s) => s.sessionId).sort(), ['a', 'b', 'c'], '空查询：残留命中集不过滤主列表')
})

test('zb54-P1-6b 水位线：默认 5 条 + 隐藏其余；展开 / 强制展开全量', () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i }))
  const w6 = applyWaterline(mk(6), false)
  assert.equal(w6.visible.length, 5)
  assert.equal(w6.hiddenCount, 1)
  assert.equal(w6.hidden.length, 1, '被隐藏的条目原样进 hidden')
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
  // 读抛错 / 写失败不抛；重复 id 去重；hover 卡工作区名 / 更新即创建标记 / 非法创建时刻不渲染
  assert.deepEqual(readManualOrders({ getItem: () => { throw new Error('blocked') }, setItem: () => {} }), {}, '读抛错降级空序')
  assert.equal(writeManualOrders({ getItem: () => null, setItem: () => { throw new Error('quota') } }, { ws1: ['a'] }), false, '写失败返回 false 不抛')
  kv.setItem('car-desktop.manualOrder', JSON.stringify({ ws1: ['a', 'a', 'b'] }))
  assert.deepEqual(readManualOrders(kv), { ws1: ['a', 'b'] }, '重复 id 去重')
  kv.setItem('car-desktop.manualOrder', JSON.stringify({ ws1: 'not-an-array', ws2: ['b'] }))
  assert.deepEqual(readManualOrders(kv), { ws2: ['b'] }, '非数组条目跳过，不拖垮其它工作区')
  const fresh = sessionHoverInfo({ sessionId: 's2', title: '新', createdAt: 1700000050000, updatedAt: 1700000050000 }, { name: 'ws2', path: 'D:/b' }, { short: '刚刚', full: '2023-11-15 06:14:10', fromCreate: true })
  assert.equal(fresh.wsName, 'ws2')
  assert.equal(fresh.updatedFull, '2023-11-15 06:14:10')
  assert.equal(fresh.updatedFromCreate, true)
  assert.equal(fresh.eventCount, 0, '缺 eventCount 兜底 0')
  assert.equal(sessionHoverInfo({ sessionId: 's3', title: '坏', createdAt: 0, updatedAt: 0 }, { name: 'w', path: 'p' }, { short: '', full: '', fromCreate: false }).createdFull, '', '非法创建时刻不渲染假日期')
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
  // 引用胶囊细节：长标签截断加省略号 / 空白值丢弃 / 同 id 再加原位刷新标签 / 清空即删键 / 写失败不抛
  const long = makeRef('quote', 'x'.repeat(40))
  assert.equal(Array.from(long.label).length, 29, '28 字 + 省略号')
  assert.ok(long.label.endsWith('…'))
  assert.deepEqual(normalizeComposerRefs([{ kind: 'quote', value: '   ' }]), [], '空白值丢弃')
  assert.equal(addComposerRef([file], makeRef('file', 'src/app.ts', '别名'))[0]!.label, '别名', '同 id 再加 = 原位刷新标签')
  assert.equal(writeComposerRefs(kv, 'ws', 's', []), true)
  assert.equal(kv.getItem('car-desktop.composerRefs.v1::ws::s'), null, '清空即删键')
  assert.equal(writeComposerRefs({ getItem: () => null, setItem: () => { throw new Error('quota') }, removeItem: () => {} }, 'ws', 's', [file]), false, '写失败返回 false 不抛')
})

test('zb54-P1-7b Enter 投递模式：normalize / 读写 / 缺省 steer', () => {
  assert.equal(normalizeDeliveryMode('queue'), 'queue')
  assert.equal(normalizeDeliveryMode('weird'), 'steer')
  assert.equal(deliveryModeLabel('queue'), '排队')
  assert.equal(deliveryModeLabel('steer'), '引导')
  // 存储不可用（无存储 / 读抛错）→ 缺省投递 = steer（0.33 行为：忙时立即入宿主队列，不本地排队）
  assert.equal(readDeliveryMode(null), 'steer', '无存储 → 缺省 steer')
  assert.equal(readDeliveryMode({ getItem: () => { throw new Error('boom') }, setItem: () => {} }), 'steer', '读存储抛错 → 缺省 steer')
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
  assert.equal(rows[0]!.seq, 10, 'seq = 该回合首条 user 事件')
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
  assert.equal(toggleVote(down, 'down'), null, '同票不带原因 = 取消')
  assert.equal(toggleVote(down, 'down', '新论据')?.note, '新论据', '同票换原因 = 更新原因')
  assert.equal(toggleVote(null, 'down', 'x'.repeat(400))?.note?.length, 300, '原因截断到 300')
  assert.deepEqual(normalizeFeedback({ vote: 'up' }), { vote: 'up', ts: 0 }, '缺时间戳兜底 0')
  assert.deepEqual(normalizeFeedback({ vote: 'up', note: '   ' }), { vote: 'up', ts: 0 }, '空白原因不落')
  assert.equal(normalizeFeedback({ vote: 'up', note: 'y'.repeat(400) })?.note?.length, 300, '读时原因同样截断')
  writeFeedback(kv, 'ws', 's', 13, 'up')
  assert.equal(readFeedback(kv, 'ws', 's', 14), null, '按消息 seq 隔离')
  assert.equal(writeFeedback(kv, 'ws', 's', 13, 'up', 'z'.repeat(400))?.note?.length, 300, '写时原因截断')
  writeFeedback(kv, 'ws', 's', 12, null)
  assert.equal(readFeedback(kv, 'ws', 's', 12), null)
  kv.setItem('car-desktop.messageFeedback.v1::ws::s::12', 'not json')
  assert.equal(readFeedback(kv, 'ws', 's', 12), null)
})

test('zb54-P1-8b 轮次 token 用量：turnEnd.meta.usage 派生 / 累加 / 格式化 / 缺失不估算', () => {
  const events = [
    { kind: 'turnEnd', turnId: 'T1', meta: { usage: { input: 1200, output: 340, cacheRead: 500, cacheCreation: 50 } } },
    { kind: 'turnEnd', turnId: 'T1', meta: { usage: { input: 300, output: 60, cacheCreation: 80 } } },
    { kind: 'turnEnd', turnId: 'T2', meta: { reason: 'completed' } },
    { kind: 'turnEnd', turnId: 'T3', meta: { usage: { input: 0, output: 0 } } },
    { kind: 'user', turnId: 'T4', meta: { usage: { input: 999 } } },
  ]
  const map = turnUsageOf(events)
  assert.equal(map.size, 1)
  const u = map.get('T1')!
  assert.deepEqual(u, { input: 1500, output: 400, cacheRead: 500, cacheCreation: 130, requests: 2 })
  assert.equal(turnUsageText(null), '')
  assert.equal(turnUsageText(u), '用量 in 1.5k · out 400 · 缓存读 500 · 缓存写 130 · 2 请求')
  assert.equal(formatTokens(2_400_000), '2.4M')
  assert.equal(totalUsageOf(map).input, 1500)
  // 负值不计（脏数据不把用量拉负）；合计跨回合累加；零 / 非法值格式化为 '0'
  const more = turnUsageOf([...events, { kind: 'turnEnd', turnId: 'T9', meta: { usage: { input: -5 } } }, { kind: 'turnEnd', turnId: 'T10', meta: { usage: { input: 700, output: 10 } } }])
  assert.equal(more.has('T9'), false, '负值不计')
  assert.equal(totalUsageOf(more).input, 2200, '合计跨回合累加')
  assert.equal(totalUsageOf(more).output, 410)
  assert.equal(formatTokens(0), '0')
  assert.equal(formatTokens(Number.NaN), '0')
  assert.equal(formatTokens(532), '532')
  assert.equal(formatTokens(532.4), '532', '百元级取整')
  assert.equal(totalUsageOf(map).cacheRead, 500)
  assert.equal(totalUsageOf(map).cacheCreation, 130)
  assert.equal(totalUsageOf(map).requests, 2)
  // 合计跨回合：缓存读 / 缓存写 / 请求数都要累加（T10 无缓存、单请求——只取末回合会丢 T1 的量）
  const totalMore = totalUsageOf(more)
  assert.equal(totalMore.cacheRead, 500, '合计缓存读跨回合累加')
  assert.equal(totalMore.cacheCreation, 130, '合计缓存写跨回合累加')
  assert.equal(totalMore.requests, 3, '合计请求数跨回合累加')
  assert.equal(turnUsageText({ input: 10, output: 0, cacheRead: 0, cacheCreation: 0, requests: 1 }), '用量 in 10 · out 0', '零缓存 / 单请求不显示对应段')
})

test('zb54-P1-8c 会话导出 Markdown：仅 user/assistant 正文、跳过续轮 / 收尾、文件名安全化', () => {
  const md = buildSessionMarkdown('会话/标题:1', [
    { seq: 1, kind: 'user', payload: '你好' },
    { seq: 2, kind: 'assistant', payload: '你好！' },
    { seq: 3, kind: 'user', payload: '继续', meta: { source: 'continuation' } },
    { seq: 4, kind: 'toolCall', payload: { name: 'fs_read' } },
    { seq: 5, kind: 'assistant', payload: { text: '对象正文' } },
    { seq: 6, kind: 'turnEnd', payload: null },
    { seq: 7, kind: 'assistant', payload: '   ' },
  ], 1700000000000)
  assert.equal(md.match(/^## /gm)?.length, 3, '仅 3 条有正文的消息成节（空白正文 / 续轮 / 非消息事件不成节）')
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
  // 空标题 / 纯空白标题兜底；控制字符替换；收尾轮 user 不导出；payload.content 正文
  assert.equal(exportFileName(''), '会话.md')
  assert.equal(exportFileName('   '), '会话.md', '纯空白标题兜底')
  assert.equal(exportFileName('a\u0001b'), 'a_b.md', '控制字符替换')
  assert.ok(buildSessionMarkdown('', []).startsWith('# 会话导出'), '空标题兜底')
  const wrapped = buildSessionMarkdown('t', [{ seq: 1, kind: 'user', payload: '收尾追问', meta: { source: 'wrapup' } }, { seq: 2, kind: 'assistant', payload: { content: '内容正文' } }], 1700000000000)
  assert.ok(!wrapped.includes('收尾追问'), '收尾轮 user 不导出')
  assert.ok(wrapped.includes('内容正文'), 'payload.content 正文')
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
  // 逐项核对：store / UTF-8 文件名标志 / CRC-32 与数据一致 / 正文与 Markdown 导出逐字节一致 / 中央目录回指 local header
  const entries: { name: string; crc: number; data: Buffer; off: number; flags: number; method: number }[] = []
  let off = 0
  while (zip.readUInt32LE(off) === 0x04034b50) {
    const flags = zip.readUInt16LE(off + 6)
    const method = zip.readUInt16LE(off + 8)
    const crcAt = zip.readUInt32LE(off + 14)
    const size = zip.readUInt32LE(off + 18)
    assert.equal(zip.readUInt32LE(off + 22), size, 'store：压缩前后等长')
    const nameLen = zip.readUInt16LE(off + 26)
    const extraLen = zip.readUInt16LE(off + 28)
    const name = zip.subarray(off + 30, off + 30 + nameLen).toString('utf8')
    const data = zip.subarray(off + 30 + nameLen + extraLen, off + 30 + nameLen + extraLen + size)
    entries.push({ name, crc: crcAt, data, off, flags, method })
    off += 30 + nameLen + extraLen + size
  }
  assert.equal(entries.length, 2)
  assert.deepEqual(entries.map((e) => e.name), ['transcript.md', 'meta.json'])
  assert.equal(off, zip.readUInt32LE(eocd + 16), 'local 段总长 = 中央目录偏移')
  assert.equal(zip.readUInt16LE(eocd + 8), 2, '本盘条目数')
  for (const e of entries) {
    assert.equal(e.method, 0, `${e.name}: store`)
    assert.equal(e.flags & 0x0800, 0x0800, `${e.name}: UTF-8 文件名标志`)
    assert.equal(crc32(e.data), e.crc, `${e.name}: CRC-32 与数据一致`)
  }
  assert.deepEqual(entries[0]!.data, Buffer.from(buildSessionMarkdown('会话/标题:1', zipEvents, 1700000000000), 'utf8'), 'transcript.md 与 Markdown 导出逐字节一致')
  const meta = JSON.parse(entries[1]!.data.toString('utf8')) as { format: string; title: string; eventCount: number; exportedAt: string }
  assert.equal(meta.format, 'car-session-export/1')
  assert.equal(meta.title, '会话/标题:1')
  assert.equal(meta.eventCount, 2)
  assert.equal(meta.exportedAt, new Date(1700000000000).toISOString())
  let c = zip.readUInt32LE(eocd + 16)
  for (const e of entries) {
    assert.equal(zip.readUInt32LE(c), 0x02014b50, '中央目录签名')
    assert.equal(zip.readUInt32LE(c + 16), e.crc, `${e.name}: 中央目录 CRC 同值`)
    assert.equal(zip.readUInt32LE(c + 20), e.data.length, `${e.name}: 中央目录长度`)
    assert.equal(zip.readUInt32LE(c + 42), e.off, `${e.name}: 回指 local header 偏移`)
    c += 46 + zip.readUInt16LE(c + 28) + zip.readUInt16LE(c + 30) + zip.readUInt16LE(c + 32)
  }
  assert.equal(c, eocd, '中央目录段闭合到 EOCD')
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
  assert.equal(readPlanMode(kv, 'ws', 'other'), false, '计划模式开关按会话隔离')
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
  assert.ok(PLAN_PROMPT_PREFIX.includes('不要直接修改文件'), '前缀带「先不改文件」约束')
  assert.equal(normalizePlanDoc({ text: 'x', updatedAt: 'bad' })?.updatedAt, 0, '非法更新时刻兜底 0')
  kv.setItem(planModeKey('ws', 's'), 'true')
  assert.equal(readPlanMode(kv, 'ws', 's'), false, "开关只认 '1'")
  writePlanDoc(kv, 'ws', 's', { text: 'x', status: 'draft', updatedAt: 1 })
  assert.equal(readPlanDoc(kv, 'ws', 'other'), null, '计划文档按会话隔离')
  assert.equal(writePlanDoc(kv, 'ws', 's', null), true)
  assert.equal(kv.getItem(planDocKey('ws', 's')), null, '清空计划即删键')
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
    writeFileSync(join(dir, 's1.jsonl'), [line({ seq: 1, kind: 'user', payload: '帮我查一下 Dock Layout 的问题' }), line({ seq: 2, kind: 'assistant', payload: '好的，dock layout 是右栏统一停靠面' }), line({ seq: 3, kind: 'toolCall', payload: 'dock layout raw args' }), line({ seq: 4, kind: 'assistant', payload: '再谈 dock layout 的第三条正文命中' })].join('\n') + '\n')
    writeFileSync(join(dir, 's2.jsonl'), [line({ seq: 1, kind: 'user', payload: 'dock layout 已删除会话的正文' })].join('\n') + '\n')
    writeFileSync(join(dir, 's3.jsonl'), 'not-json\n{broken\n' + line({ seq: 1, kind: 'user', payload: 'dock layout 坏行后仍能命中' }) + '\n' + line({ kind: 'user', payload: 'dock layout 但缺 seq' }) + '\n')
    writeFileSync(join(dir, 's4.jsonl'), [line({ seq: 1, kind: 'assistant', payload: '前缀'.repeat(20) + ' dock layout ' + '后缀'.repeat(20) })].join('\n') + '\n')
    // 非 .jsonl 文件即使内容是合法事件行也不搜；scanDirs 里不存在的目录跳过不抛
    writeFileSync(join(dir, 'notes.txt'), line({ seq: 1, kind: 'user', payload: 'dock layout in notes.txt' }) + '\n')
    // 非消息事件（工具结果 / 工具调用）即使载荷带 text / content 也不算正文命中
    writeFileSync(
      join(dir, 's5.jsonl'),
      [line({ seq: 9, kind: 'toolResult', payload: { text: 'dock layout 工具结果不是正文' } }), line({ seq: 10, kind: 'toolCall', payload: { content: 'dock layout 工具调用参数' } })].join('\n') + '\n',
    )
    writeFileSync(join(root, '.car', 'session-index.json'), JSON.stringify({ sessions: { s2: { deleted: true } } }))
    const plan = { primary: dir, scanDirs: [join(root, '.car', 'gone'), dir], fileFor: (id: string) => join(dir, `${id}.jsonl`), dirFor: () => dir }
    const hits = searchSessionContents(root, 'ws1', plan, 'dock layout')
    const s1hits = hits.filter((h) => h.sessionId === 's1')
    assert.equal(s1hits.length, 2, 'user + assistant 各一；toolCall 不搜；每会话上限 2（第 3 条正文命中不进）')
    assert.equal(s1hits[0]!.kind, 'user')
    assert.ok(s1hits[0]!.snippet.toLowerCase().includes('dock layout'))
    assert.ok(hits.some((h) => h.sessionId === 's3'), '坏行跳过、后续行仍命中')
    assert.ok(!hits.some((h) => h.sessionId === 's2'), '已删除会话不进搜索（正文命中也不进——索引 deleted 权威）')
    assert.ok(!hits.some((h) => h.sessionId === 's5'), '非消息事件不进搜索')
    assert.equal(hits.length, 4, 's1×2 + s3 + s4：缺 seq 的行 / 非 .jsonl 文件 / 已删除会话 / 非消息事件都不进')
    const s4 = hits.find((h) => h.sessionId === 's4')!
    assert.ok(s4.snippet.includes(' dock layout ') && s4.snippet.startsWith('…') && s4.snippet.endsWith('…'), '长正文命中：片段窗口以命中词为中心，两侧加省略号')
    assert.deepEqual(searchSessionContents(root, 'ws1', plan, '   '), [])
    assert.equal(snippetAround('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaTARGETbbbbbb', 'target').includes('TARGET'), true)
    // 片段窗口：命中居中、两侧各留半径 36，被截的一侧加省略号；无命中返回开头窗口；查询大小写不敏感
    assert.equal(snippetAround('aaaa TARGET bbbb', 'target'), 'aaaa TARGET bbbb', '短文本不截不加省略号')
    assert.equal(snippetAround('x'.repeat(60) + ' TARGET', 'target'), '…' + 'x'.repeat(35) + ' TARGET', '前侧保留 36 字符窗口并加省略号')
    assert.equal(snippetAround('TARGET ' + 'y'.repeat(60), 'target'), 'TARGET ' + 'y'.repeat(35) + '…', '后侧保留 36 字符窗口并加省略号')
    assert.equal(snippetAround('x'.repeat(60) + ' TARGET', 'TARGET'), '…' + 'x'.repeat(35) + ' TARGET', '查询大小写不敏感')
    assert.equal(snippetAround('没有命中词', 'target'), '没有命中词', '无命中返回开头窗口')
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
    // 含大写字母的路径：大小写不敏感要双向成立（查询大写 → 小写路径；查询小写 → 大写路径）
    mkdirSync(join(root, 'Docs'), { recursive: true })
    writeFileSync(join(root, 'Docs', 'Guide.md'), 'x')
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
    // 查询大小写不敏感；限深恰为 4 层（第 4 层在内、第 5 层不入）
    assert.ok(listWorkspaceEntries(root, 'RENDERER').some((e) => e.path === 'src/renderer/App.tsx'), '查询大小写不敏感')
    assert.deepEqual(listWorkspaceEntries(root, 'DOCS').map((e) => `${e.kind}:${e.path}`), ['dir:Docs', 'file:Docs/Guide.md'], '目录查询：路径含大写也命中')
    assert.deepEqual(listWorkspaceEntries(root, 'guide.md').map((e) => e.path), ['Docs/Guide.md'], '文件查询：路径含大写也命中')
    assert.deepEqual(listWorkspaceEntries(root, 'APP.TSX').map((e) => e.path), ['src/renderer/App.tsx'], '文件查询：查询与路径大小写互不相同也命中')
    mkdirSync(join(root, 'a', 'b', 'c', 'd', 'e'), { recursive: true })
    writeFileSync(join(root, 'a', 'b', 'c', 'd', 'file.txt'), 'x')
    writeFileSync(join(root, 'a', 'b', 'c', 'd', 'e', 'deep.txt'), 'x')
    const deep = listWorkspaceEntries(root, '.txt').map((e) => e.path)
    assert.ok(deep.includes('a/b/c/d/file.txt'), '第 4 层在内')
    assert.ok(!deep.includes('a/b/c/d/e/deep.txt'), '第 5 层不入')
    // 越界链接不跟进：root 内指向外部的 junction（Windows）/ symlink（POSIX）不得把外部文件名列进候选
    const outside = mkdtempSync(join(tmpdir(), 'car-zb54-outside-'))
    const link = join(root, 'link')
    try {
      writeFileSync(join(outside, 'SECRET-outside.txt'), 'x')
      symlinkSync(outside, link, 'junction')
      const linked = listWorkspaceEntries(root, '').map((e) => `${e.kind}:${e.path}`)
      assert.ok(!linked.some((p) => p.includes('SECRET')), '越界链接的目标文件不进候选')
      assert.ok(!linked.some((p) => p.endsWith(':link') || p.includes(':link/')), '链接本身及其子项均不列')
    } finally {
      rmSync(link, { recursive: true, force: true }) // 递归形态按 lstat 口径只摘链接本身，不跟进目标
      rmSync(outside, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('zb54-Host 文件列举上限：单次最多 120 条（按路径序取前 120）', () => {
  const root = mkdtempSync(join(tmpdir(), 'car-zb54-cap-'))
  try {
    for (let i = 0; i < 130; i++) writeFileSync(join(root, `many-${String(i).padStart(3, '0')}.txt`), 'x')
    const many = listWorkspaceEntries(root, 'many-')
    assert.equal(many.length, 120, '条目上限 120')
    assert.equal(many[0]!.path, 'many-000.txt')
    assert.equal(many[119]!.path, 'many-119.txt')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('zb54-IPC 宿主 dispatch 接线：session:search / workspace:list-files 走真实工作区（渲染层桥的生产调用点）', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'car-zb54-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb54-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: userData, authzTimeoutMs: 120_000, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'ok', secretsRedacted: 0 }) })
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'App.tsx'), 'x')
    // 会话文件直接落盘（不经模型；内容搜索只读 JSONL 正文，不校验哈希链）
    const dir = join(root, '.car', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 's-manual.jsonl'), JSON.stringify({ seq: 1, kind: 'user', payload: '帮我查一下 Dock Layout 的问题' }) + '\n')
    const found = (await svc.dispatch('session:search', { workspaceId: ws.id, query: 'dock layout' })) as { query: string; hits: Array<{ sessionId: string; seq: number; kind: string; snippet: string }> }
    assert.equal(found.query, 'dock layout', '回包原样带回查询词')
    assert.equal(found.hits.length, 1)
    assert.equal(found.hits[0]!.sessionId, 's-manual')
    assert.equal(found.hits[0]!.kind, 'user')
    assert.equal(found.hits[0]!.seq, 1)
    const files = (await svc.dispatch('workspace:list-files', { workspaceId: ws.id, query: 'APP.TS' })) as { entries: Array<{ path: string; kind: string }> }
    assert.deepEqual(files.entries.map((e) => `${e.kind}:${e.path}`), ['file:src/App.tsx'])
  } finally {
    svc.dispose()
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