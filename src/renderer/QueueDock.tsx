/**
 * 0.34.0 P1-7：Queue dock——排队消息独立停靠面板（位于输入区上方）。
 *
 * 口径：
 *  - 宿主队列条目（runtime.queue）：展示文本 / seq，提供【编辑】【撤回】——复用既有 turnRetract 接线（append-only，
 *    撤回不删链）；已撤回条目置灰只读；
 *  - 本地排队条目（deliveryMode = queue 时的待发消息）：提供【编辑】【移除】，当前回合收口后自动按序发送；
 *  - 暂停态给出【继续队列】入口（与既有横幅同源，不重复造语义）。
 */
import type { ReactElement } from 'react'
import type { QueuedEntry } from './queue-rows.ts'

export interface LocalQueuedItem {
  id: string
  text: string
}

export interface QueueDockProps {
  entries: QueuedEntry[]
  local: LocalQueuedItem[]
  paused: boolean
  onResume: () => void
  onRetract: (turnId: string) => void
  onEdit: (turnId: string, text: string) => void
  onLocalRemove: (id: string) => void
  onLocalEdit: (id: string, text: string) => void
}

const flat = (s: string, max = 90): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  const chars = Array.from(t)
  return chars.length <= max ? t : chars.slice(0, max).join('') + '…'
}

export function QueueDock(props: QueueDockProps): ReactElement | null {
  const { entries, local, paused } = props
  if (entries.length === 0 && local.length === 0) return null
  return (
    <div className="queue-dock" data-testid="queue-dock">
      <div className="qd-head">
        <b>排队消息</b>
        <span className="dim">
          {entries.length > 0 ? `宿主队列 ${entries.length}` : ''}
          {entries.length > 0 && local.length > 0 ? ' · ' : ''}
          {local.length > 0 ? `本地待发 ${local.length}` : ''}
          {paused ? ' · 已暂停' : ''}
        </span>
        {paused && (
          <button className="btn sm" data-testid="queue-dock-resume" onClick={props.onResume}>
            继续队列
          </button>
        )}
      </div>
      {local.map((item, i) => (
        <div className="qd-item local" key={item.id} data-testid={`queue-dock-local-${i}`}>
          <span className="qd-text" title={item.text}>{flat(item.text)}</span>
          <span className="qd-actions">
            <button className="btn sm" data-testid={`queue-dock-local-edit-${i}`} onClick={() => props.onLocalEdit(item.id, item.text)}>编辑</button>
            <button className="btn sm" data-testid={`queue-dock-local-remove-${i}`} onClick={() => props.onLocalRemove(item.id)}>移除</button>
          </span>
        </div>
      ))}
      {entries.map((e, i) => (
        <div className={`qd-item${e.retracted ? ' retracted' : ''}`} key={e.turnId} data-testid={`queue-dock-item-${i}`}>
          <span className="qd-seq">#{e.seq}</span>
          <span className="qd-text" title={e.text}>{flat(e.text)}</span>
          {e.retracted ? (
            <span className="dim qd-retracted">已撤回</span>
          ) : (
            <span className="qd-actions">
              <button className="btn sm" data-testid={`queue-dock-edit-${i}`} onClick={() => props.onEdit(e.turnId, e.text)}>编辑</button>
              <button className="btn sm" data-testid={`queue-dock-retract-${i}`} onClick={() => props.onRetract(e.turnId)}>撤回</button>
            </span>
          )}
        </div>
      ))}
    </div>
  )
}