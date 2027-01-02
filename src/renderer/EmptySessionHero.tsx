/**
 * 0.33.0 会话窗口 P0-4：空会话 Hero——未打开会话时渲染工作区选择 + 模型 / 策略提示 + Composer。
 * 发送 = createSession → openSessionById → sendTurn（由 App 注入 onSend；失败 fail-visible 且保留输入文本）。
 *
 * CW-3（清单 H6 = Q-CW2，KnowWork 批 B）：原位升级为工作台首页——上半保留（眉题 + 工作区选择 + Composer 一字不改），
 * 下半新增三栏卡片（继续 / 工作区 / 知识与能力），随选中工作区切换。零 LLM、零后台任务、零新 IPC（除复用 workspace:fs-list）；
 * 「用此文件开始」= 显式新建会话 + 打开预览（落链 file/preview，文案写明，绝不后台静默建会话）；读取失败显式「读取失败」。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { FsListEntryDTO, SessionInfo, WorkspaceInfo } from '../shared/ipc-contract'

export interface EmptySessionHeroProps {
  workspaces: readonly WorkspaceInfo[]
  /** 当前侧栏选中的工作区（缺省预选） */
  initialWsId: string | null
  policyLabel: string
  modelLabel: string
  /** 发送：新建会话并落链首条消息；true = 已受理（清空输入），false = 未受理（保留文本） */
  onSend: (ws: WorkspaceInfo, text: string) => Promise<boolean>
  /** CW-3：各工作区会话列表（继续卡片取最近 5） */
  sessionsByWs?: Record<string, readonly SessionInfo[]>
  /** CW-3：待你处理聚合（待批 / 待答 / 故障 / 未读） */
  pendingCountOf?: (wsId: string) => number
  /** CW-3：打开既有会话 */
  onOpenSession?: (ws: WorkspaceInfo, sessionId: string) => void
  /** CW-3：跳转管理视图（repowiki / memory / caps） */
  onOpenView?: (view: string) => void
  /** CW-3：用此文件开始 = 显式新建会话 + 打开预览（落链 file/preview） */
  onStartWithFile?: (ws: WorkspaceInfo, relPath: string) => void
}

export function EmptySessionHero({ workspaces, initialWsId, policyLabel, modelLabel, onSend, sessionsByWs, pendingCountOf, onOpenSession, onOpenView, onStartWithFile }: EmptySessionHeroProps): ReactElement {
  const [wsId, setWsId] = useState<string>(initialWsId ?? workspaces[0]?.id ?? '')
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const taRef = useRef<HTMLTextAreaElement | null>(null)
  // CW-3：下半三卡数据（随选中工作区懒加载；读取失败显式标注，不伪造）
  const [topFiles, setTopFiles] = useState<FsListEntryDTO[] | null>(null)
  const [knowledge, setKnowledge] = useState<{ state: 'loading' | 'ok' | 'error'; label: string }>({ state: 'loading', label: '…' })
  const [memoryCount, setMemoryCount] = useState<number | null>(null)
  const [capCount, setCapCount] = useState<number | null>(null)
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
  // CW-3：下半三卡随选中工作区懒加载（零 LLM / 零后台；读取失败显式标注，不伪造计数）
  useEffect(() => {
    if (!wsId) {
      setTopFiles(null)
      return
    }
    let alive = true
    setTopFiles(null)
    setKnowledge({ state: 'loading', label: '…' })
    setMemoryCount(null)
    setCapCount(null)
    void window.car.workspaceFsList(wsId, '').then((r) => { if (alive) setTopFiles(r.entries) }).catch(() => { if (alive) setTopFiles([]) })
    void window.car.repoWikiGet(wsId).then((m) => { if (alive) setKnowledge({ state: 'ok', label: m ? '已生成' : '未生成' }) }).catch(() => { if (alive) setKnowledge({ state: 'error', label: '读取失败' }) })
    void window.car.memoryList(wsId).then((l) => { if (alive) setMemoryCount(l.length) }).catch(() => { if (alive) setMemoryCount(-1) })
    void window.car.capabilityList(wsId).then((r) => { if (alive) setCapCount(r.entries.length) }).catch(() => { if (alive) setCapCount(-1) })
    return () => { alive = false }
  }, [wsId])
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
      {ws && (
        <div className="eh-home" data-testid="workbench-home">
          <div className="eh-col" data-testid="home-continue">
            <div className="eh-col-title">继续</div>
            {(sessionsByWs?.[ws.id] ?? []).slice(0, 5).length === 0 ? (
              <div className="dim eh-empty-sm">还没有会话</div>
            ) : (
              (sessionsByWs?.[ws.id] ?? []).slice(0, 5).map((s) => (
                <button key={s.sessionId} type="button" className="eh-session" data-testid="home-session" title={s.title} onClick={() => onOpenSession?.(ws, s.sessionId)}>
                  <span className="eh-session-title">{s.title}</span>
                  <small className="dim">{s.eventCount} 事件</small>
                </button>
              ))
            )}
          </div>
          <div className="eh-col" data-testid="home-workspace">
            <div className="eh-col-title">工作区</div>
            <div className="dim eh-ws-path" title={ws.path}>{ws.name}</div>
            <div className="eh-pending" data-testid="home-pending">待你处理 {pendingCountOf?.(ws.id) ?? 0}</div>
            <div className="eh-topfiles">
              {topFiles === null && <div className="dim eh-empty-sm">载入中…</div>}
              {(topFiles ?? []).slice(0, 8).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className="eh-file"
                  data-testid="home-file"
                  disabled={f.kind === 'dir'}
                  title={f.kind === 'dir' ? '目录（不可「用此文件开始」）' : `用此文件开始 = 显式新建会话并打开预览（${f.path}）`}
                  onClick={() => onStartWithFile?.(ws, f.path)}
                >
                  {f.kind === 'dir' ? '📁' : '📄'} {f.name}
                </button>
              ))}
            </div>
          </div>
          <div className="eh-col" data-testid="home-knowledge">
            <div className="eh-col-title">知识与能力</div>
            <button type="button" className="eh-entry" data-testid="home-knowledge-btn" onClick={() => onOpenView?.('repowiki')}>
              知识 <span className="dim">{knowledge.label}</span>
            </button>
            <button type="button" className="eh-entry" data-testid="home-memory-btn" onClick={() => onOpenView?.('memory')}>
              记忆 <span className="dim">{memoryCount === null ? '…' : memoryCount < 0 ? '读取失败' : `${memoryCount} 条`}</span>
            </button>
            <button type="button" className="eh-entry" data-testid="home-caps-btn" onClick={() => onOpenView?.('caps')}>
              能力 <span className="dim">{capCount === null ? '…' : capCount < 0 ? '读取失败' : `${capCount} 项`}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}