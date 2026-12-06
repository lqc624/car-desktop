/**
 * 宿主进程监督器（批 B · 0.23.0 / 2026-12-04 会话交互复核 S-04）
 *
 * 从 main.ts 提取的纯逻辑——零 electron import（fork 经依赖注入），node:test 可测。此前形态：
 * 宿主 exit 只拒绝在途 RPC，渲染层毫不知情——turn:send 早已返回，空闲等待中的会话拿不到任何
 * 通知，永久停留在假忙/等待态（流式中、授权中、提问中三态同病）。
 *
 * 职责：
 *  - 宿主代次 hostEpoch：每次拉起 +1；starting → ready → exited 三态广播（HostStatusPush）。
 *    ready = 宿主首次来消息（事件循环在跑、宿主核心已装载）；exited 带退出码。
 *  - 旧代次隔离：非当前实例的 message / exit 一律丢弃；退出时在途 RPC 全部 fail-visible 拒绝
 *    （禁悬挂），先拒绝后广播——渲染层不会在收到 exited 之后再见该代次的响应。
 *  - 推送主题白名单校验后交 onPush；RPC 慢通道超时与「响应即清计时器」沿用既有口径。
 */
import { IpcPushTopic, type HostStatusPush, type IpcPushTopicName } from '../shared/ipc-contract.ts'

/** 宿主进程最小接口（utilityProcess 子集——测试以假进程注入；exit 回调入参按 unknown 收，非数字 = 退出码不可得） */
export interface HostProcessLike {
  on(event: 'message' | 'exit', cb: (arg: unknown) => void): unknown
  postMessage(msg: unknown): void
}

export interface HostSupervisorDeps {
  /** 拉起宿主（main = utilityProcess.fork，env 携 CAR_HOST_EPOCH=代次） */
  fork: (hostEpoch: number) => HostProcessLike
  /** 推送出口（main = BrowserNeedWindow 拦截 + broadcastToMainWindows）——只有契约白名单主题到达此处 */
  onPush: (topic: IpcPushTopicName, payload: unknown) => void
  /** 宿主状态广播出口（main = broadcastToMainWindows(HostStatus)） */
  onStatus: (p: HostStatusPush) => void
  /** 通道超时（ms）——main = HOST_TIMEOUT_OVERRIDES[channel] ?? HOST_TIMEOUT_MS */
  timeoutMsFor: (channel: string) => number
  /** 时钟注入（测试） */
  now?: () => number
}

export interface HostSupervisor {
  /** 惰性拉起（已有在跑实例 = 原样复用）；返回当前代次 */
  ensure(): number
  call<T>(channel: string, payload?: unknown): Promise<T>
  /** 当前态查询（诊断 / 冒烟） */
  status(): { hostEpoch: number; state: 'idle' | 'starting' | 'ready' | 'exited'; inFlight: number }
}

export function createHostSupervisor(deps: HostSupervisorDeps): HostSupervisor {
  const now = deps.now ?? Date.now
  const PUSH_TOPICS: readonly string[] = Object.values(IpcPushTopic)
  let proc: HostProcessLike | null = null
  let hostEpoch = 0
  let started = false
  let ready = false
  let reqSeq = 0
  const pending = new Map<number, {
    resolve: (v: unknown) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  function broadcast(status: HostStatusPush['status'], exitCode: number | null = null): void {
    deps.onStatus({ hostEpoch, status, exitCode, ts: now() })
  }

  function ensure(): number {
    if (proc) return hostEpoch
    const epoch = ++hostEpoch
    started = true
    ready = false
    const p = deps.fork(epoch)
    proc = p
    broadcast('starting')
    p.on('message', (raw: unknown) => {
      if (proc !== p) return // 旧代次实例的迟到消息——丢弃（旧代次推送一律不达渲染层）
      const msg = raw as { reqId?: number; result?: unknown; error?: string; push?: boolean; topic?: string; payload?: unknown } | null
      if (!ready) {
        ready = true
        broadcast('ready')
      }
      if (msg?.push === true) {
        if (typeof msg.topic !== 'string' || !PUSH_TOPICS.includes(msg.topic)) return // 非契约主题丢弃
        deps.onPush(msg.topic as IpcPushTopicName, msg.payload)
        return
      }
      if (typeof msg?.reqId !== 'number' || !pending.has(msg.reqId)) return
      const entry = pending.get(msg.reqId)!
      pending.delete(msg.reqId)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error))
      else entry.resolve(msg.result)
    })
    p.on('exit', (raw: unknown) => {
      if (proc !== p) return // 已被替代的旧实例退出——不影响当前宿主
      proc = null
      ready = false
      // 宿主进程退出：所有在途请求 fail-visible（禁悬挂）
      for (const [, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('CAR-E-DESKTOP: 宿主进程退出（在途请求中止）'))
      }
      pending.clear()
      broadcast('exited', typeof raw === 'number' ? raw : null)
    })
    return epoch
  }

  function call<T>(channel: string, payload?: unknown): Promise<T> {
    ensure()
    const hp = proc!
    const reqId = ++reqSeq
    const timeoutMs = deps.timeoutMsFor(channel)
    return new Promise<T>((resolve, reject) => {
      // 慢通道超时覆盖；响应到达即 clearTimeout（高频通道下定时器不堆积）
      const timer = setTimeout(() => {
        if (pending.has(reqId)) {
          pending.delete(reqId)
          reject(new Error(`CAR-E-DESKTOP: 宿主响应超时（${channel}，>${timeoutMs}ms）`))
        }
      }, timeoutMs)
      pending.set(reqId, {
        resolve: (v: unknown) => resolve(v as T),
        reject,
        timer,
      })
      hp.postMessage({ reqId, channel, payload })
    })
  }

  function status(): { hostEpoch: number; state: 'idle' | 'starting' | 'ready' | 'exited'; inFlight: number } {
    return {
      hostEpoch,
      state: !started ? 'idle' : proc ? (ready ? 'ready' : 'starting') : 'exited',
      inFlight: pending.size,
    }
  }

  return { ensure, call, status }
}
