/**
 * 0.33.0 会话窗口 P0-1 / P0-2：会话窗口头部（标题 / 工作区 / 状态摘要 / 操作 / 右栏开关）+ 会话 View tabs +
 * 过程折叠档位条。
 *
 * 纯展示组件：零 IPC、不落链；状态与持久化由 App 注入（view / foldMode / collapseTiming 走 session-window.ts）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import {
  COLLAPSE_TIMING_LABEL,
  FOLD_MODES,
  FOLD_MODE_HINT,
  FOLD_MODE_LABEL,
  type CollapseTiming,
  type FoldMode,
} from './chat-fold.ts'
import { SESSION_VIEWS, type SessionView } from './session-window.ts'

export interface ChatHeaderStatus {
  busy: boolean
  queueCount: number
  queuePaused: boolean
  pendingAuthz: number
  pendingAsk: number
  retryable: number
  policyLabel: string
  modelLabel: string
}

export interface ChatHeaderProps {
  workspaceName: string
  workspacePath: string
  title: string
  titleAuto: boolean
  forkPoint: { upToSeq: number } | null
  status: ChatHeaderStatus
  view: SessionView
  onViewChange: (view: SessionView) => void
  viewCounts?: Partial<Record<SessionView, string>>
  foldMode: FoldMode
  onFoldModeChange: (mode: FoldMode) => void
  collapseTiming: CollapseTiming
  onCollapseTimingChange: (timing: CollapseTiming) => void
  /** 会话重命名（Enter / 失焦提交；Esc 取消） */
  onRename: (title: string) => void | Promise<void>
  onExport: () => void
  onToggleDock: () => void
  dockOpen: boolean
  dockCount: number
}

function HeaderTitle({ title, onRename }: { title: string; onRename: (t: string) => void | Promise<void> }): ReactElement {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(title)
  const cancelRef = useRef(false)
  useEffect(() => {
    if (!editing) setDraft(title)
  }, [title, editing])
  const commit = (): void => {
    if (cancelRef.current) {
      cancelRef.current = false
      setEditing(false)
      setDraft(title)
      return
    }
    setEditing(false)
    const next = draft.trim()
    if (next && next !== title) void onRename(next)
    else setDraft(title)
  }
  if (editing) {
    return (
      <input
        className="ch-title-input"
        data-testid="chat-header-title-input"
        value={draft}
        autoFocus
        maxLength={120}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            commit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            cancelRef.current = true
            e.currentTarget.blur()
          }
        }}
      />
    )
  }
  return (
    <button
      type="button"
      className="ch-title"
      data-testid="chat-header-title"
      title={`${title}\n双击重命名`}
      onDoubleClick={() => setEditing(true)}
      onClick={(e) => {
        if (e.detail === 0) setEditing(true)
      }}
    >
      {title}
    </button>
  )
}

export function ChatHeader(props: ChatHeaderProps): ReactElement {
  const {
    workspaceName,
    workspacePath,
    title,
    titleAuto,
    forkPoint,
    status,
    view,
    onViewChange,
    viewCounts,
    foldMode,
    onFoldModeChange,
    collapseTiming,
    onCollapseTimingChange,
    onRename,
    onExport,
    onToggleDock,
    dockOpen,
    dockCount,
  } = props
  const nextTiming: CollapseTiming = collapseTiming === 'onComplete' ? 'onNextSend' : 'onComplete'
  return (
    <header className="chat-header" data-testid="chat-header">
      <div className="ch-row ch-main">
        <span className="ch-ws" data-testid="chat-header-ws" title={workspacePath}>
          {workspaceName}
        </span>
        <span className="ch-sep" aria-hidden>›</span>
        <HeaderTitle title={title} onRename={onRename} />
        {titleAuto && (
          <span className="sess-auto ch-auto" data-testid="chat-header-auto" title="自动标题：取自首条消息前 ~24 字（重命名后不再自动派生）">
            自动
          </span>
        )}
        {forkPoint && (
          <span className="ch-fork" data-testid="chat-header-fork" title={`从父会话第 ${forkPoint.upToSeq} 条消息分出`}>
            ⎇ 第 {forkPoint.upToSeq} 条分出
          </span>
        )}
        <span className="ch-flex" />
        <span className="ch-status" data-testid="chat-header-status">
          {status.busy && (
            <span className="ch-chip live" data-testid="chat-status-busy">● 运行中</span>
          )}
          {status.queueCount > 0 && (
            <span className="ch-chip warn" data-testid="chat-status-queue" title={status.queuePaused ? '队列已暂停——可【继续队列】或逐条撤回' : '排队消息按落链序 FIFO 续跑'}>
              排队 {status.queueCount}{status.queuePaused ? ' · 暂停' : ''}
            </span>
          )}
          {status.pendingAuthz > 0 && (
            <span className="ch-chip warn" data-testid="chat-status-authz" title="等待人工批准的授权请求（120s 超时默认拒绝）">
              待批 {status.pendingAuthz}
            </span>
          )}
          {status.pendingAsk > 0 && (
            <span className="ch-chip warn" data-testid="chat-status-ask" title="模型正在等待你的回答">
              待答 {status.pendingAsk}
            </span>
          )}
          {status.retryable > 0 && (
            <span className="ch-chip warn" data-testid="chat-status-retry" title="恢复报告：未执行的输入可重发为新回合">
              未执行 {status.retryable}
            </span>
          )}
          <span className="ch-chip dim" data-testid="chat-status-policy" title="会话授权策略（切换落链 session/policy）">
            🛡 {status.policyLabel}
          </span>
          <span className="ch-chip dim" data-testid="chat-status-model" title="会话模型">
            {status.modelLabel}
          </span>
        </span>
        <button
          type="button"
          className="ch-act"
          data-testid="chat-header-export"
          onClick={onExport}
          title="导出本会话审计取证包（audit:export——断链即锁定）"
        >
          ⬇ 导出
        </button>
        <button
          type="button"
          className={`ch-act${dockOpen ? ' on' : ''}`}
          data-testid="chat-header-dock"
          onClick={onToggleDock}
          title={dockOpen ? '收起右侧栏（保留已开标签页）' : '展开右侧栏（产出 / 变更 / 文件 / 谱系 / 子链统一停靠）'}
        >
          ▥ 右栏{dockCount > 0 ? ` ${dockCount}` : ''}
        </button>
      </div>
      <div className="ch-row ch-sub">
        <nav className="chat-view-tabs" data-testid="chat-view-tabs" role="tablist" aria-label="会话视图">
          {SESSION_VIEWS.map((v) => {
            const badge = viewCounts?.[v.id]
            return (
              <button
                key={v.id}
                type="button"
                role="tab"
                aria-selected={view === v.id}
                className={`chat-view-tab${view === v.id ? ' on' : ''}`}
                data-testid={`chat-view-tab-${v.id}`}
                title={v.hint}
                onClick={() => onViewChange(v.id)}
              >
                {v.label}
                {badge ? <small className="cvt-badge">{badge}</small> : null}
              </button>
            )
          })}
        </nav>
        {view === 'chat' && (
          <div className="ch-fold" data-testid="fold-mode-bar" role="group" aria-label="过程折叠档位">
            <span className="dim ch-fold-label">过程</span>
            {FOLD_MODES.map((m) => (
              <button
                key={m}
                type="button"
                className={`fold-mode-btn${foldMode === m ? ' on' : ''}`}
                data-testid={`fold-mode-${m}`}
                aria-pressed={foldMode === m}
                title={FOLD_MODE_HINT[m]}
                onClick={() => onFoldModeChange(m)}
              >
                {FOLD_MODE_LABEL[m]}
              </button>
            ))}
            <button
              type="button"
              className="fold-timing-btn"
              data-testid="fold-timing-toggle"
              title="收起时机：完成时收起 = 回合收口即折叠；下条消息时收起 = 最新回合保持展开，等用户发出下一条消息再折"
              onClick={() => onCollapseTimingChange(nextTiming)}
            >
              收起：{COLLAPSE_TIMING_LABEL[collapseTiming]}
            </button>
          </div>
        )}
      </div>
    </header>
  )
}