/**
 * OR-A1 · 关窗保活（zb82；清单 H10 = Q-OR-1 裁「立项最小」——缺省关 + 托盘 + 优雅退出 + 重开附着；2027-01-02 用户令「开工」）
 *
 * 设计：《Orca多Agent开发环境借鉴与CAR立项方案-2026-12-30》§4.1.3 设计契约 + §4.1.5 验收 1~6。
 * 修的缺口：window-all-closed → app.quit 无条件——长任务（CR-1 连续执行）关窗即中断。
 *
 * 四层判据：
 *  - 纯决策（keepAlive.ts，零 electron）：window-all-closed 裁决 / 托盘图标 / phase 聚合 / 控制器编排（注入 deps）；
 *  - 优雅收口（shutdown.ts，纯逻辑可注入）：abort 在途 → 有界等待 turnEnd 落盘 → 级联 close；超时强制收口；
 *  - 设置存储（keepAliveStore.ts）：缺省关 / 原子写 / 损坏回退出厂值；
 *  - 宿主接线（createHostService dispatch host:shutdown）：空宿主零收口 / 真在途回合优雅收口（验收 3）/ 超时强制；
 *    + 静态门（IPC 全链 / main 生命周期接线 / 设置页 / 纯模块零 electron）。
 *
 * 红绿对拍：HEAD 上 keepAlive.ts / shutdown.ts / keepAliveStore.ts 不存在 → 整文件 ERR_MODULE_NOT_FOUND（纯红）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSessionLog } from '@lqc123qwe/car-runtime'
import { createKeepAliveStore, factoryKeepAliveSettings } from '../src/host-core/keepAliveStore.ts'
import { drainForShutdown, SHUTDOWN_DRAIN_TIMEOUT_MS, SHUTDOWN_POLL_MS, type DrainHandle } from '../src/host-core/shutdown.ts'
import { createHostService, type HostService } from '../src/host-core/service.ts'
import type { SessionHandle } from '../src/host-core/session-handle.ts'
import type { HostModelStep } from '../src/host-core/types.ts'
import {
  aggregateRunInFlight,
  createKeepAliveController,
  decideWindowAllClosed,
  trayIconFor,
  type HostState,
  type KeepAliveDeps,
  type TrayIcon,
} from '../src/main/keepAlive.ts'
import type { PushMessage, SessionEventDTO, SessionEventPush, WorkspaceInfo } from '../src/shared/ipc-contract.ts'

const tmp = (label: string): string => mkdtempSync(join(tmpdir(), `car-zb82-${label}-`))
const src = (p: string): string => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

// ———————— 纯决策：window-all-closed 裁决 ————————

test('A1-1 decideWindowAllClosed：缺省关 = 一律退出（空态零漂移）；保活态宿主未 exited = 不退出；宿主 exited = 退出', () => {
  for (const s of ['idle', 'starting', 'ready', 'exited'] as HostState[]) {
    assert.equal(decideWindowAllClosed({ keepAliveEnabled: false, hostState: s }), 'quit', `关闭态 ${s} = 退出（现状）`)
  }
  for (const s of ['idle', 'starting', 'ready'] as HostState[]) {
    assert.equal(decideWindowAllClosed({ keepAliveEnabled: true, hostState: s }), 'keep-alive', `保活态 ${s} = 不退出`)
  }
  assert.equal(decideWindowAllClosed({ keepAliveEnabled: true, hostState: 'exited' }), 'quit', '保活态但宿主已 exited = 退出（无可保活之物）')
})

test('A1-2 trayIconFor：宿主 ready 且有回合在跑 = running；其余一律 idle', () => {
  assert.equal(trayIconFor({ hostState: 'ready', runInFlight: true }), 'running')
  assert.equal(trayIconFor({ hostState: 'ready', runInFlight: false }), 'idle')
  for (const s of ['idle', 'starting', 'exited'] as HostState[]) {
    assert.equal(trayIconFor({ hostState: s, runInFlight: true }), 'idle', `${s} 即便有 phase 也 idle（宿主未 ready）`)
  }
})

test('A1-3 aggregateRunInFlight：任一非 idle/faulted = 在跑；空 / 全 idle/faulted = 空闲', () => {
  assert.equal(aggregateRunInFlight([]), false)
  assert.equal(aggregateRunInFlight(['idle', 'faulted', 'idle']), false)
  for (const p of ['running', 'waiting-authz', 'waiting-question']) {
    assert.equal(aggregateRunInFlight(['idle', p]), true, p)
  }
})

// ———————— 控制器编排（注入 deps） ————————

interface Fake {
  deps: KeepAliveDeps
  calls: string[]
  enabled: boolean
  state: HostState
  inFlight: boolean
  drainImpl: () => Promise<unknown>
  prevented: number
}
function fakeController(opts: { enabled?: boolean; state?: HostState; inFlight?: boolean; drainImpl?: () => Promise<unknown> } = {}): Fake {
  const f: Fake = {
    calls: [],
    enabled: opts.enabled ?? false,
    state: opts.state ?? 'ready',
    inFlight: opts.inFlight ?? false,
    drainImpl: opts.drainImpl ?? (async () => ({ aborted: 0, closed: 0, idle: true, timedOut: false })),
    prevented: 0,
    deps: null as unknown as KeepAliveDeps,
  }
  f.deps = {
    isEnabled: () => f.enabled,
    hostState: () => f.state,
    runInFlight: () => f.inFlight,
    drainHost: () => {
      f.calls.push('drain')
      return f.drainImpl()
    },
    quitApp: () => f.calls.push('quit'),
    ensureTray: (icon: TrayIcon) => f.calls.push('ensureTray:' + icon),
    setTrayIcon: (icon: TrayIcon) => f.calls.push('setTrayIcon:' + icon),
    destroyTray: () => f.calls.push('destroyTray'),
    openMainWindow: () => f.calls.push('openMainWindow'),
    onError: () => f.calls.push('onError'),
  }
  return f
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5))

test('A1-4 控制器·关闭态：window-all-closed 直接 quit、不创建托盘；before-quit 不拦截不 drain（零漂移）', async () => {
  const f = fakeController({ enabled: false })
  const c = createKeepAliveController(f.deps)
  c.onWindowAllClosed()
  assert.deepEqual(f.calls, ['quit'], '关闭态关窗 = 现状 quit，无托盘')
  f.calls.length = 0
  c.onBeforeQuit({ preventDefault: () => f.prevented++ })
  await tick()
  assert.equal(f.prevented, 0, '关闭态 before-quit 放行')
  assert.deepEqual(f.calls, [], '关闭态不 drain')
})

test('A1-5 控制器·保活态：window-all-closed 不 quit、创建托盘；宿主 exited 则 quit', () => {
  const f = fakeController({ enabled: true, state: 'ready', inFlight: true })
  const c = createKeepAliveController(f.deps)
  c.onWindowAllClosed()
  assert.deepEqual(f.calls, ['ensureTray:running'], '保活态关窗 = 托盘常驻（running 图标），不 quit')
  f.calls.length = 0
  f.state = 'exited'
  c.onWindowAllClosed()
  assert.deepEqual(f.calls, ['quit'], '保活态宿主 exited = quit')
})

test('A1-6 控制器·保活态 before-quit：拦截一次 → drain → quit；quitting 旗标防二次 drain', async () => {
  const f = fakeController({ enabled: true })
  const c = createKeepAliveController(f.deps)
  c.onBeforeQuit({ preventDefault: () => f.prevented++ })
  await tick()
  assert.equal(f.prevented, 1, '拦截一次')
  assert.deepEqual(f.calls, ['drain', 'quit'], 'drain 后 quit')
  f.calls.length = 0
  c.onBeforeQuit({ preventDefault: () => f.prevented++ }) // quitting 已置
  await tick()
  assert.equal(f.prevented, 1, '已在收口 = 不再拦截')
  assert.deepEqual(f.calls, [], '不二次 drain')
})

test('A1-7 控制器·显式退出（托盘菜单）= drain → quit；drain 异常仍 quit（onError 留痕，不挂住退出）；重复显式退出只 drain 一次', async () => {
  const f = fakeController({ enabled: true })
  const c = createKeepAliveController(f.deps)
  c.onExplicitQuit()
  await tick()
  assert.deepEqual(f.calls, ['drain', 'quit'])
  f.calls.length = 0
  c.onExplicitQuit() // quitting 已置——内部守卫防二次 drain
  await tick()
  assert.deepEqual(f.calls, [], '重复显式退出 = 不二次 drain（gracefulQuit 内部 quitting 守卫）')
  const g = fakeController({ enabled: true, drainImpl: async () => { throw new Error('drain boom') } })
  const c2 = createKeepAliveController(g.deps)
  c2.onExplicitQuit()
  await tick()
  assert.deepEqual(g.calls, ['drain', 'onError', 'quit'], 'drain 失败仍退出（恢复路径兜底）')
})

test('A1-8 控制器·设置切换 / 图标刷新 / 打开主窗口 / dispose', () => {
  const f = fakeController({ enabled: false })
  const c = createKeepAliveController(f.deps)
  c.onSettingsChanged()
  assert.deepEqual(f.calls, [], '关闭态切换 = 无托盘')
  f.enabled = true
  f.inFlight = true
  c.onSettingsChanged()
  assert.deepEqual(f.calls, ['ensureTray:running'], '开启 = 创建托盘')
  f.calls.length = 0
  f.inFlight = false
  c.refreshTray()
  assert.deepEqual(f.calls, ['setTrayIcon:idle'], '在跑→空闲 = 刷新图标')
  f.calls.length = 0
  c.onOpenMainWindow()
  assert.deepEqual(f.calls, ['openMainWindow'])
  f.calls.length = 0
  c.dispose()
  assert.deepEqual(f.calls, ['destroyTray'], 'dispose 销毁托盘')
  f.calls.length = 0
  c.refreshTray()
  assert.deepEqual(f.calls, [], '托盘已销毁 = refresh no-op')
})

// ———————— 优雅收口 drain（纯逻辑可注入） ————————

function fakeHandle(opts: { inFlight: boolean; settlesAfterAbort?: boolean }): DrainHandle & { aborted: number; closed: number } {
  const h = {
    inFlight: opts.inFlight,
    aborted: 0,
    closed: 0,
    isInFlight: () => h.inFlight,
    abortTurn: () => {
      h.aborted++
      if (opts.settlesAfterAbort) h.inFlight = false
      return 'aborted'
    },
    close: () => {
      h.closed++
      h.inFlight = false
    },
  }
  return h
}
function drainDeps(handles: DrainHandle[], opts: { timeoutMs?: number; now?: () => number } = {}): { deps: Parameters<typeof drainForShutdown>[0]; sleeps: number[] } {
  let clock = 0
  const sleeps: number[] = []
  return {
    sleeps,
    deps: {
      handles: () => handles,
      now: opts.now ?? (() => clock),
      sleep: async (ms) => {
        sleeps.push(ms)
        clock += ms
      },
      timeoutMs: opts.timeoutMs,
      pollMs: 10,
    },
  }
}

test('A1-9 drain·空宿主 / 全空闲：不 abort、级联 close、idle=true', async () => {
  const empty = await drainForShutdown(drainDeps([]).deps)
  assert.deepEqual(empty, { aborted: 0, closed: 0, idle: true, timedOut: false })
  const h1 = fakeHandle({ inFlight: false })
  const h2 = fakeHandle({ inFlight: false })
  const r = await drainForShutdown(drainDeps([h1, h2]).deps)
  assert.deepEqual(r, { aborted: 0, closed: 2, idle: true, timedOut: false })
  assert.equal(h1.aborted + h2.aborted, 0, '空闲不 abort')
  assert.equal(h1.closed + h2.closed, 2, '全部级联 close')
})

test('A1-10 drain·在途回合 abort 后收口：abort 发起 → 等待空闲 → close（idle=true）', async () => {
  const h = fakeHandle({ inFlight: true, settlesAfterAbort: true })
  const { deps, sleeps } = drainDeps([h])
  const r = await drainForShutdown(deps)
  assert.equal(h.aborted, 1, '在途回合发起 abort')
  assert.deepEqual(r, { aborted: 1, closed: 1, idle: true, timedOut: false })
  assert.equal(sleeps.length, 0, 'abort 即收口 = 无需轮询等待')
})

test('A1-11 drain·有界等待：abort 后仍跑一阵才收口 → 轮询至空闲；超时仍强制 close（timedOut=true，quit 不挂住）', async () => {
  // 收口延迟：abort 后第 3 次轮询才空闲
  let polls = 0
  const h: DrainHandle & { aborted: number; closed: number } = {
    aborted: 0,
    closed: 0,
    isInFlight: () => polls < 3,
    abortTurn: () => {
      h.aborted++
      return 'aborted'
    },
    close: () => {
      h.closed++
    },
  }
  const origSleep = async (ms: number): Promise<void> => {
    polls++
    await new Promise((r) => setTimeout(r, 1))
    void ms
  }
  const r = await drainForShutdown({ handles: () => [h], now: () => polls * 10, sleep: origSleep, timeoutMs: 1000, pollMs: 10 })
  assert.equal(h.aborted, 1)
  assert.equal(r.idle, true)
  assert.equal(r.timedOut, false)
  assert.equal(h.closed, 1)
  // 永不收口 + 短超时 → timedOut，仍 close
  const stuck = fakeHandle({ inFlight: true })
  const r2 = await drainForShutdown(drainDeps([stuck], { timeoutMs: 30 }).deps)
  assert.equal(r2.timedOut, true, '超时仍未空闲')
  assert.equal(r2.idle, false)
  assert.equal(stuck.closed, 1, '超时仍强制 close（退出永不挂住）')
  assert.equal(stuck.aborted, 1)
})

test('A1-12 drain·缺省常量钉死 + timeoutMs=0 立即判定', async () => {
  assert.equal(SHUTDOWN_DRAIN_TIMEOUT_MS, 5_000)
  assert.equal(SHUTDOWN_POLL_MS, 25)
  const stuck = fakeHandle({ inFlight: true })
  const r = await drainForShutdown(drainDeps([stuck], { timeoutMs: 0 }).deps)
  assert.equal(r.timedOut, true, 'timeoutMs=0 = 不等待，立即强制收口')
  assert.equal(stuck.closed, 1)
})

// ———————— 设置存储 ————————

test('A1-13 keepAliveStore：缺省关 / set 持久化 / 非 true 归 false / 损坏回退出厂值并写回', () => {
  assert.equal(factoryKeepAliveSettings().keepAliveEnabled, false, '出厂缺省关')
  const dir = tmp('store')
  const store = createKeepAliveStore(dir)
  assert.equal(store.get().keepAliveEnabled, false)
  store.set({ keepAliveEnabled: true })
  assert.equal(store.get().keepAliveEnabled, true)
  assert.equal(createKeepAliveStore(dir).get().keepAliveEnabled, true, '持久化跨实例')
  store.set({ keepAliveEnabled: false })
  assert.equal(store.get().keepAliveEnabled, false)
  // 非 true 归 false（deny-by-default）
  const dir2 = tmp('store2')
  writeFileSync(join(dir2, 'keep-alive.json'), JSON.stringify({ version: 1, keepAliveEnabled: 'yes' }), 'utf8')
  assert.equal(createKeepAliveStore(dir2).get().keepAliveEnabled, false, '非 true = false')
  // 损坏 JSON → 回退出厂值并写回
  const dir3 = tmp('store3')
  writeFileSync(join(dir3, 'keep-alive.json'), '{broken', 'utf8')
  const s3 = createKeepAliveStore(dir3)
  assert.equal(s3.get().keepAliveEnabled, false)
  assert.ok(existsSync(join(dir3, 'keep-alive.json')), '损坏回写退出厂值')
  assert.equal(JSON.parse(readFileSync(join(dir3, 'keep-alive.json'), 'utf8')).keepAliveEnabled, false)
})

// ———————— 宿主接线（createHostService dispatch host:shutdown） ————————

interface Env {
  svc: HostService
  ws: WorkspaceInfo
  sess: { sessionId: string }
  root: string
  pushes: PushMessage[]
}
async function makeEnv(model: (h: SessionHandle) => () => Promise<HostModelStep>): Promise<Env> {
  const root = tmp('ws')
  writeFileSync(join(root, 'car.config.ts'), "export default { llm: { baseUrl: 'http://127.0.0.1:9', model: 'test-model' } }\n", 'utf8')
  const svc = createHostService({ userDataDir: tmp('ud'), modelFnOverride: model })
  const pushes: PushMessage[] = []
  let ws: WorkspaceInfo | undefined
  let sess: { sessionId: string } | undefined
  svc.onPush((m) => {
    pushes.push(m)
    if (m.topic === 'push:authz-pending') {
      const p = m.payload as Record<string, unknown>
      setTimeout(() => {
        void svc.dispatch('authz:respond', { workspaceId: ws?.id, sessionId: sess?.sessionId, requestId: p['requestId'], decision: 'once' }).catch(() => {})
      }, 20)
    }
  })
  ws = (await svc.dispatch('workspace:register', { path: root })) as WorkspaceInfo
  sess = (await svc.dispatch('session:create', { workspaceId: ws.id })) as { sessionId: string }
  return { svc, ws, sess, root, pushes }
}
const eventsOf = (env: Env): SessionEventDTO[] => env.pushes.filter((m) => m.topic === 'push:session-event').map((m) => (m.payload as SessionEventPush).event)
async function waitFor(env: Env, pred: (e: SessionEventDTO) => boolean, timeoutMs = 8000): Promise<SessionEventDTO> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const e = eventsOf(env).find(pred)
    if (e) return e
    if (Date.now() > deadline) throw new Error('waitFor 超时')
    await new Promise((r) => setTimeout(r, 15))
  }
}
function chainTurnEnds(root: string, sessionId: string): Array<{ turnId: string; reason: string }> {
  const loaded = loadSessionLog(join(root, '.car', 'sessions', sessionId + '.jsonl'))
  assert.equal(loaded.brokenAt, null, '链哈希完整')
  return (loaded.log.events as unknown as SessionEventDTO[])
    .filter((e) => e.kind === 'turnEnd' && !String(e.turnId).startsWith('authz:'))
    .map((e) => ({ turnId: String(e.turnId), reason: String((e.meta as Record<string, unknown> | null)?.['reason'] ?? '') }))
}

test('A1-14 宿主接线·空闲宿主（已建会话无在途回合）：host:shutdown 不 abort、级联 close 空闲句柄、idle=true', async () => {
  const env = await makeEnv(() => async () => ({ stopReason: 'stop', text: 'done' }))
  try {
    const r = (await env.svc.dispatch('host:shutdown', {})) as { aborted: number; closed: number; idle: boolean; timedOut: boolean }
    assert.deepEqual(r, { aborted: 0, closed: 1, idle: true, timedOut: false }, 'session:create 已建一个空闲句柄——close 之，无 abort')
  } finally {
    env.svc.dispose()
  }
})

test('A1-15 宿主接线·真在途回合优雅收口（验收 3 核心）：abort → turnEnd 先落盘 → idle；重开 recoverInterrupted 不重复补记', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  let calls = 0
  const env = await makeEnv((h) => async () => {
    calls++
    if (calls === 1) {
      await gate // 在途阻塞——回合 busy
      return { stopReason: 'toolUse', toolCalls: [{ id: 'c1', tool: 'todo_write', args: { todos: [{ content: 'x', status: 'in_progress' }] } }] }
    }
    if (typeof h.currentTurnId === 'function') h.log.append('model', 'assistant', h.currentTurnId(), 'done')
    return { stopReason: 'stop', text: 'done' }
  })
  try {
    const t = (await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: 'long task' })) as { turnId: string }
    await waitFor(env, (e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'turn/dispatch')
    // 在途回合确在跑（busy）——收口前链上无该回合 turnEnd
    assert.equal(chainTurnEnds(env.root, env.sess.sessionId).some((x) => x.turnId === t.turnId), false, '收口前 turnEnd 未落盘')
    // 显式退出收口：abort 在途 → 释放 gate 让回合走到收口 → turnEnd 落盘 → idle
    const shutdownP = env.svc.dispatch('host:shutdown', { timeoutMs: 4000 }) as Promise<{ aborted: number; closed: number; idle: boolean; timedOut: boolean }>
    setTimeout(release, 30)
    const r = await shutdownP
    assert.equal(r.aborted >= 1, true, '在途回合被发起 abort')
    assert.equal(r.idle, true, '收口完成（turnEnd 已落盘）')
    assert.equal(r.timedOut, false)
    const ends = chainTurnEnds(env.root, env.sess.sessionId)
    const end = ends.find((x) => x.turnId === t.turnId)
    assert.ok(end, 'turnEnd 已落盘')
    assert.equal(end!.reason, 'aborted', '在途回合以 aborted 收口（用户停止语义）')
    // 重开：recoverInterrupted 不重复补记（turnEnd 已在链——恢复层只补未闭合者）
    const before = ends.length
    await env.svc.dispatch('session:open', { workspaceId: env.ws.id, sessionId: env.sess.sessionId })
    const after = chainTurnEnds(env.root, env.sess.sessionId).length
    assert.equal(after, before, '重开不重复补记 turnEnd（已收口）')
  } finally {
    release()
    env.svc.dispose()
  }
})

test('A1-16 宿主接线·超时强制收口：在途回合永不收口 + 短超时 → timedOut=true、仍 close（quit 不挂住）', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const env = await makeEnv(() => async () => {
    await gate // 永不收口（直到测试末尾释放）
    return { stopReason: 'stop', text: 'done' }
  })
  try {
    await env.svc.dispatch('turn:send', { workspaceId: env.ws.id, sessionId: env.sess.sessionId, text: 'stuck' })
    await waitFor(env, (e) => e.kind === 'system' && (e.payload as Record<string, unknown>)['type'] === 'turn/dispatch')
    const r = (await env.svc.dispatch('host:shutdown', { timeoutMs: 120 })) as { aborted: number; closed: number; idle: boolean; timedOut: boolean }
    assert.equal(r.aborted >= 1, true)
    assert.equal(r.timedOut, true, '超时仍未空闲')
    assert.equal(r.idle, false)
    assert.equal(r.closed >= 1, true, '超时仍级联 close')
  } finally {
    release()
    await new Promise((r) => setTimeout(r, 30))
    env.svc.dispose()
  }
})

// ———————— 静态门 ————————

test('A1-17 静态门·IPC 全链（契约 / preload / main）+ 设置页 + 纯模块零 electron', () => {
  const contract = src('src/shared/ipc-contract.ts')
  assert.match(contract, /KeepAliveGet: 'keepAlive:get'/)
  assert.match(contract, /KeepAliveSet: 'keepAlive:set'/)
  assert.match(contract, /HostShutdown: 'host:shutdown'/)
  assert.match(contract, /export interface KeepAliveDTO \{\s*enabled: boolean\s*\}/)
  assert.match(contract, /export interface ShutdownReportDTO \{[\s\S]*?aborted: number[\s\S]*?closed: number[\s\S]*?idle: boolean[\s\S]*?timedOut: boolean[\s\S]*?\}/)
  assert.match(contract, /\[IpcChannel\.KeepAliveGet\]: undefined/)
  assert.match(contract, /\[IpcChannel\.KeepAliveSet\]: \{ enabled: boolean \}/)
  assert.match(contract, /\[IpcChannel\.HostShutdown\]: \{ timeoutMs\?: number \}/)
  assert.match(contract, /keepAliveGet\(\): Promise<KeepAliveDTO>/)
  assert.match(contract, /keepAliveSet\(enabled: boolean\): Promise<KeepAliveDTO>/)
  assert.match(contract, /hostShutdown\(timeoutMs\?: number\): Promise<ShutdownReportDTO>/)
  const preload = src('src/main/preload.ts')
  assert.match(preload, /keepAliveGet: \(\) => ipcRenderer\.invoke\(IpcChannel\.KeepAliveGet\)/)
  assert.match(preload, /keepAliveSet: \(enabled\) => ipcRenderer\.invoke\(IpcChannel\.KeepAliveSet, \{ enabled \}\)/)
  assert.match(preload, /hostShutdown: \(timeoutMs\) => ipcRenderer\.invoke\(IpcChannel\.HostShutdown/)
  const main = src('src/main/main.ts')
  assert.match(main, /ipcMain\.handle\(IpcChannel\.KeepAliveGet/)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.KeepAliveSet/)
  assert.match(main, /ipcMain\.handle\(IpcChannel\.HostShutdown/)
  // 生命周期接线
  assert.match(main, /app\.on\('window-all-closed', \(\) => \{[\s\S]*?keepAlive\?\.onWindowAllClosed\(\)/)
  assert.match(main, /app\.on\('before-quit', \(e\) => \{[\s\S]*?keepAlive\?\.onBeforeQuit\(e\)/)
  assert.match(main, /keepAlive\?\.onSettingsChanged\(\)/)
  assert.match(main, /new Tray\(trayIconImage\(icon\)\)/)
  assert.match(main, /label: '退出', click: \(\) => keepAlive\?\.onExplicitQuit\(\)/)
  assert.match(main, /label: '打开主窗口', click: \(\) => keepAlive\?\.onOpenMainWindow\(\)/)
  assert.match(main, /drainHost: async \(\) => \{[\s\S]*?return callHost\(IpcChannel\.HostShutdown, \{\}\)/)
  // 设置页
  const settings = src('src/renderer/views/SettingsView.tsx')
  assert.match(settings, /keepAliveGet\(\)/)
  assert.match(settings, /keepAliveSet\(enabled\)/)
  assert.match(settings, /checked=\{keepAlive\.enabled\}/)
  // 纯模块零 electron
  assert.doesNotMatch(src('src/main/keepAlive.ts'), /from 'electron'/, '生命周期纯逻辑零 electron 依赖')
  assert.doesNotMatch(src('src/host-core/shutdown.ts'), /from 'electron'/)
  assert.doesNotMatch(src('src/host-core/keepAliveStore.ts'), /from 'electron'/)
})

test('A1-18 静态门·service host:shutdown 接 drainForShutdown + 缺省关零漂移守卫', () => {
  const service = src('src/host-core/service.ts')
  assert.match(service, /import \{ drainForShutdown, SHUTDOWN_DRAIN_TIMEOUT_MS \} from '\.\/shutdown\.ts'/)
  assert.match(service, /case IpcChannel\.HostShutdown: \{[\s\S]*?drainForShutdown\(\{[\s\S]*?handles: \(\) => \[\.\.\.handles\.values\(\)\]/)
  const store = src('src/host-core/keepAliveStore.ts')
  assert.match(store, /keepAliveEnabled: false/, '出厂缺省关')
  assert.match(store, /keepAliveEnabled: raw\.keepAliveEnabled === true/, '非 true 归 false（deny-by-default）')
  const ka = src('src/main/keepAlive.ts')
  assert.match(ka, /opts\.keepAliveEnabled && opts\.hostState !== 'exited' \? 'keep-alive' : 'quit'/, '缺省关 = 退出（零漂移）')
  assert.match(ka, /if \(quitting \|\| !deps\.isEnabled\(\)\) return/, '关闭态 before-quit 放行（零漂移）')
  const handle = src('src/host-core/session-handle.ts')
  assert.match(handle, /isInFlight\(\): boolean \{\s*return this\.runInFlight\(\)\s*\}/, '公开在途判据与私有 runInFlight 同源')
})
