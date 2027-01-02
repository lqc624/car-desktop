/**
 * zb71：DL 批 · 交付层（《桌面端交付层与超时结果补发-详细设计-2026-12-28》DL-1 ~ DL-5）
 * + VB 批 §7.2 对 DL 的契约修订（验收闭合前不得补发）。
 *
 * 覆盖设计 §5 的 P0 / P1：
 *  - 对账三态（未落链 / 执行中 / 已收口）与边界（被撤回的输入、坏 / 空链、多轮 Run 的中间 turnEnd 不触发补发）；
 *  - 终态文字来源优先序：显式止损 / 验收状态 → 末轮 assistant 文本 → 失败细类标签；
 *  - 判重键 (surfaceId, chatKey, runId) 幂等：delivered 之后同键二次补发零副作用；
 *  - failed ×3 → gave-up；unknown → 停试留痕；/stop → expired；面未注册 → expired；
 *  - TTL 清理；delivery 落链事件字段齐备；
 *  - 无登记 = 现状行为逐字节不变（模块级零副作用 + 静态门：登记入口受缺省关的开关门控）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as dl from '../src/host-core/delivery.ts'
import * as store from '../src/host-core/deliveryStore.ts'
import { reconcileDelivery, DELIVERY_TEXT_MAX_CHARS } from '../src/host-core/deliveryReconcile.ts'

interface E { seq: number; ts: number; kind: string; turnId: string; payload: unknown; meta?: Record<string, unknown> }
const BASE_TS = 1_700_000_000_000
class Chain {
  events: E[] = []
  add(kind: string, turnId: string, payload: unknown, meta?: Record<string, unknown>): E {
    const e: E = { seq: this.events.length + 1, ts: BASE_TS + this.events.length, kind, turnId, payload, ...(meta ? { meta } : {}) }
    this.events.push(e)
    return e
  }
}
const user = (c: Chain, t: string, text = '做任务') => c.add('user', t, text)
const say = (c: Chain, t: string, text: string) => c.add('assistant', t, text)
const end = (c: Chain, t: string, reason = 'completed', meta: Record<string, unknown> = {}) => c.add('turnEnd', t, null, { reason, ...meta })
const cont = (c: Chain, t: string, outcome: string, extra: Record<string, unknown> = {}) => c.add('system', t, { type: 'turn/continuation', outcome, runId: 'T1', sourceTurnId: t, ...extra })
const sys = (c: Chain, t: string, type: string, extra: Record<string, unknown> = {}) => c.add('system', t, { type, runId: 'T1', sourceTurnId: t, ...extra })
const KEY = { sessionId: 'S1', runId: 'T1' }

test('zb71-1 对账三态：未落链（无 user 事件 / 输入已撤回）/ 执行中（无 turnEnd、预约未闭合、空链）/ 已收口', () => {
  assert.equal(reconcileDelivery([], KEY).state, 'not-on-chain', '空链 = 提交结果未知')
  const retracted = new Chain()
  user(retracted, 'T1')
  retracted.add('system', 'T1', { type: 'turn/retract', turnId: 'T1' })
  const nr = reconcileDelivery(retracted.events, KEY)
  assert.equal(nr.state, 'not-on-chain')
  assert.match(nr.note ?? '', /撤回/)
  const running = new Chain()
  user(running, 'T1')
  assert.deepEqual(reconcileDelivery(running.events, KEY).state, 'running', '有 user 事件无 turnEnd = 执行中')
  assert.match(reconcileDelivery(running.events, KEY).note ?? '', /尚未收口/)
  // 多轮 Run：中间轮 turnEnd 之后有未闭合预约 → 执行中（不在中间轮补发）
  const multi = new Chain()
  user(multi, 'T1'); say(multi, 'T1', '第一轮做了一半'); end(multi, 'T1', 'error', { detail: 'max-steps' })
  cont(multi, 'T1', 'scheduled', { round: 2, continuationTurnId: 'T2' })
  user(multi, 'T2', '[自动续跑 · 第 2 轮]', { source: 'continuation' })
  assert.equal(reconcileDelivery(multi.events, { sessionId: 'S1', runId: 'T1', turnId: 'T1' }).state, 'running', '续轮已预约未执行')
  say(multi, 'T2', '全部完成'); end(multi, 'T2')
  cont(multi, 'T2', 'finished', { round: 2 })
  const done = reconcileDelivery(multi.events, KEY)
  assert.equal(done.state, 'settled')
  assert.equal(done.text, '全部完成', '取末轮最后一条 assistant 文本')
  // 锚点不属于声明的 Run = 未落链
  const other = reconcileDelivery(multi.events, { sessionId: 'S1', runId: 'T9', turnId: 'T2' })
  assert.equal(other.state, 'not-on-chain')
})

test('zb71-2 终态文字来源优先序：显式止损说明 > 验收挂起前缀 > 末轮 assistant 文本 > 失败细类标签 > 空回复占位', () => {
  const stopped = new Chain()
  user(stopped, 'T1'); say(stopped, 'T1', '我做了一半'); end(stopped, 'T1')
  cont(stopped, 'T1', 'stopped', { code: 'budget-rounds', message: '已达到连续执行的轮次上限（16 轮）', cause: 'completed' })
  assert.equal(reconcileDelivery(stopped.events, KEY).text, '已达到连续执行的轮次上限（16 轮）')
  const noCode = new Chain()
  user(noCode, 'T1'); say(noCode, 'T1', '自然收尾但待办没做完'); end(noCode, 'T1')
  cont(noCode, 'T1', 'stopped', { cause: 'completed', reason: 'incomplete-todos' })
  assert.equal(reconcileDelivery(noCode.events, KEY).outcome, 'stopped')
  const aborted = new Chain()
  user(aborted, 'T1'); end(aborted, 'T1', 'aborted', { abortedAt: 'user' })
  const a = reconcileDelivery(aborted.events, KEY)
  assert.equal(a.outcome, 'stopped')
  assert.match(a.text ?? '', /^已取消（/)
  const failed = new Chain()
  user(failed, 'T1'); end(failed, 'T1', 'error', { kind: 'context-limit-suspect', detail: 'prompt is too long' })
  const f = reconcileDelivery(failed.events, KEY)
  assert.equal(f.outcome, 'failed')
  assert.ok((f.text ?? '').startsWith('【执行失败】') && (f.text ?? '').includes('prompt is too long'), f.text)
  const empty = new Chain()
  user(empty, 'T1'); end(empty, 'T1')
  assert.equal(reconcileDelivery(empty.events, KEY).text, '（本回合没有文字回复——请查看会话内的工具结果）')
  // 长文本尾部截取（结论在末尾）
  const long = new Chain()
  user(long, 'T1'); say(long, 'T1', '头'.repeat(DELIVERY_TEXT_MAX_CHARS + 500) + '结论：完成'); end(long, 'T1')
  const t = reconcileDelivery(long.events, KEY).text!
  assert.ok(t.length <= DELIVERY_TEXT_MAX_CHARS + 30 && t.endsWith('结论：完成'), `应尾部截取，长度 ${t.length}`)
})

test('zb71-3 VB §7.2：验收未闭合一律「执行中」不补发；验收挂起对外文字带状态提示；迟到 verdict 不把已收口 Run 拉回执行中', () => {
  const base = (): Chain => {
    const c = new Chain()
    user(c, 'T1'); say(c, 'T1', '做完了，测试全过'); end(c, 'T1')
    return c
  }
  // ① 末轮 turnEnd 之后有未解除的 boundary-hold
  const hold = base()
  sys(hold, 'T1', 'turn/boundary-hold', { code: 'background-running', mode: 'acceptance' })
  assert.equal(reconcileDelivery(hold.events, KEY).state, 'running', '边界 hold 未解除 = 未收口')
  sys(hold, 'T1', 'turn/boundary-release', { code: 'background-running', reason: 'restart' })
  cont(hold, 'T1', 'stopped', { code: 'boundary-hold-timeout', message: '等待边界解除超时' })
  const hr = reconcileDelivery(hold.events, KEY)
  assert.deepEqual([hr.state, hr.outcome, hr.text], ['settled', 'boundary-hold-timeout', '等待边界解除超时'])
  // ② 有 acceptance/spec 而无终态 verdict（验收在途 / fail 等反馈续轮）
  const inflight = base()
  sys(inflight, 'T1', 'acceptance/spec', { specId: 'AS-T1', contentHash: 'h' })
  const ir = reconcileDelivery(inflight.events, KEY)
  assert.equal(ir.state, 'running', '验收在途不补发——不把未验收的半成品推给外部渠道')
  assert.match(ir.note ?? '', /验收未闭合/)
  const fail = base()
  sys(fail, 'T1', 'acceptance/spec', { specId: 'AS-T1', contentHash: 'h' })
  sys(fail, 'T1', 'acceptance/verdict', { acceptanceKey: 'T1:T1:h:0', outcome: 'fail', checks: [] })
  assert.equal(reconcileDelivery(fail.events, KEY).state, 'running', 'fail 等 feedback 续轮')
  // ③ pass + finished → 收口；验收挂起 → 收口但带前缀
  const pass = base()
  sys(pass, 'T1', 'acceptance/spec', { specId: 'AS-T1', contentHash: 'h' })
  sys(pass, 'T1', 'acceptance/verdict', { acceptanceKey: 'T1:T1:h:0', outcome: 'pass', checks: [{ id: 'A1' }] })
  cont(pass, 'T1', 'finished', { round: 1, acceptance: { specHash: 'h', verdictSeq: 3, attempts: 1 } })
  const pr = reconcileDelivery(pass.events, KEY)
  assert.deepEqual([pr.state, pr.outcome, pr.acceptance, pr.text], ['settled', 'finished', 'passed', '做完了，测试全过'])
  const paused = base()
  sys(paused, 'T1', 'acceptance/spec', { specId: 'AS-T1', contentHash: 'h' })
  sys(paused, 'T1', 'acceptance/verdict', { acceptanceKey: 'T1:T1:h:0', outcome: 'unverifiable', checks: [] })
  cont(paused, 'T1', 'stopped', { code: 'acceptance-paused', message: '验收未能给出通过结论（unverifiable）' })
  const pr2 = reconcileDelivery(paused.events, KEY)
  assert.deepEqual([pr2.state, pr2.outcome, pr2.acceptance], ['settled', 'acceptance-paused', 'paused'])
  assert.ok(pr2.text!.startsWith('【验收未通过/未完成，已暂停待人工处理】'), pr2.text)
  const exhausted = base()
  cont(exhausted, 'T1', 'stopped', { code: 'acceptance-retry-exhausted', message: '验收重试已用完（2 次）' })
  assert.equal(reconcileDelivery(exhausted.events, KEY).outcome, 'acceptance-retry-exhausted')
  // ④ 迟到的 superseded verdict / 用户停止之后的 verdict：Run 已是终态，不得被拉回执行中
  const late = base()
  sys(late, 'T1', 'acceptance/spec', { specId: 'AS-T1', contentHash: 'h' })
  cont(late, 'T1', 'stopped', { code: 'user-stopped', message: '已按你的停止指令结束' })
  sys(late, 'T1', 'acceptance/verdict', { acceptanceKey: 'T1:T1:h:0', outcome: 'error', superseded: true, supersedeReason: 'stopped-final' })
  const lr = reconcileDelivery(late.events, KEY)
  assert.deepEqual([lr.state, lr.outcome], ['settled', 'stopped'], '停止之后迟到的 superseded verdict 留痕即可')
  // skip / overridden 也闭合
  const skip = base()
  sys(skip, 'T1', 'acceptance/spec', { specId: 'AS-T1', contentHash: 'h' })
  sys(skip, 'T1', 'acceptance/skip', { acceptanceKey: 'T1:T1:h:0', reason: 'no-deliverable' })
  cont(skip, 'T1', 'finished', { round: 1 })
  assert.equal(reconcileDelivery(skip.events, KEY).acceptance, 'skipped')
  const over = base()
  sys(over, 'T1', 'acceptance/spec', { specId: 'AS-T1', contentHash: 'h' })
  sys(over, 'T1', 'acceptance/overridden', { by: 'user' })
  cont(over, 'T1', 'finished', { round: 1 })
  assert.equal(reconcileDelivery(over.events, KEY).acceptance, 'overridden')
  // 多轮 Run 缺收口叙事 = 执行中（不拿中间轮 turnEnd 当终态）
  const noClosing = new Chain()
  user(noClosing, 'T1'); end(noClosing, 'T1')
  cont(noClosing, 'T1', 'scheduled', { round: 2, continuationTurnId: 'T2' })
  user(noClosing, 'T2', 'x', { source: 'continuation' }); end(noClosing, 'T2')
  assert.equal(reconcileDelivery(noClosing.events, KEY).state, 'running')
})

function harness(opts: { deliver?: dl.SurfaceAdapter['deliver'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb71-'))
  const st = store.createDeliveryStore(dir)
  const calls: Array<{ text: string; meta: { sessionId: string; runId: string; outcome: string } }> = []
  const narratives: dl.DeliveryNarrative[] = []
  let n = 0
  const svc = dl.createDelivery({
    store: st,
    // 只有 desktop-notify 在册（本批唯一实现）；别的 surfaceId = 面未注册
    adapterFor: (id) => (id === 'desktop-notify' ? { id, deliver: opts.deliver ?? ((text, meta) => { calls.push({ text, meta }); n++; return n === 1 ? 'failed' : 'sent' }) } : null),
    narrate: (x) => narratives.push(x),
    now: () => 1_000,
  })
  return { dir, st, svc, calls, narratives }
}
const settledChain = (): Chain => { const c = new Chain(); user(c, 'T1'); say(c, 'T1', '完成'); end(c, 'T1'); return c }
const eventsOf = (c: Chain | null) => (sessionId: string) => (c && sessionId === 'S1' ? c.events : null)

test('zb71-4 判重键幂等 + at-most-once：delivered 之后同键二次补发零副作用（不调适配器、不落叙事、不重复登记）', async () => {
  const h = harness({ deliver: (text, meta) => { h.calls.push({ text, meta }); return 'sent' } })
  const e1 = h.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', workspaceId: 'ws', runId: 'T1' })
  const e2 = h.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T1' })
  assert.equal(e1.deliveryId, e2.deliveryId, '同键登记幂等：返回既有条目')
  assert.equal(h.st.list().length, 1)
  assert.equal(e1.workspaceId, 'ws')
  const chain = settledChain()
  const [r1] = await h.svc.reconcile([e1], eventsOf(chain))
  assert.deepEqual([r1!.state, r1!.attempts, r1!.lastResult], ['delivered', 1, 'sent'])
  assert.deepEqual(h.calls, [{ text: '完成', meta: { sessionId: 'S1', workspaceId: 'ws', runId: 'T1', outcome: 'finished' } }])
  // 第二次：全量对账只看 pending；即便把 delivered 条目再递进来也原样返回
  await h.svc.reconcileAll(eventsOf(chain))
  const [r2] = await h.svc.reconcile([r1!], eventsOf(chain))
  assert.equal(r2!.state, 'delivered')
  assert.equal(h.calls.length, 1, '适配器只被调用一次')
  assert.equal(h.narratives.filter((x) => x.outcome === 'delivered').length, 1, '补发叙事只落一条')
  // 重启后（新 store 实例读同一份登记表）同键依然 delivered——不重发
  const st2 = store.createDeliveryStore(h.dir)
  assert.equal(st2.findByKey('desktop-notify', 'S1', 'T1')!.state, 'delivered')
})

test('zb71-5 失败语义：failed ×3 → gave-up；unknown → 立即停试留痕；not-on-chain → gave-up（提交结果未知不自动重发）；面未注册 → expired', async () => {
  const chain = settledChain()
  // failed ×3
  let attempts = 0
  const f = harness({ deliver: () => { attempts++; return 'failed' } })
  const ef = f.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T1' })
  let cur = ef
  for (let i = 1; i <= dl.DELIVERY_MAX_ATTEMPTS; i++) {
    const [r] = await f.svc.reconcile([cur], eventsOf(chain))
    cur = r!
    assert.equal(r!.attempts, i, `第 ${i} 次`)
    assert.equal(r!.state, i < dl.DELIVERY_MAX_ATTEMPTS ? 'pending' : 'gave-up')
  }
  assert.equal(attempts, dl.DELIVERY_MAX_ATTEMPTS)
  assert.deepEqual([cur.lastResult, cur.state], ['failed', 'gave-up'])
  const again = await f.svc.reconcile([cur], eventsOf(chain))
  assert.equal(attempts, dl.DELIVERY_MAX_ATTEMPTS, 'gave-up 是终态：不再调适配器')
  assert.equal(again[0]!.state, 'gave-up')
  assert.deepEqual(f.narratives.map((x) => x.outcome), ['failed', 'failed', 'gave-up'])
  // unknown
  const u = harness({ deliver: () => 'unknown' })
  const eu = u.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T1' })
  const [ru] = await u.svc.reconcile([eu], eventsOf(chain))
  assert.deepEqual([ru!.state, ru!.attempts, ru!.lastResult], ['gave-up', 1, 'unknown'], '结果不确定 = 停试，绝不停在「自动重试」态')
  assert.match(ru!.note ?? '', /宁可漏发不可重发/)
  await u.svc.reconcileAll(eventsOf(chain))
  assert.equal(u.narratives.length, 1, 'unknown 之后不再有任何补发动作')
  // not-on-chain
  const nc = harness()
  const en = nc.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T404' })
  const [rn] = await nc.svc.reconcile([en], eventsOf(chain))
  assert.deepEqual([rn!.state, rn!.lastResult], ['gave-up', 'unknown'], '链上无此提交 = 结果未知，不自动重发')
  assert.match(rn!.note ?? '', /提交结果未知/)
  assert.equal(nc.calls.length, 0)
  // 会话未打开（eventsOf = null）= 本轮跳过，不动状态
  const skip = harness()
  const es = skip.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S9', runId: 'T1' })
  const [rs] = await skip.svc.reconcile([es], () => null)
  assert.deepEqual(rs, es)
  // 面未注册（渠道未接入——A 期）
  const na = harness()
  const ena = na.svc.register({ surfaceId: 'im-feishu', chatKey: 'c1', sessionId: 'S1', runId: 'T1' })
  const [rna] = await na.svc.reconcile([ena], eventsOf(chain))
  assert.deepEqual([rna!.state, na.calls.length], ['expired', 0], 'surface 注销 / 渠道未接入 → 失效，不补发')
  // 适配器抛错 = 明确失败（计入 attempts）
  const th = harness({ deliver: () => { throw new Error('boom') } })
  const eth = th.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T1' })
  const [rth] = await th.svc.reconcile([eth], eventsOf(chain))
  assert.deepEqual([rth!.state, rth!.attempts, rth!.lastResult], ['pending', 1, 'failed'])
})

test('zb71-6 失效与清理：/stop 按 runId expired（不调适配器）；解绑按 sessionId；TTL 滚动清理只清终态过期条目', async () => {
  const h = harness()
  const chain = settledChain()
  const a = h.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T1' })
  h.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S2', sessionId: 'S2', runId: 'T5' })
  const b = h.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S9', sessionId: 'S9', runId: 'T9' })
  assert.equal(h.svc.expireWhere((e) => e.runId === 'T1', '/stop：输入已撤回（从未执行）'), 1, '/stop → 该 runId 条目失效')
  assert.equal(h.st.get(a.deliveryId)!.state, 'expired')
  assert.match(h.st.get(a.deliveryId)!.note ?? '', /\/stop/)
  assert.equal(h.svc.expireWhere((e) => e.runId === 'T1', 'again'), 0, '终态条目不再被失效（幂等）')
  await h.svc.reconcileAll(eventsOf(chain))
  assert.equal(h.calls.length, 0, 'T1 已失效、S2 会话未打开——都不补发')
  assert.equal(h.svc.expireWhere((e) => e.sessionId === 'S2', '会话解绑'), 1)
  assert.equal(h.st.list().filter((e) => e.state === 'pending').length, 1)
  void b
  // TTL：now 固定 1000，条目 createdAt 1000；清理「7 天前之前落定」的终态条目——此刻都不过期
  assert.equal(h.svc.cleanup(), 0)
  // 让某终态条目变旧
  const old = h.st.list().find((e) => e.state === 'expired')!
  h.st.upsert({ ...old, settledAt: 1_000 - dl.DELIVERY_TTL_MS - 1 })
  assert.equal(h.svc.cleanup(), 1)
  assert.equal(h.st.list().some((e) => e.deliveryId === old.deliveryId), false)
  assert.equal(h.st.list().some((e) => e.state === 'pending'), true, 'pending 条目不参与 TTL 清理（等 Run 收口或显式失效）')
  // 让位（withdrawn）= 不外发
  const w = new Chain()
  user(w, 'T7'); end(w, 'T7')
  w.add('system', 'T7', { type: 'turn/continuation', outcome: 'withdrawn', runId: 'T7', sourceTurnId: 'T7' })
  const ew = h.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T7' })
  const [rw] = await h.svc.reconcile([ew], (sid) => (sid === 'S1' ? w.events : null))
  assert.equal(rw!.state, 'expired', 'Run 已让位（human-first）——半程结论不外发')
})

test('zb71-7 delivery 落链事件字段齐备可审计（deliveryId / sessionId / workspaceId / surfaceId / runId / attempts / outcome；不含终态文字全文）', async () => {
  const h = harness({ deliver: () => 'sent' })
  const e = h.svc.register({ surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', workspaceId: 'ws', runId: 'T1', turnId: 'T1' })
  assert.equal(e.turnId, 'T1')
  await h.svc.reconcile([e], eventsOf(settledChain()))
  assert.equal(h.narratives.length, 1)
  const n = h.narratives[0]!
  assert.deepEqual(Object.keys(n).sort(), ['attempts', 'deliveryId', 'outcome', 'runId', 'sessionId', 'surfaceId', 'textChars', 'type', 'workspaceId'].sort())
  assert.deepEqual([n.type, n.surfaceId, n.runId, n.sessionId, n.workspaceId, n.attempts, n.outcome, n.textChars], ['delivery', 'desktop-notify', 'T1', 'S1', 'ws', 1, 'delivered', 2])
  assert.ok(!('text' in n), '叙事不携带终态文字全文（全文在会话链里）')
  assert.equal(dl.DESKTOP_NOTIFY_SURFACE, 'desktop-notify')
  assert.equal(dl.DELIVERY_TTL_MS, 7 * 24 * 60 * 60_000)
  assert.equal(dl.DELIVERY_MAX_ATTEMPTS, 3)
})

test('zb71-8 登记表持久化：原子落盘可重读；损坏回空表（不 fail-open）；坏条目加载时丢弃——坏条目不得被补发', () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb71-'))
  const st = store.createDeliveryStore(dir)
  st.upsert({ deliveryId: 'DL-1', surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', workspaceId: 'ws', runId: 'T1', createdAt: 1, state: 'pending', attempts: 0 })
  st.upsert({ deliveryId: 'DL-2', surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T2', createdAt: 1, state: 'delivered', attempts: 1, lastResult: 'sent', settledAt: 2, note: 'x'.repeat(900) })
  const file = join(dir, 'delivery', 'registry.json')
  assert.ok(readFileSync(file, 'utf8').includes('"DL-1"'))
  const again = store.createDeliveryStore(dir)
  assert.equal(again.list().length, 2)
  assert.equal(again.findByKey('desktop-notify', 'S1', 'T2')!.note!.length, 500, 'note 封顶 500')
  assert.equal(again.get('DL-404'), null)
  // 塞进坏条目
  const shape = JSON.parse(readFileSync(file, 'utf8')) as { entries: unknown[] }
  shape.entries.push(
    { deliveryId: 'DL-3', surfaceId: 'desktop-notify', runId: 'T3', createdAt: 1, state: 'pending', attempts: 0 }, // 缺 chatKey / sessionId
    { deliveryId: 'DL-4', surfaceId: 'desktop-notify', chatKey: 'S1', sessionId: 'S1', runId: 'T4', createdAt: 1, state: 'maybe', attempts: 0 }, // 非法状态
    'garbage',
  )
  writeFileSync(file, JSON.stringify(shape), 'utf8')
  const loaded = store.createDeliveryStore(dir).list()
  assert.deepEqual(loaded.map((e) => e.deliveryId).sort(), ['DL-1', 'DL-2'], '坏条目丢弃，好条目保留')
  writeFileSync(file, '{ not json', 'utf8')
  const corrupt = store.createDeliveryStore(dir)
  assert.equal(corrupt.list().length, 0, '损坏回空表')
  assert.ok(readFileSync(file, 'utf8').includes('"entries"'), '并写回空表')
})

test('zb71-9 无登记 = 现状行为逐字节不变：模块级零副作用（空表全量对账零调用零叙事）+ 静态门（登记入口受缺省关开关门控、出厂关）', async () => {
  const h = harness()
  await h.svc.reconcileAll(eventsOf(settledChain()))
  assert.deepEqual([h.calls.length, h.narratives.length, h.st.list().length], [0, 0, 0])
  const src = readFileSync(fileURLToPath(new URL('../src/host-core/service.ts', import.meta.url)), 'utf8').replace(/\r\n/g, '\n')
  const sendCase = src.slice(src.indexOf('case IpcChannel.TurnSend:'), src.indexOf('case IpcChannel.TurnAbort:'))
  assert.ok(sendCase.includes("if (deliverySettings.get().desktopNotify) {"), 'turn:send 的交付登记必须受开关门控')
  assert.ok(sendCase.includes('delivery.register('), '登记入口在 turn:send 回包之前（登记先于任何收口——收口回调才对得到账）')
  assert.equal(sendCase.match(/delivery\.register\(/g)!.length, 1, '宿主里只有这一处隐式登记入口（其余一律显式 IPC）')
  const ds = readFileSync(fileURLToPath(new URL('../src/host-core/deliverySettingsStore.ts', import.meta.url)), 'utf8')
  assert.ok(ds.includes('desktopNotify: false'), '交付层桌面通知开关出厂关')
})
