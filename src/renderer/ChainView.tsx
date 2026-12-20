/**
 * 0.29.0 批 D（ZS-14）：子链只读对话视图——父会话行「N 子链」→ 选一条子链 → 这里按对话形态回放。
 *
 * 口径：
 *  - 数据 = 宿主 `session:open` 回包 events 经 `buildChatItems` 投影（与主聊天流同一投影函数——零新 IPC，
 *    不另设第二套解析）；
 *  - 只读快照：打开时刻的链内容，不订阅增量；头注明示快照时刻，【刷新】重新拉取；
 *  - 状态行：子链授权卡归父会话快照（pendingAuthz.sessionId = 父）——子链自己显示「等待授权（在父会话）」；
 *    子链自身提问卡显示「等待提问」；
 *  - 工具卡只给一行摘要（工具名 + 参数预览 + 结果首行），不展开——细看走【审计】。
 */
import { useMemo, type ReactElement } from 'react'
import { MdBody } from './MdBody'
import { renderAgentMdDom } from './agent-md'
import type { ChatItem, ToolCard } from './chat-items'

export interface ChainViewTarget {
  workspaceId: string
  parentSessionId: string
  childId: string
}

export interface ChainViewState {
  target: ChainViewTarget
  items: ChatItem[]
  /** 快照时刻（ms；加载中 / 失败 = null） */
  loadedAt: number | null
  loading: boolean
  error: string | null
}

const hhmmss = (ts: number): string => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })

const firstLine = (s: string | null, max = 160): string => {
  if (s === null) return ''
  const line = s.split(/\r\n|\r|\n/)[0] ?? ''
  return line.length > max ? line.slice(0, max) + '…' : line
}

function ToolLine({ card }: { card: ToolCard }): ReactElement {
  const warn = card.error !== null || card.authz === 'denied' || card.recovered === true
  const state = card.running
    ? '运行中'
    : card.authz === 'denied'
      ? '已拒绝'
      : card.error !== null
        ? '失败'
        : card.recovered === true
          ? '结果不明'
          : card.result !== null
            ? '完成'
            : '无结果'
  const detail = card.error !== null ? firstLine(card.error) : firstLine(card.result)
  return (
    <div className={`chain-tool${warn ? ' warn' : ''}`} data-seq={card.seq}>
      <span className="chain-tool-name">⚙ {card.tool}</span>
      <span className="chain-tool-args" title={card.argsPreview}>{card.argsPreview}</span>
      <span className="chain-tool-state">{state}</span>
      {detail && <span className="chain-tool-detail">{detail}</span>}
    </div>
  )
}

export function ChainView({ state, statusLine, onClose, onRefresh, onOpenAudit }: {
  state: ChainViewState
  /** 「等待授权（在父会话）」/「等待提问」——null = 不显示 */
  statusLine: string | null
  onClose: () => void
  onRefresh: () => void
  onOpenAudit: () => void
}): ReactElement {
  const { target, items, loadedAt, loading, error } = state
  const rows = useMemo(
    () =>
      items.map((item) => {
        switch (item.kind) {
          case 'msg':
            return {
              key: `${item.kind}-${item.seq}`,
              node:
                item.role === 'user' ? (
                  <div className="chain-msg user" data-seq={item.seq}>
                    {item.text}
                  </div>
                ) : (
                  <div className="chain-msg agent" data-seq={item.seq}>
                    <MdBody className="md-body" html={renderAgentMdDom(item.text)} />
                  </div>
                ),
            }
          case 'tool':
            return { key: `${item.kind}-${item.seq}`, node: <ToolLine card={item.card} /> }
          case 'line':
            return { key: `${item.kind}-${item.seq}`, node: <div className={`chain-line ${item.tone}`} data-seq={item.seq}>{item.text}</div> }
          case 'think':
            return { key: `${item.kind}-${item.seq}`, node: <div className="chain-think" data-seq={item.seq}>思考 ~{item.chars} 字 · {item.blocks} 块（原文审计可见）</div> }
        }
      }),
    [items],
  )
  return (
    <div
      className="fv-mask"
      data-testid="chain-view"
      data-child-id={target.childId}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="fv chain-view">
        <div className="fv-head">
          <span className="fv-ico">⑂</span>
          <div>
            <div className="fv-name">子链 · {target.childId}</div>
            <div className="fv-meta">父会话 {target.parentSessionId} · {items.length} 项</div>
          </div>
          <span className="fv-badge" data-testid="chain-snapshot-at">{loadedAt !== null ? `只读快照 · ${hhmmss(loadedAt)}` : loading ? '读取中…' : '快照不可用'}</span>
          <button className="fv-close" title="关闭" onClick={onClose}>✕</button>
        </div>
        {statusLine !== null && (
          <div className="chain-status" data-testid="chain-status" role="status">{statusLine}</div>
        )}
        <div className="fv-body chain-body" data-testid="chain-body">
          {error !== null ? (
            <p className="fv-err">{error}</p>
          ) : rows.length === 0 ? (
            <p className="dim">{loading ? '读取中…（session:open 回放子链链上事件）' : '子链为空'}</p>
          ) : (
            rows.map((r) => <div key={r.key}>{r.node}</div>)
          )}
        </div>
        <div className="fv-foot">
          <button className="btn sm" disabled={loading} onClick={onRefresh}>刷新</button>
          <button className="btn sm" onClick={onOpenAudit}>审计</button>
          <button className="btn sm" onClick={onClose}>关闭</button>
          <span className="fv-hint">只读快照：打开时刻的链内容（不订阅增量）· 刷新 = 重新拉取 · 授权卡在父会话处理</span>
        </div>
      </div>
    </div>
  )
}
