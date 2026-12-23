/**
 * 0.29.0 批 D（ZS-14）：子链只读对话视图——父会话行「N 子链」→ 选一条子链 → 这里按对话形态回放。
 * 0.32.0 翻案⑧（S2）：**实时跟随**——子代理仍在后台跑时，子链落链事件与流式增量经 App 侧归并器
 * （chain-live.ts）自动并入并贴底；用户上翻即暂停跟随（【回到最新】回到底部）；子链收口 → 「已收口」。
 *
 * 口径：
 *  - 数据 = 宿主 `session:open` 回包 events + 现场推送，由 App 经 chain-live 归并器投影后以 `items`
 *    （buildChatItems——与主聊天流同一投影函数）注入；本组件零 IPC、零投影逻辑；
 *  - 四态徽标（chainLiveBadge）：实时 · 跟随中 / 已暂停跟随 / 已收口 · 时刻 / 只读快照 · 时刻（子链早已收口）；
 *  - 状态行：子链授权卡归父会话快照（pendingAuthz.sessionId = 父）——子链自己显示「等待授权（在父会话）」；
 *    子链自身提问卡显示「等待提问」；
 *  - 工具卡只给一行摘要（工具名 + 参数预览 + 结果首行），不展开——细看走【审计】；
 *  - 只读：无输入框、不发消息、不终止（终止在任务面板行；授权卡在父会话处理）。
 */
import { useEffect, useMemo, useRef, type ReactElement } from 'react'
import { MdBody } from './MdBody'
import { renderAgentMdDom } from './agent-md'
import { chainLiveBadge, type ChainLiveState } from './chain-live.ts'
import type { ChatItem, ToolCard } from './chat-items'

export type ChainViewState = ChainLiveState

export interface ChainViewTarget {
  workspaceId: string
  parentSessionId: string
  childId: string
}

/** 贴底判定阈值（px）：距底不足即视为跟随中 */
const FOLLOW_THRESHOLD_PX = 24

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

/** 页脚提示（按态） */
export function followHintOf(mode: ChainLiveState['mode']): string {
  switch (mode) {
    case 'live':
      return '实时跟随：子 Agent 在后台运行，输出自动并入并贴底 · 上翻即暂停 · 授权卡在父会话处理'
    case 'paused':
      return '已暂停跟随：内容照常并入但不拽回 · 【回到最新】贴底'
    case 'settled':
      return '已收口：子 Agent 已结束 · 刷新 = 重新对齐链头 · 授权卡在父会话处理'
    case 'loading':
      return '读取中…'
    case 'error':
      return '视图异常：投影缺口或冲突，禁静默拼接 · 关闭重开重新对齐'
    default:
      return '只读快照：打开时刻的链内容（子链已收口，不订阅增量）· 刷新 = 重新拉取 · 授权卡在父会话处理'
  }
}

export function ChainView({ state, items, parentSessionId, statusLine, showThinking, onFollowChange, onClose, onRefresh, onOpenAudit, embedded = false }: {
  state: ChainViewState
  /** App 用 buildChatItems 投影好的行（与主聊天流同一纯函数） */
  items: ChatItem[]
  parentSessionId: string
  /** 「等待授权（在父会话）」/「等待提问」——null = 不显示 */
  statusLine: string | null
  /** 实时思考流是否上屏原文（沿用主面「显示思考过程」开关；关闭 = 只显「思考中」） */
  showThinking: boolean
  /** 跟随开关（滚动位置驱动；【回到最新】亦经此入口） */
  onFollowChange: (follow: boolean) => void
  onClose: () => void
  onRefresh: () => void
  onOpenAudit: () => void
  /** 0.33.0 会话窗口 P0-3：嵌入右栏 dock（保留 .fv-mask / data-testid 语义，去掉全屏 fixed 遮罩） */
  embedded?: boolean
}): ReactElement {
  const { childId, events, stream, mode, error } = state
  const bodyRef = useRef<HTMLDivElement | null>(null)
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
  const streamText = stream?.text ?? ''
  const streamThinking = stream?.thinking ?? ''
  const streamTool = stream?.toolName ?? null
  // 实时跟随：内容增长即贴底（暂停态不拽回）
  useEffect(() => {
    if (mode !== 'live') return
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [mode, events.length, streamText, streamThinking, streamTool])
  const onScroll = (): void => {
    const el = bodyRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_THRESHOLD_PX
    if (atBottom && mode === 'paused') onFollowChange(true)
    else if (!atBottom && mode === 'live') onFollowChange(false)
  }
  const backToLatest = (): void => {
    onFollowChange(true)
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
  }
  return (
    <div
      className={`fv-mask${embedded ? ' fv-embed' : ''}`}
      data-testid="chain-view"
      data-child-id={childId}
      data-mode={mode}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="fv chain-view">
        <div className="fv-head">
          <span className="fv-ico">⑂</span>
          <div>
            <div className="fv-name">子链 · {childId}</div>
            <div className="fv-meta">父会话 {parentSessionId} · {events.length} 项</div>
          </div>
          {/* 0.32.0：外层 data-testid="chain-snapshot-at" 自批 D 起就是 e2e 的「视图就绪 + 时刻」锚点——保留；
              内层 chain-live-badge = 四态徽标文案（只读快照 / 实时 · 跟随中 / 已暂停跟随 / 已收口 · 时刻 / 视图异常） */}
          <span data-testid="chain-snapshot-at">
            <span className={`fv-badge${mode === 'live' ? ' live' : mode === 'error' ? ' warn' : ''}`} data-testid="chain-live-badge">{chainLiveBadge(state)}</span>
          </span>
          <button className="fv-close" title="关闭" onClick={onClose}>✕</button>
        </div>
        {statusLine !== null && (
          <div className="chain-status" data-testid="chain-status" role="status">{statusLine}</div>
        )}
        <div className="fv-body chain-body" data-testid="chain-body" ref={bodyRef} onScroll={onScroll}>
          {error !== null ? (
            <p className="fv-err">{error}</p>
          ) : rows.length === 0 && stream === null ? (
            <p className="dim">{mode === 'loading' ? '读取中…（session:open 回放子链链上事件）' : '子链为空'}</p>
          ) : (
            rows.map((r) => <div key={r.key}>{r.node}</div>)
          )}
          {/* 0.32.0 实时增量（渲染提示面——子链 assistant 全文落链即被事件行取代，屏幕无第二事实源） */}
          {stream !== null && streamThinking !== '' && (
            showThinking ? (
              <div className="chain-think chain-live-think" data-testid="chain-stream-think">
                思考中 {streamThinking}
                <span className="stream-cursor" aria-hidden />
              </div>
            ) : (
              <div className="chain-think" data-testid="chain-stream-think">思考中…</div>
            )
          )}
          {stream !== null && streamText !== '' && (
            <div className="chain-msg agent streaming chain-live-stream" data-testid="chain-stream-bubble">
              <MdBody className="md-body" html={renderAgentMdDom(streamText)} />
            </div>
          )}
          {stream !== null && streamText === '' && streamTool !== null && (
            <div className="chain-line dim chain-live-stream" data-testid="chain-stream-tool">
              正在调用工具 <code>{streamTool}</code>…（参数流式生成中）
              <span className="stream-cursor" aria-hidden />
            </div>
          )}
        </div>
        <div className="fv-foot">
          <button className="btn sm" disabled={mode === 'loading'} onClick={onRefresh}>刷新</button>
          {mode === 'paused' && (
            <button className="btn sm primary chain-latest" data-testid="chain-live-latest" onClick={backToLatest}>回到最新 ↓</button>
          )}
          <button className="btn sm" onClick={onOpenAudit}>审计</button>
          <button className="btn sm" onClick={onClose}>关闭</button>
          <span className="fv-hint">{followHintOf(mode)}</span>
        </div>
      </div>
    </div>
  )
}
