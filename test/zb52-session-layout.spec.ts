/**
 * zb52 · 会话区布局复核优化 + 每个会话显示最新更新日期（2026-12-21）
 *
 * 用户令：「会话区布局功能复核优化，每个会话要显示最新更新日期」
 *
 * 口径：
 *  - 最新更新时刻 sessionUpdatedAt：链尾事件 ts（SessionInfo.lastEventAt）优先；空链（尚无事件）回退
 *    文件创建时刻（createdAt）；非法/≤0 → null（行上不渲染时间，禁显示 1970 假日期）；
 *  - 行内短标签 formatSessionTime 按本地日历日分档（与「按更新」排序同源：lastEventAt ?? createdAt）：
 *    今天 HH:mm / 昨天 HH:mm / 同年 MM-DD HH:mm / 跨年 YYYY-MM-DD；hover 完整时刻 formatFullTime（YYYY-MM-DD HH:mm:ss）；
 *  - 渲染面：侧栏主行 / 归档行 / 子链行 / Ctrl+K 会话切换器 / 谱系面板节点——每行一个 [data-testid="sess-time"]
 *    「更新 …」；会话 id 从行内移 hover 提示（data-session-id 属性保留，搜索仍按 id 子串命中）；
 *  - 布局：标题单行省略（自动/草稿徽标同一行不换行）；子链行标题/更新时间占满整行，操作钮折行右对齐；
 *  - e2e 助手改按 data-session-id 寻址（不再从 small 文本解析会话 id）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { listSessions, sessionStoragePlan } from '../src/host-core/sessions.ts'
import { formatFullTime, formatSessionTime, sessionUpdatedAt, sortSessions, type SessionRowLike } from '../src/renderer/session-list.ts'

const srcText = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0): number => new Date(y, mo - 1, d, h, mi, s).getTime()

test('zb52-1 纯函数: sessionUpdatedAt 链尾优先/空链回退创建/非法→null；formatSessionTime 按本地日历日分档；formatFullTime 全时刻', () => {
  const created = at(2026, 12, 20, 22, 6, 47)
  const last = at(2026, 12, 21, 9, 5, 0)
  assert.equal(sessionUpdatedAt({ lastEventAt: last, createdAt: created }), last, '有事件 = 链尾事件 ts')
  assert.equal(sessionUpdatedAt({ lastEventAt: null, createdAt: created }), created, '空链 = 回退创建时刻')
  assert.equal(sessionUpdatedAt({ lastEventAt: 0, createdAt: created }), created, 'lastEventAt 非法 = 回退创建时刻')
  assert.equal(sessionUpdatedAt({ lastEventAt: Number.NaN, createdAt: created }), created)
  assert.equal(sessionUpdatedAt({ lastEventAt: null, createdAt: 0 }), null, '两者都非法 → null（不渲染假日期）')
  assert.equal(sessionUpdatedAt({ lastEventAt: -5, createdAt: -1 }), null)

  const NOW = at(2026, 12, 21, 15, 30, 0)
  assert.equal(formatSessionTime(at(2026, 12, 21, 9, 5), NOW), '今天 09:05', '同日 → 今天 HH:mm（补零）')
  assert.equal(formatSessionTime(at(2026, 12, 21, 0, 0), at(2026, 12, 21, 23, 59)), '今天 00:00', '本地日历日边界：按日历日不按 24h 差')
  assert.equal(formatSessionTime(at(2026, 12, 20, 23, 59), NOW), '昨天 23:59', '前一日 → 昨天 HH:mm')
  assert.equal(formatSessionTime(at(2026, 12, 17, 10, 28), NOW), '12-17 10:28', '同年更早 → MM-DD HH:mm')
  assert.equal(formatSessionTime(at(2025, 11, 30, 18, 54), NOW), '2025-11-30', '跨年 → YYYY-MM-DD（时分不挤行宽，hover 完整时刻）')
  assert.equal(formatSessionTime(at(2025, 12, 31, 23, 50), at(2026, 1, 1, 0, 0, 1)), '昨天 23:50', '跨年夜的前一天仍称昨天')
  assert.equal(formatSessionTime(at(2025, 12, 31, 23, 0), at(2026, 1, 2, 8, 0)), '2025-12-31', '前天且跨年 → 完整日期')
  for (const bad of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(formatSessionTime(bad as number | null | undefined, NOW), '', `非法时间戳不渲染: ${String(bad)}`)
  }
  assert.equal(formatFullTime(at(2026, 12, 21, 9, 5, 7)), '2026-12-21 09:05:07')
  assert.equal(formatFullTime(null), '')
  assert.equal(formatFullTime(0), '')

  // 与「按更新」排序同源：展示的最新更新时刻顺序 = 排序键（lastEventAt ?? createdAt）降序
  const rows: SessionRowLike[] = [
    { sessionId: 'a', title: 'A', createdAt: created, lastEventAt: last },
    { sessionId: 'b', title: 'B', createdAt: at(2026, 12, 21, 12, 0), lastEventAt: null },
    { sessionId: 'c', title: 'C', createdAt: created, lastEventAt: at(2026, 12, 19, 8, 0) },
  ]
  const sorted = sortSessions(rows, 'updated')
  const keys = sorted.map((r) => sessionUpdatedAt(r) ?? 0)
  assert.deepEqual(keys, [...keys].sort((x, y) => y - x), '「按更新」列表序 = 行内显示的最新更新时刻降序')
})

test('zb52-2 宿主列表同源: listSessions 的 lastEventAt = 链尾事件 ts；空链会话回退 createdAt', () => {
  const root = mkdtempSync(join(tmpdir(), 'car-zb52-'))
  mkdirSync(join(root, '.car', 'sessions'), { recursive: true })
  const plan = sessionStoragePlan(root, 'wsx', { dataRoot: null, dataRootHistory: [] })
  const line = (seq: number, ts: number, kind: string, payload: unknown) => JSON.stringify({ seq, ts, kind, turnId: 'T' + seq, payload })
  const t0 = at(2026, 12, 20, 22, 6, 47)
  const t2 = at(2026, 12, 21, 9, 5, 0)
  writeFileSync(
    join(root, '.car', 'sessions', 'S-ev.jsonl'),
    [
      line(0, t0, 'system', { type: 'session-start', workspaceId: 'wsx' }),
      line(1, t0 + 1000, 'user', '你好'),
      line(2, t2, 'assistant', '在'),
    ].join('\n') + '\n',
    'utf8',
  )
  const emptyFile = join(root, '.car', 'sessions', 'S-empty.jsonl')
  writeFileSync(emptyFile, '', 'utf8')
  const list = listSessions(root, 'wsx', plan)
  const ev = list.find((s) => s.sessionId === 'S-ev')!
  assert.equal(ev.lastEventAt, t2, 'lastEventAt = 链尾事件 ts')
  assert.equal(sessionUpdatedAt(ev), t2)
  assert.equal(formatSessionTime(sessionUpdatedAt(ev), at(2026, 12, 21, 15, 30)), '今天 09:05')
  const empty = list.find((s) => s.sessionId === 'S-empty')!
  assert.equal(empty.lastEventAt, null, '空链 lastEventAt = null')
  assert.equal(sessionUpdatedAt(empty), statSync(emptyFile).birthtimeMs, '空链回退文件创建时刻')
})

test('zb52-3 接线静态门: 侧栏主行/归档/子链行/切换器/谱系都渲染最新更新日期；标题单行省略；e2e 助手按 data-session-id 寻址', () => {
  const app = srcText('../src/renderer/App.tsx')
  assert.ok(app.includes('formatFullTime') && app.includes('formatSessionTime') && app.includes('sessionUpdatedAt'), 'App 接入时间纯函数')
  assert.ok(app.includes('function updatedLabelOf(') && app.includes('function sessionRowHint('), '时间标签 / hover 完整提示单点')
  assert.ok((app.match(/data-testid="sess-time"/g) ?? []).length >= 3, '主行 + 子链行 + 会话切换器都有 sess-time')
  assert.ok(app.includes('<span className="sess-title">{s.title}</span>') && app.includes('<span className="sess-title">{c.title}</span>'), '标题在 .sess-title 内（b 仍只含标题 + 徽标——e2e 前缀断言兼容）')
  assert.ok(app.includes('data-testid="sess-row"') && app.includes('data-testid="sess-child-row"') && app.includes('data-session-id={s.sessionId}') && app.includes('data-session-id={c.sessionId}'), '行锚点 data-session-id / testid 保留')
  assert.ok(app.includes("{upd.short ? ' · ' : ''}{s.eventCount} 事件"), '主行副行 = 更新 时间 · N 事件（不再显示原始会话 id）')
  assert.ok(app.includes("{cUpd.short ? ' · ' : ''}{c.eventCount} 事件"), '子链行副行 = 更新 时间 · N 事件')
  assert.ok(!app.includes('{s.sessionId} · {s.eventCount} 事件'), '主行副行不再以 sessionId 开头')
  assert.ok(app.includes('title={sessionRowHint(s)}') && app.includes('title={cHint}'), '行 hover 提示 = 完整标题 + 最近更新完整时刻 + 会话 id')

  const lineage = srcText('../src/renderer/LineagePanel.tsx')
  assert.ok(lineage.includes('sessionUpdatedAt(s)') && lineage.includes('更新 ${updShort}'), '谱系面板节点也显示最新更新日期')

  const css = srcText('../src/renderer/styles.css')
  for (const sel of ['.item.sess .sess-tline', '.item.sess .sess-title', '.item.sess .sess-sub', '.sess-children .link-btn', '.item.sess.child .sess-ops.always', '.mm-pick .mm-name', '.sess-ops .mini']) {
    assert.ok(css.includes(sel), `样式存在：${sel}`)
  }
  assert.ok(/\.item\.sess \.sess-title \{[^}]*text-overflow: ellipsis/.test(css), '标题单行省略')
  assert.ok(/\.item\.sess \.sess-sub \{[^}]*white-space: nowrap/.test(css), '副行单行省略')

  const page = srcText('../test/e2e/harness/page.mjs')
  assert.ok(page.includes("getAttribute('data-session-id')"), 'e2e 助手改按 data-session-id 寻址（不再解析 small 文本）')
  assert.ok(!page.includes('.item.sess.sel small'), 'e2e 助手不再依赖 small 文案')
  const c = srcText('../test/e2e/scenarios/batch-c-input-nav.mjs')
  assert.ok(!c.includes('.item.sess.sel small'), 'batch-c 不再依赖 small 文案')
  const d = srcText('../test/e2e/scenarios/batch-d.mjs')
  assert.ok(d.includes('[data-testid="sess-time"]') && d.includes('更新 (今天'), 'batch-d 断言每行显示最新更新日期')
})