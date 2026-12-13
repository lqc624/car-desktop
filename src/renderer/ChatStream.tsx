/**
 * 0.25.0 批 B（ZS-4 ~ ZS-8 / ZS-17②）：聊天流组件——消息流的渲染面（自 App.tsx 迁出；投影本体
 * buildChatItems 仍在 App.tsx，逻辑全在纯函数模块）。
 *
 * 结构与重渲纪律（2000 事件级会话 + 流式 60 增量/秒的负重面）：
 *  - 行键 = 种类前缀 + 链 seq（窗口化 / 插入 / 重排不串键）；回合段 TurnBlock = memo，判据**按值**
 *    （buildChatItems 每次重建都是新对象——按引用比则 memo 形同虚设）：新事件只重渲它所在的回合段；
 *  - 秒表读 tick 上下文（App 的 500ms 计时只进秒表组件，不进回合段 props）；
 *  - 动作面 / 在途授权集走上下文（App 提供恒稳引用）。
 *
 * 展示纪律：
 *  - 屏面文字的事实本体 = 落链事件；展开 / 收起 / 已复制是渲染层 UI 态（不落链不持久）；
 *  - 折叠不得掩盖失败：需关注的工具卡（失败 / 被拒 / 未派发 / 结果不明 / 结果未落链）在收起的分组里
 *    照常全量呈现（fail-visible）。
 */
import { createContext, Fragment, memo, useContext, useMemo, useState, type MouseEvent, type ReactElement } from 'react'
import { thinkHeadText, type StreamBuf } from './stream-thinking'
import type { ChatItem, FailActions, LineItem, MsgItem, ThinkItem, ToolCard, UserMsgItem } from './chat-items'
import { renderAgentMdDom } from './agent-md'
import { MdBody } from './MdBody'
import { toolArgSummary, toolLifecycle, toolNeedsAttention } from './tool-rows'
import { bigMessagePreview, foldToolResult, groupAutoOpen, groupSummaryText, rowKey, sameRows, splitTurnBlocks, type FlowRow, type GroupRow } from './chat-flow'
import { formatDuration } from './task-rows'

/** App 提供的动作面（latest-ref 恒稳对象——回合段 memo 的前提） */
export interface ChatStreamActions {
  forkSession: (seq: number) => void
  retractQueued: (turnId: string) => void
  editQueued: (turnId: string, text: string) => void
  sendText: (text: string) => void
  retryFailedTurn: (src: FailActions['retry']) => void
  copyCause: (text: string) => void
  /** 复制到剪贴板；false = 不可用（调用方显式呈现，禁静默） */
  copyText: (text: string) => Promise<boolean>
  openFileViewer: (rawPath: string) => void
  openSubagentChain: (subagentId: string) => void
  openAudit: () => void
  /** 定位到授权卡（滚动 + 闪一下） */
  jumpToAuthz: (requestId: string) => void
}

const ActionsContext = createContext<ChatStreamActions | null>(null)
/** 在途授权：callId → requestId（工具卡「等待授权」徽标 ↔ 授权卡互锚） */
const PendingAuthzContext = createContext<ReadonlyMap<string, string>>(new Map())
/** 计时 tick（App 的 500ms 秒表 / 倒计时计时器）——仅秒表组件消费 */
export const ChatTickContext = createContext(0)

const useActions = (): ChatStreamActions => useContext(ActionsContext) as ChatStreamActions

// ────────────── 秒表 / 复制 ──────────────

function Stopwatch({ startTs }: { startTs: number }): ReactElement {
  const tick = useContext(ChatTickContext)
  return (
    <span className="tc-badge tc-run" data-testid="tool-stopwatch" title="执行中耗时（展示口径——起点 = 调用落链时刻）">
      ⏱ {formatDuration(Math.max(0, tick - startTs))}
    </span>
  )
}

function CopyButton({ text, testid }: { text: string; testid: string }): ReactElement {
  const actions = useActions()
  const [state, setState] = useState<'ok' | 'fail' | null>(null)
  const onCopy = (): void => {
    void actions.copyText(text).then((ok) => {
      setState(ok ? 'ok' : 'fail')
      window.setTimeout(() => setState(null), ok ? 1500 : 4000)
    })
  }
  return (
    <button className="link-btn" data-testid={testid} onClick={onCopy} title="复制全文到剪贴板">
      {state === 'ok' ? '已复制' : state === 'fail' ? '复制失败（剪贴板不可用）' : '复制'}
    </button>
  )
}

// ────────────── 助手气泡（Markdown） ──────────────

function AgentBubbleBody({ text, streaming = false }: { text: string; streaming?: boolean }): ReactElement {
  const actions = useActions()
  const [full, setFull] = useState(false)
  // 流式中间帧不预览（正文还在长——截断反而让人以为断了）；成文后超大消息只给前缀
  const big = useMemo(() => (streaming ? null : bigMessagePreview(text)), [text, streaming])
  const shown = big !== null && big.previewed && !full ? big.head : text
  const html = useMemo(() => renderAgentMdDom(shown, { cache: !streaming }), [shown, streaming])
  /** 代码块复制（钮在 dangerouslySetInnerHTML 之内——命令式改钮文案；该节点 React 不 diff） */
  const onCopyCode = (e: MouseEvent<HTMLDivElement>): void => {
    const btn = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-code-copy]')
    if (!btn) return
    e.preventDefault()
    const code = btn.closest('.code-wrap')?.querySelector('pre code')?.textContent ?? ''
    btn.textContent = '…'
    void actions.copyText(code).then((ok) => {
      btn.textContent = ok ? '已复制' : '复制失败'
      window.setTimeout(() => {
        btn.textContent = '复制'
      }, ok ? 1500 : 4000)
    })
  }
  return (
    <>
      <div className="md-wrap" onClickCapture={onCopyCode}>
        <MdBody className="md-body" html={html} />
      </div>
      {big !== null && big.previewed && (
        <button className="link-btn msg-full-toggle" data-testid="msg-full-toggle" onClick={() => setFull(!full)}>
          {full ? '收起全文' : `显示全文（共 ${big.chars} 字符）`}
        </button>
      )}
    </>
  )
}
export const AgentBubble = memo(AgentBubbleBody)

// ────────────── 工具卡 ──────────────

const CMD_FOLD_LINES = 6

function ToolCardBody({ card }: { card: ToolCard }): ReactElement {
  const actions = useActions()
  const requestId = useContext(PendingAuthzContext).get(card.callId)
  const lc = useMemo(() => toolLifecycle(card, { authzWaiting: requestId !== undefined }), [card, requestId])
  const summary = useMemo(() => toolArgSummary(card.tool, card.args), [card.tool, card.args])
  const fold = useMemo(() => (card.result !== null ? foldToolResult(card.result) : null), [card.result])
  const [resultOpen, setResultOpen] = useState(false)
  const [argsOpen, setArgsOpen] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)
  const warn = lc.phase === 'failed' || lc.phase === 'denied' || lc.phase === 'aborted' || lc.phase === 'recovered' || lc.phase === 'missing' || lc.badge === '非零退出'
  const cmdLines = summary.kind === 'command' ? summary.text.split(/\r\n|\r|\n/) : null
  return (
    <div className="msg agent" data-seq={card.seq}>
      <div className="who">CR</div>
      <div className="bubble">
        <div className={`toolcard lc-${lc.phase}`} data-testid={`tool-card-${card.callId}`}>
          <div className="tc-head">
            <span className="tc-title">{lc.title}</span>
            <code className="tc-tool">{card.tool}</code>
            {(lc.phase === 'running' || lc.phase === 'authz') && <Stopwatch startTs={card.callTs} />}
            {lc.phase === 'authz' && requestId !== undefined && (
              <button
                className="tc-badge tc-warn tc-click"
                data-testid={`tool-authz-waiting-${card.callId}`}
                title="等待你在授权卡上批准 / 拒绝——点击定位到授权卡"
                onClick={() => actions.jumpToAuthz(requestId)}
              >
                等待授权
              </button>
            )}
            {/* 等待授权且授权卡在途：可点的互锚钮已在卡头——同文案静态徽标不再出（终验截图：两个「等待授权」并排）；
                授权卡不在本流（子链调用等）时落回静态徽标 */}
            {lc.badge !== null && !(lc.phase === 'authz' && requestId !== undefined) && (
              <span className={`tc-badge${warn ? ' tc-warn' : ''}`}>{lc.badge}</span>
            )}
            {card.authz === 'granted' && <span className="tag ok">已授权</span>}
          </div>
          <div className="tc-body">
            {summary.kind === 'command' && cmdLines !== null && (
              <>
                <pre className="tc-cmd">{cmdOpen ? summary.text : cmdLines.slice(0, CMD_FOLD_LINES).join('\n')}</pre>
                {cmdLines.length > CMD_FOLD_LINES && !cmdOpen && (
                  <button className="link-btn" data-testid="tool-cmd-expand" onClick={() => setCmdOpen(true)}>
                    展开全部 {cmdLines.length} 行
                  </button>
                )}
              </>
            )}
            {summary.kind === 'path' &&
              (card.argsPath !== undefined ? (
                <code className="file-path" title="点击打开文件查看器（fs_read 同管线预览 · 动作落链）" onClick={() => actions.openFileViewer(card.argsPath!)}>
                  {summary.text}
                </code>
              ) : (
                <code>{summary.text}</code>
              ))}
            {summary.kind === 'count' && <span>{summary.text}</span>}
            {summary.kind === 'task' && (
              <>
                <span className="tc-task">{summary.text}</span>
                <span className="tc-badge">{summary.badge}</span>
              </>
            )}
            {summary.kind === 'action' && (
              <>
                <span>{summary.text}</span>
                {summary.detail !== undefined && <code className="tc-detail">{summary.detail}</code>}
              </>
            )}
            {summary.kind === 'keys' && <code>{summary.text}</code>}
            {summary.kind === 'none' && <span className="dim">{summary.text}</span>}
            {card.args !== null && (
              <button className="link-btn tc-args-toggle" data-testid="tool-args-toggle" title="原始参数 JSON（链上 toolCall.args）" onClick={() => setArgsOpen(!argsOpen)}>
                {argsOpen ? '收起参数' : '参数'}
              </button>
            )}
            {argsOpen && card.args !== null && <pre className="tc-args">{JSON.stringify(card.args, null, 2)}</pre>}
          </div>
          {lc.detail !== null && <div className="tc-detail-line">{lc.detail}</div>}
          {fold !== null &&
            (fold.folded && !resultOpen ? (
              <>
                <pre className="tc-result">{fold.head}</pre>
                <div className="tc-foot">
                  <button className="link-btn" data-testid="tool-result-expand" onClick={() => setResultOpen(true)}>
                    展开全文（共 {fold.chars} 字符 · {fold.lines} 行）
                  </button>
                  <CopyButton text={card.result ?? ''} testid="tool-result-copy" />
                </div>
              </>
            ) : (
              <>
                <pre className="tc-result">{card.result}</pre>
                {fold.folded && (
                  <div className="tc-foot">
                    <button className="link-btn" data-testid="tool-result-expand" onClick={() => setResultOpen(false)}>
                      收起到头段
                    </button>
                    <CopyButton text={card.result ?? ''} testid="tool-result-copy" />
                  </div>
                )}
              </>
            ))}
          {card.error !== null && <div className="err-line">{card.error}</div>}
        </div>
      </div>
    </div>
  )
}
export const ToolCardView = memo(ToolCardBody)

/** 分组展开的分页步长（长工具环一次铺开上千节点 = 回到窗口化前的负重） */
const GROUP_PAGE = 12

function ToolGroupBody({ row }: { row: GroupRow }): ReactElement {
  const pendingAuthz = useContext(PendingAuthzContext)
  // 自动态走 groupAutoOpen（运行中展开；含用户亲手批准过的卡 → 回合收口前保持展开——2026-12-13 裁决：
  // bash_run 启动即返回，否则刚批准的命令和退出码 6~20ms 内被折进组头）；用户点过 = 以用户为准
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  const [limit, setLimit] = useState(GROUP_PAGE)
  const open = userOpen ?? groupAutoOpen(row)
  // 需关注只看工具卡（段内的策略自动放行叙事行永不需关注）
  const attention = useMemo(() => row.items.map((it) => it.kind === 'tool' && toolNeedsAttention(it.card)), [row.items])
  const attentionCount = attention.reduce((n, a) => (a ? n + 1 : n), 0)
  const lastAttention = attention.reduce((m, a, i) => (a ? i : m), -1)
  // 展开态下需关注的卡也不得分页吞掉：显示前缀至少覆盖最后一张需关注卡
  const shownCount = open ? Math.min(row.items.length, Math.max(limit, lastAttention + 1)) : 0
  const visible = open ? row.items.slice(0, shownCount) : row.items.filter((_, i) => attention[i])
  const shownCards = visible.filter((it) => it.kind === 'tool').length
  const rest = row.cardCount - shownCards
  const waiting = row.items.some((it) => it.kind === 'tool' && it.card.running && pendingAuthz.has(it.card.callId))
  return (
    <div className={`tool-group${open ? ' open' : ''}`} data-testid="tool-group" data-seq={row.seq}>
      <button
        className="tg-head"
        data-testid="tool-group-toggle"
        onClick={() => setUserOpen(!open)}
        title={open ? '收起本段工具卡（需关注的卡保持可见）' : '展开本段全部工具卡'}
      >
        <span className="tg-caret">{open ? '▾' : '▸'}</span>
        <span className="tg-summary">{groupSummaryText(row.counts)}</span>
        {row.running && (
          <span className="tc-badge tc-run">
            <span className="sp-spin" />
            执行中
          </span>
        )}
        {waiting && <span className="tc-badge tc-warn">等待授权</span>}
        {attentionCount > 0 && <span className="tc-badge tc-warn">{attentionCount} 项需关注</span>}
        <span className="tg-count">{row.cardCount} 张</span>
      </button>
      {visible.map((it) => (
        <ItemViewMemo key={rowKey({ kind: 'item', seq: it.seq, item: it })} item={it} />
      ))}
      {open && rest > 0 && (
        <button className="link-btn tg-more" data-testid="tool-group-more" onClick={() => setLimit((n) => n + GROUP_PAGE)}>
          再显示 {Math.min(GROUP_PAGE, rest)} 张（还剩 {rest} 张）
        </button>
      )}
    </div>
  )
}
export const ToolGroupView = memo(ToolGroupBody)

// ────────────── 消息 / 叙事行 / 思考块 ──────────────

function UserMsgBody({ item }: { item: UserMsgItem }): ReactElement {
  const actions = useActions()
  return (
    <div className={`msg user${item.retracted ? ' retracted' : ''}`} data-seq={item.seq}>
      <div className="who">
        我
        {item.pending && <span className="pending-badge">待执行</span>}
        {/* 0.24.0（ZS-2）：已撤回的排队消息——置灰留痕（原文留链审计可查；永不执行、不进模型上下文） */}
        {item.retracted && (
          <span className="pending-badge retracted-badge" title="该排队消息已撤回：不再执行，也不进后续模型上下文（turn/retract 叙事落链；原文审计页可查）">
            已撤回
          </span>
        )}
        <button className="mini fork-btn" data-testid={`fork-at-${item.seq}`} title="从此分叉（子会话回到这条消息之前——重新问/改问法，原链不动；⎇ 谱系后缀自动）" onClick={() => actions.forkSession(item.seq)}>
          ⎇ 分叉
        </button>
        {/* 0.24.0（ZS-2）：排队中消息的动作——撤回（不执行且不进模型上下文）/ 编辑（撤回原条 + 原文回输入框） */}
        {item.pending && item.turnId && (
          <span className="queue-ops" data-testid={`queue-ops-${item.turnId}`}>
            <button
              className="mini"
              data-testid={`retract-${item.turnId}`}
              title="撤回：这条排队消息不再执行、也不进模型上下文（turn/retract 叙事落链——原文审计页可查；已开始执行的回合不可撤回）"
              onClick={() => actions.retractQueued(item.turnId)}
            >
              撤回
            </button>
            <button className="mini" data-testid={`edit-queued-${item.turnId}`} title="编辑：撤回原条并把原文带回输入框——改完重新发送（已落链的消息不改写）" onClick={() => actions.editQueued(item.turnId, item.text)}>
              编辑
            </button>
          </span>
        )}
      </div>
      <div className="bubble">{item.text}</div>
    </div>
  )
}
const UserMsgView = memo(UserMsgBody)

function AgentMsgBody({ item }: { item: MsgItem }): ReactElement {
  return (
    <div className="msg agent" data-seq={item.seq}>
      <div className="who">CR</div>
      <div className="bubble">
        <AgentBubble text={item.text} />
      </div>
    </div>
  )
}
const AgentMsgView = memo(AgentMsgBody)

function LineBody({ item }: { item: LineItem }): ReactElement {
  const actions = useActions()
  return (
    <div className={`line ${item.tone}${item.turnFailed ? ' turn-failed' : ''}`} data-seq={item.seq}>
      {item.text}
      {/* 0.24.0（ZS-3）：失败 / 截断回合动作——【继续】（原文「继续」交回模型接着跑）/
          【重发为新回合】（同一输入重来，原收口不改写）/【复制成因】 */}
      {item.failActions && (
        <div className="fail-actions" data-testid="turn-failed-actions">
          <button
            className="btn"
            data-testid="turn-failed-continue"
            title="发送「继续」——上下文保留，模型从当前进度接着跑（与手打「继续」同形态，落链可审计）"
            onClick={() => actions.sendText('继续')}
          >
            继续
          </button>
          <button
            className="btn"
            data-testid="turn-failed-retry"
            title={`重发为新回合：同一条输入重来（retryOf 锚定本回合 ${item.failActions.retry.turnId}；原收口不改写；排队中则按落链序执行）`}
            onClick={() => actions.retryFailedTurn(item.failActions!.retry)}
          >
            重发为新回合
          </button>
          {item.failActions.causeText && (
            <button className="btn" data-testid="turn-failed-copy" title="复制成因文本（排查 / 反馈用）" onClick={() => actions.copyCause(item.failActions!.causeText!)}>
              复制成因
            </button>
          )}
        </div>
      )}
      {item.subagentLink && <button className="link-btn" onClick={() => actions.openSubagentChain(item.subagentLink!)}>查看子链 ↗</button>}
      {item.auditJump && <button className="link-btn" onClick={() => actions.openAudit()}>审计原文 ↗</button>}
    </div>
  )
}
export const LineRow = memo(LineBody)

/** v0.20.0：回合后思考块（开关 ON 态主面）——0.25.0 起按响应轮分段；折叠头 = 计数 + 本轮耗时（thinkHeadText），展开 = 链上原文 */
function ThinkBlockBody({ item }: { item: ThinkItem }): ReactElement {
  const [open, setOpen] = useState(false)
  return (
    <div className="msg agent think-block" data-testid={`think-block-${item.seq}`} data-seq={item.seq}>
      <div className="who">CR</div>
      <div className="bubble">
        <button
          className="think-head"
          data-testid="think-head"
          onClick={() => setOpen(!open)}
          title={
            open
              ? '收起思考过程'
              : '展开思考过程（链上 thinking 原文——仅展示面，不进上下文）。本轮耗时 = 上一事件到本轮响应落地（链上不记流式时刻——不是单独的思考时长）'
          }
        >
          <span className="think-caret">{open ? '▾' : '▸'}</span>
          {thinkHeadText(item)}
        </button>
        {open && <pre className="think-body">{item.text}</pre>}
      </div>
    </div>
  )
}
export const ThinkBlock = memo(ThinkBlockBody)

function ItemView({ item }: { item: ChatItem }): ReactElement {
  switch (item.kind) {
    case 'msg':
      return item.role === 'user' ? <UserMsgView item={item as UserMsgItem} /> : <AgentMsgView item={item} />
    case 'tool':
      return <ToolCardView card={item.card} />
    case 'think':
      return <ThinkBlock item={item} />
    default:
      return <LineRow item={item} />
  }
}
const ItemViewMemo = memo(ItemView)

// ────────────── 回合段 / 分隔线 / 流式尾 ──────────────

function NewContentDivider(): ReactElement {
  return (
    <div className="new-content-divider" data-testid="new-content-divider">
      <span>以下为新内容</span>
    </div>
  )
}

interface TurnBlockProps {
  rows: FlowRow[]
  /** 分隔线插在哪一行之前（行键；null = 本段无分隔线） */
  dividerKey: string | null
}

function TurnBlockBody({ rows, dividerKey }: TurnBlockProps): ReactElement {
  return (
    <>
      {rows.map((row) => (
        <Fragment key={rowKey(row)}>
          {dividerKey !== null && dividerKey === rowKey(row) && <NewContentDivider />}
          {row.kind === 'item' ? <ItemViewMemo item={row.item} /> : <ToolGroupView row={row} />}
        </Fragment>
      ))}
    </>
  )
}
/** 回合段 memo：新事件只重渲它所在的回合段（判据按值——见 chat-flow sameRows） */
export const TurnBlock = memo(TurnBlockBody, (a, b) => a.dividerKey === b.dividerKey && sameRows(a.rows, b.rows))

function StreamTailBody({ stream, showThinking }: { stream: StreamBuf | null; showThinking: boolean }): ReactElement {
  return (
    <>
      {/* v0.9.0（D-SD3）：思考条——掩蔽流滚动呈现（内核侧已脱敏；即时态，assistant/turnEnd
          到达清零由叙事面接管）。v0.20.0 双态：开关 ON = 原文实时条（既有面）；OFF = 掩蔽
          指示行（仅「思考中」标签零原文——D-C1 纪律面，审计页恒可查） */}
      {stream && stream.thinking &&
        (showThinking ? (
          <div className="msg agent thinking-live">
            <div className="who">CR</div>
            <div className="bubble">
              <span className="think-label">思考中</span>
              {stream.thinking}
              <span className="stream-cursor" aria-hidden />
            </div>
          </div>
        ) : (
          <div className="line dim" data-testid="thinking-masked">
            思考中…（思考过程显示已关闭——原文审计页可见）
          </div>
        ))}
      {/* 1.19.0：流式增量气泡（生成中实时上屏——内核脱敏放行段；assistant 事件到达即被事件全文取代）。
          0.25.0（ZS-4）：正文走 Markdown（光标由 CSS 接在末块行尾） */}
      {stream && (stream.text || stream.toolName) && (
        <div className="msg agent streaming" data-testid="stream-bubble">
          <div className="who">CR</div>
          <div className="bubble">
            {stream.text ? (
              <AgentBubble text={stream.text} streaming />
            ) : (
              <>
                <span className="dim">
                  正在调用工具 <code>{stream.toolName}</code>…（参数流式生成中）
                </span>
                <span className="stream-cursor" aria-hidden />
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
}
const StreamTail = memo(StreamTailBody)

export interface ChatStreamProps {
  rows: FlowRow[]
  /** 新内容分隔线插在 rows 的哪个下标之前（−1 = 不插） */
  dividerIndex: number
  stream: StreamBuf | null
  showThinking: boolean
  actions: ChatStreamActions
  pendingAuthz: ReadonlyMap<string, string>
}

function ChatStreamBody({ rows, dividerIndex, stream, showThinking, actions, pendingAuthz }: ChatStreamProps): ReactElement {
  const blocks = useMemo(() => splitTurnBlocks(rows), [rows])
  const dividerKey = dividerIndex >= 0 && dividerIndex < rows.length ? rowKey(rows[dividerIndex]!) : null
  return (
    <ActionsContext.Provider value={actions}>
      <PendingAuthzContext.Provider value={pendingAuthz}>
        {blocks.map((b) => (
          <TurnBlock
            key={b.key}
            rows={b.rows}
            dividerKey={dividerKey !== null && b.rows.some((r) => rowKey(r) === dividerKey) ? dividerKey : null}
          />
        ))}
        <StreamTail stream={stream} showThinking={showThinking} />
      </PendingAuthzContext.Provider>
    </ActionsContext.Provider>
  )
}
/** 按引用 memo：App 的 500ms 计时 / 输入框击键等重渲不进消息流（秒表经 ChatTickContext 自行更新） */
export const ChatStream = memo(ChatStreamBody)
