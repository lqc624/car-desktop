/**
 * OR-A1 · 宿主优雅收口（清单 H10 = Q-OR-1；《Orca多Agent开发环境借鉴与CAR立项方案》§4.1.3 gracefulQuit 第 1/2 步）
 *
 * 显式退出（托盘「退出」/ 保活态应用菜单 Quit）时：先把在途回合走既有 stop 路径收口（turnEnd 先落盘），
 * 再级联关闭会话，最后 main 才 app.quit——避免「进程被杀 → 下次打开 recoverInterrupted 补记」的竞态窗口。
 *
 * 口径：
 *  - **纯逻辑、可注入**（host-supervisor 同款）：句柄面 / 时钟 / sleep 全注入，node:test 可测；service 接真句柄。
 *  - **有界等待**：abort 后轮询至全部空闲或超时（缺省 5s）——超时仍强制 close + 退出（quit 永不挂住）；
 *    未及收口的回合由下次打开 recoverInterrupted 补记（既有恢复路径兜底，链完整性不依赖本收口）。
 *  - **abort 即暂停队列**（handle.abortTurn 既有语义）：收口后不自动续轮——退出不会烧新 token。
 *  - 只读链事实判在途（isInFlight = 回合在跑 / 验收在途 / 边界 hold），不猜。
 */

/** 收口句柄最小面（service 接 SessionHandle；测试接 fake） */
export interface DrainHandle {
  isInFlight(): boolean
  abortTurn(): unknown
  close(): void
}

export interface DrainDeps {
  /** 当前活句柄快照（收口期间不新建会话——快照即全集） */
  handles(): readonly DrainHandle[]
  now(): number
  sleep(ms: number): Promise<void>
  /** 有界等待上限（缺省 SHUTDOWN_DRAIN_TIMEOUT_MS） */
  timeoutMs?: number
  /** 轮询间隔（缺省 SHUTDOWN_POLL_MS） */
  pollMs?: number
}

export interface DrainReport {
  /** 发起 abort 的在途句柄数 */
  aborted: number
  /** 级联 close 的句柄数 */
  closed: number
  /** 等待结束时是否全部空闲（turnEnd 已落盘） */
  idle: boolean
  /** 超时仍未空闲（强制 close + 退出，未收口回合走恢复补记） */
  timedOut: boolean
}

export const SHUTDOWN_DRAIN_TIMEOUT_MS = 5_000
export const SHUTDOWN_POLL_MS = 25

export async function drainForShutdown(deps: DrainDeps): Promise<DrainReport> {
  const timeoutMs = deps.timeoutMs ?? SHUTDOWN_DRAIN_TIMEOUT_MS
  const pollMs = deps.pollMs ?? SHUTDOWN_POLL_MS
  const list = deps.handles()
  const active = list.filter((h) => h.isInFlight())
  for (const h of active) h.abortTurn()
  const deadline = deps.now() + timeoutMs
  while (list.some((h) => h.isInFlight()) && deps.now() < deadline) {
    await deps.sleep(pollMs)
  }
  const idle = !list.some((h) => h.isInFlight())
  for (const h of list) h.close()
  return { aborted: active.length, closed: list.length, idle, timedOut: !idle }
}
