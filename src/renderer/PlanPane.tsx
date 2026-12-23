/**
 * 0.34.0 P1-9：Plan 模式右栏审阅面板（dock tab: plan）。
 *
 * 纯展示组件：计划正文 + 状态徽标 + 审阅动作（批准并执行 / 修改意见 / 放弃）。
 * 状态与发送由 App 注入（plan-mode.ts 持久化；批准/修改意见均落新回合，不改写原链）。
 */
import { useState, type ReactElement } from 'react'
import { planStatusLabel, type PlanDoc } from './plan-mode.ts'

export interface PlanPaneProps {
  doc: PlanDoc
  busy: boolean
  onApprove: () => void
  onRevise: (note: string) => void
  onDismiss: () => void
}

export function PlanPane(props: PlanPaneProps): ReactElement {
  const { doc, busy } = props
  const [note, setNote] = useState('')
  const editable = doc.status === 'draft'
  return (
    <div className="plan-pane" data-testid="plan-pane">
      <div className="plan-head">
        <b>执行计划</b>
        <span className={`plan-status ${doc.status}`} data-testid="plan-status">
          {planStatusLabel(doc.status)}
        </span>
      </div>
      <pre className="plan-body" data-testid="plan-body">{doc.text}</pre>
      {editable ? (
        <div className="plan-actions">
          <button
            className="btn primary"
            data-testid="plan-approve"
            disabled={busy}
            title={busy ? '当前回合运行中——收口后再批准执行' : '批准计划并发送「按计划执行」新回合'}
            onClick={props.onApprove}
          >
            批准并执行
          </button>
          <button className="btn danger" data-testid="plan-dismiss" onClick={props.onDismiss}>
            放弃计划
          </button>
          <textarea
            className="plan-revise-input"
            data-testid="plan-revise-input"
            placeholder="修改意见（可选——写清要调整的步骤 / 范围 / 验收）"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
          />
          <button
            className="btn"
            data-testid="plan-revise"
            disabled={busy}
            title={busy ? '当前回合运行中——收口后再提修改意见' : '发送修改意见，让模型重新出计划'}
            onClick={() => {
              const n = note.trim()
              if (!n) return
              props.onRevise(n)
              setNote('')
            }}
          >
            提交修改意见
          </button>
        </div>
      ) : (
        <div className="plan-actions">
          <span className="dim">{doc.status === 'approved' ? '已批准——执行回合已发出；如需重开计划，打开 Plan 开关重新出计划。' : '已放弃——打开 Plan 开关可重新出计划。'}</span>
        </div>
      )}
    </div>
  )
}