/**
 * 0.25.0 批 B（ZS-4 / ZS-17②）：流式增量节流器——纯函数面（计时器注入，node 可测）。
 *
 * 1.19.0 起每个增量一次 setStream：网关 15ms 一个 delta 时渲染进程每秒 60+ 次全量重渲。
 * 本模块把增量按窗口合并（尾沿节流：首到即排、窗内合并、到点一次应用），归并仍走
 * applyStreamDelta（缓冲语义不变：按 turnId 换道重建、text / thinking 独立流）。
 *
 * 纪律：
 *  - 尾沿必达——窗内最后一个增量一定被应用（到点冲刷；flushNow 立即冲刷）；
 *  - 之和 ≡ 逐增量拼接（零丢失零乱序）；
 *  - 窗口钳定 [16ms, 250ms]：过小 = 每帧重渲（等于没节流），过大 = 可感卡顿；
 *  - assistant / turnEnd 事件是事实本体——到达即 reset（不等尾沿，屏幕无第二事实源）；
 *  - thinking / toolCall 事件同样是事实本体——到达即 settle（ZS-7e：分段思考后某轮的块一落链，实时条若还挂着
 *    同段原文 = 重复上屏，且缓冲跨响应轮累加；调用落链后「正在调用工具…（参数流式生成中）」不得留到回合结束）。
 */
// 相对导入带 .ts 后缀：本模块被 node（--experimental-transform-types）直接装载做行为测试——运行时导入无后缀解析不了
import { applyStreamDelta, type StreamBuf } from './stream-thinking.ts'
import type { SessionDeltaPush } from '../shared/ipc-contract.ts'

export interface DeltaThrottleDeps {
  /** 合并窗口（ms） */
  windowMs: number
  /** 应用一份缓冲（null = 清空——与 setStream 同形） */
  apply: (buf: StreamBuf | null) => void
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
}

export interface DeltaThrottle {
  push: (p: SessionDeltaPush) => void
  /** 立即应用在途缓冲（无在途 = 空操作） */
  flushNow: () => void
  /** 清缓冲 + 清在途冲刷 + 应用空（换会话 / 回合收口） */
  reset: () => void
  /**
   * 落链事件收口（屏幕无第二事实源）；缓冲为空或属别的回合 = 空操作。
   *  - thinking：该段原文由落链块接管 → 清 thinking、作废在途冲刷（同属该块），立即应用——text / toolName 不动；
   *  - toolCall：本响应轮收口（参数已在工具卡上）→ 整份缓冲清空（同 reset）。
   */
  settle: (turnId: string, kind: 'thinking' | 'toolCall') => void
  pending: () => boolean
}

const MIN_WINDOW_MS = 16
const MAX_WINDOW_MS = 250

export function createDeltaThrottle(deps: DeltaThrottleDeps): DeltaThrottle {
  const windowMs = Math.min(MAX_WINDOW_MS, Math.max(MIN_WINDOW_MS, deps.windowMs))
  let buf: StreamBuf | null = null
  let timer: unknown = null
  const cancelTimer = (): void => {
    if (timer !== null) {
      deps.clearTimer(timer)
      timer = null
    }
  }
  const flush = (): void => {
    if (timer === null) return // 无在途 = 空操作（不重复应用上一窗）
    deps.clearTimer(timer)
    timer = null
    if (buf !== null) deps.apply(buf)
  }
  const reset = (): void => {
    cancelTimer()
    buf = null
    deps.apply(null)
  }
  return {
    push(p) {
      buf = applyStreamDelta(buf, p)
      if (timer === null) timer = deps.setTimer(flush, windowMs)
    },
    flushNow: flush,
    reset,
    settle(turnId, kind) {
      if (buf === null || buf.turnId !== turnId) return
      if (kind === 'toolCall') {
        reset()
        return
      }
      cancelTimer()
      buf = { ...buf, thinking: '' }
      deps.apply(buf)
    },
    pending: () => timer !== null,
  }
}
