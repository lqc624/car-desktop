/**
 * zptc · 0.14.0 Q-D1 第二步桌面消费（Z-3 类型化声明档 + ptc 型子链 REPL；D-QD1-1~8，内核 1.27.0）
 *
 * 判据：
 *  - 类型化声明档：spawn 无 type = readonly 缺省档（现行为零变化——子面白名单恰 fs_read）；
 *    spawn type='ptc' = 子面白名单 fs_read + run_code（REPL 绑定实例）+ 叙事 subagentType 落链
 *    （判别符 type 键不可占——F4 投影面纪律）；未知 type fail-visible（CAR-E-SUBAGENT-TYPE）；
 *  - ptc 型 REPL 真跑：跨调用绑定续写（调用 1 定义 const → 调用 2 引用——子链 run_code 同名绑定）
 *    + inspect-only（printed 面结果）；
 *  - 生命周期：join → release → 后续 run_code 调用拒（repl-released）；
 *  - 走宿主门（D-QD1-5）：ptc 型子链 run_code = write 侧效应 → 人审门弹卡父会话（pending 推送 +
 *    decision 落子链）——**0.36.1（清单 C12）起成立**：此前 run_code 无 path，被子链规则面以「缺 path」
 *    判拒、到不了人审门；现对无 path 且非文件类的调用跳过规则面，落到父策略 / grant / 人审门（ZPTC-3 / ZPTC-5）；
 *  - 程序内子调用逐次过门：REPL 程序体 await tools.fs_read → bridge 重入 childAuthorize（规则面
 *    allow 直判落子链）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSessionLog } from '@lqc123qwe/car-runtime'
import { createHostService, type HostService, type PushMessage } from '../src/host-core/service.ts'
import { resolveSubagentType, SUBAGENT_TYPES } from '../src/host-core/subagentTypes.ts'
import type { SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { ChildModelFnOpts } from '../src/host-core/subagent.ts'
import type { HostModelFn, HostModelStep } from '../src/host-core/types.ts'

function tmpDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `car-zptc-${label}-`))
}

function emitAssistant(h: SessionHandle, s: HostModelStep): HostModelStep {
  if (typeof s.text === 'string' && s.text.length > 0) {
    h.log.append('model', 'assistant', h.currentTurnId(), s.text)
  }
  return s
}

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
}

/** 子模型脚本步骤（0.36.1 C12：ptc 档真调 run_code 用） */
interface ChildStep {
  tool?: string
  args?: Record<string, unknown>
  text?: string
  /** 工具调用前执行的钩子（例如运行中切父会话策略） */
  before?: () => Promise<void> | void
}

interface EnvOpts {
  /** 按子会话 id（spawn 的 id 参数）索引的子模型脚本；缺省 = 「子结论：默认完成」 */
  childScripts?: Record<string, ChildStep[]>
}

/** 脚本形态：每次模型调用依序回放一步（toolCall 单调用；脚本尽 = done）——同一回合内可连发多步（spawn → join） */
async function makeEnv(script: Array<{ tool: string; args: Record<string, unknown> } | { done: string }>, opts: EnvOpts = {}): Promise<Env> {
  const userData = tmpDir('ud')
  const root = tmpDir('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({
    userDataDir: userData,
    modelFnOverride: (h: SessionHandle) => {
      let i = 0
      return async (): Promise<HostModelStep> => {
        const step = script[i++]
        if (step && 'tool' in step) {
          const t = h.currentTurnId()
          return { stopReason: 'toolUse', toolCalls: [{ id: 'c-' + t + ':' + i, tool: step.tool, args: step.args }] }
        }
        return emitAssistant(h, { stopReason: 'stop', text: 'done' })
      }
    },
    childModelFnOverride: (o: ChildModelFnOpts): HostModelFn => {
      const steps = opts.childScripts?.[o.log.sessionId] ?? [{ text: '子结论：默认完成' }]
      let i = 0
      return async (): Promise<HostModelStep> => {
        const s = steps[i++] ?? { text: '子结论：完成' }
        if (s.before) await s.before()
        if (s.tool) return { stopReason: 'toolUse', toolCalls: [{ id: 'ck-' + i, tool: s.tool, args: s.args ?? {} }] }
        const text = s.text ?? ''
        if (text.length > 0) o.log.append('model', 'assistant', 'T1', text)
        return { stopReason: 'stop', text, secretsRedacted: 0 }
      }
    },
  })
  const pushes: PushMessage[] = []
  svc.onPush((m) => {
    pushes.push(m)
    // 人审自动应答（k2 同款——spawn/run_code 走宿主门弹卡即 once 放行）
    if (m.topic === 'push:authz-pending') {
      const p = m.payload as Record<string, unknown>
      // 延迟应答（push 同步期内 waiter 尚未注册——emit→respond 竞态；30ms 后 waiter 已在册）
      setTimeout(() => { void svc.dispatch('authz:respond', { workspaceId: ws?.id, sessionId: sess?.sessionId, requestId: p['requestId'], decision: 'once' }).catch(() => {}) }, 30)
    }
  })
  const ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  const sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, pushes }
}

function eventsOf(env: Env): SessionEventDTO[] {
  return env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
}
function pendingsOf(env: Env): Array<Record<string, unknown>> {
  return env.pushes.filter((m) => m.topic === 'push:authz-pending').map((m) => m.payload as Record<string, unknown>)
}
/** 子链事件（直读子链文件——子链授权决策审计落子链） */
function chainEvents(file: string): Array<Record<string, unknown>> {
  const loaded = loadSessionLog(file)
  assert.equal(loaded.brokenAt, null, `链 ${file} 哈希链必须完整`)
  return loaded.log.events as unknown as Array<Record<string, unknown>>
}
/** 某 callId 的最后一条 toolResult（成功 = result 对象；失败 = { __error }） */
function lastToolResult(events: Array<Record<string, unknown>>, callId: string): Record<string, unknown> {
  const rows = events
    .filter((e) => e['kind'] === 'toolResult' && ((e['payload'] as Record<string, unknown> | undefined)?.['id'] ?? '') === callId)
    .map((e) => {
      const p = e['payload'] as Record<string, unknown>
      if (p['result'] && typeof p['result'] === 'object') return p['result'] as Record<string, unknown>
      return { __error: p['error'] !== undefined ? p['error'] : JSON.stringify(p) }
    })
  return rows.at(-1) ?? {}
}
/** 子链授权留痕（turnId 以 authz: 起头的 turnEnd） */
function authzTraces(events: Array<Record<string, unknown>>): Array<{ turnId: string; p: Record<string, unknown>; reason: string }> {
  return events
    .filter((e) => e['kind'] === 'turnEnd' && String(e['turnId']).startsWith('authz:'))
    .map((e) => ({ turnId: String(e['turnId']), p: e['payload'] as Record<string, unknown>, reason: String((e['meta'] as Record<string, unknown> | null)?.['reason'] ?? '') }))
}
async function waitForTurnEnd(env: Env, turnId: string, timeoutMs = 8000): Promise<SessionEventDTO> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const e = eventsOf(env).find((x) => x.kind === 'turnEnd' && x.turnId === turnId)
    if (e) return e
    if (Date.now() > deadline) throw new Error(`waitForTurnEnd 超时（${turnId}）`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('ZPTC-1 类型注册表：readonly 缺省档（toolface 恰 fs_read）+ ptc 档（fs_read+run_code）+ visual 档（shot_read，0.16.0）+ knowledge 档（0.36.0 LX-5 声明档）+ verifier 档（VB 批 fs_read+shot_read，VB2 批二 + verify_read）+ 未知 fail-visible', () => {
  assert.deepEqual([...SUBAGENT_TYPES.map((t) => t.id)], ['readonly', 'ptc', 'visual', 'knowledge', 'verifier'])
  assert.equal(resolveSubagentType().id, 'readonly', '缺省 = readonly（现行为零变化）')
  assert.deepEqual([...resolveSubagentType('readonly').toolface], ['fs_read'])
  assert.deepEqual([...resolveSubagentType('ptc').toolface], ['fs_read', 'run_code'])
  assert.deepEqual([...resolveSubagentType('visual').toolface], ['shot_read'], 'visual 判定档恰 shot_read（B-3/D-VB3-1）')
  assert.deepEqual([...resolveSubagentType('knowledge').toolface], ['fs_read', 'knowledge_read'], 'knowledge 声明档（0.36.0 LX-5——显式 opt-in，默认白名单仍 fs_read）')
  assert.deepEqual([...resolveSubagentType('verifier').toolface], ['fs_read', 'shot_read', 'verify_read'], 'verifier 声明档（VB 批 Q-VB-2 案 A——只读核验，结构性无写 / 无 shell / 无 run_code；VB2 批二 + verify_read 受管证据读面）')
  assert.throws(() => resolveSubagentType('explorer'), /CAR-E-SUBAGENT-TYPE/, '未知类型 fail-visible')
})

test('ZPTC-2 spawn 缺省 = readonly 零变化（子面白名单恰 fs_read + 无 subagentType 键）', async () => {
  const env = await makeEnv([{ tool: 'subagent_spawn', args: { task: 'readonly 调研' } }])
  const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: 'spawn r' })) as { turnId: string }
  await waitForTurnEnd(env, t.turnId)
  const spawnEv = eventsOf(env).find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'subagent/spawn')
  assert.ok(spawnEv)
  const p = spawnEv!.payload as Record<string, unknown>
  assert.deepEqual(p['whitelist'], ['fs_read'], 'readonly 白名单恰 fs_read')
  assert.equal('subagentType' in p, false, '缺省档不落 subagentType 键（字节兼容 K2 形态）')
  const childId = String(p['subagentId'])
  const childFile = join(env.root, '.car', 'sessions', childId + '.jsonl')
  assert.ok(existsSync(childFile))
  assert.ok(readFileSync(childFile, 'utf8').includes('"whitelist":["fs_read"]'), '子链 session-start 白名单 fs_read')
})

test('ZPTC-3 ptc 型：REPL 跨调用绑定续写 + inspect-only + 走宿主门（run_code 弹卡父会话 → 批准后执行 → 决策落子链）', async () => {
  const env = await makeEnv(
    [
      { tool: 'subagent_spawn', args: { task: 'ptc 计算', type: 'ptc', id: 'SA-fixed-1' } },
      { tool: 'subagent_join', args: { id: 'SA-fixed-1' } },
    ],
    {
      childScripts: {
        'SA-fixed-1': [
          // ck-1：定义绑定；末表达式丢弃（inspect-only 输出契约）
          { tool: 'run_code', args: { code: 'const x = 21\nx * 2', description: '定义绑定，末表达式丢弃' } },
          // ck-2：引用上一步绑定并显式打印
          { tool: 'run_code', args: { code: 'console.log(x + 1)', description: '引用上一步绑定并打印' } },
          { text: '子结论：42' },
        ],
      },
    },
  )
  try {
    const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '派 ptc 子代理' })) as { turnId: string }
    // join 等子链收口 → 父回合结束时子链已跑完
    await waitForTurnEnd(env, t.turnId)
    // 父链 spawn 叙事 + subagentType 落链
    const spawnEv = eventsOf(env).find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'subagent/spawn')
    assert.ok(spawnEv, 'spawn 叙事落链')
    assert.equal((spawnEv!.payload as Record<string, unknown>)['subagentType'], 'ptc', 'subagentType 落链（判别符 type 键不占——F4 纪律）')
    assert.deepEqual((spawnEv!.payload as Record<string, unknown>)['whitelist'], ['fs_read', 'run_code'])

    // 0.36.1（清单 C12）：run_code 无 path、非文件类 → 不进文件规则面，弹卡在父会话（每次调用一张——once 放行不留 grant）
    const runPendings = pendingsOf(env).filter((p) => p['tool'] === 'run_code')
    assert.equal(runPendings.length, 2, '两次 run_code 各弹一张卡')
    for (const p of runPendings) {
      assert.equal(p['sessionId'], env.sess.sessionId, '弹卡在父会话（人审门归属父）')
      assert.equal(p['capability'], 'fs-write', 'run_code = write 侧效应（T-22 最高约束——不再沿用读取面的 fs-read）')
      assert.ok(String(p['resource']).includes('"description"'), 'resource = 参数 JSON（给用户看的执行内容）')
      assert.match(String(p['requestId']), /^SA-fixed-1:T1:run_code:ck-\d$/, 'requestId 内嵌子 id 路由')
    }
    const child = chainEvents(join(env.root, '.car', 'sessions', 'SA-fixed-1.jsonl'))
    const traces = authzTraces(child)
    assert.equal(traces.length, 2, '子链恰两条授权留痕')
    for (const a of traces) {
      assert.match(a.turnId, /^authz:SA-fixed-1:T1:run_code:ck-\d$/, '人审门形态的留痕 id')
      assert.equal(a.p['decision'], 'APPROVED')
      assert.equal(a.p['decidedBy'], 'user', '用户实答批准')
      assert.equal(a.reason, 'user approved within timeout')
    }
    assert.equal(child.filter((e) => e['kind'] === 'turnEnd' && String(e['turnId']).includes(':rule:')).length, 0, 'run_code 不进文件规则面（旧缺陷 = rule 面以缺 path 判拒）')
    // 批准后执行：ck-1 末表达式丢弃（printed 空串 + discarded 标注）；ck-2 引用 x → 打印 22（REPL 跨调用绑定续写）
    const r1 = lastToolResult(child, 'ck-1')
    assert.equal(r1['ok'], true, 'ck-1 执行成功（非 authorization-denied）')
    assert.equal(r1['printed'], '', 'inspect-only：末表达式丢弃，无输出')
    assert.equal(r1['discarded'], true, 'inspect-only：丢弃标注')
    assert.deepEqual(r1['bindings'], ['x'], '绑定 x 已建立')
    const r2 = lastToolResult(child, 'ck-2')
    assert.equal(r2['ok'], true, 'ck-2 执行成功')
    assert.equal(r2['printed'], '22\n', '跨调用绑定续写：x 仍是 21')
    assert.deepEqual(r2['bindings'], ['x'], '结果形态不因本修改变')
  } finally {
    env.svc.dispose()
  }
})

test('ZPTC-4 未知 type fail-visible（工具错误结果交回模型 + 父链无子链创建）', async () => {
  const env = await makeEnv([
    { tool: 'subagent_spawn', args: { task: 'x', type: 'explorer' } },
  ])
  const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: 'spawn x' })) as { turnId: string }
  await waitForTurnEnd(env, t.turnId)
  const errs = eventsOf(env).filter((e) => e.kind === 'toolResult').map((e) => e.payload as Record<string, unknown>)
  assert.ok(errs.some((p) => String(p['result'] ?? p['error'] ?? '').includes('CAR-E-SUBAGENT-TYPE') || JSON.stringify(p).includes('CAR-E-SUBAGENT-TYPE')), '未知类型错误交回模型')
  const spawnEv = eventsOf(env).find((e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'subagent/spawn')
  assert.equal(spawnEv, undefined, '未知类型零子链创建（fail-visible 无半包）')
})

test('ZPTC-5 父会话策略「会话内放行」（0.36.1 · 清单 C12）：run_code 免审放行（policy 直判落子链，零弹卡）', async () => {
  const env = await makeEnv(
    [
      { tool: 'subagent_spawn', args: { task: 'ptc 计算', type: 'ptc', id: 'SA-fixed-2' } },
      { tool: 'subagent_join', args: { id: 'SA-fixed-2' } },
    ],
    {
      childScripts: {
        'SA-fixed-2': [
          { tool: 'run_code', args: { code: 'console.log(7 * 6)', description: '打印 42' } }, // ck-1
          { text: '子结论：42' },
        ],
      },
    },
  )
  try {
    await env.svc.dispatch('session:set-policy', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, policy: 'session' })
    const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '派 ptc 子代理（会话内放行）' })) as { turnId: string }
    await waitForTurnEnd(env, t.turnId)
    assert.equal(pendingsOf(env).filter((p) => p['tool'] === 'run_code').length, 0, '会话内放行 = run_code 零弹卡')
    const child = chainEvents(join(env.root, '.car', 'sessions', 'SA-fixed-2.jsonl'))
    const traces = authzTraces(child)
    assert.equal(traces.length, 1, '子链恰一条授权留痕')
    assert.equal(traces[0]!.turnId, 'authz:SA-fixed-2:policy-session:run_code:ck-1', '父会话策略直判形态的留痕 id')
    assert.equal(traces[0]!.p['decision'], 'APPROVED')
    assert.equal(traces[0]!.p['decidedBy'], 'policy')
    assert.ok(traces[0]!.reason.startsWith('session policy grant (always-allow): '), 'reason 标明是会话策略放行')
    const r = lastToolResult(child, 'ck-1')
    assert.equal(r['ok'], true, '批准后执行')
    assert.match(String(r['printed']), /42/)
  } finally {
    env.svc.dispose()
  }
})

test('ZPTC-6 子链运行中父会话切「只读」（0.36.1 · 清单 C12）：下一次 run_code 被拒（session-policy:readonly deny run_code）', async () => {
  let svcRef: HostService | null = null
  let wsId = ''
  let sid = ''
  const env = await makeEnv(
    [
      { tool: 'subagent_spawn', args: { task: 'ptc 计算 + 中途切只读', type: 'ptc', id: 'SA-fixed-3' } },
      { tool: 'subagent_join', args: { id: 'SA-fixed-3' } },
    ],
    {
      childScripts: {
        'SA-fixed-3': [
          { tool: 'run_code', args: { code: 'console.log(1)', description: '切只读前' } }, // ck-1：默认策略 → 弹卡 once 放行
          {
            before: async () => {
              await svcRef!.dispatch('session:set-policy', { workspaceId: wsId, sessionId: sid, policy: 'readonly' })
            },
            tool: 'run_code',
            args: { code: 'console.log(2)', description: '切只读后' }, // ck-2：父会话已只读 → DENIED
          },
          { tool: 'fs_read', args: { path: 'car.config.ts' } }, // ck-3：只读不拦读取——规则面 / 人审门照常
          { text: '子结论：第二次被拒' },
        ],
      },
    },
  )
  try {
    svcRef = env.svc
    wsId = env.ws.id
    sid = env.sess.sessionId
    const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: '派 ptc 子代理' })) as { turnId: string }
    await waitForTurnEnd(env, t.turnId)
    const child = chainEvents(join(env.root, '.car', 'sessions', 'SA-fixed-3.jsonl'))
    const r1 = lastToolResult(child, 'ck-1')
    assert.equal(r1['ok'], true, '切只读前放行成功')
    const r2 = lastToolResult(child, 'ck-2')
    assert.match(JSON.stringify(r2), /authorization-denied/, '切只读后被拒')
    const traces = authzTraces(child)
    assert.deepEqual(
      traces.filter((a) => a.turnId.includes(':run_code:')).map((a) => [a.turnId, a.p['decision'], a.p['decidedBy']]),
      [
        ['authz:SA-fixed-3:T1:run_code:ck-1', 'APPROVED', 'user'],
        ['authz:SA-fixed-3:policy-ro:run_code:ck-2', 'DENIED', 'policy'],
      ],
      '实时读父会话策略（非装配期快照）',
    )
    assert.equal(traces[1]!.reason, 'session-policy:readonly deny run_code')
    // 只读策略拦的是非读取类——fs_read 读取面不受影响（规则面 → 人审门照常，弹卡放行后读到内容）
    const ro = traces.filter((a) => a.turnId.includes(':fs_read:ck-3'))
    assert.equal(ro.length, 1, 'fs_read 留痕在链')
    assert.equal(ro[0]!.p['decision'], 'APPROVED', '只读策略不拦读取')
    assert.equal(ro[0]!.turnId.includes(':policy-ro:'), false, '不走只读拒绝分支')
    const r3 = lastToolResult(child, 'ck-3')
    assert.match(JSON.stringify(r3), /export default/, 'fs_read 读到工作区文件')
  } finally {
    env.svc.dispose()
  }
})
