/**
 * 0.33.0 会话窗口 P0-4：空会话 Hero——未打开会话时渲染工作区选择 + 模型 / 策略提示 + Composer。
 * 发送 = createSession → openSessionById → sendTurn（由 App 注入 onSend；失败 fail-visible 且保留输入文本）。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { WorkspaceInfo } from '../shared/ipc-contract'

export interface EmptySessionHeroProps {
  workspaces: readonly WorkspaceInfo[]
  /** 当前侧栏选中的工作区（缺省预选） */
  initialWsId: string | null
  policyLabel: string
  modelLabel: string
  /** 发送：新建会话并落链首条消息；true = 已受理（清空输入），false = 未受理（保留文本） */
  onSend: (ws: WorkspaceInfo, text: string) => Promise<boolean>
}

export function EmptySessionHero({ workspaces, initialWsId, policyLabel, modelLabel, onSend }: EmptySessionHeroProps): ReactElement {
  const [wsId, setWsId] = useState<string>(initialWsId ?? workspaces[0]?.id ?? '')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const taRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    if (initialWsId && workspaces.some((w) => w.id === initialWsId)) {
      setWsId(initialWsId)
      return
    }
    setWsId((cur) => (workspaces.some((w) => w.id === cur) ? cur : (workspaces[0]?.id ?? '')))
  }, [initialWsId, workspaces])
  useEffect(() => {
    const el = taRef.current
    if (!el) return
    const lh = Number.parseFloat(window.getComputedStyle(el).lineHeight) || 22
    el.style.height = 'auto'
    el.style.height = `${Math.min(220, Math.max(lh + 14, el.scrollHeight))}px`
  }, [text])
  const ws = workspaces.find((w) => w.id === wsId) ?? null
  const submit = async (): Promise<void> => {
    const body = text.trim()
    if (!ws || !body || busy) return
    setBusy(true)
    try {
      const ok = await onSend(ws, body)
      if (ok) setText('')
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="empty-hero" data-testid="empty-session-hero">
      <div className="eh-card">
        <div className="eh-kicker">CAR · 会话工作台</div>
        <h2 className="eh-title">开始一个新会话</h2>
        <p className="dim eh-sub">
          选择工作区，直接输入第一句话——发送即新建会话（session-start 落链）并写入首条消息；已有会话可从左侧列表打开。
        </p>
        {workspaces.length === 0 ? (
          <div className="eh-empty" data-testid="hero-no-ws">
            还没有工作区——先在左侧「工作区」添加一个目录，再回到这里开始会话。
          </div>
        ) : (
          <>
            <div className="eh-meta">
              <label className="eh-field">
                <span className="dim">工作区</span>
                <select
                  className="eh-ws"
                  data-testid="hero-ws-select"
                  value={wsId}
                  onChange={(e) => setWsId(e.target.value)}
                  title={ws?.path ?? ''}
                >
                  {workspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </label>
              <span className="ch-chip dim" data-testid="hero-policy">🛡 {policyLabel}</span>
              <span className="ch-chip dim" data-testid="hero-model">{modelLabel}</span>
              {ws && (
                <span className="dim eh-path" title={ws.path}>
                  {ws.path}
                </span>
              )}
            </div>
            <div className="eh-composer">
              <textarea
                ref={taRef}
                className="eh-input"
                data-testid="hero-input"
                placeholder="问点什么…（Enter 发送 · Shift+Enter 换行）"
                value={text}
                rows={2}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void submit()
                  }
                }}
                disabled={busy}
              />
              <div className="eh-actions">
                <span className="dim eh-hint">发送即新建会话并落链首条消息 · 授权门默认 120s 超时拒绝</span>
                <button
                  type="button"
                  className="btn primary"
                  data-testid="hero-send"
                  disabled={!ws || !text.trim() || busy}
                  onClick={() => void submit()}
                  title={!text.trim() ? '先输入第一句话' : '新建会话并发送首条消息'}
                >
                  {busy ? '创建中…' : '开始会话'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  )
}