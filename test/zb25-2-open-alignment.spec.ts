/**
 * zb25-2（0.23.0 批 D / 2026-12-04 会话交互复核 S-07）：打开竞态——会话投影存储 + 打开代次 +
 * 缺口补拉。
 *
 * 旧形态（复核源码实锤）：推送处理器直接 append（无 seq/hash 去重）；打开响应用 await 前的旧
 * 缓存引用合并后在途现场事件可被覆盖；没有打开代次——快速 A→B 切换时较慢的旧响应覆盖新目标；
 * 没有宿主链头——缓存出现空洞时静默拼成假完整链。
 *
 * 新形态：session-projection 纯模块——
 *  - mergeProjected：按 seq 去重保序；同 seq 不同 hash = ProjectionConflictError（链不可变，拒静默择一）；
 *  - alignProjection：增量打开 → 合并 → 有空洞 / 缺尾从缺口游标续拉到宿主 headSeq（有界，超限
 *    ProjectionGapError）；isStale（打开代次）失效的响应只并入缓存不驱动视图；
 *  - 宿主 session:open 回包携带 headSeq。
 *
 * 必补矩阵「打开竞态」：推送在 open 响应前 / 中 / 后到达；A/B 响应反序 → seq 无重复无丢失；
 * 旧 open 不覆盖新会话；缺口自动补拉。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  alignProjection,
  createProjectionStore,
  firstGapOf,
  mergeProjected,
  nextOpenCursor,
  ProjectionConflictError,
  ProjectionGapError,
} from '../src/renderer/session-projection.ts'
import { createOpenLifecycle } from '../src/renderer/session-open-lifecycle.ts'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import type { SessionEventDTO, SessionOpenResult, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'

function ev(seq: number, hash = `h${seq}`): SessionEventDTO {
  return { seq, ts: seq, actor: 'runtime', kind: 'system', turnId: 'system', payload: { seq }, prevHash: '', hash }
}
const evs = (from: number, to: number): SessionEventDTO[] => {
  const out: SessionEventDTO[] = []
  for (let s = from; s <= to; s++) out.push(ev(s))
  return out
}
const seqs = (list: readonly SessionEventDTO[]) => list.map((e) => e.seq)
const reply = (events: SessionEventDTO[], eventCount: number): SessionOpenResult =>
  ({ sessionId: 'S', workspaceId: 'ws', exists: true, eventCount, headSeq: eventCount - 1, title: 't', model: null, events, recovery: null }) as SessionOpenResult

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

// ==================== 合并（seq 去重 / 排序 / hash 冲突） ====================

test('S-07 mergeProjected：按 seq 去重保序——乱序到达 / 重复到达不丢不重；无新增保持原引用', () => {
  const base = evs(0, 4)
  const merged = mergeProjected(base, [ev(7), ev(5), ev(3), ev(6)]) // 乱序 + 重复（seq 3 已有）
  assert.deepEqual(seqs(merged), [0, 1, 2, 3, 4, 5, 6, 7], '排序去重')
  assert.equal(mergeProjected(merged, [ev(2), ev(5)]), merged, '全是重复 = 原引用（React 状态免重渲）')
  assert.deepEqual(seqs(mergeProjected(undefined, [ev(2), ev(0), ev(1)])), [0, 1, 2], '空投影 = 排序副本')
  assert.deepEqual(seqs(mergeProjected([], [ev(1), ev(0)])), [0, 1])
})

test('S-07 冷批同样受投影不变量约束：incoming 内部重复去重、同 seq 不同 hash 抛错；replace 不绕过', () => {
  for (const existing of [undefined, []] as const) {
    assert.deepEqual(seqs(mergeProjected(existing, [ev(1), ev(1), ev(0)])), [0, 1])
    assert.throws(() => mergeProjected(existing, [ev(1, 'a'), ev(1, 'b')]), ProjectionConflictError)
  }
  const store = createProjectionStore()
  assert.deepEqual(seqs(store.replace('k', [ev(1), ev(1), ev(0)])), [0, 1])
  assert.throws(() => store.replace('k', [ev(2, 'a'), ev(2, 'b')]), ProjectionConflictError)
})

test('S-07 hash 冲突：同 seq 不同 hash = ProjectionConflictError（链 append-only 不可变，拒静默择一）', () => {
  assert.throws(() => mergeProjected(evs(0, 4), [{ ...ev(3), hash: 'OTHER' }]), ProjectionConflictError)
  try {
    mergeProjected(evs(0, 4), [{ ...ev(2), hash: 'TAMPERED' }])
    assert.fail('应抛错')
  } catch (e) {
    assert.match((e as Error).message, /seq=2/)
  }
  // 任一侧 hash 缺席（旧夹具 / 未验链载荷）不判冲突——以既有为准
  assert.deepEqual(seqs(mergeProjected(evs(0, 4), [{ ...ev(2), hash: '' }])), [0, 1, 2, 3, 4])
  assert.deepEqual(seqs(mergeProjected([{ ...ev(0), hash: '' }], [ev(0)])), [0])
})

test('S-07 缺口判定：firstGapOf / nextOpenCursor——空洞 → 空洞前一位；缺尾 → 末位；对齐 = null', () => {
  assert.equal(firstGapOf(evs(0, 5)), null)
  assert.equal(firstGapOf([ev(0), ev(1), ev(4)]), 2)
  assert.equal(firstGapOf([]), null)
  assert.equal(nextOpenCursor(evs(0, 5), 5), null, '已对齐宿主链头')
  assert.equal(nextOpenCursor(evs(0, 5), 9), 5, '缺尾：从末位续拉')
  assert.equal(nextOpenCursor([ev(0), ev(1), ev(4), ev(5)], 5), 1, '空洞：从空洞前一位续拉')
  assert.equal(nextOpenCursor([ev(0), ev(3), ev(4)], null), 0, '宿主未给 headSeq 仍能查出空洞（首缺 1 → 游标 0）')
  assert.equal(firstGapOf([ev(5)]), 0, '首条不是 0 = 前缀缺口')
  assert.equal(nextOpenCursor([ev(5)], 5), undefined, '半截缓存必须整链重拉，不能 afterSeq=5')
  assert.equal(nextOpenCursor(undefined, 4), null)
  assert.equal(nextOpenCursor([], 4), null)
})

test('S-07 投影存储：merge / replace / delete / has / get', () => {
  const store = createProjectionStore()
  assert.equal(store.has('ws::S'), false)
  assert.deepEqual(seqs(store.merge('ws::S', [ev(1), ev(0)])), [0, 1])
  assert.deepEqual(seqs(store.merge('ws::S', [ev(2), ev(1)])), [0, 1, 2])
  assert.deepEqual(seqs(store.replace('ws::S', [ev(9)])), [9])
  assert.equal(store.has('ws::S'), true)
  store.delete('ws::S')
  assert.equal(store.get('ws::S'), undefined)
  // 无新增 = 原引用（App.tsx 据此免重渲）
  const before = store.merge('k', evs(0, 2))
  assert.equal(store.merge('k', [ev(1), ev(2)]), before)
})

// ==================== 打开对齐（alignProjection） ====================

test('S-07 打开对齐：冷启动全量 + 缓存增量（afterSeq = 末位）——一轮对齐', async () => {
  const store = createProjectionStore()
  const cursors: Array<number | undefined> = []
  const open = async (afterSeq?: number) => {
    cursors.push(afterSeq)
    return reply(evs(0, 4), 5)
  }
  const cold = await alignProjection({ current: () => store.get('k'), merge: (inc) => store.merge('k', inc), open })
  assert.deepEqual(cursors, [undefined], '冷启动 = 全量')
  assert.deepEqual(seqs(cold.events), [0, 1, 2, 3, 4])
  assert.equal(cold.stale, false)
  assert.equal(cold.reply!.headSeq, 4)
  const warm = await alignProjection({ current: () => store.get('k'), merge: (inc) => store.merge('k', inc), open: async (a) => { cursors.push(a); return reply(evs(5, 6), 7) } })
  assert.deepEqual(cursors, [undefined, 4], '缓存命中 = afterSeq 末位增量（C8）')
  assert.deepEqual(seqs(warm.events), [0, 1, 2, 3, 4, 5, 6])
})

test('S-07 打开对齐：推送在响应之前 / 之后到达——同一投影去重合并，seq 无重复无丢失', async () => {
  // 之前：现场推送（5、6）先到，响应（5、6、7）后到——重复丢弃
  const store = createProjectionStore()
  store.merge('k', evs(0, 4))
  const r1 = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    open: async () => {
      store.merge('k', [ev(5), ev(6)]) // 响应落地前到达的现场推送
      return reply(evs(5, 7), 8)
    },
  })
  assert.deepEqual(seqs(r1.events), [0, 1, 2, 3, 4, 5, 6, 7], '无重复无丢失')
  // 之后：响应（8、9）先到，现场推送（10）后到——推送只往同一投影里合并
  const r2 = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    open: async (a) => { assert.equal(a, 7); return reply(evs(8, 9), 10) },
  })
  assert.deepEqual(seqs(r2.events), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], '一轮对齐')
  store.merge('k', [ev(10)]) // 响应之后到达的现场推送
  assert.deepEqual(seqs(store.get('k')!), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  // 响应快照取于链头前进之前：宿主 headSeq 已到 12 而响应只含 11 → 缺尾 → 从末位续拉
  const calls: number[] = []
  const r3 = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    open: async (a) => {
      calls.push(a)
      return calls.length === 1 ? reply(evs(11, 11), 13) : reply(evs(12, 12), 13)
    },
  })
  assert.deepEqual(calls, [10, 11], '缺尾 → 从末位续拉')
  assert.deepEqual(seqs(r3.events), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], '续拉到宿主链头')
  store.merge('k', [ev(12)]) // 迟到的现场推送（已在续拉段里）——重复丢弃
  assert.deepEqual(seqs(store.get('k')!), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
})

test('S-07 缺口补拉：缓存出现空洞 → 从缺口游标续拉，禁静默拼成假完整链', async () => {
  const store = createProjectionStore()
  store.merge('k', evs(0, 4))
  const cursors: Array<number | undefined> = []
  const r = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    open: async (afterSeq) => {
      cursors.push(afterSeq)
      // 首轮：宿主回的尾段缺 5、6（如现场推送被丢）；续拉（afterSeq=4）才补齐
      return afterSeq === 4 && cursors.length === 1 ? reply(evs(7, 8), 9) : reply(evs(5, 8), 9)
    },
  })
  assert.deepEqual(cursors, [4, 4], '空洞 5 → 游标回退到 4 续拉')
  assert.deepEqual(seqs(r.events), [0, 1, 2, 3, 4, 5, 6, 7, 8], '补齐后连续')
  // 两处空洞：逐个补
  const store2 = createProjectionStore()
  store2.merge('j', evs(0, 1))
  const seen: Array<number | undefined> = []
  const r2 = await alignProjection({
    current: () => store2.get('j'),
    merge: (inc) => store2.merge('j', inc),
    open: async (afterSeq) => {
      seen.push(afterSeq)
      if (seen.length === 1) return reply([ev(4), ev(8)], 9)
      if (seen.length === 2) return reply([ev(2), ev(3)], 9)
      return reply([ev(5), ev(6), ev(7)], 9)
    },
  })
  assert.deepEqual(seen, [1, 1, 4], '先补 2、3（空洞 2），再补 5~7（空洞 5）')
  assert.deepEqual(seqs(r2.events), [0, 1, 2, 3, 4, 5, 6, 7, 8])
})

test('S-07 推送在续拉轮次之间到达：续拉响应与现场推送重合——去重后对齐，不丢不重', async () => {
  const store = createProjectionStore()
  store.merge('k', evs(0, 4))
  const calls: number[] = []
  const r = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    open: async (afterSeq) => {
      calls.push(afterSeq)
      if (calls.length === 1) return reply(evs(7, 8), 9) // 首轮尾段缺 5、6 → 空洞 → 续拉
      // 续拉在途：现场推送先把 5、6、7 送达，续拉响应随后带回 5~8（重合）
      store.merge('k', [ev(5), ev(6), ev(7)])
      return reply(evs(5, 8), 9)
    },
  })
  assert.deepEqual(calls, [4, 4], '空洞 5 → 游标回退到 4')
  assert.deepEqual(seqs(r.events), [0, 1, 2, 3, 4, 5, 6, 7, 8], '重合段去重，补齐后连续')
  // 现场推送独自补齐空洞：续拉响应全是重复 → 同样一轮收口
  const store2 = createProjectionStore()
  store2.merge('k', evs(0, 4))
  let n = 0
  const r2 = await alignProjection({
    current: () => store2.get('k'),
    merge: (inc) => store2.merge('k', inc),
    open: async () => {
      n++
      if (n === 1) return reply(evs(7, 8), 9)
      store2.merge('k', evs(5, 8))
      return reply([], 9)
    },
  })
  assert.equal(n, 2)
  assert.deepEqual(seqs(r2.events), [0, 1, 2, 3, 4, 5, 6, 7, 8])
})

test('S-07 请求期间的新推送不被「宿主变短」覆盖：比较请求前快照，最终保留 0..5', async () => {
  const store = createProjectionStore()
  store.merge('k', evs(0, 4))
  const cursors: Array<number | undefined> = []
  const r = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    replace: (all) => store.replace('k', all),
    open: async (afterSeq) => {
      cursors.push(afterSeq)
      store.merge('k', [ev(5)]) // 响应在途到达的现场事件
      return reply(evs(0, 4), 5) // 响应快照仍是 0..4，headSeq=4
    },
  })
  assert.deepEqual(cursors, [4], 'eventCount=5 不小于请求前缓存长度，不触发权威替换')
  assert.deepEqual(seqs(r.events), [0, 1, 2, 3, 4, 5], '在途 seq=5 不丢')
})

test('S-07 失败冷打开留下半截缓存后重开：首请求必须全量，补齐前缀', async () => {
  const store = createProjectionStore()
  await assert.rejects(
    () => alignProjection({
      current: () => store.get('k'),
      merge: (inc) => store.merge('k', inc),
      open: async () => {
        store.merge('k', [ev(5)]) // 冷打开在途推送先落下一条
        throw new Error('模拟打开失败')
      },
    }),
    /模拟打开失败/,
  )
  assert.deepEqual(seqs(store.get('k')!), [5])
  const cursors: Array<number | undefined> = []
  const r = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    open: async (afterSeq) => {
      cursors.push(afterSeq)
      return reply(evs(0, 5), 6)
    },
  })
  assert.deepEqual(cursors, [undefined], '首条不是 0 → 不用末位增量跳过前缀')
  assert.deepEqual(seqs(r.events), [0, 1, 2, 3, 4, 5])
})

test('S-07 权威替换后在途事件仍参与补拉：跨轮次保留推送并重新检查缺口', async () => {
  const store = createProjectionStore()
  store.merge('k', evs(0, 4))
  const cursors: Array<number | undefined> = []
  const r = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    replace: (all) => store.replace('k', all),
    open: async (afterSeq) => {
      cursors.push(afterSeq)
      if (cursors.length === 1) {
        store.merge('k', [ev(5)])
        return reply([], 3) // 增量响应显示宿主变短，且推送 5 已在缓存
      }
      if (cursors.length === 2) return reply(evs(0, 2), 3) // 全量替换 0..2，再并回 5 → 缺 3、4
      return reply(evs(3, 5), 6)
    },
  })
  assert.deepEqual(cursors, [4, undefined, 2])
  assert.deepEqual(seqs(r.events), [0, 1, 2, 3, 4, 5])
})

test('S-07 补拉超限 fail-visible：空洞始终补不上 → ProjectionGapError（禁静默拼成假完整链）', async () => {
  const store = createProjectionStore()
  store.merge('k', evs(0, 4))
  await assert.rejects(
    () =>
      alignProjection({
        current: () => store.get('k'),
        merge: (inc) => store.merge('k', inc),
        open: async () => reply(evs(7, 8), 9), // seq 5、6 永远回不来
        maxRounds: 3,
      }),
    ProjectionGapError,
  )
  assert.deepEqual(seqs(store.get('k')!), [0, 1, 2, 3, 4, 7, 8], '已到的段仍在投影里（不丢）；调用方按错误 fail-visible')
})

test('S-07 打开代次：A/B 响应反序——旧 open 不覆盖新会话；其事件仍并入自身缓存', async () => {
  const store = createProjectionStore()
  store.merge('ws::A', evs(0, 2))
  store.merge('ws::B', evs(0, 2))
  const dA = deferred<SessionOpenResult>()
  const dB = deferred<SessionOpenResult>()
  let generation = 0
  // 先点开 A（慢），紧接着点开 B（快）
  const gA = ++generation
  const pA = alignProjection({ current: () => store.get('ws::A'), merge: (inc) => store.merge('ws::A', inc), open: () => dA.promise, isStale: () => generation !== gA })
  const gB = ++generation
  const pB = alignProjection({ current: () => store.get('ws::B'), merge: (inc) => store.merge('ws::B', inc), open: () => dB.promise, isStale: () => generation !== gB })
  dB.resolve(reply(evs(3, 3), 4))
  const rb = await pB
  assert.equal(rb.stale, false, '最新代次落地视图')
  assert.deepEqual(seqs(rb.events), [0, 1, 2, 3])
  dA.resolve(reply(evs(3, 4), 5)) // A 的慢响应后到
  const ra = await pA
  assert.equal(ra.stale, true, '旧代次被取代——不落地视图')
  assert.equal(ra.reply, null)
  assert.deepEqual(seqs(store.get('ws::A')!), [0, 1, 2, 3, 4], 'A 的事件并入 A 自己的缓存（切回去时直接对齐）')
  assert.deepEqual(seqs(store.get('ws::B')!), [0, 1, 2, 3], '当前会话 B 的投影不受 A 响应影响')
})

test('S-07 宿主权威覆盖：响应 eventCount 短于本地投影 → 整链重拉并以宿主为准', async () => {
  const store = createProjectionStore()
  store.merge('k', evs(0, 9))
  const cursors: Array<number | undefined> = []
  const r = await alignProjection({
    current: () => store.get('k'),
    merge: (inc) => store.merge('k', inc),
    replace: (all) => store.replace('k', all),
    open: async (afterSeq) => {
      cursors.push(afterSeq)
      return afterSeq === 9 ? reply([], 3) : reply(evs(0, 2), 3) // 增量响应只有空尾段 → 改整链重拉
    },
  })
  assert.deepEqual(cursors, [9, undefined], '增量响应不可替换前缀 → 整链重拉')
  assert.deepEqual(seqs(r.events), [0, 1, 2], '以宿主为准')
})

test('S-07 投影冲突在打开对齐中 fail-visible：响应事件与缓存同 seq 不同 hash → 抛错不落地', async () => {
  const store = createProjectionStore()
  store.merge('k', [ev(0), ev(1, 'local')])
  await assert.rejects(
    () => alignProjection({ current: () => store.get('k'), merge: (inc) => store.merge('k', inc), open: async () => reply([{ ...ev(1), hash: 'remote' }, ev(2)], 3) }),
    ProjectionConflictError,
  )
  assert.deepEqual(seqs(store.get('k')!), [0, 1], '冲突时投影保持原样')
})

// ==================== 打开生命周期（代次 + 删除墓碑） ====================

test('S-07 打开生命周期：入口同步取票——工作区加载反序不能重排打开意图', async () => {
  const lifecycle = createOpenLifecycle()
  const landed: string[] = []
  const dA = deferred<void>()
  const dB = deferred<void>()
  const run = async (ticket: ReturnType<typeof lifecycle.begin>, gate: Promise<void>) => {
    await gate
    if (!ticket.isStale()) landed.push(ticket.key)
  }
  const a = lifecycle.begin('w1::A')
  const pa = run(a, dA.promise)
  const b = lifecycle.begin('w2::B')
  const pb = run(b, dB.promise)
  dB.resolve(undefined)
  await pb
  assert.deepEqual(landed, ['w2::B'], '后发起的 B 先加载完成 = 落地')
  dA.resolve(undefined) // 先发起的 A 后完成
  await pa
  assert.deepEqual(landed, ['w2::B'], '慢的 A 不得覆盖 B')
  assert.equal(a.isStale(), true)
  assert.equal(b.isStale(), false)
})

test('S-07 打开生命周期：删除只失效目标 key，不误伤另一会话在途打开；重新打开清墓碑', () => {
  const lifecycle = createOpenLifecycle()
  const a = lifecycle.begin('ws::A')
  const b = lifecycle.begin('ws::B')
  lifecycle.remove('ws::A')
  assert.equal(a.isStale(), true, '被删会话的迟到响应失效')
  assert.equal(b.isStale(), false, '另一会话在途打开不受牵连')
  assert.equal(lifecycle.isDeleted('ws::A'), true)
  assert.equal(lifecycle.isDeleted('ws::B'), false)
  lifecycle.remove('ws::C') // 删除别的不影响 B
  assert.equal(b.isStale(), false)
  const reopened = lifecycle.begin('ws::A')
  assert.equal(lifecycle.isDeleted('ws::A'), false, '显式重新打开清墓碑')
  assert.equal(reopened.isStale(), false)
  lifecycle.invalidate() // 切工作区 = 全部在途作废
  assert.equal(reopened.isStale(), true)
  assert.equal(b.isStale(), true)
})

// ==================== 宿主：session:open 回包 headSeq ====================

test('S-07 宿主：session:open 回包携带 headSeq（活句柄 / 增量 / 只读回放同口径）', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'car-zb25-2-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb25-2-ws-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let first = true
  const svc = createHostService({
    userDataDir: userData,
    modelFnOverride: (_h: SessionHandle) => async () => {
      if (first) {
        first = false
        await gate
      }
      return { stopReason: 'stop', text: 'ok', secretsRedacted: 0 }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const s = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    const opened = (await svc.dispatch('session:open', { workspaceId: ws.id, sessionId: s.sessionId })) as SessionOpenResult
    assert.equal(opened.headSeq, opened.events.at(-1)!.seq, '活句柄：headSeq = 链头')
    assert.equal(opened.headSeq, opened.eventCount - 1)
    await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: s.sessionId, text: '一' }) // 回合挂起（链增长后放开）
    release()
    for (let i = 0; i < 300; i++) {
      if (eventsOf(pushes).some((e) => e.kind === 'turnEnd' && e.turnId === 'T1')) break
      await new Promise((r) => setTimeout(r, 10))
    }
    const tail = (await svc.dispatch('session:open', { workspaceId: ws.id, sessionId: s.sessionId, afterSeq: opened.headSeq! })) as SessionOpenResult
    assert.ok(tail.events.every((e) => e.seq > opened.headSeq!), '增量段：仅 seq > afterSeq')
    assert.equal(tail.headSeq, tail.eventCount - 1, '增量响应同样带宿主链头（渲染层据此判缺尾）')
    assert.equal(tail.events.at(-1)!.seq, tail.headSeq, '链头 = 增量段末位（无缺尾）')
    assert.ok(tail.eventCount > opened.eventCount)
  } finally {
    svc.dispose()
  }
})

test('S-07 只读回放：断链会话 open → headSeq = 回放末位（与 events 同口径；增量段 headSeq 仍是全链头）', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'car-zb25-2-ud2-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb25-2-ws2-'))
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const pushes: PushMessage[] = []
  const svc = createHostService({ userDataDir: userData, modelFnOverride: () => async () => ({ stopReason: 'stop', text: 'ok', secretsRedacted: 0 }) })
  svc.onPush((m) => pushes.push(m))
  try {
    const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
    const s = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
    await svc.dispatch('turn:send', { workspaceId: ws.id, sessionId: s.sessionId, text: '一' })
    for (let i = 0; i < 300; i++) {
      if (eventsOf(pushes).some((e) => e.kind === 'turnEnd' && e.turnId === 'T1')) break
      await new Promise((r) => setTimeout(r, 10))
    }
    svc.dispose() // 关闭首个服务（句柄收口）——断链文件坐实只读回放路径
    // 手改链上最后一条事件的 payload（哈希失配）→ 断链 → 只读回放
    const file = join(root, '.car', 'sessions', `${s.sessionId}.jsonl`)
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
    const last = JSON.parse(lines.at(-1)!) as { payload: unknown }
    last.payload = { tampered: true }
    lines[lines.length - 1] = JSON.stringify(last)
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')
    const svc2 = createHostService({ userDataDir: userData })
    try {
      const ro = (await svc2.dispatch('session:open', { workspaceId: ws.id, sessionId: s.sessionId })) as SessionOpenResult
      assert.equal(ro.runtime, undefined, '只读回放无运行时面')
      assert.equal(ro.headSeq, ro.events.at(-1)!.seq, '只读回放：headSeq = 回放段末位')
      assert.equal(ro.headSeq, ro.eventCount - 1)
      assert.equal(ro.recovery, null)
      // 断链查看 = 全量解析（VD3）：被篡改的末条仍在回放里，headSeq 与之同口径
      assert.equal(ro.eventCount, lines.length)
      // 增量回放：events 仅 seq > afterSeq，headSeq 不随之截短（渲染层据此判缺尾）
      const part = (await svc2.dispatch('session:open', { workspaceId: ws.id, sessionId: s.sessionId, afterSeq: 1 })) as SessionOpenResult
      assert.ok(part.events.every((e) => e.seq > 1))
      assert.equal(part.eventCount, ro.eventCount, 'eventCount 恒 = 全链长（C8）')
      assert.equal(part.headSeq, ro.headSeq, '增量响应的 headSeq = 全链头')
    } finally {
      svc2.dispose()
    }
  } finally {
    svc.dispose()
  }
})

function eventsOf(pushes: PushMessage[]): SessionEventDTO[] {
  return pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as { event: SessionEventDTO }).event)
}

/** 顶层函数块（起于 marker、止于下一个顶层 const 声明）——静态门按函数取块，避免误中他处 */
function fnBlock(src: string, marker: string): string {
  const start = src.indexOf(marker)
  assert.ok(start >= 0, `${marker} 在册`)
  const end = src.indexOf('\n  const ', start + marker.length)
  return src.slice(start, end > start ? end : undefined)
}

test('S-07 静态门：渲染层投影只经存储合并（禁裸 append）+ 打开代次在位', () => {
  const app = readFileSync(join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8')
  assert.doesNotMatch(app, /setEvents\(\(prev\) => \[\.\.\.prev, /, '推送处理器不得裸 append（须按 seq 去重保序合并）')
  assert.match(app, /store\.merge\(ck, \[p\.event\]\)/, '现场推送经投影存储合并')
  assert.match(app, /await alignProjection\(\{/, '打开走对齐流程（缺口补拉 + 代次）')
  assert.match(app, /const isStale = ticket\.isStale/, '打开票据失效判定在位（同步取票）')
  assert.match(app, /if \(aligned\.stale \|\| !aligned\.reply\) return/, '被取代的打开不落地视图')
  assert.doesNotMatch(app, /openCacheRef/, 'C8 裸数组缓存应已退役')
  // 当前会话作废面：切工作区 / 删当前会话 → openRef 清空（推送处理器以 openRef 判「当前」——
  // 不清则旧会话的现场推送仍算当前，整份旧投影落到新工作区的 events 态）
  const selBlock = fnBlock(app, 'const selectWorkspace = async (')
  assert.match(selBlock, /openLifecycle\(\)\.invalidate\(\)/, '切工作区 = 在途打开一律作废')
  assert.match(selBlock, /openRef\.current = null/, '切工作区清当前会话——旧会话推送只并入其自身投影')
  const rmBlock = fnBlock(app, 'const removeSession = async (')
  assert.match(rmBlock, /openLifecycle\(\)\.remove\(deletedKey\)/, '删除先立墓碑，迟到响应不得重建投影')
  assert.match(rmBlock, /openRef\.current = null/, '删当前会话清当前会话——残留推送不得重建投影')
  assert.match(rmBlock, /projection\(\)\.delete\(/, '删除即弃该会话的投影')
  assert.match(rmBlock, /current\?\.wsId === ws\.id && current\.sessionId === sessionId/, '删除完成后按完整当前 key 清理，不能用旧 openId')
  const openBlock = fnBlock(app, 'const openSessionById = async (')
  assert.ok(openBlock.indexOf('const ticket = openLifecycle().begin(cacheKey)') < openBlock.indexOf('if (selected?.id !== ws.id) await selectWorkspace'), '票据在任何工作区 await 之前分配')
  assert.match(openBlock, /preserveOpenGeneration: true, isStale/, '内部工作区加载不重新分配代次')
  assert.match(openBlock, /openLifecycle\(\)\.isDeleted\(cacheKey\)/, '删除墓碑纳入打开失效判定')
  assert.match(openBlock, /if \(isStale\(\)\) return\r?\n      runtimeFlightRef\.current = null\r?\n      fail\(e\)/, '陈旧打开失败不得覆盖当前错误面')
  assert.match(openBlock, /if \(isStale\(\)\) return \/\/ 批 D（S-07）：用量拉取期间/, '用量拉取之后有代次复核')
})
