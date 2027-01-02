/**
 * AT-1 · 工具面前缀稳定性契约 + 观测（zb80；清单 H26 = A 立项——2027-01-02 用户令「开工」）
 *
 * 设计：《Agent工具系统借鉴与CAR对照设计-2026-12-31》§4.3 契约 + §4.5 验收 1~4。
 * 缺口：anthropic 出站体只在 system 挂 cache_control，断点缓存前缀 = [tools + system]；F7 起工具面在会话中会变
 * （知识工具开关摘挂），每次变更击穿前缀 → 下一请求缓存重建（usage.cacheCreationTokens 尖峰），此前无关联观测。
 *
 * 判据（anthropic 形回环网关抓出站体 + 控制 usage 读数；宿主公共 API 驱动，链真跑）：
 *  - AT1-1 稳定性断言（核心）：无 toolface/change 的连续请求 tools 声明数组（name+description+input_schema 序列化）
 *    逐字节一致、system 逐字节一致；tools 条目无 cache_control（前缀第一段无断点）、system 单块 ephemeral 断点；
 *    摘挂后 tools 变（knowledge_read 出 / 入面），其后再次稳定；
 *  - AT1-2 观测行关联（核心）：turn1 usage（读 900 / 建 40）→ 摘挂 → turn2 usage（读 0 / 建 1500）→ 旁车一行：
 *    changeSeq 锚 toolface/change、baseline = turn1 读数、next = turn2 读数、rebuilt = true；零内容（无工具名 / 描述）；
 *    不进链（链上无该行事件）、不进投影；
 *  - AT1-3 在途摘挂不误归：请求在途时摘挂 → 该请求（按旧工具面出站）的 usage 只更新基线不出行；下一请求出行；
 *  - AT1-4 off 连坐：CAR_LLM_PROMPT_CACHE=off → 出站 system 为纯字符串（内核同开关）且摘挂后零文件零行；
 *    toolface/change 留痕不受影响（连坐只关观测）；
 *  - AT1-5 一变更一行：两次请求之间连摘两刀 → 同一 usage 出两行（各引各的 changeSeq）；
 *  - AT1-6 基线缺席：首个请求前摘挂 → baseline null、rebuilt null（不判）；rebuilt false 路径（读数 ≤ 基线）；
 *  - AT1-7 旁车存储纯函数：懒建文件 / 追加 / 坏行跳过 / 行数上限整写留尾 / 写失败不抛；
 *  - AT1-8 静态门：service 注入落点；渲染层与 IPC 契约零引用（不上屏、不进 IPC）。
 *
 * 红绿对拍（HEAD a9f1264 + 本 spec）：AT1-1 的稳定性断言部分在 HEAD 为绿（守卫——稳定性本就成立，本批只把它钉住），
 * 其末尾「摘挂一次 = 观测行一行」为红；AT1-4 在 HEAD 为绿（守卫——off 时零文件，本就无观测件）；AT1-7 为新模块纯函数
 * （模块在场即绿）；AT1-2 / 2b / 3 / 5 / 6 / 8 在 HEAD 为红（无观测件）。
 *
 * 真网关实证（2027-01-02 探针，tokenhub / deepseek-flash，CAR 同形出站）：同前缀续聊 read=3584（命中成立）；改 tools 后
 * read 不降（摘挂不击穿——该网关工具不在缓存前缀的 system 段之前）；改 system 一字 read=0（击穿可检出）；creation 恒 0。
 * → 击穿随网关而异；rebuilt 取双信号（AT1-2 显式创建形态 / AT1-2b 自动前缀缓存形态）。
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import {
  cacheRebuiltAfterChange,
  createToolfaceCacheObsStore,
  deriveToolfaceCacheObsRow,
  promptCacheObservationOff,
  TOOLFACE_CACHE_OBS_KEEP_ROWS,
  TOOLFACE_CACHE_OBS_MAX_ROWS,
  type ToolfaceCacheObsRow,
  type ToolfaceCachePending,
} from '../src/host-core/toolfaceCacheObs.ts'
import type { SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const sse = (obj: unknown): string => 'data: ' + JSON.stringify(obj) + '\n\n'

interface UsagePlan {
  read: number
  creation: number
  input?: number
  output?: number
}

interface Gateway {
  server: Server
  url: Promise<string>
  bodies: () => Array<Record<string, unknown>>
  urls: () => string[]
  usagePlan: UsagePlan[]
  /** 挂起下一个请求：到达后不回包，直到 release()——在途摘挂用例 */
  holdNextRequest: () => { arrived: Promise<void>; release: () => void }
  close: () => Promise<void>
}

/** anthropic 形回环网关：抓 POST 请求体；每请求按 usagePlan FIFO 回 usage 两包（message_start input 侧 + message_delta output 侧） */
function gateway(): Gateway {
  const urls: string[] = []
  const bodies: Array<Record<string, unknown>> = []
  const usagePlan: UsagePlan[] = []
  let hold = false
  let releaseFn: (() => void) | null = null
  let arrivedFn: (() => void) | null = null
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: Buffer) => {
      raw += c.toString('utf8')
    })
    req.on('end', () => {
      urls.push(req.url ?? '')
      bodies.push(JSON.parse(raw) as Record<string, unknown>)
      const plan = usagePlan.shift() ?? { read: 0, creation: 0 }
      const respond = (): void => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(sse({ type: 'message_start', message: { role: 'assistant', usage: { input_tokens: plan.input ?? 50, cache_read_input_tokens: plan.read, cache_creation_input_tokens: plan.creation } } }))
        res.write(sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }))
        res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } }))
        res.write(sse({ type: 'content_block_stop', index: 0 }))
        res.write(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: plan.output ?? 3 } }))
        res.write(sse({ type: 'message_stop' }))
        res.end()
      }
      if (hold) {
        hold = false
        releaseFn = respond
        arrivedFn?.()
      } else {
        respond()
      }
    })
  })
  let resolveUrl!: (u: string) => void
  const url = new Promise<string>((r) => (resolveUrl = r))
  server.listen(0, '127.0.0.1', () => resolveUrl(`http://127.0.0.1:${(server.address() as { port: number}).port}`))
  return {
    server,
    url,
    bodies: () => bodies,
    urls: () => urls,
    usagePlan,
    holdNextRequest: () => {
      hold = true
      let arrive!: () => void
      const arrived = new Promise<void>((r) => (arrive = r))
      arrivedFn = arrive
      return { arrived, release: () => releaseFn?.() }
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  }
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  gw: Gateway
  userData: string
  pushes: PushMessage[]
  close: () => Promise<void>
}

async function setupEnv(label: string, knowledgeInitially: boolean): Promise<Env> {
  const gw = gateway()
  const baseUrl = await gw.url
  const userData = mkdtempSync(join(tmpdir(), 'car-zb80-' + label + '-ud-'))
  const root = mkdtempSync(join(tmpdir(), 'car-zb80-' + label + '-ws-'))
  writeFileSync(
    join(root, 'car.config.ts'),
    "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' }, " +
      "modelPool: { endpoints: [{ id: 'at1-ep', baseUrl: '" + baseUrl + "', model: 'm-at1', adapterId: 'anthropic', keyEnv: 'CAR_AT1_KEY' }], probe: { enabled: false } } }\n",
    'utf8',
  )
  const prevKey = process.env.CAR_AT1_KEY
  process.env.CAR_AT1_KEY = 'ak-zb80-loopback-test' // secrets-scan:allow dummy loopback endpoint credential (fixture, not a real key)
  const svc = createHostService({ userDataDir: userData })
  const pushes: PushMessage[] = []
  svc.onPush((m) => pushes.push(m))
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  if (knowledgeInitially) await svc.dispatch('repoWikiSettings:set', { workspaceId: ws.id, knowledgeToolEnabled: true })
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string; modelError?: string | null }
  assert.equal(sess.modelError ?? null, null, '模型装配失败 = 前置失效——先修前提再断言')
  // 让 system 非空（断点在场的前提）：裸会话零 system 注入 → 出站体无 system 键（内核 system.length 为 0 省键）；
  // 挂一条能力引用 = 首回合起有注入文本（真会话形态：人设 / 纪律 / 知识注入同理）
  await svc.dispatch('capability:write', { workspaceId: ws.id, sessionId: sess.sessionId, entry: { id: 'at1-cap', kind: 'skill', name: '前缀锚', spec: 'SPEC-AT1：让 system 非空的能力规范正文', status: 'active' } })
  await svc.dispatch('capability:ref-add', { workspaceId: ws.id, sessionId: sess.sessionId, refId: 'at1-cap' })
  return {
    svc, ws, sess, gw, userData, pushes,
    close: async () => {
      if (prevKey === undefined) delete process.env.CAR_AT1_KEY
      else process.env.CAR_AT1_KEY = prevKey
      svc.dispose()
      await gw.close()
    },
  }
}

const eventsOf = (env: { pushes: PushMessage[] }): SessionEventDTO[] =>
  env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
const payloadOf = (e: SessionEventDTO): Record<string, unknown> => (e.payload ?? {}) as Record<string, unknown>
const changes = (env: Env): SessionEventDTO[] => eventsOf(env).filter((e) => e.kind === 'system' && payloadOf(e)['type'] === 'toolface/change')
const usages = (env: Env): Array<{ seq: number; cacheRead: number; cacheCreation: number; input: number; output: number }> =>
  eventsOf(env)
    .filter((e) => e.kind === 'usage')
    .map((e) => {
      const p = payloadOf(e)
      return { seq: e.seq, cacheRead: p['cacheRead'] as number, cacheCreation: p['cacheCreation'] as number, input: p['input'] as number, output: p['output'] as number }
    })
const toggle = (env: Env, on: boolean) => env.svc.dispatch('repoWikiSettings:set', { workspaceId: env.ws.id, knowledgeToolEnabled: on })

/** 发一回合（纯文本应答 = 单请求）并等收口；返回该回合的线上请求体 */
async function sendTurn(env: Env, text = '问'): Promise<{ end: SessionEventDTO; body: Record<string, unknown> }> {
  const before = env.gw.bodies().length
  const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text })) as { turnId: string }
  return waitTurnEnd(env, sent.turnId, before)
}
async function waitTurnEnd(env: Env, turnId: string, bodiesBefore: number): Promise<{ end: SessionEventDTO; body: Record<string, unknown> }> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const end = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (end) {
      const bodies = env.gw.bodies().slice(bodiesBefore)
      assert.equal(bodies.length, 1, '纯文本应答回合 = 单请求')
      assert.equal((end.meta as { reason?: unknown } | undefined)?.reason, 'completed', '回合正常收口')
      return { end, body: bodies[0]! }
    }
    if (Date.now() > deadline) throw new Error('waitForTurnEnd 超时（' + turnId + '）——已见: ' + eventsOf(env).map((x) => x.kind).join(','))
    await new Promise((r) => setTimeout(r, 20))
  }
}

const obsFile = (env: Env) => join(env.userData, 'toolface-cache-obs.jsonl')
const obsRows = (env: Env): ToolfaceCacheObsRow[] =>
  existsSync(obsFile(env))
    ? readFileSync(obsFile(env), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as ToolfaceCacheObsRow)
    : []
const toolsFp = (body: Record<string, unknown>): string => JSON.stringify(body['tools'])
const toolNames = (body: Record<string, unknown>): string[] => (body['tools'] as Array<{ name: string }>).map((t) => t.name)

test('AT1-1 稳定性断言（核心）：无 toolface/change 的连续请求 tools / system 逐字节一致；tools 无断点、system 单块 ephemeral；摘挂后 tools 变并再稳定', async () => {
  const env = await setupEnv('stab', true)
  try {
    const t1 = await sendTurn(env, '一')
    const t2 = await sendTurn(env, '二')
    const t3 = await sendTurn(env, '三')
    assert.deepEqual(env.gw.urls(), ['/v1/messages', '/v1/messages', '/v1/messages'], 'anthropic 形路径（{baseUrl}/v1/messages）')
    assert.equal(changes(env).length, 0, '前置：三回合无工具面变更')
    assert.equal(toolsFp(t1.body), toolsFp(t2.body), 'tools 声明数组逐字节一致（请求 1 = 2）')
    assert.equal(toolsFp(t2.body), toolsFp(t3.body), 'tools 声明数组逐字节一致（请求 2 = 3）')
    assert.equal(JSON.stringify(t1.body['system']), JSON.stringify(t3.body['system']), 'system 锚点逐字节一致（D-48 P1）')
    const tools = t1.body['tools'] as Array<Record<string, unknown>>
    assert.ok(tools.length > 3, '工具面非空（builtin 在场）')
    for (const t of tools) {
      assert.deepEqual(Object.keys(t).sort(), ['description', 'input_schema', 'name'], 'tools 条目只含 name/description/input_schema——无 cache_control（tools 在 system 断点之前、自身无断点 = 前缀第一段）')
    }
    assert.equal(toolsFp(t1.body).includes('cache_control'), false, 'tools 段零 cache_control')
    const system = t1.body['system'] as Array<Record<string, unknown>>
    assert.equal(system.length, 1, 'system 单块')
    assert.deepEqual(system[0]!['cache_control'], { type: 'ephemeral' }, 'system 挂 ephemeral 断点（D-48 P1）——所缓存前缀 = [tools + system]')
    assert.ok(toolNames(t1.body).includes('knowledge_read'), '前置：开关开着 knowledge_read 在面上')
    // 摘挂 = tools 变（前缀击穿的构造性事实：出站 tools 段字节变了）；其后再次稳定
    await toggle(env, false)
    assert.equal(changes(env).length, 1)
    const t4 = await sendTurn(env, '四')
    const t5 = await sendTurn(env, '五')
    assert.notEqual(toolsFp(t3.body), toolsFp(t4.body), '摘挂后 tools 数组变（= 缓存前缀失效事件）')
    assert.equal(toolNames(t4.body).includes('knowledge_read'), false, 'knowledge_read 已出面')
    assert.equal(toolNames(t5.body).includes('knowledge_read'), false)
    assert.equal(toolsFp(t4.body), toolsFp(t5.body), '摘挂后的新面再次稳定（请求 4 = 5）')
    assert.equal(JSON.stringify(t4.body['system']), JSON.stringify(t5.body['system']), 'system 不随摘挂变')
    assert.equal(obsRows(env).length, 1, '摘挂一次 = 观测行一行（AT1-2 详判）')
  } finally {
    await env.close()
  }
})

test('AT1-2 观测行关联（核心）：changeSeq 锚 toolface/change、baseline = 变更前 usage、next = 变更后首次 usage、rebuilt；零内容；不进链不进投影', async () => {
  const env = await setupEnv('obs', true)
  try {
    env.gw.usagePlan.push({ read: 900, creation: 40, input: 30, output: 5 }, { read: 0, creation: 1500, input: 20, output: 7 })
    assert.equal(obsRows(env).length, 0, '前置：无变更 = 无行、无文件')
    assert.equal(existsSync(obsFile(env)), false)
    await sendTurn(env, '一')
    await toggle(env, false)
    const c = changes(env).at(-1)!
    assert.equal(c.kind, 'system')
    await sendTurn(env, '二')
    const u = usages(env)
    assert.equal(u.length, 2)
    assert.deepEqual([u[0]!.cacheRead, u[0]!.cacheCreation], [900, 40], '前置：usage 读数按网关计划落链')
    assert.deepEqual([u[1]!.cacheRead, u[1]!.cacheCreation], [0, 1500])
    const rows = obsRows(env)
    assert.equal(rows.length, 1)
    const r = rows[0]!
    assert.equal(r.version, 1)
    assert.equal(r.sessionId, env.sess.sessionId)
    assert.equal(r.changeSeq, c.seq, '行锚定触发它的 toolface/change')
    assert.equal(r.source, 'knowledge-tool')
    assert.deepEqual([r.added, r.removed], [0, 1], '计数：摘 1')
    assert.equal(r.face, toolNames(env.gw.bodies()[1]!).length, 'face 计数 = 变更后模型可见面规模')
    assert.deepEqual(r.baseline, { usageSeq: u[0]!.seq, input: 30, cacheRead: 900, cacheCreation: 40 }, 'baseline = 变更前最近一次 usage')
    assert.deepEqual(r.next, { usageSeq: u[1]!.seq, input: 20, cacheRead: 0, cacheCreation: 1500, output: 7 }, 'next = 变更后发起的首个请求 usage（缓存重建读数）')
    assert.equal(r.rebuilt, true, '双信号：读数 cacheCreation 升（1500 > 40）且 read 掉 0 → 缓存重建')
    assert.equal(typeof r.ts, 'number')
    // 零内容：工具名 / 描述 / spec / 提示词一概不进
    const raw = JSON.stringify(r)
    assert.equal(raw.includes('knowledge_read'), false, '行内无工具名')
    assert.equal(raw.includes('问'), false, '行内无用户内容')
    // 不进链：链上没有观测行事件；toolface/change 本身仍是对象 payload（F7 口径不变）
    assert.equal(eventsOf(env).some((e) => JSON.stringify(e.payload ?? '').includes('cacheCreation') && e.kind === 'system'), false, '观测行不落链')
    assert.equal(typeof c.payload, 'object')
    assert.equal(env.pushes.some((m) => JSON.stringify(m).includes('rebuilt')), false, '观测行不进任何推送面（不上屏）')
  } finally {
    await env.close()
  }
})

test('AT1-3 在途摘挂不误归：请求在途时摘挂 → 该请求的 usage 只更新基线不出行；其后发起的首个请求 usage 出行', async () => {
  const env = await setupEnv('inflight', true)
  try {
    env.gw.usagePlan.push({ read: 800, creation: 30 }, { read: 0, creation: 1200 })
    const held = env.gw.holdNextRequest()
    const before = env.gw.bodies().length
    const sent = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '在途' })) as { turnId: string }
    await held.arrived
    await toggle(env, false) // 请求 1 已按旧工具面出站——此刻摘挂
    assert.equal(changes(env).length, 1)
    held.release()
    await waitTurnEnd(env, sent.turnId, before)
    assert.equal(usages(env).length, 1, '在途请求的 usage 已落链')
    assert.equal(existsSync(obsFile(env)), false, '在途请求的 usage 不归因——零行零文件')
    await sendTurn(env, '下一')
    const u = usages(env)
    const rows = obsRows(env)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.changeSeq, changes(env).at(-1)!.seq)
    assert.deepEqual(rows[0]!.baseline, { usageSeq: u[0]!.seq, input: 50, cacheRead: 800, cacheCreation: 30 }, '基线 = 在途请求的 usage（它才是归因请求之前最近一次读数）')
    assert.deepEqual(rows[0]!.next, { usageSeq: u[1]!.seq, input: 50, cacheRead: 0, cacheCreation: 1200, output: 3 })
    assert.equal(rows[0]!.rebuilt, true)
  } finally {
    await env.close()
  }
})

test('AT1-2b 自动前缀缓存网关形态（真网关读数同形——creation 恒 0）：摘挂后 read 不降 = rebuilt false；read 掉 0 = rebuilt true（第二信号）；基线无缓存活动 = null', async () => {
  const env = await setupEnv('autocache', true)
  try {
    // 回环复刻 2027-01-02 tokenhub/deepseek-flash 探针读数形态：creation 恒 0、read 按前缀量化
    env.gw.usagePlan.push({ read: 3584, creation: 0 }, { read: 3584, creation: 0 }, { read: 0, creation: 0 }, { read: 0, creation: 0 })
    await sendTurn(env, '一')
    await toggle(env, false) // 摘挂后前缀未击穿（该网关上工具不在缓存前缀的 system 段之前）
    await sendTurn(env, '二')
    const r1 = obsRows(env).at(-1)!
    assert.equal(r1.rebuilt, false, 'creation 未升、read 未掉 = 未重建（不误报）')
    await toggle(env, true)
    await sendTurn(env, '三')
    const r2 = obsRows(env).at(-1)!
    assert.equal(r2.rebuilt, true, '基线 read 3584 > 0 且读数 read 0 → 第二信号判重建（自动前缀缓存网关的击穿形态）')
    assert.equal(r2.next.cacheCreation, 0, 'creation 恒 0 也能判——双信号的意义')
    await toggle(env, false)
    await sendTurn(env, '四')
    const r3 = obsRows(env).at(-1)!
    assert.equal(r3.rebuilt, null, '基线 read 0 / creation 0 且读数无创建 = 无从判断（null，不误判 false）')
  } finally {
    await env.close()
  }
})

test('AT1-4 off 连坐：CAR_LLM_PROMPT_CACHE=off → system 纯字符串（内核同开关）+ 摘挂后零文件零行；toolface/change 留痕不受影响', async () => {
  const env = await setupEnv('off', true)
  const prev = process.env.CAR_LLM_PROMPT_CACHE
  process.env.CAR_LLM_PROMPT_CACHE = 'off'
  try {
    assert.equal(promptCacheObservationOff(), true, '连坐开关与内核同一 env 源')
    const t1 = await sendTurn(env, '一')
    assert.equal(typeof t1.body['system'], 'string', '内核关缓存：system 以纯字符串出站、无断点（promptCacheOff）')
    await toggle(env, false)
    assert.equal(changes(env).length, 1, 'F7 留痕不受连坐影响（只关观测）')
    await sendTurn(env, '二')
    assert.equal(usages(env).length, 2, 'usage 事实照常落链（计量不受影响）')
    assert.equal(existsSync(obsFile(env)), false, '零残留：不建文件')
    assert.equal(readdirSync(env.userData).some((f) => f.startsWith('toolface-cache-obs')), false, '零残留：无临时文件')
  } finally {
    if (prev === undefined) delete process.env.CAR_LLM_PROMPT_CACHE
    else process.env.CAR_LLM_PROMPT_CACHE = prev
    await env.close()
  }
})

test('AT1-5 一变更一行：两次请求之间连摘两刀 → 同一 usage 出两行（各引各的 changeSeq、读数相同）', async () => {
  const env = await setupEnv('two', true)
  try {
    env.gw.usagePlan.push({ read: 600, creation: 10 }, { read: 0, creation: 900 })
    await sendTurn(env, '一')
    await toggle(env, false)
    await toggle(env, true)
    const cs = changes(env)
    assert.equal(cs.length, 2, '两刀各落一条 toolface/change')
    await sendTurn(env, '二')
    const rows = obsRows(env)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((r) => [r.changeSeq, r.added, r.removed]), [[cs[0]!.seq, 0, 1], [cs[1]!.seq, 1, 0]])
    assert.deepEqual(rows[0]!.next, rows[1]!.next, '同一 usage 读数')
    assert.deepEqual(rows[0]!.baseline, rows[1]!.baseline)
    assert.equal(rows[0]!.rebuilt, true)
  } finally {
    await env.close()
  }
})

test('AT1-6 基线缺席不判：首个请求前摘挂 → baseline null / rebuilt null；读数 ≤ 基线 → rebuilt false', async () => {
  const env = await setupEnv('nobase', false)
  try {
    env.gw.usagePlan.push({ read: 0, creation: 200 }, { read: 0, creation: 100 }, { read: 0, creation: 100 })
    await toggle(env, true) // 会话首个请求之前：无基线
    await sendTurn(env, '一')
    const r1 = obsRows(env).at(-1)!
    assert.equal(r1.baseline, null)
    assert.equal(r1.rebuilt, null, '基线缺席 = 不判')
    assert.deepEqual([r1.added, r1.removed], [1, 0])
    await toggle(env, false)
    await sendTurn(env, '二')
    const r2 = obsRows(env).at(-1)!
    assert.equal(r2.rebuilt, false, '读数 100 ≤ 基线 200 = 未重建')
    assert.equal(r2.baseline!.usageSeq, usages(env)[0]!.seq)
  } finally {
    await env.close()
  }
})

test('AT1-7 旁车存储纯函数：懒建文件 / 追加 / 坏行跳过 / 行数上限整写留尾 / 写失败不抛', () => {
  const dir = mkdtempSync(join(tmpdir(), 'car-zb80-store-'))
  const store = createToolfaceCacheObsStore(dir, { maxRows: 5, keepRows: 3 })
  const file = join(dir, 'toolface-cache-obs.jsonl')
  assert.equal(existsSync(file), false, '懒建：首条之前无文件')
  assert.deepEqual(store.list(), [])
  const row = (seq: number): ToolfaceCacheObsRow => ({
    version: 1, ts: seq, sessionId: 's1', changeSeq: seq, source: 'knowledge-tool', added: 0, removed: 1, face: 10, hidden: 0, baseline: null,
    next: { usageSeq: seq + 100, cacheRead: 0, cacheCreation: 9, input: 1, output: 1 }, rebuilt: null,
  })
  for (let i = 1; i <= 5; i++) store.append(row(i))
  assert.deepEqual(store.list().map((r) => r.changeSeq), [1, 2, 3, 4, 5])
  store.append(row(6))
  assert.deepEqual(store.list().map((r) => r.changeSeq), [4, 5, 6], '超限（5）整写只留末 3 行')
  assert.equal(existsSync(file + '.tmp'), false, '整写后无临时文件残留')
  appendFileSync(file, 'not json\n{"version":9}\n', 'utf8')
  assert.deepEqual(store.list().map((r) => r.changeSeq), [4, 5, 6], '坏行 / 异版本行读入跳过（诊断面不 fail）')
  // 写失败不抛：userData 路径是个文件 → mkdir 失败 → 只报 stderr
  const blocked = join(dir, 'blocked')
  writeFileSync(blocked, 'x', 'utf8')
  const bad = createToolfaceCacheObsStore(blocked)
  assert.doesNotThrow(() => bad.append(row(1)))
  assert.deepEqual(bad.list(), [])
  // 缺省上限
  assert.equal(TOOLFACE_CACHE_OBS_MAX_ROWS, 1000)
  assert.equal(TOOLFACE_CACHE_OBS_KEEP_ROWS, 500)
  // 连坐开关精确匹配（与内核 promptCacheOff 同式）
  assert.equal(promptCacheObservationOff({ CAR_LLM_PROMPT_CACHE: 'off' }), true)
  assert.equal(promptCacheObservationOff({ CAR_LLM_PROMPT_CACHE: 'OFF' }), false)
  assert.equal(promptCacheObservationOff({}), false)
  // 结算纯函数：rebuilt 双信号四态（基线缺席 null / 升 creation true / read 掉 0 true / 无活动 null / 其余 false）
  const pending: ToolfaceCachePending = { ts: 7, changeSeq: 3, source: 'knowledge-tool', added: 1, removed: 0, face: 11, hidden: 0, baseline: null, requestToken: 1 }
  const next = { usageSeq: 9, input: 1, cacheRead: 0, cacheCreation: 5, output: 1 }
  assert.equal(deriveToolfaceCacheObsRow('s', pending, next).rebuilt, null, '基线缺席 = 不判')
  assert.equal(cacheRebuiltAfterChange({ usageSeq: 4, input: 1, cacheRead: 0, cacheCreation: 5 }, { usageSeq: 9, input: 1, cacheRead: 0, cacheCreation: 5 }), false, 'creation 相等且基线 read 0 = 未重建')
  assert.equal(cacheRebuiltAfterChange({ usageSeq: 4, input: 1, cacheRead: 9, cacheCreation: 5 }, { usageSeq: 9, input: 1, cacheRead: 0, cacheCreation: 5 }), true, '信号②：基线 read > 0 且读数 read 0')
  assert.equal(cacheRebuiltAfterChange({ usageSeq: 4, input: 1, cacheRead: 9, cacheCreation: 4 }, { usageSeq: 9, input: 1, cacheRead: 9, cacheCreation: 5 }), true, '信号①：creation 升')
  assert.equal(cacheRebuiltAfterChange({ usageSeq: 4, input: 1, cacheRead: 0, cacheCreation: 0 }, { usageSeq: 9, input: 1, cacheRead: 0, cacheCreation: 0 }), null, '基线无缓存活动 + 读数无创建 = 无从判断')
  assert.equal(cacheRebuiltAfterChange({ usageSeq: 4, input: 1, cacheRead: 3584, cacheCreation: 0 }, { usageSeq: 9, input: 1, cacheRead: 3584, cacheCreation: 0 }), false, '真网关形态：摘挂后 read 不降 = 未重建')
  assert.deepEqual(deriveToolfaceCacheObsRow('s', pending, next).baseline, null)
})

test('AT1-8 静态门：service 把落点注入句柄 deps；渲染层与 IPC 契约零引用（不上屏、不进 IPC）', () => {
  // 行尾归一后匹配（宿主源码为 CRLF）
  const service = readFileSync(new URL('../src/host-core/service.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(service, /const toolfaceCacheObs = createToolfaceCacheObsStore\(opts\.userDataDir\)/, '落点 = 单例旁车 store（userData 根）')
  assert.match(service, /userDataDir: opts\.userDataDir,\n\s*\/\/ AT-1[^\n]*\n\s*toolfaceCacheObs,\n/, 'depsFor 注入句柄 deps')
  const handle = readFileSync(new URL('../src/host-core/session-handle.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.match(handle, /if \(e\.kind === 'usage'\) this\.settleToolfaceCacheObs\(e\)/, 'usage 落链 = 结算点（只读链）')
  assert.equal(/log\.append\([^)]*cache/i.test(handle), false, '观测行不落链')
  const rendererDir = fileURLToPath(new URL('../src/renderer', import.meta.url))
  for (const f of readdirSync(rendererDir)) {
    if (!/\.(tsx?|css)$/.test(f)) continue
    assert.equal(readFileSync(join(rendererDir, f), 'utf8').includes('toolface-cache-obs'), false, '渲染层零引用：' + f)
  }
  const contract = readFileSync(new URL('../src/shared/ipc-contract.ts', import.meta.url), 'utf8')
  assert.equal(contract.includes('toolface-cache-obs'), false, 'IPC 契约零引用')
  assert.equal(contract.includes('toolfaceCacheObs'), false, 'IPC 契约零引用')
})
