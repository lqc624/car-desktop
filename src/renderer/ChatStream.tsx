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
import { createContext, Fragment, memo, useContext, useEffect, useMemo, useState, type MouseEvent, type ReactElement } from 'react'
import { thinkHeadText, type StreamBuf } from './stream-thinking'
import type { ChatItem, FailActions, LineItem, MsgItem, StopFact, ThinkItem, ToolCard, UserMsgItem } from './chat-items'
import type { RunProgressState } from '../shared/ipc-contract'
import { ACCEPTANCE_PAUSED_CODES, closingSummaryLines, completionLabel, runDividerText, runHeadText, runHeadView, stopBarVisible, type CheckpointFact, type ContFact, type RunHead } from './run-progress.ts'
import { renderAgentMdDom } from './agent-md'
import { MdBody } from './MdBody'
import { toolArgSummary, toolLifecycle, toolNeedsAttention } from './tool-rows'
import { bigMessagePreview, foldToolResult, groupAutoOpen, groupSummaryText, rowKey, sameRows, splitTurnBlocks, type FlowRow, type GroupRow } from './chat-flow'
import { foldProcessRows, normalizeCollapseTiming, normalizeFoldMode, type CollapseTiming, type FoldMode, type FoldSegment } from './chat-fold.ts'
import { formatDuration } from './task-rows'
import { TurnChangesRow } from './ChangesList'
import type { FileChange } from './file-changes'
import { toggleVote, type FeedbackVote, type MessageFeedback } from './message-feedback.ts'
import { turnUsageText, type TurnUsage } from './turn-usage.ts'

/** App 提供的动作面（latest-ref 恒稳对象——回合段 memo 的前提） */
export interface ChatStreamActions {
  forkSession: (seq: number) => void
  /** 0.26.0 批 C（C4）：改问法 = 从该条分叉 + 原文带入子会话输入框（原链零改写） */
  rephrase: (seq: number, text: string) => void
  retractQueued: (turnId: string) => void
  editQueued: (turnId: string, text: string) => void
  sendText: (text: string) => void
  retryFailedTurn: (src: FailActions['retry']) => void
  copyCause: (text: string) => void
  /** 复制到剪贴板；false = 不可用（调用方显式呈现，禁静默） */
  copyText: (text: string) => Promise<boolean>
  openFileViewer: (rawPath: string) => void
  /** 0.28：会话产出文件（fs_write 卡片的路径）→ 右侧产出区的一个块 */
  openProduced: (rawPath: string) => void
  /** 0.30.0 批 E（ZS-16）：打开某次文件变更的 diff（seq = toolResult 链 seq——file:diff / file:restore 的入参锚） */
  openDiff: (seq: number) => void
  openSubagentChain: (subagentId: string) => void
  openAudit: () => void
  /** 定位到授权卡（滚动 + 闪一下） */
  jumpToAuthz: (requestId: string) => void
  /** CR-3（R9）止损动作条：【继续执行】= 发一条固定短消息开新 Run（预算重新计算） */
  continueRun: () => void
  /** CR-3（R9）止损动作条：【调整预算】= 去设置页的连续执行一节 */
  openContinuationSettings: () => void
  /** VB 批人工三键（验收挂起行）：【重试验收】= 重跑验收器不续执行者；【按现状收口】= 人担责收口（原结论保留） */
  acceptanceRetry: (runId: string) => void
  acceptanceOverride: (runId: string) => void
  /** VB 批人工三键：【继续执行（带差距）】= 带着验收意见发固定短消息开新 Run */
  continueWithGaps: () => void
  // ── 0.34.0 P1-8：消息操作（赞/踩反馈 · 选区引用 · 轮次用量行）──
  /** 端侧会话键 ws::sid（反馈端侧键用；不落链） */
  sessionKey?: string
  /** 写入 / 取消消息反馈（vote=null 取消；note 仅踩附原因） */
  feedback?: (seq: number, vote: FeedbackVote | null, note?: string) => void
  /** 读取当前反馈（初始态；无 = null） */
  readFeedback?: (seq: number) => MessageFeedback | null
  /** 选区引用进 Composer 原子引用胶囊 */
  quote?: (text: string) => void
  /** 回合 → token 用量（链上 turnEnd.meta.usage 派生；无键 = 不显示） */
  turnUsage?: ReadonlyMap<string, TurnUsage>
}

const ActionsContext = createContext<ChatStreamActions | null>(null)
/** 在途授权：callId → requestId（工具卡「等待授权」徽标 ↔ 授权卡互锚） */
const PendingAuthzContext = createContext<ReadonlyMap<string, string>>(new Map())
/** 计时 tick（App 的 500ms 秒表 / 倒计时计时器）——仅秒表组件消费 */
export const ChatTickContext = createContext(0)
/**
 * CR-2（R1 段头的实时值）：App 的运行时快照 progress 与快照时刻——段头按它取实时轮次 / 步数 / 时长
 * （时长随秒表 tick 续走）；空闲 = progress null，段头退回链上末检查点。仅段头组件消费。
 */
export interface RunProgressLive {
  progress: RunProgressState | null
  ts: number | null
}
export const RunProgressContext = createContext<RunProgressLive>({ progress: null, ts: null })

/**
 * 0.26.0 批 C（C3）：会话内查找 / 问题地图的定位目标——命中的工具卡可能折在收起的分组里，
 * 目标所在分组自动展开并翻到该卡（否则 data-seq 锚点不在 DOM，定位必落空）。
 * nonce = 每次跳转唯一（同一 seq 连点两次仍重触发）。
 */
export interface FocusSeq {
  seq: number
  nonce: number
}
const FocusSeqContext = createContext<FocusSeq | null>(null)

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
  const [quotePop, setQuotePop] = useState<{ text: string; left: number; top: number } | null>(null)
  // 流式中间帧不预览（正文还在长——截断反而让人以为断了）；成文后超大消息只给前缀
  const big = useMemo(() => (streaming ? null : bigMessagePreview(text)), [text, streaming])
  const shown = big !== null && big.previewed && !full ? big.head : text
  const html = useMemo(() => renderAgentMdDom(shown, { cache: !streaming }), [shown, streaming])
  /** 0.34.0 P1-8：选区引用——仅助手正文选区出【引用】浮钮，点击进 Composer 原子引用胶囊（不改写原链） */
  const onSelectQuote = (e: MouseEvent<HTMLDivElement>): void => {
    if (streaming) return
    const sel = window.getSelection()
    const picked = sel?.toString().trim() ?? ''
    const anchor = sel?.anchorNode ?? null
    if (!picked || !anchor || !(e.currentTarget as HTMLElement).contains(anchor)) {
      setQuotePop(null)
      return
    }
    const range = sel!.rangeCount > 0 ? sel!.getRangeAt(0) : null
    const rect = range?.getBoundingClientRect()
    setQuotePop({
      text: picked.slice(0, 4000),
      left: Math.max(8, Math.min((rect?.left ?? 0) + (rect?.width ?? 0) / 2, window.innerWidth - 90)),
      top: Math.max(8, (rect?.top ?? 0) - 34),
    })
  }
  const takeQuote = (): void => {
    if (!quotePop) return
    actions.quote?.(quotePop.text)
    setQuotePop(null)
    window.getSelection()?.removeAllRanges()
  }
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
      <div className="md-wrap" onClickCapture={onCopyCode} onMouseUp={onSelectQuote}>
        <MdBody className="md-body" html={html} />
      </div>
      {quotePop && (
        <button
          type="button"
          className="quote-pop"
          data-testid="quote-btn"
          style={{ left: quotePop.left, top: quotePop.top }}
          title="引用所选文字到输入框（原子引用胶囊；发送时随正文带上，不改写原链）"
          onMouseDown={(e) => e.preventDefault()}
          onClick={takeQuote}
        >
          ❝ 引用
        </button>
      )}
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
  const [whyOpen, setWhyOpen] = useState(false) // 0.37.0（清单 F2 b）：授权拒绝的原因（可展开）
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
                <code className="file-path" title={card.tool === 'fs_write' ? '点击在右侧产出区查看这个文件（fs_read 同管线预览 · 动作落链）' : '点击打开文件查看器（fs_read 同管线预览 · 动作落链）'} onClick={() => (card.tool === 'fs_write' ? actions.openProduced : actions.openFileViewer)(card.argsPath!)}>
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
            {/* 0.30.0 批 E（E2）：fs_write / fs_delete 成功卡 = 「查看变更」入口（写前备份件 ↔ 链上 content 的行级 diff + 还原） */}
            {card.change !== undefined && (
              <button className="link-btn" data-testid="tool-diff-open" title="查看这次写入 / 删除前后内容的行级 diff（只读；可从 diff 视图安全还原）" onClick={() => actions.openDiff(card.change!.seq)}>
                查看变更
              </button>
            )}
            {card.args !== null && (
              <button className="link-btn tc-args-toggle" data-testid="tool-args-toggle" title="原始参数 JSON（链上 toolCall.args）" onClick={() => setArgsOpen(!argsOpen)}>
                {argsOpen ? '收起参数' : '参数'}
              </button>
            )}
            {argsOpen && card.args !== null && <pre className="tc-args">{JSON.stringify(card.args, null, 2)}</pre>}
            {/* 0.37.0（清单 F2 b）：授权拒绝的原因——链上授权留痕的 meta.reason（规则 / 策略 / 用户拒绝 / 超时），可展开 */}
            {card.authzReason !== undefined && (
              <button className="link-btn tc-authz-toggle" data-testid="tool-authz-reason-toggle" title="这次调用为什么被拒（链上授权留痕的原因）" onClick={() => setWhyOpen(!whyOpen)}>
                {whyOpen ? '收起原因' : '授权原因'}
              </button>
            )}
            {whyOpen && card.authzReason !== undefined && <div className="tc-authz-reason" data-testid="tool-authz-reason">{card.authzReason}</div>}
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
  const focus = useContext(FocusSeqContext)
  // 自动态走 groupAutoOpen（运行中展开；含用户亲手批准过的卡 → 回合收口前保持展开——2026-12-13 裁决：
  // bash_run 启动即返回，否则刚批准的命令和退出码 6~20ms 内被折进组头）；用户点过 = 以用户为准
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  const [limit, setLimit] = useState(GROUP_PAGE)
  const open = userOpen ?? groupAutoOpen(row)
  // 查找 / 问题地图定位到本组内某张卡：展开并翻页到该卡（定位锚点必须真在 DOM 里）
  useEffect(() => {
    if (!focus) return
    const idx = row.items.findIndex((it) => it.seq === focus.seq)
    if (idx < 0) return
    setUserOpen(true)
    setLimit((n) => Math.max(n, idx + 1))
  }, [focus, row.items])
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
    <div className={`tool-group${open ? ' open' : ''}${row.run ? ' in-run' : ''}`} data-testid="tool-group" data-seq={row.seq}>
      <button
        className="tg-head"
        data-testid="tool-group-toggle"
        onClick={() => setUserOpen(!open)}
        title={open ? '收起本段工具卡（需关注的卡保持可见）' : '展开本段全部工具卡'}
      >
        <span className="tg-caret">{open ? '▾' : '▸'}{' '}</span>
        {/* CR-2（R8）：分组带 Run 维度——同一 Run 的各轮段标「第 N 轮」；组仍按轮分段（活动尾段不被前轮翻页挡住） */}
        {row.run && <span className="tg-round">第 {row.run.round} 轮</span>}
        <span className="tg-summary">{groupSummaryText(row.counts)}</span>
        {row.running && (
          <span className="tc-badge tc-run">
            <span className="sp-spin" />
            执行中
          </span>
        )}
        {waiting && <span className="tc-badge tc-warn">等待授权</span>}
        {attentionCount > 0 && <span className="tc-badge tc-warn">{attentionCount} 项需关注</span>}
        <span className="tg-count">{' · '}{row.cardCount} 张</span>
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

/** CR-2（R1）：多轮 Run 的段头——运行中取快照实时值（时长随秒表续走）；收口 / 重开后停在链上末检查点 */
function RunHeadRow({ head }: { head: RunHead }): ReactElement {
  const live = useContext(RunProgressContext)
  const now = useContext(ChatTickContext)
  const isLive = live.progress !== null && live.progress.runId === head.runId
  const view = runHeadView(head, isLive ? live.progress : null, now, live.ts)
  return (
    <div
      className={`run-head${isLive ? ' live' : ''}${view.amber ? ' amber' : ''}`}
      data-testid="run-head"
      data-run={head.runId}
      data-state={view.state}
      title="连续执行段头：轮次 / 累计步数（一次模型请求 = 一步）/ 工具调用 / 自本轮任务起的用时 / 预算（轮次·步数·时长·请求数四维里最紧的一维）"
    >
      {runHeadText(view)}
    </div>
  )
}

/** CR-2（R2）：续轮细分隔线——驱动器自动排入的提示词不是人问的，不出气泡、不进问题地图；悬停见续轮提示词原文（CR-3 收尾提示词同形态） */
function RunDivider({ item, cont }: { item: UserMsgItem; cont: ContFact }): ReactElement {
  const retracted = item.retracted === true
  const text = runDividerText(cont, { pending: item.pending === true, retracted })
  return (
    <div
      className={`run-divider${retracted ? ' retracted' : ''}`}
      data-seq={item.seq}
      data-testid="run-divider"
      data-turn={item.turnId}
      data-source={cont.source}
      title={`${cont.source === 'wrapup' ? '收尾提示词' : '续轮提示词'}（链上 user 事件 · 来源 = 连续执行驱动器，审计页可查）：${cont.prompt}`}
    >
      <span className="rd-line" />
      <span className="rd-text">{text}</span>
      <span className="rd-line" />
    </div>
  )
}

/**
 * CR-3（R7）收口汇总的展开面——事实在叙事的 summary 键（检查点的事实快照：工具调用 / 写入 / 用量 /
 * 失败 / 验证证据）；没有这个键（0.26.0 的叙事）= 不出。展开态是渲染层 UI 态（不落链不持久）。
 */
function RunSummary({ fact }: { fact: CheckpointFact }): ReactElement | null {
  const [open, setOpen] = useState(false)
  const lines = useMemo(() => closingSummaryLines(fact), [fact])
  if (lines.length === 0) return null
  return (
    <>
      <button
        className="link-btn run-summary-toggle"
        data-testid="run-summary-toggle"
        aria-expanded={open}
        title="收口汇总（止损 / 收口时的事实快照——数据在链上叙事的 summary 键）"
        onClick={() => setOpen(!open)}
      >
        {open ? '收起汇总 ▴' : '查看汇总 ▾'}
      </button>
      {open && (
        <div className="run-summary" data-testid="run-summary">
          {lines.map((line) => (
            <div key={line}>{line}</div>
          ))}
        </div>
      )}
    </>
  )
}

/** CR-2（R3）：检查点行 / Run 收口行——事实在链（turn/continuation.progress），文案由纯函数排好；CR-3：收口行带完成标注与收口汇总 */
function CheckpointRow({ item }: { item: LineItem }): ReactElement {
  const fact = item.checkpoint!
  // R7：「完成」默认是模型自报——只有链上有验证证据才标已验证；没有汇总事实（0.26.0 的叙事）不下结论
  const label = fact.outcome === 'finished' ? completionLabel(fact) : null
  return (
    <div className="line ok run-checkpoint" data-seq={item.seq} data-testid="run-checkpoint" data-outcome={fact.outcome}>
      {item.text}
      {label && label.kind !== 'none' && (
        <span
          className={`run-close-label ${label.kind}`}
          data-testid="run-close-label"
          title={label.kind === 'verified' ? '链上有验证证据：最后一次写入之后有测试命令成功退出' : '链上没有独立验证证据——「完成」只是模型的自我报告，请自行核对'}
        >
          {label.text}
        </span>
      )}
      {fact.outcome === 'finished' && <RunSummary fact={fact} />}
    </div>
  )
}

/** CR-3（§6.8）：收尾行——自动止损之后追加的一轮收尾说明（只交代不续跑）；带止损时的收口汇总 */
function WrapupRow({ item }: { item: LineItem }): ReactElement {
  return (
    <div className="line dim run-wrapup" data-seq={item.seq} data-testid="run-wrapup" data-run={item.wrapup!.runId}>
      {item.text}
      <RunSummary fact={item.wrapup!} />
    </div>
  )
}

/**
 * CR-3（R9）止损动作条：只挂在链尾的止损行上、且本 Run 没在执行（收尾轮 / 后续轮还在跑时不出）。
 * 【继续执行】= 发一条固定短消息开新 Run；【调整预算】去设置页；【停止】= 收起动作条（端侧 UI 态，不落链）。
 * VB 批：验收挂起 / 重试用尽的止损行换成**人工三键**——【重试验收】（重跑验收器）/【继续执行（带差距）】/
 * 【按现状收口】（人担责，原结论保留）；三者都是真实动作（落链或开新 Run），没有「收起」。
 */
function StopActions({ stop }: { stop: StopFact }): ReactElement | null {
  const actions = useActions()
  const live = useContext(RunProgressContext)
  const [dismissed, setDismissed] = useState(false)
  if (dismissed || !stopBarVisible(stop, live.progress)) return null
  if (stop.code !== null && ACCEPTANCE_PAUSED_CODES.has(stop.code)) {
    return (
      <div className="run-stop-actions" data-testid="run-stop-actions" data-variant="acceptance">
        <button
          className="mini"
          data-testid="run-stop-acceptance-retry"
          title="重跑独立验收器（不续执行者）：以挂起时的收口为锚、沿链上冻结的契约重新核验"
          onClick={() => actions.acceptanceRetry(stop.runId)}
        >
          重试验收
        </button>
        <button
          className="mini"
          data-testid="run-stop-continue"
          title="你看完验收意见后手动续：发一条固定短消息（带着验收意见）开启新的连续执行，预算重新计算"
          onClick={() => actions.continueWithGaps()}
        >
          继续执行（带差距）
        </button>
        <button
          className="mini"
          data-testid="run-stop-acceptance-override"
          title="按现状收口：你为结果担责——原验收结论保留在链上，不改写为通过（审计可查）"
          onClick={() => actions.acceptanceOverride(stop.runId)}
        >
          按现状收口
        </button>
      </div>
    )
  }
  return (
    <div className="run-stop-actions" data-testid="run-stop-actions">
      <button
        className="mini"
        data-testid="run-stop-continue"
        title="发一条固定短消息开启新的连续执行（预算重新计算；先核对已完成的工作再接着做）"
        onClick={() => actions.continueRun()}
      >
        继续执行
      </button>
      <button className="mini" data-testid="run-stop-budget" title="去设置页调整连续执行的预算与止损线" onClick={() => actions.openContinuationSettings()}>
        调整预算
      </button>
      <button className="mini" data-testid="run-stop-dismiss" title="收起这条动作条（只是界面上的收起，不改链、不影响运行状态）" onClick={() => setDismissed(true)}>
        停止
      </button>
    </div>
  )
}

/** CR-3（R7 / R9）：止损行——文案与旧叙事同源；带收口汇总与动作条 */
function StopRow({ item }: { item: LineItem }): ReactElement {
  const fact = item.stop!
  return (
    <div className={`line ${item.tone} run-stop`} data-seq={item.seq} data-testid="run-stop" data-code={fact.code ?? ''} data-at-tail={fact.atTail ? 'true' : 'false'}>
      {item.text}
      <RunSummary fact={fact} />
      <StopActions stop={fact} />
    </div>
  )
}

function UserMsgBody({ item }: { item: UserMsgItem }): ReactElement {
  const actions = useActions()
  // CR-2（R2）：续轮 user 事件 = 段内细分隔线（气泡动作条 / 排队撤回编辑入口一并不出；要打断用【停止】或直接发消息）
  if (item.cont) return <RunDivider item={item} cont={item.cont} />
  return (
    <>
      {/* CR-2（R1）：多轮 Run 的段头——挂在本 Run 首轮首条 user 行之前 */}
      {item.runHead && <RunHeadRow head={item.runHead} />}
      <div className={`msg user${item.retracted ? ' retracted' : ''}`} data-seq={item.seq}>
        <div className="who">我</div>
        <div className="msg-actions">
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
          {/* 0.26.0 批 C（C4）：改问法 = 从该条分叉 + 原文带入子会话输入框（原链零改写、原文不落链） */}
          {!item.pending && (
            <button
              className="mini"
              data-testid={`rephrase-at-${item.seq}`}
              title="改问法：从这条分叉出子会话，原文带入输入框直接改——原链一字不动（append-only）"
              onClick={() => actions.rephrase(item.seq, item.text)}
            >
              ✎ 改问法
            </button>
          )}
          {/* 0.26.0 批 C（C4）：气泡复制——仅正文文本（Markdown 源；思考块 / 工具参数与结果不复制） */}
          <CopyButton text={item.text} testid={`msg-copy-user-${item.seq}`} />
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
    </>
  )
}
const UserMsgView = memo(UserMsgBody)

/** 0.34.0 P1-8：赞 / 踩反馈（端侧元数据，不进模型上下文、不落链；踩可附原因） */
function FeedbackButtons({ seq }: { seq: number }): ReactElement {
  const actions = useActions()
  const [cur, setCur] = useState<MessageFeedback | null>(() => actions.readFeedback?.(seq) ?? null)
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState('')
  const pick = (vote: FeedbackVote): void => {
    if (vote === 'down') {
      const next = cur && cur.vote === 'down' ? toggleVote(cur, 'down', note) : { vote: 'down' as const, ts: Date.now() }
      if (next === null) {
        setCur(null)
        setNoteOpen(false)
        actions.feedback?.(seq, null)
        return
      }
      setCur(next)
      setNoteOpen(true)
      actions.feedback?.(seq, 'down', cur?.note)
      return
    }
    const next = toggleVote(cur, 'up')
    setCur(next)
    setNoteOpen(false)
    actions.feedback?.(seq, next ? 'up' : null)
  }
  const submitNote = (): void => {
    actions.feedback?.(seq, 'down', note)
    setCur({ vote: 'down', note: note.trim(), ts: Date.now() })
    setNoteOpen(false)
  }
  return (
    <>
      <button
        type="button"
        className={`mini fb-btn${cur?.vote === 'up' ? ' on' : ''}`}
        data-testid={`msg-feedback-up-${seq}`}
        aria-pressed={cur?.vote === 'up'}
        title="赞（端侧记录，不进模型上下文）"
        onClick={() => pick('up')}
      >
        👍
      </button>
      <button
        type="button"
        className={`mini fb-btn${cur?.vote === 'down' ? ' on' : ''}`}
        data-testid={`msg-feedback-down-${seq}`}
        aria-pressed={cur?.vote === 'down'}
        title="踩（可附原因；端侧记录，不进模型上下文）"
        onClick={() => pick('down')}
      >
        👎
      </button>
      {noteOpen && (
        <span className="fb-note" data-testid={`msg-feedback-note-${seq}`}>
          <input
            className="fb-note-input"
            data-testid={`msg-feedback-input-${seq}`}
            placeholder="哪里不好？（可选，≤300 字）"
            maxLength={300}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                submitNote()
              }
            }}
          />
          <button className="mini" data-testid={`msg-feedback-submit-${seq}`} onClick={submitNote}>提交</button>
        </span>
      )}
    </>
  )
}

function AgentMsgBody({ item }: { item: MsgItem }): ReactElement {
  return (
    <div className="msg agent" data-seq={item.seq}>
      <div className="who">CR</div>
      <div className="bubble">
        <AgentBubble text={item.text} />
      </div>
      <div className="msg-actions">
        {/* 0.26.0 批 C（C4）：气泡复制——仅 assistant 正文文本（Markdown 源） */}
        <CopyButton text={item.text} testid={`msg-copy-agent-${item.seq}`} />
        {/* 0.34.0 P1-8：赞 / 踩反馈（端侧） */}
        <FeedbackButtons seq={item.seq} />
      </div>
    </div>
  )
}
const AgentMsgView = memo(AgentMsgBody)

/** 0.26.0 批 D（P1）：历史压缩分隔条——点击展开摘要（pre-wrap 预览前 6 行 / ≤600 字符，可再切全文）；
    展开态是纯渲染层 UI 态（不落链不持久）；若链上 payload 缺计数/摘要则走老文案普通行（不进本组件）。 */
function CompactDivider({ item }: { item: LineItem }): ReactElement {
  const fact = item.compact!
  const [open, setOpen] = useState(false)
  const [full, setFull] = useState(false)
  const preview = useMemo(() => {
    const summary = fact.summary
    const lines = summary.split('\n')
    let head = lines.slice(0, 6).join('\n')
    if (head.length > 600) head = head.slice(0, 600)
    return { head, truncated: head.length < summary.length }
  }, [fact.summary])
  const title = `context/compact 已落链 · seq=${item.seq}${fact.upTo !== null ? ` · 折叠至 seq ${fact.upTo}` : ''}`
  return (
    <div className={`line dim compact-divider${open ? ' open' : ''}`} data-seq={item.seq} data-testid="compact-divider" title={title}>
      <div className="compact-row">
        <span className="compact-label">{item.text}</span>
        {fact.summary !== '' && (
          <button
            className="link-btn compact-toggle"
            data-testid="compact-toggle"
            aria-expanded={open}
            title={open ? '收起压缩摘要（仅展示面，不回改链）' : '查看链上压缩摘要（context/compact payload.summary）'}
            onClick={() => setOpen(!open)}
          >
            {open ? '收起摘要 ▴' : '查看摘要 ▾'}
          </button>
        )}
      </div>
      {open && fact.summary !== '' && (
        <>
          <pre className="compact-summary" data-testid="compact-summary">
            {full || !preview.truncated ? fact.summary : `${preview.head}\n…`}
          </pre>
          {preview.truncated && (
            <button className="link-btn compact-more" data-testid="compact-summary-more" onClick={() => setFull(!full)}>
              {full ? '收起全文' : `展开全文（共 ${fact.summary.length} 字符）`}
            </button>
          )}
        </>
      )}
    </div>
  )
}

function LineBody({ item }: { item: LineItem }): ReactElement {
  const actions = useActions()
  if (item.compact) return <CompactDivider item={item} />
  if (item.checkpoint) return <CheckpointRow item={item} />
  if (item.wrapup) return <WrapupRow item={item} />
  if (item.stop) return <StopRow item={item} />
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
  const [open, setOpen] = useState(true)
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
  /** 0.33.0 会话窗口 P0-5：过程折叠档位 / 收起时机（缺省 = 完全展开，与既有逐行渲染一致） */
  foldMode: FoldMode
  collapseTiming: CollapseTiming
  /** 本段是否最近一个用户回合（onNextSend 收起时机用） */
  latestTurn: boolean
}

/** 0.33.0 会话窗口 P0-5：过程折叠段——思考 / 工具调用收成一行摘要；点击展开/收起（端侧 UI 态，不落链） */
function ProcessFoldBody({ seg, dividerKey }: { seg: Extract<FoldSegment, { kind: 'fold' }>; dividerKey: string | null }): ReactElement {
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  const open = userOpen ?? seg.defaultOpen
  const hasDivider = dividerKey !== null && seg.rows.some((r) => rowKey(r) === dividerKey)
  return (
    <div className={`process-fold${open ? ' open' : ''}`} data-testid="process-fold" data-seq={seg.rows[0]!.seq}>
      {hasDivider && <NewContentDivider />}
      <button
        type="button"
        className="pf-head"
        data-testid="process-fold-toggle"
        aria-expanded={open}
        onClick={() => setUserOpen(!open)}
        title={open ? '收起本段过程（思考 / 工具调用）' : '展开本段过程（思考 / 工具调用原文）'}
      >
        <span className="pf-caret">{open ? '▾' : '▸'}{' '}</span>
        <span className="pf-summary">{seg.summaryText}</span>
        {seg.summary.running && (
          <span className="tc-badge tc-run">
            <span className="sp-spin" />
            执行中
          </span>
        )}
        {seg.summary.attention > 0 && <span className="tc-badge tc-warn">{seg.summary.attention} 项需关注</span>}
        <span className="pf-hint dim">{open ? '收起' : '展开'}</span>
      </button>
      {open && (
        <div className="pf-body">
          {seg.rows.map((r) => (
            <Fragment key={rowKey(r)}>
              {r.kind === 'item' ? <ItemViewMemo item={r.item} /> : <ToolGroupView row={r} />}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  )
}
const ProcessFold = memo(ProcessFoldBody)

function TurnBlockBody({ rows, dividerKey, foldMode, collapseTiming, latestTurn }: TurnBlockProps): ReactElement {
  const segments = useMemo(
    () => foldProcessRows(rows, { mode: foldMode, collapseTiming, latestTurn }),
    [rows, foldMode, collapseTiming, latestTurn],
  )
  return (
    <>
      {segments.map((seg) =>
        seg.kind === 'row' ? (
          <Fragment key={seg.key}>
            {dividerKey !== null && dividerKey === rowKey(seg.row) && <NewContentDivider />}
            {seg.row.kind === 'item' ? <ItemViewMemo item={seg.row.item} /> : <ToolGroupView row={seg.row} />}
          </Fragment>
        ) : (
          <ProcessFold key={seg.key} seg={seg} dividerKey={dividerKey} />
        ),
      )}
    </>
  )
}
/** 回合段 memo：新事件只重渲它所在的回合段（判据按值——见 chat-flow sameRows） */
export const TurnBlock = memo(
  TurnBlockBody,
  (a, b) =>
    a.dividerKey === b.dividerKey &&
    a.foldMode === b.foldMode &&
    a.collapseTiming === b.collapseTiming &&
    a.latestTurn === b.latestTurn &&
    sameRows(a.rows, b.rows),
)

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
  /** 0.26.0 批 C：查找 / 问题地图的定位目标（null = 无） */
  focus?: FocusSeq | null
  /** 0.30.0 批 E（E1）：回合 → 该回合的成功文件变更（回合级摘要行；无键 = 该回合无变更） */
  turnChanges?: ReadonlyMap<string, readonly FileChange[]>
  /** 0.33.0 会话窗口 P0-5：过程折叠档位（缺省 expanded = 逐行不折，兼容既有行为） */
  foldMode?: FoldMode
  /** 0.33.0 会话窗口 P0-5：收起时机（缺省 onComplete） */
  collapseTiming?: CollapseTiming
}

/** 回合段的回合 id：首条 user 行（续轮分隔线也带 turnId），否则取首行 */
const turnIdOfBlock = (rows: readonly FlowRow[]): string | null => {
  for (const r of rows) {
    if (r.kind === 'item' && r.item.kind === 'msg') return r.item.turnId ?? null
    if (r.kind === 'item' && r.item.kind === 'tool') return r.item.card.turnId
  }
  return null
}

/** 最近一个用户回合的 turnId（onNextSend 收起时机：该回合的过程段保持展开，直到下一条用户消息出现） */
const latestUserTurnIdOf = (rows: readonly FlowRow[]): string | null => {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!
    if (r.kind === 'item' && r.item.kind === 'msg' && r.item.role === 'user') return r.item.turnId ?? null
  }
  return null
}

function ChatStreamBody({ rows, dividerIndex, stream, showThinking, actions, pendingAuthz, focus = null, turnChanges, foldMode = 'expanded', collapseTiming = 'onComplete' }: ChatStreamProps): ReactElement {
  const blocks = useMemo(() => splitTurnBlocks(rows), [rows])
  const mode = normalizeFoldMode(foldMode)
  const timing = normalizeCollapseTiming(collapseTiming)
  const latestTurnId = useMemo(() => latestUserTurnIdOf(rows), [rows])
  const dividerKey = dividerIndex >= 0 && dividerIndex < rows.length ? rowKey(rows[dividerIndex]!) : null
  return (
    <ActionsContext.Provider value={actions}>
      <PendingAuthzContext.Provider value={pendingAuthz}>
        <FocusSeqContext.Provider value={focus}>
          {blocks.map((b) => {
            const turnId = turnIdOfBlock(b.rows)
            const changes = turnChanges?.get(turnId ?? '') ?? null
            const usage = actions.turnUsage?.get(turnId ?? '') ?? null
            return (
              <Fragment key={b.key}>
                <TurnBlock
                  rows={b.rows}
                  dividerKey={dividerKey !== null && b.rows.some((r) => rowKey(r) === dividerKey) ? dividerKey : null}
                  foldMode={mode}
                  collapseTiming={timing}
                  latestTurn={turnId !== null && turnId === latestTurnId}
                />
                {changes !== null && <TurnChangesRow turnId={turnId ?? ''} changes={changes} onOpen={actions.openDiff} />}
                {usage !== null && (
                  <div className="turn-usage" data-testid="turn-usage" data-turn={turnId ?? ''} title="本回合 token 用量（链上 turnEnd.meta.usage 派生；缺失不估算）">
                    {turnUsageText(usage)}
                  </div>
                )}
              </Fragment>
            )
          })}
          <StreamTail stream={stream} showThinking={showThinking} />
        </FocusSeqContext.Provider>
      </PendingAuthzContext.Provider>
    </ActionsContext.Provider>
  )
}
/** 按引用 memo：App 的 500ms 计时 / 输入框击键等重渲不进消息流（秒表经 ChatTickContext 自行更新） */
export const ChatStream = memo(ChatStreamBody)
