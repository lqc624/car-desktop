/**
 * 0.30.0 批 E（ZS-16 / E1）：文件变更摘要面——回合级摘要行（消息流内）与会话级「全部变更」清单。
 * 数据 = file-changes 纯派生（与工具组「修改 N 个文件」同源）；行上动作 = 打开该次变更的 diff
 * （file:diff / file:restore 在 DiffPane）。纯展示组件：零 IPC、不落链。
 */
import { useState, type ReactElement } from 'react'
import { formatBytes } from '../shared/file-preview'
import { changeStatsOf, changeStatsText, type FileChange } from './file-changes'
import { CHANGE_KIND_LABEL } from './line-diff'

export interface TurnChangesRowProps {
  turnId: string
  changes: readonly FileChange[]
  onOpen: (seq: number) => void
}

export function TurnChangesRow({ turnId, changes, onOpen }: TurnChangesRowProps): ReactElement | null {
  const [open, setOpen] = useState(false)
  if (changes.length === 0) return null
  const stats = changeStatsOf(changes)
  return (
    <div className="turn-changes" data-testid="turn-changes" data-turn={turnId}>
      <button className="tc-head" data-testid="turn-changes-toggle" title={open ? '收起本回合的文件变更清单' : '展开本回合的文件变更清单（每次成功写入 / 删除各一行，可查看 diff、还原）'} onClick={() => setOpen(!open)}>
        <span className="tc-badge">✎ 本回合{changeStatsText(stats)}</span>
        <span className="tc-badge">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="turn-changes-list" data-testid="turn-changes-list">
          {changes.map((c) => (
            <div key={c.seq} className="turn-change" data-testid="turn-change-item" data-seq={c.seq} data-kind={c.kind}>
              <span className={`diff-kind k-${c.kind}`}>{CHANGE_KIND_LABEL[c.kind]}</span>
              <code className="file-path" title={c.path}>{c.path}</code>
              <span className="dim">{c.bytes != null ? formatBytes(c.bytes) : '大小未知'}</span>
              <button className="link-btn" data-testid="turn-change-open" onClick={() => onOpen(c.seq)}>
                查看变更
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export interface SessionChangesModalProps {
  changes: readonly FileChange[]
  onOpen: (seq: number) => void
  onClose: () => void
  /** 0.33.0 会话窗口 P0-3：嵌入右栏 dock（保留 .fv-mask / data-testid 语义，去掉全屏 fixed 遮罩） */
  embedded?: boolean
}

export function SessionChangesModal({ changes, onOpen, onClose, embedded = false }: SessionChangesModalProps): ReactElement {
  const stats = changeStatsOf(changes)
  return (
    <div
      className={`fv-mask${embedded ? ' fv-embed' : ''}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="fv changes-modal" data-testid="changes-modal">
        <div className="fv-head">
          <div>
            <div className="fv-name">本会话全部文件变更</div>
            <div className="fv-meta">{changeStatsText(stats)} · 按链序 · bash / 外部进程的改动不在范围内</div>
          </div>
          <button className="fv-close" title="关闭" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="changes-list" data-testid="changes-list">
          {changes.map((c) => (
            <div key={c.seq} className="turn-change" data-testid="change-item" data-seq={c.seq} data-kind={c.kind}>
              <span className={`diff-kind k-${c.kind}`}>{CHANGE_KIND_LABEL[c.kind]}</span>
              <code className="file-path" title={c.path}>{c.path}</code>
              <span className="dim">回合 {c.turnId} · {c.bytes != null ? formatBytes(c.bytes) : '大小未知'}</span>
              <button className="link-btn" data-testid="change-open" onClick={() => onOpen(c.seq)}>
                查看变更
              </button>
            </div>
          ))}
        </div>
        <div className="fv-foot">
          <button className="btn sm" onClick={onClose}>
            关闭
          </button>
          <span className="fv-hint">变更事实 = 链上 fs_write / fs_delete 的成功结果（写前备份 ↔ 写后全文）· 只还原文件，不回滚会话链</span>
        </div>
      </div>
    </div>
  )
}
