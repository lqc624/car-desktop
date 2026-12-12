/**
 * 0.24.0 批 A（ZS-2 / 2026-12-08《ZCode会话交互借鉴与CAR桌面优化方案》用户裁决）：排队消息撤回——
 * 内核出面在位性（宿主核心；零 Electron import）。
 *
 * 口径：
 *  - **唯一写入点在内核**（1.27.6 seam 出面 retractQueuedTurn：校验 + 追加 turn/retract 叙事）——桌面禁自写
 *    叙事：撤回的「模型不可见」语义由内核四个消费点（pendingSteerTurns / deriveMessages / recoverInterrupted /
 *    applyCompaction）兑现，桌面手写叙事在旧内核上只是「看似撤回、文本仍在请求里」的假撤回；
 *  - **命名空间取用而非命名导入**（批 D S-08 pairToolCalls 同款）：钉住在已发布 1.27.5（出面前的过渡态）时，
 *    命名导入会让整条 host-core 模块链加载即断；命名空间取用只令本面如实告「不可用」，其余功能不受牵连；
 *  - **钉旧内核 = 入口显式不可用 + doctor 红行**（禁静默可用、禁退化成自写规则）。
 */
import * as carRuntime from '@lqc123qwe/car-runtime'
import type { DoctorRow } from './doctor.ts'
import type { SessionEvent, SessionLog } from '@lqc123qwe/car-runtime'

type RetractFn = (log: SessionLog, turnId: string, opts?: { reason?: string }) => SessionEvent

/** 撤回不可用告示（禁与「无排队消息」的绿行混同） */
export const RETRACT_NEEDS_KERNEL =
  '排队消息撤回不可用：当前内核未提供 retractQueuedTurn（内核 1.27.6 seam 出面）——撤回 = 该输入不执行且不进模型上下文，需内核 ≥ 1.27.6；禁自写叙事、禁静默可用（升级内核依赖后恢复）'

/** 内核撤回写入点在位性：缺席 = null（钉住已发布 1.27.5 的过渡态） */
export function kernelRetractQueuedTurn(ns: unknown = carRuntime): RetractFn | null {
  const fn = (ns as { retractQueuedTurn?: unknown }).retractQueuedTurn
  return typeof fn === 'function' ? (fn as RetractFn) : null
}

/** doctor 行：内核在位 = 绿（带版本）；缺席 = 红行如实陈述 */
export function retractDoctorRow(ns: unknown = carRuntime): DoctorRow {
  if (!kernelRetractQueuedTurn(ns)) return { label: '排队消息撤回', ok: false, detail: RETRACT_NEEDS_KERNEL }
  return { label: '排队消息撤回', ok: true, detail: '内核 retractQueuedTurn 在位（内核 1.27.6 seam 出面）' }
}
