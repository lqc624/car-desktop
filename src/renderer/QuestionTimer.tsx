/**
 * 0.34.0 P1-9：提问计时（可选——只提示，不自动作答 / 不自动关闭；2026-11-28 用户裁决「无超时无限等待」不变）。
 *
 * 端侧展示组件：显示已等待耗时；可开启 60s / 3 分钟 / 10 分钟倒计时提示，到期高亮提示「已超时——仍等待你的答复」，绝不自动提交/关闭。
 */
import { useState, type ReactElement } from 'react'

const LIMITS: Array<{ sec: number; label: string }> = [
  { sec: 60, label: '1 分钟' },
  { sec: 180, label: '3 分钟' },
  { sec: 600, label: '10 分钟' },
]

function mmss(total: number): string {
  const s = Math.max(0, Math.floor(total))
  const m = Math.floor(s / 60)
  const ss = s % 60
  return `${m}:${String(ss).padStart(2, '0')}`
}

export interface QuestionTimerProps {
  /** 提问卡首次出现的时间戳（App 侧维护） */
  since: number
  /** App 的全局 tick（毫秒时间戳；驱动重渲染） */
  now: number
}

export function QuestionTimer({ since, now }: QuestionTimerProps): ReactElement {
  const [limit, setLimit] = useState<number | null>(null)
  const elapsed = Math.max(0, Math.floor((now - since) / 1000))
  const remaining = limit === null ? null : limit - elapsed
  const expired = remaining !== null && remaining <= 0
  return (
    <span className={`ask-timer${expired ? ' expired' : ''}`} data-testid="ask-timer">
      <span className="dim">已等待 {mmss(elapsed)}</span>
      {remaining !== null && (
        <b>{expired ? '计时到点（不会自动关闭——仍等待你的答复）' : `剩余 ${mmss(remaining)}`}</b>
      )}
      {LIMITS.map((l) => (
        <button
          key={l.sec}
          className={`btn sm${limit === l.sec ? ' on' : ''}`}
          data-testid={`ask-timer-${l.sec}`}
          title={`仅计时提示（${l.label}）；不自动提交、不关闭提问`}
          onClick={() => setLimit(limit === l.sec ? null : l.sec)}
        >
          {l.label}
        </button>
      ))}
    </span>
  )
}